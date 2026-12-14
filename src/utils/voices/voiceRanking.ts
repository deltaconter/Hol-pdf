import { mergeSmartVoiceConfig } from './voiceConfig';
import {
  createEmptyVoicePerformance,
  getAllVoicePerformance,
} from './voicePerformance';
import { loadVoicePreferences } from './voicePreferences';
import { normalizeBcp47Tag } from './voiceCatalog';
import type {
  NormalizedVoice,
  RankedVoice,
  RankingWeightsConfig,
  SmartVoiceConfig,
  SmartVoicePreferencesState,
  VoicePerformanceStats,
} from './voiceTypes';

function clampScore(value: number): number {
  return Math.max(0, Math.min(100, Math.round(value * 100) / 100));
}

/**
 * Piecewise linear latency score (0..100):
 * <= 200 ms -> 100
 * 500 ms    -> 85
 * 1500 ms   -> 55
 * 3000 ms   -> 20
 * >= 5000ms -> 0
 */
export function scoreStartupSpeedMs(medianStartupMs: number): number {
  if (medianStartupMs <= 200) return 100;
  if (medianStartupMs <= 500) {
    return clampScore(100 - ((medianStartupMs - 200) / 300) * 15);
  }
  if (medianStartupMs <= 1500) {
    return clampScore(85 - ((medianStartupMs - 500) / 1000) * 30);
  }
  if (medianStartupMs <= 3000) {
    return clampScore(55 - ((medianStartupMs - 1500) / 1500) * 35);
  }
  if (medianStartupMs < 5000) {
    return clampScore(20 - ((medianStartupMs - 3000) / 2000) * 20);
  }
  return 0;
}

/**
 * Stability score from stdDev of startup delays (0..100).
 * <= 100 ms -> 100
 * 500 ms    -> 70
 * 1500 ms   -> 25
 * >= 2500ms -> 0
 */
export function scoreDelayStabilityMs(variabilityMs: number | null): number {
  if (variabilityMs === null) return 75;
  if (variabilityMs <= 100) return 100;
  if (variabilityMs <= 500) {
    return clampScore(100 - ((variabilityMs - 100) / 400) * 30);
  }
  if (variabilityMs <= 1500) {
    return clampScore(70 - ((variabilityMs - 500) / 1000) * 45);
  }
  if (variabilityMs < 2500) {
    return clampScore(25 - ((variabilityMs - 1500) / 1000) * 25);
  }
  return 0;
}

export function scoreUserPreference(
  isFavorite: boolean,
  userRating: number | null
): number {
  let base = 50;
  if (userRating !== null) {
    base = clampScore(userRating * 20);
  } else if (isFavorite) {
    base = 75;
  }
  if (isFavorite && userRating !== null) {
    base = clampScore(Math.min(100, base + 10));
  }
  return base;
}

export function computeLanguageMatchTier(
  voice: NormalizedVoice,
  targetLanguage?: string | null
): number {
  if (!targetLanguage || !targetLanguage.trim()) {
    return 0;
  }
  const normalizedTarget = normalizeBcp47Tag(targetLanguage);
  if (normalizedTarget.baseLang === 'und') {
    return 0;
  }
  if (
    normalizedTarget.region &&
    voice.baseLang === normalizedTarget.baseLang &&
    voice.region === normalizedTarget.region
  ) {
    return 0; // Exact language + region
  }
  if (voice.baseLang === normalizedTarget.baseLang) {
    return 1; // Compatible base language
  }
  return 2; // Different language
}

export function evaluateVoiceForRanking(
  voice: NormalizedVoice,
  performance: VoicePerformanceStats,
  preferences: SmartVoicePreferencesState,
  targetLanguage?: string | null,
  config: SmartVoiceConfig = mergeSmartVoiceConfig()
): RankedVoice {
  const isFavorite = preferences.favorites.includes(voice.id);
  const ratingRec = preferences.ratings[voice.id];
  const userRating = ratingRec?.rating ?? null;
  const userRatingLabel = ratingRec?.label ?? null;
  const userPrefScore = scoreUserPreference(isFavorite, userRating);
  const languageMatchTier = computeLanguageMatchTier(voice, targetLanguage);

  const weights: RankingWeightsConfig = config.weights;
  const refLatency = performance.medianStartupMs ?? performance.avgStartupMs;

  if (!performance.hasEnoughData || refLatency === null) {
    return {
      voice,
      performance,
      isFavorite,
      userRating,
      userRatingLabel,
      technicalScore: null,
      preferenceScore: userPrefScore,
      compositeScore: null,
      languageMatchTier,
      scoreBreakdown: {
        speedScore: null,
        reliabilityScore: null,
        stabilityScore: null,
        userPreferenceScore: userPrefScore,
      },
    };
  }

  const speedScore = scoreStartupSpeedMs(refLatency);
  const reliabilityScore = clampScore((performance.successRate ?? 1) * 100);
  const stabilityScore = scoreDelayStabilityMs(performance.delayVariabilityMs);

  const techWeightSum =
    weights.startupSpeedWeight +
    weights.reliabilityWeight +
    weights.delayStabilityWeight;
  const totalWeightSum = techWeightSum + weights.userPreferenceWeight;

  const technicalScore =
    techWeightSum > 0
      ? clampScore(
          (speedScore * weights.startupSpeedWeight +
            reliabilityScore * weights.reliabilityWeight +
            stabilityScore * weights.delayStabilityWeight) /
            techWeightSum
        )
      : 0;

  const compositeScore =
    totalWeightSum > 0
      ? clampScore(
          (speedScore * weights.startupSpeedWeight +
            reliabilityScore * weights.reliabilityWeight +
            stabilityScore * weights.delayStabilityWeight +
            userPrefScore * weights.userPreferenceWeight) /
            totalWeightSum
        )
      : 0;

  return {
    voice,
    performance,
    isFavorite,
    userRating,
    userRatingLabel,
    technicalScore,
    preferenceScore: userPrefScore,
    compositeScore,
    languageMatchTier,
    scoreBreakdown: {
      speedScore,
      reliabilityScore,
      stabilityScore,
      userPreferenceScore: userPrefScore,
    },
  };
}

export function rankVoices(params: {
  catalog: NormalizedVoice[];
  performanceByVoiceId?: Record<string, VoicePerformanceStats>;
  preferences?: SmartVoicePreferencesState;
  targetLanguage?: string | null;
  config?: Partial<SmartVoiceConfig>;
}): RankedVoice[] {
  const cfg = mergeSmartVoiceConfig(params.config);
  const prefs = params.preferences ?? loadVoicePreferences();
  const perfMap = params.performanceByVoiceId ?? getAllVoicePerformance(cfg);

  const evaluated = params.catalog.map((voice) => {
    const perf =
      perfMap[voice.id] ||
      createEmptyVoicePerformance(voice.id, voice.displayName, voice.lang);
    return evaluateVoiceForRanking(voice, perf, prefs, params.targetLanguage, cfg);
  });

  evaluated.sort((a, b) => {
    // 1. Language relevance ALWAYS outranks raw technical score across languages
    if (a.languageMatchTier !== b.languageMatchTier) {
      return a.languageMatchTier - b.languageMatchTier;
    }

    // 2. Evaluated voices (with enough measured data) are ranked deterministically by compositeScore
    const aEval = a.compositeScore !== null;
    const bEval = b.compositeScore !== null;

    if (aEval && bEval) {
      const diff = (b.compositeScore as number) - (a.compositeScore as number);
      if (Math.abs(diff) > 0.001) return diff;
    }

    // 3. Favorites & higher personal rating stay prioritized cleanly when comparing evaluated vs unevaluated or ties
    if (a.isFavorite !== b.isFavorite) {
      return a.isFavorite ? -1 : 1;
    }
    if ((a.userRating ?? 0) !== (b.userRating ?? 0)) {
      return (b.userRating ?? 0) - (a.userRating ?? 0);
    }

    // 4. Evaluated voices ahead of unevaluated voices on neutral ties (without inventing a score for unevaluated)
    if (aEval !== bEval) {
      return aEval ? -1 : 1;
    }

    // 5. Local voices slightly favored over unknown/remote among unevaluated neutral voices
    const aLocal = a.voice.localService === true ? 1 : 0;
    const bLocal = b.voice.localService === true ? 1 : 0;
    if (aLocal !== bLocal) {
      return bLocal - aLocal;
    }

    // 6. Deterministic alphabetical tie-breaker
    return a.voice.displayName.localeCompare(b.voice.displayName, 'fr');
  });

  return evaluated;
}
