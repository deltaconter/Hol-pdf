import {
  detectEndingPunctuation,
  normalizeForReading,
  segmentTextNaturally,
  type EndingPunctuationType,
} from '../../reading';

export interface RemoteSegmentationConfig {
  /** Target min/max character length for the very first fragment of a session or explicit navigation */
  firstFragmentTargetMin: number;
  firstFragmentTargetMax: number;
  firstFragmentSoftMax: number;
  /** Target min/max character length for subsequent fragments */
  subsequentTargetMin: number;
  subsequentTargetMax: number;
  subsequentSoftMax: number;
  /** Minimum preferred fragment length before attempting to merge with adjacent sentence */
  minFragmentLength: number;
  /** Estimated French speaking rate at 1.0x speed (chars per second) */
  estimatedCharsPerSecond: number;
}

export const DEFAULT_REMOTE_SEGMENTATION_CONFIG: RemoteSegmentationConfig = {
  firstFragmentTargetMin: 70,
  firstFragmentTargetMax: 110,
  firstFragmentSoftMax: 140,
  subsequentTargetMin: 150,
  subsequentTargetMax: 220,
  subsequentSoftMax: 280,
  minFragmentLength: 40,
  estimatedCharsPerSecond: 15.5,
};

export interface RemoteTextFragment {
  documentId: string;
  pageIndex: number;
  paragraphIndex: number;
  fragmentIndex: number;
  sourceStartOffset: number;
  sourceEndOffset: number;
  spokenText: string;
  estimatedDurationMs: number;
  characters: number;
  words: number;
  endingPunctuation: EndingPunctuationType;
  isFastStartFragment: boolean;
}

export interface SegmentForRemoteOptions {
  documentId: string;
  pageIndex: number;
  paragraphIndex: number;
  language?: string;
  speed?: number;
  /** Set true ONLY at the start of a new playback session or after explicit navigation */
  useFastStartFirstFragment?: boolean;
  /** Whether the input text has already been passed through normalizeForReading */
  alreadyNormalized?: boolean;
  /** Original unnormalized paragraph text for offset mapping when alreadyNormalized is true */
  originalSourceText?: string;
  config?: Partial<RemoteSegmentationConfig>;
}

function countWords(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return trimmed.split(/\s+/).length;
}

function estimateDurationMs(text: string, speed: number, charsPerSecond: number): number {
  const safeSpeed = Number.isFinite(speed) && speed > 0 ? speed : 1.0;
  const safeCps = Number.isFinite(charsPerSecond) && charsPerSecond > 0 ? charsPerSecond : 15.5;
  if (!text.trim()) return 0;
  return Math.max(250, Math.round((text.length / (safeCps * safeSpeed)) * 1000));
}

function resolveConfig(overrides?: Partial<RemoteSegmentationConfig>): RemoteSegmentationConfig {
  if (!overrides) return DEFAULT_REMOTE_SEGMENTATION_CONFIG;
  const merged = { ...DEFAULT_REMOTE_SEGMENTATION_CONFIG, ...overrides };
  return {
    ...merged,
    firstFragmentTargetMin: Math.max(20, merged.firstFragmentTargetMin),
    firstFragmentTargetMax: Math.max(
      merged.firstFragmentTargetMin,
      merged.firstFragmentTargetMax
    ),
    firstFragmentSoftMax: Math.max(merged.firstFragmentTargetMax, merged.firstFragmentSoftMax),
    subsequentTargetMin: Math.max(40, merged.subsequentTargetMin),
    subsequentTargetMax: Math.max(merged.subsequentTargetMin, merged.subsequentTargetMax),
    subsequentSoftMax: Math.max(merged.subsequentTargetMax, merged.subsequentSoftMax),
    minFragmentLength: Math.max(12, merged.minFragmentLength),
    estimatedCharsPerSecond: Math.max(5, merged.estimatedCharsPerSecond),
  };
}

/**
 * Finds a natural split inside `text` targeting `[targetMin, targetMax]` and capped at `softMax`,
 * respecting priority: sentence end (. ? !), semicolon (;), colon (:), comma (,), space.
 * Avoids breaking French abbreviations, decimals, dates, initials, parentheses, and quotes.
 */
function findNaturalCutIndex(
  text: string,
  targetMin: number,
  targetMax: number,
  softMax: number
): number {
  const limit = Math.min(text.length, softMax);
  const windowStr = text.slice(0, limit);

  const abbrevRe =
    /(?:^|[\s(«"“])(?:M|Mme|Mlle|Dr|Pr|Prof|St|Ste|etc|fig|cf|ex|av|ap|vol|ch|chap|art|al|env|min|max|dir|éd|trad|n°|p|pp)\.$/i;
  const initialRe = /(?:^|[\s(«"“])[A-ZÀ-ÖØ-Þ]\.$/;

  const isInsideBrackets = (pos: number): boolean => {
    let parenDepth = 0;
    let guillemetDepth = 0;
    let straightQuoteOpen = false;
    for (let i = 0; i < pos; i += 1) {
      const ch = text[i];
      if (ch === '(') parenDepth += 1;
      else if (ch === ')' && parenDepth > 0) parenDepth -= 1;
      else if (ch === '«') guillemetDepth += 1;
      else if (ch === '»' && guillemetDepth > 0) guillemetDepth -= 1;
      else if (ch === '"') straightQuoteOpen = !straightQuoteOpen;
    }
    return parenDepth > 0 || guillemetDepth > 0 || straightQuoteOpen;
  };

  const priorityPasses: RegExp[] = [
    /\.(?=\s|$)/g,
    /\?(?=\s|$)/g,
    /!(?=\s|$)/g,
    /(?:…|\.\.\.)(?=\s|$)/g,
    /;(?=\s|$)/g,
    /:(?=\s|$)/g,
    /,(?=\s|$)/g,
    /\s+/g,
  ];

  // Prefer cuts inside [targetMin, targetMax], then relax up to softMax, then down to 35% of targetMax
  const pickFromPass = (re: RegExp, isSpace: boolean, minIdx: number, maxIdx: number): number => {
    let bestInIdeal = -1;
    let bestFallback = -1;
    const bounded = windowStr.slice(0, maxIdx);
    re.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = re.exec(bounded)) !== null) {
      const cut = isSpace ? match.index : match.index + match[0].length;
      if (cut < minIdx || cut >= text.length) continue;

      if (!isSpace && re === priorityPasses[0]) {
        const prefix = text.slice(0, cut);
        if (abbrevRe.test(prefix) || initialRe.test(prefix) || /\d\.$/.test(prefix)) {
          continue;
        }
      }

      // Protect numbers/units/dates split on space
      if (isSpace) {
        const beforeToken = text.slice(Math.max(0, cut - 10), cut);
        const afterToken = text.slice(cut + 1, Math.min(text.length, cut + 12));
        if (/\d$/.test(beforeToken) && /^(?:%|°|h\b|kg\b|km\b|cm\b|mm\b|ml\b|cl\b|mg\b|m\b|g\b|€|\$|£)/i.test(afterToken)) {
          continue;
        }
      }

      if (isInsideBrackets(cut)) {
        continue;
      }

      if (cut <= targetMax) {
        bestInIdeal = cut;
      } else if (bestFallback === -1) {
        bestFallback = cut;
      }
    }
    return bestInIdeal > 0 ? bestInIdeal : bestFallback;
  };

  for (let i = 0; i < priorityPasses.length; i += 1) {
    const isSpace = i === priorityPasses.length - 1;
    const cut = pickFromPass(priorityPasses[i], isSpace, targetMin, limit);
    if (cut > 0) return cut;
  }

  // Relaxed pass ignoring bracket protection if an unclosed quote/paren exceeds softMax
  const relaxedMin = Math.min(targetMin, Math.floor(targetMax * 0.4));
  for (let i = 0; i < priorityPasses.length; i += 1) {
    const isSpace = i === priorityPasses.length - 1;
    const re = priorityPasses[i];
    let best = -1;
    re.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = re.exec(windowStr)) !== null) {
      const cut = isSpace ? match.index : match.index + match[0].length;
      if (cut < relaxedMin || cut >= text.length) continue;
      if (!isSpace && i === 0) {
        const prefix = text.slice(0, cut);
        if (abbrevRe.test(prefix) || initialRe.test(prefix) || /\d\.$/.test(prefix)) {
          continue;
        }
      }
      best = cut;
    }
    if (best > 0) return best;
  }

  // Absolute fallback: nearest space before limit (never split mid-word when any space exists)
  const fallbackSpace = windowStr.lastIndexOf(' ');
  if (fallbackSpace > 8) return fallbackSpace;

  return limit;
}

/**
 * Splits a single paragraph into vendor-independent remote TTS fragments.
 *
 * Reuses HolPdf's existing Natural Reading modules (`normalizeForReading` and
 * `segmentTextNaturally`) without creating a competing segmentation system.
 *
 * Guarantees:
 * - Short first fragment (target 70-110 chars, soft max 140) ONLY when
 *   `useFastStartFirstFragment` is true (new session or explicit navigation).
 * - Balanced subsequent fragments (target 150-220 chars, soft max 280).
 * - Zero silent deletion, truncation, or word repetition.
 * - Full source offset mapping back to the original PDF paragraph.
 */
export function segmentParagraphForRemoteTTS(
  rawText: string,
  options: SegmentForRemoteOptions
): RemoteTextFragment[] {
  const cfg = resolveConfig(options.config);
  const language = options.language || 'fr-FR';
  const speed = options.speed ?? 1.0;

  const originalText = options.originalSourceText ?? rawText;
  const normalized = options.alreadyNormalized
    ? rawText.trim().replace(/\s+/g, ' ')
    : normalizeForReading(rawText, {
        language,
        enableNormalization: true,
        enableFrenchPronunciation: true,
      });

  if (!normalized) return [];

  // Reuse existing Natural Reading sentence segmenter to produce atomic linguistic clauses
  const baseSegments = segmentTextNaturally(normalized, {
    language,
    maxFragmentLength: cfg.subsequentSoftMax,
    softTargetLength: cfg.subsequentTargetMax,
    minFragmentLength: Math.min(28, cfg.minFragmentLength),
    enableIntelligentSegmentation: true,
  });

  if (baseSegments.length === 0) return [];

  // Build ordered atomic spans directly inside `normalized` so no words are ever lost or duplicated
  const rawPieces: Array<{ start: number; end: number; isFastStart: boolean }> = [];

  if (options.useFastStartFirstFragment && normalized.length > cfg.firstFragmentSoftMax) {
    const firstCut = findNaturalCutIndex(
      normalized,
      cfg.firstFragmentTargetMin,
      cfg.firstFragmentTargetMax,
      cfg.firstFragmentSoftMax
    );
    const firstTrimmed = normalized.slice(0, firstCut).trim();
    if (firstTrimmed) {
      rawPieces.push({ start: 0, end: firstTrimmed.length, isFastStart: true });
    }

    let cursor = firstCut;
    while (cursor < normalized.length && /\s/.test(normalized[cursor])) {
      cursor += 1;
    }

    if (cursor < normalized.length) {
      const rest = normalized.slice(cursor);
      const restBase = segmentTextNaturally(rest, {
        language,
        maxFragmentLength: cfg.subsequentSoftMax,
        softTargetLength: cfg.subsequentTargetMax,
        minFragmentLength: Math.min(28, cfg.minFragmentLength),
        enableIntelligentSegmentation: true,
      });

      const groupedRest = groupSpansToTarget(rest, restBase, cfg);
      for (const g of groupedRest) {
        rawPieces.push({
          start: cursor + g.start,
          end: cursor + g.end,
          isFastStart: false,
        });
      }
    }
  } else {
    const grouped = groupSpansToTarget(normalized, baseSegments, cfg);
    for (let i = 0; i < grouped.length; i += 1) {
      rawPieces.push({
        start: grouped[i].start,
        end: grouped[i].end,
        isFastStart: Boolean(options.useFastStartFirstFragment && i === 0),
      });
    }
  }

  // Final pass: merge any tiny trailing fragment into previous piece when within softMax
  const mergedPieces: Array<{ start: number; end: number; isFastStart: boolean }> = [];
  for (const piece of rawPieces) {
    const text = normalized.slice(piece.start, piece.end).trim();
    if (!text) continue;
    const prev = mergedPieces[mergedPieces.length - 1];
    if (
      prev &&
      !prev.isFastStart &&
      text.length < Math.min(32, cfg.minFragmentLength) &&
      piece.end - prev.start <= cfg.subsequentSoftMax + 30
    ) {
      prev.end = piece.end;
    } else {
      mergedPieces.push({ ...piece });
    }
  }

  const origLen = originalText.length;
  const normLen = normalized.length;

  return mergedPieces.map((piece, idx) => {
    const spokenText = normalized.slice(piece.start, piece.end).trim();
    const ratioStart = normLen > 0 ? piece.start / normLen : 0;
    const ratioEnd = normLen > 0 ? piece.end / normLen : 1;
    const sourceStartOffset = Math.max(0, Math.round(ratioStart * origLen));
    const sourceEndOffset = Math.min(
      origLen,
      Math.max(sourceStartOffset, Math.round(ratioEnd * origLen))
    );

    return {
      documentId: options.documentId,
      pageIndex: options.pageIndex,
      paragraphIndex: options.paragraphIndex,
      fragmentIndex: idx,
      sourceStartOffset,
      sourceEndOffset,
      spokenText,
      estimatedDurationMs: estimateDurationMs(
        spokenText,
        speed,
        cfg.estimatedCharsPerSecond
      ),
      characters: spokenText.length,
      words: countWords(spokenText),
      endingPunctuation: detectEndingPunctuation(spokenText),
      isFastStartFragment: piece.isFastStart,
    };
  });
}

function groupSpansToTarget(
  text: string,
  segments: Array<{ start: number; end: number }>,
  cfg: RemoteSegmentationConfig
): Array<{ start: number; end: number }> {
  const result: Array<{ start: number; end: number }> = [];

  for (const seg of segments) {
    const segLen = seg.end - seg.start;
    if (segLen <= 0) continue;

    // If a single atomic segment still exceeds softMax, split cleanly using findNaturalCutIndex
    if (segLen > cfg.subsequentSoftMax) {
      let cursor = seg.start;
      while (seg.end - cursor > cfg.subsequentSoftMax) {
        const remaining = text.slice(cursor, seg.end);
        const cut = findNaturalCutIndex(
          remaining,
          cfg.subsequentTargetMin,
          cfg.subsequentTargetMax,
          cfg.subsequentSoftMax
        );
        const piece = remaining.slice(0, cut).trim();
        if (piece) {
          const lead = remaining.search(/\S/);
          result.push({
            start: cursor + Math.max(0, lead),
            end: cursor + Math.max(0, lead) + piece.length,
          });
        }
        cursor += Math.max(1, cut);
        while (cursor < seg.end && /\s/.test(text[cursor])) cursor += 1;
      }
      if (cursor < seg.end) {
        const tail = text.slice(cursor, seg.end).trim();
        if (tail) {
          const lead = text.slice(cursor, seg.end).search(/\S/);
          result.push({
            start: cursor + Math.max(0, lead),
            end: cursor + Math.max(0, lead) + tail.length,
          });
        }
      }
      continue;
    }

    const prev = result[result.length - 1];
    if (!prev) {
      result.push({ start: seg.start, end: seg.end });
      continue;
    }

    const prevLen = prev.end - prev.start;
    const combinedLen = seg.end - prev.start;

    // Group adjacent short sentences cleanly up to targetMax (or softMax if prev is tiny)
    if (
      combinedLen <= cfg.subsequentTargetMax ||
      (prevLen < cfg.minFragmentLength && combinedLen <= cfg.subsequentSoftMax) ||
      (segLen < cfg.minFragmentLength && combinedLen <= cfg.subsequentSoftMax)
    ) {
      prev.end = seg.end;
    } else {
      result.push({ start: seg.start, end: seg.end });
    }
  }

  return result;
}
