import { normalizeForReading } from '../../reading/textNormalizer';
import { segmentTextNaturally } from '../../reading/sentenceSegmenter';

export const KOKORO_MAX_TOKEN_IDS = 510;
export const KOKORO_MAX_STYLE_INDEX = 509;

export interface NeuralPreparedFragment {
  index: number;
  text: string;
  phonemes: string;
  tokenIds: number[];
}

export type PhonemizeFn = (text: string) => string;
export type TokensFromPhonemesFn = (phonemes: string) => number[];

export function prepareFrenchNeuralText(rawText: string): string {
  return normalizeForReading(rawText, {
    language: 'fr-FR',
    enableNormalization: true,
    enableFrenchPronunciation: true,
  });
}

function splitTextAtBalancedBoundary(text: string): [string, string] | null {
  const trimmed = text.trim();
  if (trimmed.length < 2) return null;

  const mid = Math.floor(trimmed.length / 2);

  // 1. Prefer natural clause/sentence punctuation near midpoint
  const punctRegex = /[,;:—–\-)\]]|[.!?…]/g;
  let bestPunctSplit = -1;
  let bestPunctDistance = Number.POSITIVE_INFINITY;
  let match: RegExpExecArray | null;

  while ((match = punctRegex.exec(trimmed)) !== null) {
    const splitPos = match.index + match[0].length;
    if (splitPos <= 0 || splitPos >= trimmed.length) continue;
    const leftCandidate = trimmed.slice(0, splitPos).trim();
    const rightCandidate = trimmed.slice(splitPos).trim();
    if (!leftCandidate || !rightCandidate) continue;
    const dist = Math.abs(splitPos - mid);
    if (dist < bestPunctDistance) {
      bestPunctDistance = dist;
      bestPunctSplit = splitPos;
    }
  }

  if (bestPunctSplit > 0) {
    const left = trimmed.slice(0, bestPunctSplit).trim();
    const right = trimmed.slice(bestPunctSplit).trim();
    if (left && right && left.length < trimmed.length && right.length < trimmed.length) {
      return [left, right];
    }
  }

  // 2. Fallback to whitespace boundary closest to midpoint (never breaks a word)
  let bestSpace = -1;
  let bestSpaceDist = Number.POSITIVE_INFINITY;
  for (let i = 1; i < trimmed.length - 1; i += 1) {
    if (/\s/.test(trimmed[i])) {
      const dist = Math.abs(i - mid);
      if (dist < bestSpaceDist) {
        bestSpaceDist = dist;
        bestSpace = i;
      }
    }
  }

  if (bestSpace > 0) {
    const left = trimmed.slice(0, bestSpace).trim();
    const right = trimmed.slice(bestSpace + 1).trim();
    if (left && right && left.length < trimmed.length && right.length < trimmed.length) {
      return [left, right];
    }
  }

  // 3. Last resort for an unbroken mega-token with no spaces/punctuation
  const hardLeft = trimmed.slice(0, mid).trim();
  const hardRight = trimmed.slice(mid).trim();
  if (hardLeft && hardRight) {
    return [hardLeft, hardRight];
  }

  return null;
}

export function splitFrenchNeuralChunks(
  rawText: string,
  options?: { maxFragmentLength?: number; softTargetLength?: number }
): string[] {
  const prepared = prepareFrenchNeuralText(rawText);
  if (!prepared) return [];

  const maxFragmentLength = options?.maxFragmentLength ?? 190;
  const softTargetLength =
    options?.softTargetLength ?? Math.min(150, Math.max(80, Math.round(maxFragmentLength * 0.8)));

  const segments = segmentTextNaturally(prepared, {
    language: 'fr-FR',
    maxFragmentLength,
    softTargetLength,
    minFragmentLength: 24,
    enableIntelligentSegmentation: true,
  });

  if (segments.length === 0) {
    return [prepared];
  }

  const rawChunks = segments.map((s) => s.text.trim()).filter((s) => s.length > 0);
  if (rawChunks.length <= 1) {
    return rawChunks.length > 0 ? rawChunks : [prepared];
  }

  // Merge orphan punctuation-only segments into the preceding chunk so nothing is dropped or empty
  const merged: string[] = [];
  for (const chunk of rawChunks) {
    const hasSpokenChars = /[\p{L}\p{N}]/u.test(chunk);
    if (!hasSpokenChars && merged.length > 0) {
      merged[merged.length - 1] = `${merged[merged.length - 1]} ${chunk}`.trim();
    } else {
      merged.push(chunk);
    }
  }

  return merged.filter((c) => c.length > 0);
}

/**
 * Splits a text completely into ordered fragments guaranteed to stay within Kokoro's
 * 510 token-ID limit (including BOS=0 and EOS=0), recursively sub-splitting any
 * dense fragment WITHOUT silently dropping characters or truncating tokens.
 */
export function prepareTokenBoundedNeuralFragments(
  rawText: string,
  phonemizeFn: PhonemizeFn,
  toIdsFn: TokensFromPhonemesFn,
  maxTokenIds: number = KOKORO_MAX_TOKEN_IDS,
  chunkOptions?: { maxFragmentLength?: number; softTargetLength?: number }
): {
  preparedText: string;
  fragments: NeuralPreparedFragment[];
  totalTokens: number;
  totalPhonemesLength: number;
} {
  const preparedText = prepareFrenchNeuralText(rawText);
  if (!preparedText) {
    throw new Error('EMPTY_TEXT');
  }

  const initialChunks = splitFrenchNeuralChunks(rawText, chunkOptions);
  if (initialChunks.length === 0) {
    throw new Error('EMPTY_CHUNKS');
  }

  const queue: string[] = [...initialChunks];
  const fragments: NeuralPreparedFragment[] = [];
  let totalTokens = 0;
  let totalPhonemesLength = 0;

  while (queue.length > 0) {
    const current = queue.shift()!.trim();
    if (!current) continue;

    const phonemes = phonemizeFn(current);
    const tokenIds = toIdsFn(phonemes);

    if (!Array.isArray(tokenIds) || tokenIds.length <= 2) {
      // If text has real spoken letters/digits, empty phonemization is an explicit failure
      if (/[\p{L}\p{N}]/u.test(current)) {
        throw new Error(`PHONEMIZATION_EMPTY:${current.slice(0, 48)}`);
      }
      continue;
    }

    if (tokenIds.length <= maxTokenIds) {
      const idx = fragments.length;
      fragments.push({
        index: idx,
        text: current,
        phonemes,
        tokenIds,
      });
      totalTokens += tokenIds.length;
      totalPhonemesLength += phonemes.length;
      continue;
    }

    const split = splitTextAtBalancedBoundary(current);
    if (!split) {
      throw new Error(`TOKEN_LIMIT_UNSPLITTABLE:${tokenIds.length}`);
    }
    // Prepend right then left so left is processed next in exact reading order
    queue.unshift(split[1]);
    queue.unshift(split[0]);
  }

  if (fragments.length === 0) {
    throw new Error('PHONEMIZATION_EMPTY_ALL');
  }

  return {
    preparedText,
    fragments,
    totalTokens,
    totalPhonemesLength,
  };
}
