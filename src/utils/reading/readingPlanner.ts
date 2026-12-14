import type { DocumentItem, PageContent, PageParagraph } from '../../types';
import { getDocumentPageContent } from '../documentPages';
import {
  computeParagraphTransitionDelayMs,
  computeSegmentExtraPauseMs,
  resolveTransitionContext,
} from './breathingEngine';
import {
  classifyParagraphStructure,
  detectEndingPunctuation,
  endsWithCompleteSentence,
  isChapterHeadingText,
} from './punctuationEngine';
import {
  getEngineFragmentLimits,
  getNaturalReadingConfig,
  getNaturalReadingConfigVersion,
  mergeNaturalReadingConfig,
} from './readingConfig';
import type {
  MarginSkipReason,
  NaturalReadingConfig,
  ParagraphReadingPlan,
  ParagraphStructureType,
  SpeechSegment,
  TTSEngineProfile,
} from './readingTypes';
import { segmentTextNaturally } from './sentenceSegmenter';
import { normalizeForReading } from './textNormalizer';
import { buildSpeechUtterances } from './utterancePlanner';

export interface PlanParagraphOptions {
  language?: string;
  engineProfile?: TTSEngineProfile;
  speed?: number;
  config?: Partial<NaturalReadingConfig>;
}

const MAX_PLAN_CACHE_SIZE = 64;
const planCache = new Map<string, ParagraphReadingPlan>();

export function clearReadingPlanCache(): void {
  planCache.clear();
}

export function getReadingPlanCacheStats(): { size: number; keys: string[] } {
  return {
    size: planCache.size,
    keys: Array.from(planCache.keys()),
  };
}

function getCacheSet(key: string, value: ParagraphReadingPlan): void {
  if (planCache.has(key)) {
    planCache.delete(key);
  } else if (planCache.size >= MAX_PLAN_CACHE_SIZE) {
    const oldestKey = planCache.keys().next().value;
    if (oldestKey !== undefined) {
      planCache.delete(oldestKey);
    }
  }
  planCache.set(key, value);
}

const ISOLATED_PAGE_NUM_RE =
  /^\s*(?:page\s*)?[-–—]?\s*\d{1,4}(?:\s*(?:\/|sur|of)\s*\d{1,4})?\s*[-–—]?\s*$/i;
const SHORT_PAGE_MARKER_RE = /^\s*p\.\s*\d{1,4}\s*$/i;
const PROTECTED_ACADEMIC_OR_QUOTE_RE =
  /(?:^[«"“]|^\s*\[?\d+\]?\s*[A-ZÀ-ÖØ-Þ].*\(\d{4}\)|\b(?:et al\.|doi:|isbn|issn)\b|[=<>±×÷])/i;

function normalizeMarginSignature(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/\d+/g, '#')
    .replace(/\s+/g, ' ');
}

function isMarginCandidate(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 75) return false;
  if (PROTECTED_ACADEMIC_OR_QUOTE_RE.test(trimmed)) return false;
  if (isChapterHeadingText(trimmed)) return false;
  if (/[.!?]$/.test(trimmed)) return false;
  const wordCount = trimmed.split(/\s+/).length;
  if (wordCount > 9) return false;
  return true;
}

function hasExplicitPage(document: DocumentItem, pageNum: number): PageContent | null {
  if (document.pages && document.pages.length > 0) {
    return document.pages.find((p) => p.page === pageNum) || null;
  }
  return getDocumentPageContent(document, pageNum);
}

export function detectMarginSkipReason(
  document: DocumentItem,
  pageNum: number,
  paragraphIndex: number,
  pageContent: PageContent,
  config: NaturalReadingConfig
): MarginSkipReason | undefined {
  const paragraphs = pageContent.paragraphs;
  const para = paragraphs[paragraphIndex];
  const raw = para?.text?.trim() || '';

  if (!raw) return 'empty';
  if (!config.enabled || !config.enableHeaderFooterFiltering) return undefined;

  const isTop = paragraphIndex === 0;
  const isBottom = paragraphIndex === paragraphs.length - 1;
  if (!isTop && !isBottom) return undefined;

  // 1. Isolated page number at top or bottom margin
  if (raw.length <= 24 && (ISOLATED_PAGE_NUM_RE.test(raw) || SHORT_PAGE_MARKER_RE.test(raw))) {
    return 'isolated-page-number';
  }

  // 2. Conservative repeated header/footer detection requires surrounding page content (>= 2 paragraphs)
  if (paragraphs.length < 2 || !isMarginCandidate(raw)) return undefined;

  const totalPages = Math.max(pageNum, document.pagesCount || pageNum);
  const minWin = Math.max(1, pageNum - 3);
  const maxWin = Math.min(totalPages, pageNum + 3);
  const targetSig = normalizeMarginSignature(raw);
  const docTitleLower = document.title.trim().toLowerCase();

  let topMatches = 0;
  let bottomMatches = 0;

  for (let p = minWin; p <= maxWin; p++) {
    const pc = hasExplicitPage(document, p);
    if (!pc || pc.hasNoText || pc.paragraphs.length === 0) continue;

    if (isTop) {
      const topText = pc.paragraphs[0]?.text?.trim() || '';
      if (topText && isMarginCandidate(topText) && normalizeMarginSignature(topText) === targetSig) {
        topMatches += 1;
      }
    }
    if (isBottom) {
      const botText = pc.paragraphs[pc.paragraphs.length - 1]?.text?.trim() || '';
      if (botText && isMarginCandidate(botText) && normalizeMarginSignature(botText) === targetSig) {
        bottomMatches += 1;
      }
    }
  }

  const matchesDocTitle = docTitleLower.length >= 4 && targetSig.includes(docTitleLower);
  const requiredRepeats = matchesDocTitle ? 2 : 3;

  if (isTop && topMatches >= requiredRepeats) {
    return 'repeated-header';
  }
  if (isBottom && bottomMatches >= requiredRepeats) {
    return 'repeated-footer';
  }

  return undefined;
}

function findAdjacentReadableParagraph(
  document: DocumentItem,
  pageNum: number,
  direction: 'prev' | 'next',
  config: NaturalReadingConfig
): { page: number; paragraphIndex: number; text: string; pageContent: PageContent } | null {
  const totalPages = Math.max(pageNum, document.pagesCount || pageNum);
  let cursor = pageNum + (direction === 'next' ? 1 : -1);
  let hops = 0;

  while (cursor >= 1 && cursor <= totalPages && hops < 4) {
    const pc = hasExplicitPage(document, cursor);
    if (pc && !pc.hasNoText && pc.paragraphs.length > 0) {
      const indices =
        direction === 'next'
          ? pc.paragraphs.map((_, idx) => idx)
          : pc.paragraphs.map((_, idx) => pc.paragraphs.length - 1 - idx);

      for (const idx of indices) {
        const skip = detectMarginSkipReason(document, cursor, idx, pc, config);
        if (!skip) {
          return {
            page: cursor,
            paragraphIndex: idx,
            text: pc.paragraphs[idx].text,
            pageContent: pc,
          };
        }
      }
    }
    cursor += direction === 'next' ? 1 : -1;
    hops += 1;
  }

  return null;
}

function isContinuationBoundary(prevText: string, nextText: string, nextPageContent?: PageContent): boolean {
  const prevTrimmed = prevText.trim();
  const nextTrimmed = nextText.trim();
  if (!prevTrimmed || !nextTrimmed) return false;
  if (endsWithCompleteSentence(prevTrimmed)) return false;

  const prevType = classifyParagraphStructure(prevTrimmed);
  if (prevType === 'title' || prevType === 'subtitle' || prevType === 'listItem') {
    return false;
  }

  const nextType = classifyParagraphStructure(nextTrimmed, { pageContent: nextPageContent });
  if (
    nextType === 'title' ||
    nextType === 'subtitle' ||
    nextType === 'listItem' ||
    nextType === 'dialogue'
  ) {
    return false;
  }

  return /^[a-zà-öø-ÿ,;)]/.test(nextTrimmed);
}

function buildLegacyFallbackSegments(
  documentId: string,
  page: number,
  paragraphIndex: number,
  originalText: string,
  maxLen: number
): { spokenText: string; segments: SpeechSegment[] } {
  const normalized = originalText
    .normalize('NFKC')
    .replace(/[\u00AD\u200B-\u200D\uFEFF\u2060]/g, '')
    .replace(/https?:\/\/\S+|www\.\S+/gi, ' ')
    .replace(/\[\s*\d+\s*\]/g, '')
    .replace(/&/g, ' et ')
    .replace(/%/g, ' pour cent')
    .replace(/°\s*C\b/g, ' degrés Celsius')
    .replace(/(?<![A-Za-zÀ-ÖØ-öø-ÿ])n°\s*/gi, 'numéro ')
    .replace(/\betc\./gi, 'et cetera')
    .replace(/(?<![A-Za-zÀ-ÖØ-öø-ÿ])M\.(?=\s|$)/g, 'Monsieur')
    .replace(/(?<![A-Za-zÀ-ÖØ-öø-ÿ])Mme\.?(?=\s|$)/gi, 'Madame')
    .replace(/(?<![A-Za-zÀ-ÖØ-öø-ÿ])Dr\.?(?=\s|$)/gi, 'Docteur')
    .replace(/\b1er\b/gi, 'premier')
    .replace(/\b1(?:re|ère)\b/gi, 'première')
    .replace(/\b([2-9]|\d{2,})e\b/g, '$1ième')
    .replace(/[•▪●◦‣]/g, ', ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!normalized) {
    return { spokenText: '', segments: [] };
  }

  const rawSentences = normalized
    .split(/(?<=[.!?…])\s+(?=[A-ZÀ-ÖØ-Þ0-9"«“'‘])/u)
    .map((s) => s.trim())
    .filter(Boolean);

  const chunks: string[] = [];
  let buffer = '';
  for (const s of rawSentences) {
    buffer = buffer ? `${buffer} ${s}` : s;
    if (buffer.length >= 30) {
      let piece = buffer.replace(/[,;:]+$/, '').trim();
      if (piece && !/[.!?…]$/.test(piece)) piece += '.';
      if (piece) chunks.push(piece.slice(0, maxLen));
      buffer = '';
    }
  }
  if (buffer) {
    let piece = buffer.replace(/[,;:]+$/, '').trim();
    if (piece && !/[.!?…]$/.test(piece)) piece += '.';
    if (piece) chunks.push(piece.slice(0, maxLen));
  }

  const segments: SpeechSegment[] = chunks.map((chunk, idx) => ({
    id: `${documentId}:p${page}:i${paragraphIndex}:s${idx}`,
    originalText,
    spokenText: chunk,
    page,
    paragraphIndex,
    sourceStart: 0,
    sourceEnd: originalText.length,
    segmentType: 'paragraph',
    endingPunctuation: detectEndingPunctuation(chunk),
    recommendedExtraPauseMs: 0,
    sourceSpans: [
      {
        page,
        paragraphIndex,
        start: 0,
        end: originalText.length,
      },
    ],
  }));

  return {
    spokenText: chunks.join(' '),
    segments,
  };
}

export function planParagraphForReading(
  document: DocumentItem,
  page: number,
  paragraphIndex: number,
  options: PlanParagraphOptions = {}
): ParagraphReadingPlan {
  const baseConfig = getNaturalReadingConfig();
  const resolvedConfig = options.config
    ? mergeNaturalReadingConfig(baseConfig, options.config)
    : baseConfig;

  const language = options.language || 'fr-FR';
  const engineProfile = options.engineProfile || 'browser';
  const speed = options.speed ?? 1.15;

  const overrideSignature = options.config ? JSON.stringify(options.config) : 'default';
  const cacheKey = [
    document.id,
    `v${getNaturalReadingConfigVersion()}`,
    resolvedConfig.enabled ? 'on' : 'off',
    resolvedConfig.useLegacyTransitionDelay ? 'leg' : 'nat',
    resolvedConfig.utteranceGroupingEnabled ? resolvedConfig.utteranceProfile : 'ungrouped',
    resolvedConfig.enableIntraParagraphExtraPauses
      ? resolvedConfig.extraPauseScale.toFixed(2)
      : 'nopause',
    `p${page}`,
    `i${paragraphIndex}`,
    language,
    engineProfile,
    speed.toFixed(2),
    overrideSignature,
  ].join('::');

  const cached = planCache.get(cacheKey);
  if (cached) {
    // Touch entry for LRU behavior
    planCache.delete(cacheKey);
    planCache.set(cacheKey, cached);
    return cached;
  }

  const pageContent = getDocumentPageContent(document, page);
  const paragraph: PageParagraph | undefined = pageContent.paragraphs[paragraphIndex];
  const originalText = paragraph?.text || '';
  const planId = `${document.id}:p${page}:i${paragraphIndex}`;

  const skipReason = detectMarginSkipReason(
    document,
    page,
    paragraphIndex,
    pageContent,
    resolvedConfig
  );

  if (skipReason) {
    const skippedPlan: ParagraphReadingPlan = {
      id: planId,
      documentId: document.id,
      page,
      paragraphIndex,
      originalText,
      spokenText: '',
      structureType: 'unknown',
      endingPunctuation: detectEndingPunctuation(originalText),
      skipForSpeech: true,
      skipReason,
      isCrossPageContinuation: false,
      continuesOntoNextPage: false,
      segments: [],
      utterances: [],
      transitionToNextMs: resolvedConfig.legacyTransitionDelayMs,
      transitionContext: 'paragraph',
    };
    if (!options.config) getCacheSet(cacheKey, skippedPlan);
    return skippedPlan;
  }

  const limits = getEngineFragmentLimits(engineProfile, resolvedConfig);

  if (!resolvedConfig.enabled) {
    const legacy = buildLegacyFallbackSegments(
      document.id,
      page,
      paragraphIndex,
      originalText,
      limits.maxFragmentLength
    );
    const legacyPlan: ParagraphReadingPlan = {
      id: planId,
      documentId: document.id,
      page,
      paragraphIndex,
      originalText,
      spokenText: legacy.spokenText,
      structureType: 'paragraph',
      endingPunctuation: detectEndingPunctuation(originalText),
      skipForSpeech: legacy.segments.length === 0,
      skipReason: legacy.segments.length === 0 ? 'empty' : undefined,
      isCrossPageContinuation: false,
      continuesOntoNextPage: false,
      segments: legacy.segments,
      utterances: buildSpeechUtterances(legacy.segments, {
        config: resolvedConfig,
        structureType: 'paragraph',
        maxLengthOverride: limits.maxFragmentLength,
      }),
      transitionToNextMs: resolvedConfig.legacyTransitionDelayMs,
      transitionContext: 'paragraph',
    };
    if (!options.config) getCacheSet(cacheKey, legacyPlan);
    return legacyPlan;
  }

  // Lazy intra-page / cross-page boundary checks (only peeks adjacent paragraphs, never full book)
  let isCrossPageContinuation = false;
  let continuesOntoNextPage = false;
  let previousEndsIncomplete = false;

  if (paragraphIndex > 0) {
    const prevPara = pageContent.paragraphs[paragraphIndex - 1]?.text || '';
    previousEndsIncomplete = Boolean(prevPara.trim()) && !endsWithCompleteSentence(prevPara);
  } else if (resolvedConfig.enableCrossPageContinuity) {
    const prevAdj = findAdjacentReadableParagraph(document, page, 'prev', resolvedConfig);
    if (prevAdj && isContinuationBoundary(prevAdj.text, originalText, pageContent)) {
      isCrossPageContinuation = true;
      previousEndsIncomplete = true;
    }
  }

  if (
    resolvedConfig.enableCrossPageContinuity &&
    paragraphIndex === pageContent.paragraphs.length - 1
  ) {
    const nextAdj = findAdjacentReadableParagraph(document, page, 'next', resolvedConfig);
    if (nextAdj && isContinuationBoundary(originalText, nextAdj.text, nextAdj.pageContent)) {
      continuesOntoNextPage = true;
    }
  }

  const structureType: ParagraphStructureType = resolvedConfig.enableStructureDetection
    ? classifyParagraphStructure(originalText, {
        pageContent,
        paragraphIndex,
        previousEndsIncomplete,
        isCrossPageContinuation,
      })
    : 'paragraph';

  const normalizedForSpeech = normalizeForReading(originalText, {
    language,
    enableNormalization: resolvedConfig.enableNormalization,
    enableFrenchPronunciation: resolvedConfig.enableFrenchPronunciation,
  });

  if (!normalizedForSpeech) {
    const emptyPlan: ParagraphReadingPlan = {
      id: planId,
      documentId: document.id,
      page,
      paragraphIndex,
      originalText,
      spokenText: '',
      structureType,
      endingPunctuation: detectEndingPunctuation(originalText),
      skipForSpeech: true,
      skipReason: 'empty',
      isCrossPageContinuation,
      continuesOntoNextPage,
      segments: [],
      utterances: [],
      transitionToNextMs: resolvedConfig.legacyTransitionDelayMs,
      transitionContext: 'paragraph',
    };
    if (!options.config) getCacheSet(cacheKey, emptyPlan);
    return emptyPlan;
  }

  const rawFragments = segmentTextNaturally(normalizedForSpeech, {
    language,
    maxFragmentLength: limits.maxFragmentLength,
    softTargetLength: limits.softTargetLength,
    minFragmentLength: limits.minFragmentLength,
    enableIntelligentSegmentation: resolvedConfig.enableIntelligentSegmentation,
  });

  const segments: SpeechSegment[] = rawFragments.map((frag, idx) => {
    const isParagraphEnd = idx === rawFragments.length - 1;
    const ratioStart =
      normalizedForSpeech.length > 0 ? frag.start / normalizedForSpeech.length : 0;
    const ratioEnd =
      normalizedForSpeech.length > 0 ? frag.end / normalizedForSpeech.length : 1;
    const mappedStart = Math.max(0, Math.round(ratioStart * originalText.length));
    const mappedEnd = Math.min(
      originalText.length,
      Math.max(mappedStart, Math.round(ratioEnd * originalText.length))
    );

    const recommendedExtraPauseMs = computeSegmentExtraPauseMs({
      endingPunctuation: frag.endingPunctuation,
      isParagraphEnd,
      structureType,
      speed,
      config: resolvedConfig,
    });

    return {
      id: `${planId}:s${idx}`,
      originalText: originalText.slice(mappedStart, mappedEnd) || originalText,
      spokenText: frag.text,
      page,
      paragraphIndex,
      sourceStart: mappedStart,
      sourceEnd: mappedEnd,
      segmentType: structureType,
      endingPunctuation: frag.endingPunctuation,
      recommendedExtraPauseMs,
      sourceSpans: [
        {
          page,
          paragraphIndex,
          start: mappedStart,
          end: mappedEnd,
        },
      ],
      isCrossPageContinuation: isCrossPageContinuation && idx === 0,
    };
  });

  const endingPunctuation = detectEndingPunctuation(normalizedForSpeech);

  const utterances = buildSpeechUtterances(segments, {
    config: resolvedConfig,
    structureType,
  });

  const plan: ParagraphReadingPlan = {
    id: planId,
    documentId: document.id,
    page,
    paragraphIndex,
    originalText,
    spokenText: normalizedForSpeech,
    structureType,
    endingPunctuation,
    skipForSpeech: segments.length === 0,
    isCrossPageContinuation,
    continuesOntoNextPage,
    segments,
    utterances,
    transitionToNextMs: 0,
    transitionContext: 'paragraph',
  };

  plan.transitionContext = resolveTransitionContext({
    fromPlan: plan,
    pageChanged: continuesOntoNextPage,
  });
  plan.transitionToNextMs = computeParagraphTransitionDelayMs({
    fromPlan: plan,
    pageChanged: continuesOntoNextPage,
    speed,
    config: resolvedConfig,
  });

  getCacheSet(cacheKey, plan);

  return plan;
}
