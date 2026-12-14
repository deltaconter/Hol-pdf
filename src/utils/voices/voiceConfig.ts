import type {
  RankingWeightsConfig,
  SmartVoiceConfig,
  VoiceSatisfactionLabel,
} from './voiceTypes';

export const DEFAULT_COMPARISON_EXCERPT =
  "Ce matin-là, la ville s'éveillait doucement sous une lumière claire. Il ouvrit le livre posé près de la fenêtre, relut quelques lignes à voix haute, puis prit une grande inspiration avant de poursuivre sa lecture avec calme.";

export const ADAPTIVE_SUGGESTION_MESSAGE =
  'Votre voix actuelle présente des temps de démarrage élevés. Une autre voix pourrait offrir une lecture plus fluide.';

export const DEFAULT_RANKING_WEIGHTS: RankingWeightsConfig = {
  startupSpeedWeight: 35,
  reliabilityWeight: 30,
  delayStabilityWeight: 20,
  userPreferenceWeight: 15,
};

export const DEFAULT_SMART_VOICE_CONFIG: SmartVoiceConfig = {
  rollingWindowSize: 30,
  minSamplesForEvaluation: 5,
  thresholds: {
    fastMs: 500,
    moderateMs: 1500,
    slowMs: 3000,
  },
  weights: { ...DEFAULT_RANKING_WEIGHTS },
  adaptive: {
    minSamples: 5,
    highStartupThresholdMs: 2000,
    minHighStartupsCount: 2,
    cooldownMs: 5 * 60 * 1000,
    dismissalDurationMs: 24 * 60 * 60 * 1000,
    maxAlternatives: 3,
  },
};

export const SATISFACTION_LABELS: Array<{
  rating: number;
  label: VoiceSatisfactionLabel;
}> = [
  { rating: 5, label: 'Très agréable' },
  { rating: 4, label: 'Agréable' },
  { rating: 3, label: 'Moyenne' },
  { rating: 2, label: 'Peu agréable' },
];

export function ratingToSatisfactionLabel(rating: number): VoiceSatisfactionLabel {
  if (rating >= 5) return 'Très agréable';
  if (rating >= 4) return 'Agréable';
  if (rating >= 3) return 'Moyenne';
  return 'Peu agréable';
}

export function mergeSmartVoiceConfig(
  overrides?: Partial<SmartVoiceConfig> & {
    weights?: Partial<RankingWeightsConfig>;
    thresholds?: Partial<SmartVoiceConfig['thresholds']>;
    adaptive?: Partial<SmartVoiceConfig['adaptive']>;
  }
): SmartVoiceConfig {
  if (!overrides) {
    return {
      ...DEFAULT_SMART_VOICE_CONFIG,
      thresholds: { ...DEFAULT_SMART_VOICE_CONFIG.thresholds },
      weights: { ...DEFAULT_SMART_VOICE_CONFIG.weights },
      adaptive: { ...DEFAULT_SMART_VOICE_CONFIG.adaptive },
    };
  }

  return {
    rollingWindowSize: Math.max(
      1,
      Math.round(overrides.rollingWindowSize ?? DEFAULT_SMART_VOICE_CONFIG.rollingWindowSize)
    ),
    minSamplesForEvaluation: Math.max(
      1,
      Math.round(overrides.minSamplesForEvaluation ?? DEFAULT_SMART_VOICE_CONFIG.minSamplesForEvaluation)
    ),
    thresholds: {
      ...DEFAULT_SMART_VOICE_CONFIG.thresholds,
      ...(overrides.thresholds || {}),
    },
    weights: {
      ...DEFAULT_SMART_VOICE_CONFIG.weights,
      ...(overrides.weights || {}),
    },
    adaptive: {
      ...DEFAULT_SMART_VOICE_CONFIG.adaptive,
      ...(overrides.adaptive || {}),
    },
  };
}
