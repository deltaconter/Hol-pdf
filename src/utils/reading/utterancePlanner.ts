import { getUtteranceLimits } from './readingConfig';
import type {
  NaturalReadingConfig,
  ParagraphStructureType,
  SpeechSegment,
  SpeechUtteranceUnit,
} from './readingTypes';

export interface BuildUtterancesOptions {
  config: NaturalReadingConfig;
  structureType: ParagraphStructureType;
  maxLengthOverride?: number;
}

function countWords(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return trimmed.split(/\s+/).length;
}

function shouldBreakGroupingBeforeNext(
  currentEndSegment: SpeechSegment,
  nextSegment: SpeechSegment,
  currentTextLen: number,
  softMaxLength: number
): boolean {
  // Never merge across ellipsis when already substantial
  if (currentEndSegment.endingPunctuation === 'ellipsis' && currentTextLen >= softMaxLength * 0.65) {
    return true;
  }

  // Avoid absorbing an overly long next sentence if current already nears soft limit
  const combinedLen = currentTextLen + 1 + nextSegment.spokenText.length;
  if (combinedLen > softMaxLength && currentTextLen >= softMaxLength * 0.7) {
    return true;
  }

  return false;
}

/**
 * Groups compatible linguistic segments inside the SAME paragraph into coherent vocal
 * utterance units so remote/browser TTS engines do not pay per-sentence startup overhead.
 * Preserves 1:1 mapping back to source SpeechSegments and eliminates double-stacked pauses.
 */
export function buildSpeechUtterances(
  segments: SpeechSegment[],
  options: BuildUtterancesOptions
): SpeechUtteranceUnit[] {
  if (!segments || segments.length === 0) return [];

  const { config, structureType, maxLengthOverride } = options;
  const profileLimits = getUtteranceLimits(config.utteranceProfile, config);
  const hardMax = maxLengthOverride
    ? Math.min(profileLimits.hardMaxLength, maxLengthOverride)
    : profileLimits.hardMaxLength;
  const softMax = Math.min(profileLimits.softMaxLength, hardMax);

  const groupingActive =
    config.enabled &&
    config.utteranceGroupingEnabled &&
    structureType !== 'title' &&
    structureType !== 'subtitle';

  if (!groupingActive) {
    return segments.map((seg, idx) => ({
      id: `${seg.id}:u${idx}`,
      utteranceIndex: idx,
      spokenText: seg.spokenText,
      sourceSegments: [seg],
      sourceSegmentIndices: [idx],
      page: seg.page,
      paragraphIndex: seg.paragraphIndex,
      sourceStart: seg.sourceStart,
      sourceEnd: seg.sourceEnd,
      endingPunctuation: seg.endingPunctuation,
      recommendedExtraPauseMs: seg.recommendedExtraPauseMs,
      characters: seg.spokenText.length,
      words: countWords(seg.spokenText),
    }));
  }

  const units: SpeechUtteranceUnit[] = [];
  let batchSegments: SpeechSegment[] = [];
  let batchIndices: number[] = [];
  let batchText = '';

  const flushBatch = () => {
    if (batchSegments.length === 0) return;
    const first = batchSegments[0];
    const last = batchSegments[batchSegments.length - 1];
    const unitIdx = units.length;

    units.push({
      id: `${first.page}:${first.paragraphIndex}:u${unitIdx}`,
      utteranceIndex: unitIdx,
      spokenText: batchText,
      sourceSegments: [...batchSegments],
      sourceSegmentIndices: [...batchIndices],
      page: first.page,
      paragraphIndex: first.paragraphIndex,
      sourceStart: first.sourceStart,
      sourceEnd: last.sourceEnd,
      endingPunctuation: last.endingPunctuation,
      // Only keep extra boundary pause of the LAST segment in the unit; internal ones are spoken natively!
      recommendedExtraPauseMs: last.recommendedExtraPauseMs,
      characters: batchText.length,
      words: countWords(batchText),
    });

    batchSegments = [];
    batchIndices = [];
    batchText = '';
  };

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (batchSegments.length === 0) {
      batchSegments.push(seg);
      batchIndices.push(i);
      batchText = seg.spokenText;
      continue;
    }

    const candidateText = `${batchText} ${seg.spokenText}`;
    const lastInBatch = batchSegments[batchSegments.length - 1];

    if (
      candidateText.length <= hardMax &&
      !shouldBreakGroupingBeforeNext(lastInBatch, seg, batchText.length, softMax)
    ) {
      batchSegments.push(seg);
      batchIndices.push(i);
      batchText = candidateText;
    } else {
      flushBatch();
      batchSegments.push(seg);
      batchIndices.push(i);
      batchText = seg.spokenText;
    }
  }

  flushBatch();
  return units;
}
