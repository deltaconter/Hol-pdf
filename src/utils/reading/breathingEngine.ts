import type {
  EndingPunctuationType,
  NaturalReadingConfig,
  ParagraphReadingPlan,
  ParagraphStructureType,
  TransitionContextKind,
} from './readingTypes';
import { getNaturalReadingConfig } from './readingConfig';

export interface SegmentPauseInput {
  endingPunctuation: EndingPunctuationType;
  isParagraphEnd: boolean;
  structureType: ParagraphStructureType;
  speed: number;
  config?: NaturalReadingConfig;
}

export interface TransitionDelayInput {
  fromPlan?: ParagraphReadingPlan | null;
  toPlan?: ParagraphReadingPlan | null;
  pageChanged: boolean;
  speed: number;
  config?: NaturalReadingConfig;
}

export function getSpeedPauseFactor(speed: number): number {
  const safeSpeed = Number.isFinite(speed) && speed > 0 ? speed : 1.0;
  // Smooth perceptual scaling: faster speed reduces extra silence moderately, never to zero
  return Math.max(0.65, Math.min(1.25, 1 / Math.sqrt(safeSpeed)));
}

function getBaseTargetMsForEnding(
  ending: EndingPunctuationType,
  config: NaturalReadingConfig
): number {
  const p = config.pauseTargetsMs;
  switch (ending) {
    case 'comma':
      return p.comma;
    case 'colon':
      return p.colon;
    case 'semicolon':
      return p.semicolon;
    case 'question':
      return p.question;
    case 'exclamation':
      return p.exclamation;
    case 'ellipsis':
      return p.ellipsis;
    case 'period':
      return p.period;
    default:
      return p.period;
  }
}

/**
 * Computes additional silence after an intra-paragraph segment boundary.
 * Avoids stacking JS delays on regular sentence/comma boundaries so native voice prosody leads.
 */
export function computeSegmentExtraPauseMs(input: SegmentPauseInput): number {
  const config = input.config || getNaturalReadingConfig();
  if (
    !config.enabled ||
    !config.enableNaturalBreathing ||
    !config.enableIntraParagraphExtraPauses ||
    config.extraPauseScale <= 0
  ) {
    return 0;
  }

  // Paragraph-end pause is handled exclusively by the controller's pendingAdvance transition timer
  if (input.isParagraphEnd) {
    return 0;
  }

  // Regular periods, commas, colons, semicolons inside the same paragraph rely on native TTS prosody
  // to avoid introducing unnecessary silence + remote synthesis stalls between sentences.
  if (
    input.endingPunctuation === 'comma' ||
    input.endingPunctuation === 'colon' ||
    input.endingPunctuation === 'semicolon' ||
    input.endingPunctuation === 'period' ||
    input.endingPunctuation === 'none'
  ) {
    return 0;
  }

  // Only stronger expressive boundaries (question, exclamation, ellipsis) when split across utterances
  const targetTotal = getBaseTargetMsForEnding(input.endingPunctuation, config);
  const netExtra = Math.max(0, Math.min(180, targetTotal - config.nativeBrowserPauseCreditMs - 80));
  if (netExtra === 0) return 0;

  return Math.round(netExtra * getSpeedPauseFactor(input.speed) * config.extraPauseScale);
}

export function resolveTransitionContext(input: {
  fromPlan?: ParagraphReadingPlan | null;
  toPlan?: ParagraphReadingPlan | null;
  pageChanged: boolean;
}): TransitionContextKind {
  const { fromPlan, toPlan, pageChanged } = input;

  if (
    fromPlan?.continuesOntoNextPage ||
    toPlan?.isCrossPageContinuation ||
    toPlan?.structureType === 'continuation'
  ) {
    return 'continuation';
  }

  if (toPlan?.structureType === 'title') {
    return 'chapter';
  }

  if (toPlan?.structureType === 'subtitle') {
    return 'subtitle';
  }

  if (pageChanged) {
    return 'pageChange';
  }

  if (fromPlan?.structureType === 'title') {
    return 'title';
  }

  if (fromPlan?.structureType === 'subtitle') {
    return 'subtitle';
  }

  if (toPlan?.structureType === 'dialogue' || fromPlan?.structureType === 'dialogue') {
    return 'dialogue';
  }

  if (toPlan?.structureType === 'listItem' || fromPlan?.structureType === 'listItem') {
    return 'listItem';
  }

  return 'paragraph';
}

/**
 * Computes one unified contextual breathing delay per paragraph/page boundary,
 * preventing sentence + fragment + paragraph pause stacking.
 */
export function computeParagraphTransitionDelayMs(input: TransitionDelayInput): number {
  const config = input.config || getNaturalReadingConfig();

  if (!config.enabled || !config.enableNaturalBreathing || config.useLegacyTransitionDelay) {
    return config.legacyTransitionDelayMs;
  }

  if (config.extraPauseScale <= 0) {
    return 0;
  }

  const context = resolveTransitionContext({
    fromPlan: input.fromPlan,
    toPlan: input.toPlan,
    pageChanged: input.pageChanged,
  });

  const targets = config.pauseTargetsMs;
  const nativeCredit = config.nativeBrowserPauseCreditMs;
  const factor = getSpeedPauseFactor(input.speed) * config.extraPauseScale;

  let desiredTotalMs: number;
  switch (context) {
    case 'continuation':
      // Smooth cross-page or cross-paragraph sentence continuation: brief, no artificial pause
      return Math.round(Math.max(60, Math.min(140, targets.continuation * factor)));
    case 'chapter':
      desiredTotalMs = targets.chapter;
      break;
    case 'title':
    case 'subtitle':
      desiredTotalMs = targets.subtitle;
      break;
    case 'pageChange':
      desiredTotalMs = targets.pageChange;
      break;
    case 'dialogue':
      desiredTotalMs = targets.dialogue;
      break;
    case 'listItem':
      desiredTotalMs = targets.listItem;
      break;
    case 'paragraph':
    default:
      desiredTotalMs = targets.paragraph;
      break;
  }

  if (input.fromPlan?.endingPunctuation === 'ellipsis') {
    desiredTotalMs = Math.max(desiredTotalMs, targets.ellipsis + 80);
  } else if (
    input.fromPlan?.endingPunctuation === 'question' ||
    input.fromPlan?.endingPunctuation === 'exclamation'
  ) {
    desiredTotalMs = Math.max(desiredTotalMs, targets.question + 120);
  }

  const extraAfterNative = Math.max(120, desiredTotalMs - nativeCredit);
  return Math.round(extraAfterNative * factor);
}
