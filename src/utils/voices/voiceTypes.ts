import type { LatencyThresholdsConfig } from '../reading/readingTypes';

export type VoiceEngineKind = 'browser' | 'local' | 'studio';

export type VoiceOriginLabel =
  | 'Voix locale'
  | 'Voix en ligne'
  | 'Origine inconnue'
  | 'Hors connexion vérifié';

export type VoicePerformanceCategory =
  | 'Rapide'
  | 'Correct'
  | 'Lent'
  | 'Latence élevée'
  | 'À évaluer';

export type VoiceSatisfactionLabel =
  | 'Très agréable'
  | 'Agréable'
  | 'Moyenne'
  | 'Peu agréable';

export interface VoiceDeclaredHints {
  isNaturalDeclared: boolean;
  isNeuralDeclared: boolean;
  isPremiumDeclared: boolean;
  isEnhancedDeclared: boolean;
  isOnlineDeclared: boolean;
  provider: 'Microsoft' | 'Google' | 'Apple' | 'System' | 'Other';
  rawHints: string[];
}

export interface VoiceClassification {
  hints: VoiceDeclaredHints;
  originLabel: VoiceOriginLabel;
  locality: 'local' | 'remote' | 'unknown';
  offlineVerified: boolean;
  declaredTone: 'Naturelle' | 'Bonne' | 'Standard';
}

export interface NormalizedVoice {
  id: string;
  voiceURI: string;
  rawName: string;
  displayName: string;
  lang: string;
  baseLang: string;
  region: string | null;
  languageLabel: string;
  regionLabel: string | null;
  engine: VoiceEngineKind;
  localService: boolean | null;
  isDefault: boolean;
  classification: VoiceClassification;
}

export interface VoiceSampleRecord {
  id: number;
  startupMs: number | null;
  dispatchDelayMs: number | null;
  failed: boolean;
  completed?: boolean;
  errorCode: string | null;
  atMs: number;
}

export interface VoicePerformanceStats {
  voiceId: string;
  voiceName: string;
  language: string;
  startedCount: number;
  completedCount: number;
  failureCount: number;
  validSampleCount: number;
  previewCount: number;
  avgStartupMs: number | null;
  medianStartupMs: number | null;
  p95StartupMs: number | null;
  highLatencyCount: number;
  over2000MsCount: number;
  highLatencyFrequency: number;
  successRate: number | null;
  delayVariabilityMs: number | null;
  lastUsedAt: number | null;
  category: VoicePerformanceCategory;
  hasEnoughData: boolean;
  recentSamples: VoiceSampleRecord[];
}

export interface VoiceRatingRecord {
  rating: number;
  label: VoiceSatisfactionLabel;
  updatedAt: number;
}

export interface SmartVoicePreferencesState {
  version: number;
  preferredVoiceId: string | null;
  preferredByLanguage: Record<string, string>;
  favorites: string[];
  ratings: Record<string, VoiceRatingRecord>;
  adaptiveSuggestionDismissals: Record<string, number>;
  lastAdaptiveSuggestionAtMs: number | null;
  offlineVerifiedVoiceIds: string[];
}

export interface RankingWeightsConfig {
  startupSpeedWeight: number;
  reliabilityWeight: number;
  delayStabilityWeight: number;
  userPreferenceWeight: number;
}

export interface AdaptiveSuggestionConfig {
  minSamples: number;
  highStartupThresholdMs: number;
  minHighStartupsCount: number;
  cooldownMs: number;
  dismissalDurationMs: number;
  maxAlternatives: number;
}

export interface SmartVoiceConfig {
  rollingWindowSize: number;
  minSamplesForEvaluation: number;
  thresholds: LatencyThresholdsConfig;
  weights: RankingWeightsConfig;
  adaptive: AdaptiveSuggestionConfig;
}

export interface RankedVoice {
  voice: NormalizedVoice;
  performance: VoicePerformanceStats;
  isFavorite: boolean;
  userRating: number | null;
  userRatingLabel: VoiceSatisfactionLabel | null;
  technicalScore: number | null;
  preferenceScore: number;
  compositeScore: number | null;
  languageMatchTier: number;
  scoreBreakdown: {
    speedScore: number | null;
    reliabilityScore: number | null;
    stabilityScore: number | null;
    userPreferenceScore: number;
  };
}

export type VoiceSelectionMode = 'automatic' | 'explicit' | 'preferred';

export type VoiceOriginPolicy = 'any' | 'local-only' | 'require-remote-consent';

export type VoiceResolutionStatus =
  | 'resolved'
  | 'voice-unavailable'
  | 'language-unavailable'
  | 'remote-consent-required'
  | 'no-compatible-voice';

export type VoiceResolutionSource =
  | 'explicit-selected'
  | 'language-preferred'
  | 'exact-locale'
  | 'compatible-language'
  | 'system-default'
  | 'manual-fallback';

export interface VoiceResolutionResult {
  voice: NormalizedVoice | null;
  resolvedVoice: NormalizedVoice | null;
  selectionMode: VoiceSelectionMode;
  status: VoiceResolutionStatus;
  canSpeak: boolean;
  requiresUserChoice: boolean;
  errorCode: 'voice-unavailable' | 'language-unavailable' | null;
  errorMessage: string | null;
  source: VoiceResolutionSource;
  reason: string;
  unavailableSavedId: string | null;
  suggestedAlternatives: NormalizedVoice[];
}

export interface AdaptiveRecommendation {
  shouldSuggest: boolean;
  currentVoiceId: string;
  currentVoiceName: string;
  reason: string;
  message: string;
  suggestedAlternatives: RankedVoice[];
  blockedBy?: string;
}

export type ComparisonModeStatus = 'idle' | 'playing' | 'completed' | 'stopped' | 'error';
export type ComparisonExcerptType = 'default' | 'document';

export interface VoiceComparisonSnapshot {
  status: ComparisonModeStatus;
  voiceIds: string[];
  activeIndex: number;
  activeVoiceId: string | null;
  excerptType: ComparisonExcerptType;
  speed: number;
  volume: number;
  error: string | null;
  requiresPrivacyConsent?: boolean;
  selectionSignature?: string;
  startedAtMs: number | null;
  completedVoiceIds: string[];
}

export interface VoiceCatalogFilter {
  searchQuery?: string;
  language?: string;
  region?: string;
  origin?: 'all' | 'local' | 'remote';
  favoritesOnly?: boolean;
}
