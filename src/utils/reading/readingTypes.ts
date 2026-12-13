export type TTSEngineProfile = 'browser' | 'local' | 'studio';

export type ParagraphStructureType =
  | 'title'
  | 'subtitle'
  | 'paragraph'
  | 'dialogue'
  | 'listItem'
  | 'quotation'
  | 'continuation'
  | 'unknown';

export type EndingPunctuationType =
  | 'period'
  | 'question'
  | 'exclamation'
  | 'ellipsis'
  | 'semicolon'
  | 'colon'
  | 'comma'
  | 'none';

export type TransitionContextKind =
  | 'continuation'
  | 'paragraph'
  | 'dialogue'
  | 'listItem'
  | 'title'
  | 'subtitle'
  | 'chapter'
  | 'pageChange';

export interface SourceSpan {
  page: number;
  paragraphIndex: number;
  start: number;
  end: number;
}

export interface SpeechSegment {
  id: string;
  originalText: string;
  spokenText: string;
  page: number;
  paragraphIndex: number;
  sourceStart: number;
  sourceEnd: number;
  segmentType: ParagraphStructureType;
  endingPunctuation: EndingPunctuationType;
  recommendedExtraPauseMs: number;
  sourceSpans: SourceSpan[];
  isCrossPageContinuation?: boolean;
}

export type MarginSkipReason =
  | 'isolated-page-number'
  | 'repeated-header'
  | 'repeated-footer'
  | 'empty';

export interface ParagraphReadingPlan {
  id: string;
  documentId: string;
  page: number;
  paragraphIndex: number;
  originalText: string;
  spokenText: string;
  structureType: ParagraphStructureType;
  endingPunctuation: EndingPunctuationType;
  skipForSpeech: boolean;
  skipReason?: MarginSkipReason;
  isCrossPageContinuation: boolean;
  continuesOntoNextPage: boolean;
  segments: SpeechSegment[];
  transitionToNextMs: number;
  transitionContext: TransitionContextKind;
}

export interface EngineFragmentLimits {
  maxFragmentLength: number;
  softTargetLength: number;
  minFragmentLength: number;
}

export interface PauseTargetsConfig {
  comma: number;
  colon: number;
  semicolon: number;
  period: number;
  question: number;
  exclamation: number;
  ellipsis: number;
  paragraph: number;
  dialogue: number;
  listItem: number;
  subtitle: number;
  chapter: number;
  pageChange: number;
  continuation: number;
}

export interface NaturalReadingConfig {
  enabled: boolean;
  enableNormalization: boolean;
  enableFrenchPronunciation: boolean;
  enableIntelligentSegmentation: boolean;
  enableNaturalBreathing: boolean;
  enableStructureDetection: boolean;
  enableCrossPageContinuity: boolean;
  enableHeaderFooterFiltering: boolean;
  useLegacyTransitionDelay: boolean;
  legacyTransitionDelayMs: number;
  nativeBrowserPauseCreditMs: number;
  engineLimits: Record<TTSEngineProfile, EngineFragmentLimits>;
  pauseTargetsMs: PauseTargetsConfig;
}
