import type { EndingPunctuationType } from './readingTypes';
import { detectEndingPunctuation } from './punctuationEngine';

export interface SegmentedFragment {
  text: string;
  start: number;
  end: number;
  endingPunctuation: EndingPunctuationType;
}

export interface SegmentTextOptions {
  language?: string;
  maxFragmentLength?: number;
  softTargetLength?: number;
  minFragmentLength?: number;
  enableIntelligentSegmentation?: boolean;
}

interface TextSpan {
  start: number;
  end: number;
}

const ABBREVIATIONS_FOR_JOIN =
  /(?:^|[\s(«"“])(?:M|Mme|Mlle|Dr|Pr|Prof|St|Ste|etc|fig|cf|ex|av|ap|vol|ch|chap|art|al|env|min|max|dir|éd|trad|n°|p|pp)\.$/i;

const INITIAL_JOIN_RE = /(?:^|[\s(«"“])[A-ZÀ-ÖØ-Þ]\.$/;

function computeProtectedRanges(text: string): TextSpan[] {
  const spans: TextSpan[] = [];
  const patterns = [
    // Decimal numbers (e.g. 12,5 or 3.14)
    /(?<!\d)\d+[.,]\d+(?!\d)/g,
    // Numeric dates (e.g. 15/03/2026, 15-03-2026)
    /\b\d{1,2}[/-]\d{1,2}[/-]\d{2,4}\b/g,
    // Times (e.g. 14 h 30, 14h30, 14:30)
    /\b\d{1,2}\s*[hH:]\s*\d{2}\b|\b\d{1,2}\s*[hH]\b/g,
    // Numbers tied to measurement units or currency symbols
    /\b\d+(?:[.,]\d+)?\s*(?:%|°\s*C|km\/h|kg|km|cm|mm|ml|cl|mg|m|g|€|\$|£)\b/g,
    // Recognized abbreviations with dot
    /(?<![A-Za-zÀ-ÖØ-öø-ÿ])(?:M|Mme|Mlle|Dr|Pr|etc|fig|cf|ex|p|vol|art|al)\.(?=\s|$)/gi,
    // Short quoted expressions (<= 60 chars)
    /«[^»]{1,60}»|"[^"]{1,60}"|“[^”]{1,60}”/g,
  ];

  for (const regex of patterns) {
    regex.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(text)) !== null) {
      spans.push({ start: match.index, end: match.index + match[0].length });
    }
  }

  return spans;
}

function isInsideProtectedSpan(pos: number, spans: TextSpan[]): boolean {
  for (const s of spans) {
    if (pos > s.start && pos < s.end) {
      return true;
    }
  }
  return false;
}

function splitSentencesFallback(text: string): Array<{ text: string; start: number; end: number }> {
  const results: Array<{ text: string; start: number; end: number }> = [];
  const boundaryRe = /([.!?…]+[\s»"”’)\]]*)\s+/g;
  let lastIdx = 0;
  let match: RegExpExecArray | null;

  while ((match = boundaryRe.exec(text)) !== null) {
    const candidateEnd = match.index + match[1].length;
    const nextStart = match.index + match[0].length;
    const before = text.slice(lastIdx, candidateEnd).trim();
    const after = text.slice(nextStart);

    // Do not split on abbreviations, initials, decimals, or ellipsis + lowercase continuation
    if (
      ABBREVIATIONS_FOR_JOIN.test(before) ||
      INITIAL_JOIN_RE.test(before) ||
      (/\.\.\.$|…$/.test(before) && /^[a-zà-öø-ÿ]/.test(after)) ||
      /\d\.$/.test(before)
    ) {
      continue;
    }

    if (before) {
      results.push({ text: before, start: lastIdx, end: candidateEnd });
      lastIdx = nextStart;
    }
  }

  const tail = text.slice(lastIdx).trim();
  if (tail) {
    results.push({ text: tail, start: lastIdx, end: text.length });
  }
  return results;
}

function segmentRawSentences(
  text: string,
  language: string
): Array<{ text: string; start: number; end: number }> {
  const protectedSpans = computeProtectedRanges(text);
  let raw: Array<{ text: string; start: number; end: number }> = [];

  const IntlWithSegmenter = Intl as typeof Intl & {
    Segmenter?: new (
      locales?: string | string[],
      options?: { granularity?: 'grapheme' | 'word' | 'sentence' }
    ) => {
      segment(input: string): Iterable<{ segment: string; index: number }>;
    };
  };

  if (typeof Intl !== 'undefined' && typeof IntlWithSegmenter.Segmenter === 'function') {
    try {
      const segmenter = new IntlWithSegmenter.Segmenter(language || 'fr-FR', {
        granularity: 'sentence',
      });
      for (const item of segmenter.segment(text)) {
        const trimmed = item.segment.trim();
        if (!trimmed) continue;
        const leadingWs = item.segment.search(/\S/);
        const start = item.index + Math.max(0, leadingWs);
        const end = start + trimmed.length;
        raw.push({ text: trimmed, start, end });
      }
    } catch {
      raw = splitSentencesFallback(text);
    }
  } else {
    raw = splitSentencesFallback(text);
  }

  if (raw.length <= 1) return raw;

  // Post-merge false sentence boundaries (abbreviations, protected spans, lowercase after ellipsis/incise)
  const merged: Array<{ text: string; start: number; end: number }> = [];
  for (const part of raw) {
    const prev = merged[merged.length - 1];
    if (!prev) {
      merged.push({ ...part });
      continue;
    }

    const boundaryInsideProtected = isInsideProtectedSpan(part.start, protectedSpans);
    const prevEndsAbbrev = ABBREVIATIONS_FOR_JOIN.test(prev.text) || INITIAL_JOIN_RE.test(prev.text);
    const prevEllipsisLower =
      /(?:\.\.\.|…)[»"”’)\]]*$/.test(prev.text) && /^[a-zà-öø-ÿ]/.test(part.text);
    const quoteOrQuestionIncise =
      /[?!.…][»"”]$/.test(prev.text) && /^[a-zà-öø-ÿ]/.test(part.text);
    const questionExclamationIncise =
      /[?!]$/.test(prev.text) && /^[a-zà-öø-ÿ]/.test(part.text);

    if (
      boundaryInsideProtected ||
      prevEndsAbbrev ||
      prevEllipsisLower ||
      quoteOrQuestionIncise ||
      questionExclamationIncise
    ) {
      prev.text = text.slice(prev.start, part.end).trim();
      prev.end = part.end;
    } else {
      merged.push({ ...part });
    }
  }

  return merged;
}

function findPreferredBreakIndex(
  sliceText: string,
  baseOffset: number,
  maxLen: number,
  minLen: number,
  protectedSpans: TextSpan[]
): number {
  const windowStr = sliceText.slice(0, maxLen);

  // Ordered preference:
  // 1. '.', 2. '?', 3. '!', 4. '…'/'...', 5. ';', 6. ':', 7. ',', 8. whitespace
  const orderedDelimiters: RegExp[] = [
    /\.(?=\s|$)/g,
    /\?(?=\s|$)/g,
    /!(?=\s|$)/g,
    /(?:…|\.\.\.)(?=\s|$)/g,
    /;(?=\s|$)/g,
    /:(?=\s|$)/g,
    /,(?=\s|$)/g,
    /\s+/g,
  ];

  for (let pass = 0; pass < orderedDelimiters.length; pass++) {
    const re = orderedDelimiters[pass];
    const isWhitespacePass = pass === orderedDelimiters.length - 1;
    let bestLocalIdx = -1;
    let match: RegExpExecArray | null;
    re.lastIndex = 0;

    while ((match = re.exec(windowStr)) !== null) {
      const candidateCut = isWhitespacePass
        ? match.index
        : match.index + match[0].length;

      // Avoid tiny leading slivers unless nothing larger exists
      if (candidateCut < Math.min(minLen, Math.floor(maxLen * 0.45))) {
        continue;
      }

      const absolutePos = baseOffset + candidateCut;
      if (isInsideProtectedSpan(absolutePos, protectedSpans)) {
        continue;
      }

      // Never split inside a decimal or abbreviation dot
      if (pass === 0) {
        const prefix = windowStr.slice(0, candidateCut);
        if (ABBREVIATIONS_FOR_JOIN.test(prefix) || /\d\.$/.test(prefix)) {
          continue;
        }
      }

      bestLocalIdx = candidateCut;
    }

    if (bestLocalIdx > 0) {
      return bestLocalIdx;
    }
  }

  // Fallback without minLen constraint (still respecting protected spans)
  for (let i = maxLen; i > 8; i--) {
    if (sliceText[i] === ' ' && !isInsideProtectedSpan(baseOffset + i, protectedSpans)) {
      return i;
    }
  }

  // 9. Absolute last resort: hard technical cut
  return maxLen;
}

function splitOverlongSegment(
  segmentText: string,
  baseOffset: number,
  maxLen: number,
  minLen: number,
  protectedSpans: TextSpan[]
): Array<{ text: string; start: number; end: number }> {
  const pieces: Array<{ text: string; start: number; end: number }> = [];
  let cursor = 0;

  while (segmentText.length - cursor > maxLen) {
    const remaining = segmentText.slice(cursor);
    const localCut = findPreferredBreakIndex(
      remaining,
      baseOffset + cursor,
      maxLen,
      minLen,
      protectedSpans
    );

    const rawPiece = remaining.slice(0, localCut);
    const trimmed = rawPiece.trim();
    if (trimmed) {
      const lead = rawPiece.search(/\S/);
      const pieceStart = baseOffset + cursor + Math.max(0, lead);
      const pieceEnd = pieceStart + trimmed.length;
      pieces.push({ text: trimmed, start: pieceStart, end: pieceEnd });
    }

    cursor += localCut;
    while (cursor < segmentText.length && /\s/.test(segmentText[cursor])) {
      cursor += 1;
    }
  }

  if (cursor < segmentText.length) {
    const rawTail = segmentText.slice(cursor);
    const trimmed = rawTail.trim();
    if (trimmed) {
      const lead = rawTail.search(/\S/);
      const tailStart = baseOffset + cursor + Math.max(0, lead);
      const tailEnd = tailStart + trimmed.length;
      pieces.push({ text: trimmed, start: tailStart, end: tailEnd });
    }
  }

  return pieces;
}

export function segmentTextNaturally(
  text: string,
  options: SegmentTextOptions = {}
): SegmentedFragment[] {
  const trimmedInput = text.trim();
  if (!trimmedInput) return [];

  const {
    language = 'fr-FR',
    maxFragmentLength = 220,
    softTargetLength = 180,
    minFragmentLength = 28,
    enableIntelligentSegmentation = true,
  } = options;

  if (!enableIntelligentSegmentation) {
    return [
      {
        text: trimmedInput,
        start: 0,
        end: trimmedInput.length,
        endingPunctuation: detectEndingPunctuation(trimmedInput),
      },
    ];
  }

  const sentences = segmentRawSentences(trimmedInput, language);
  if (sentences.length === 0) return [];

  // Merge overly short consecutive sentences to prevent choppy narration while keeping original punctuation
  const grouped: Array<{ text: string; start: number; end: number }> = [];
  for (const sentence of sentences) {
    const prev = grouped[grouped.length - 1];
    if (
      prev &&
      (prev.text.length < minFragmentLength || sentence.text.length < minFragmentLength) &&
      sentence.end - prev.start <= softTargetLength
    ) {
      prev.text = trimmedInput.slice(prev.start, sentence.end).trim();
      prev.end = sentence.end;
    } else {
      grouped.push({ ...sentence });
    }
  }

  const protectedSpans = computeProtectedRanges(trimmedInput);
  const fragments: SegmentedFragment[] = [];

  for (const item of grouped) {
    const pieces =
      item.text.length > maxFragmentLength
        ? splitOverlongSegment(
            item.text,
            item.start,
            maxFragmentLength,
            minFragmentLength,
            protectedSpans
          )
        : [item];

    for (const piece of pieces) {
      const cleanPiece = piece.text.trim();
      if (!cleanPiece) continue;
      fragments.push({
        text: cleanPiece,
        start: piece.start,
        end: piece.end,
        endingPunctuation: detectEndingPunctuation(cleanPiece),
      });
    }
  }

  return fragments;
}
