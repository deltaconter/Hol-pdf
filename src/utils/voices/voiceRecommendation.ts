import {
  normalizeBcp47Tag,
  getSmartVoiceCatalog,
  toVoiceOption,
} from './voiceCatalog';
import {
  ADAPTIVE_SUGGESTION_MESSAGE,
  mergeSmartVoiceConfig,
} from './voiceConfig';
import {
  createEmptyVoicePerformance,
  getAllVoicePerformance,
} from './voicePerformance';
import { loadVoicePreferences } from './voicePreferences';
import { rankVoices } from './voiceRanking';
import type { VoiceOption } from '../../types';
import type {
  AdaptiveRecommendation,
  NormalizedVoice,
  SmartVoiceConfig,
  SmartVoicePreferencesState,
  VoicePerformanceStats,
  VoiceResolutionResult,
  VoiceSelectionMode,
} from './voiceTypes';

export const VOICE_UNAVAILABLE_MESSAGE =
  "Cette voix n'est plus disponible sur votre appareil.";
export const LANGUAGE_UNAVAILABLE_MESSAGE =
  "Aucune voix compatible avec la langue demandée n'est disponible sur cet appareil.";
export const REMOTE_CONSENT_REQUIRED_MESSAGE =
  "L'utilisation d'une voix en ligne ou d'origine inconnue nécessite votre autorisation.";

export interface ResolveVoicePlaybackParams {
  catalog?: NormalizedVoice[];
  targetLanguage?: string | null;
  preferences?: SmartVoicePreferencesState;
  explicitVoiceId?: string | null;
  preferredVoiceId?: string | null;
  selectionMode?: VoiceSelectionMode;
  allowRemote?: boolean;
  requireLocal?: boolean;
  allowUnknownOrigin?: boolean;
  remoteConsentGranted?: boolean;
  strictLanguageMatch?: boolean;
  performanceByVoiceId?: Record<string, VoicePerformanceStats>;
  config?: Partial<SmartVoiceConfig>;
}

/**
 * Resolves the active voice following the strict 6-level priority chain:
 * 1. Explicit user-selected voice (if available)
 * 2. User-preferred voice for the target language
 * 3. Exact language + region match (e.g. fr-CA)
 * 4. Compatible base language voices (e.g. fr-*)
 * 5. Compatible system default voice
 * 6. Manual fallback
 *
 * Never silently substitutes an unavailable explicit/preferred voice or violates origin policy.
 */
export function resolveVoiceForPlayback(
  params: ResolveVoicePlaybackParams
): VoiceResolutionResult {
  const catalog = params.catalog ?? getSmartVoiceCatalog();
  const prefs = params.preferences ?? loadVoicePreferences();
  const normalizedTarget = normalizeBcp47Tag(params.targetLanguage);
  const hasKnownTargetLanguage = normalizedTarget.baseLang !== 'und';

  const explicitId =
    params.explicitVoiceId && params.explicitVoiceId !== 'default'
      ? params.explicitVoiceId
      : null;

  const isOriginAllowed = (voice: NormalizedVoice): boolean => {
    const loc = voice.classification.locality;
    if (params.requireLocal) {
      return loc === 'local' || voice.classification.offlineVerified === true;
    }
    if (loc === 'remote') {
      if (params.allowRemote === false) return false;
      if (params.remoteConsentGranted === false) return false;
      return true;
    }
    if (loc === 'unknown') {
      if (params.allowUnknownOrigin === false) return false;
      if (params.remoteConsentGranted === false) return false;
      return true;
    }
    return true;
  };

  const findAvailable = (id?: string | null) =>
    id && id !== 'default'
      ? catalog.find((v) => v.id === id || v.voiceURI === id || v.rawName === id) || null
      : null;

  const ranked = rankVoices({
    catalog,
    preferences: prefs,
    performanceByVoiceId: params.performanceByVoiceId,
    targetLanguage: hasKnownTargetLanguage ? params.targetLanguage : null,
    config: params.config,
  });

  const allowedRanked = ranked.filter((r) => isOriginAllowed(r.voice));
  const suggestedAlternatives = (
    allowedRanked.length > 0 ? allowedRanked : ranked
  )
    .slice(0, 5)
    .map((r) => r.voice);

  const pickBestCompatibleAlternative = (): {
    voice: NormalizedVoice | null;
    source: VoiceResolutionResult['source'];
  } => {
    const pool = allowedRanked.length > 0 ? allowedRanked : ranked;
    if (hasKnownTargetLanguage) {
      if (normalizedTarget.region) {
        const exact = pool.find(
          (r) =>
            r.voice.baseLang === normalizedTarget.baseLang &&
            r.voice.region === normalizedTarget.region
        );
        if (exact) return { voice: exact.voice, source: 'exact-locale' };
      }
      const compat = pool.find((r) => r.voice.baseLang === normalizedTarget.baseLang);
      if (compat) return { voice: compat.voice, source: 'compatible-language' };
    }
    const sysDef =
      pool.find((r) => r.voice.isDefault)?.voice ||
      catalog.find((v) => v.isDefault && isOriginAllowed(v)) ||
      catalog.find((v) => v.isDefault) ||
      null;
    if (sysDef) return { voice: sysDef, source: 'system-default' };
    return { voice: pool[0]?.voice || null, source: 'manual-fallback' };
  };

  let unavailableSavedId: string | null = null;

  // 1. Explicit selected voice
  if (explicitId) {
    const explicit = findAvailable(explicitId);
    if (explicit) {
      if (!isOriginAllowed(explicit)) {
        return {
          voice: explicit,
          resolvedVoice: null,
          selectionMode: 'explicit',
          status: 'remote-consent-required',
          canSpeak: false,
          requiresUserChoice: true,
          errorCode: 'voice-unavailable',
          errorMessage: REMOTE_CONSENT_REQUIRED_MESSAGE,
          source: 'explicit-selected',
          reason:
            'La voix sélectionnée nécessite une autorisation pour la synthèse distante ou d’origine inconnue.',
          unavailableSavedId: null,
          suggestedAlternatives: allowedRanked
            .filter((r) => r.voice.id !== explicit.id)
            .slice(0, 5)
            .map((r) => r.voice),
        };
      }
      return {
        voice: explicit,
        resolvedVoice: explicit,
        selectionMode: 'explicit',
        status: 'resolved',
        canSpeak: true,
        requiresUserChoice: false,
        errorCode: null,
        errorMessage: null,
        source: 'explicit-selected',
        reason: 'Voix explicitement sélectionnée par l’utilisateur.',
        unavailableSavedId: null,
        suggestedAlternatives: [],
      };
    }

    // Explicit voice missing -> DO NOT silently substitute
    unavailableSavedId = explicitId;
    const alt = pickBestCompatibleAlternative();
    return {
      voice: alt.voice,
      resolvedVoice: null,
      selectionMode: 'explicit',
      status: 'voice-unavailable',
      canSpeak: false,
      requiresUserChoice: true,
      errorCode: 'voice-unavailable',
      errorMessage: VOICE_UNAVAILABLE_MESSAGE,
      source: alt.source,
      reason: `La voix sélectionnée (${explicitId}) n'est plus disponible sur cet appareil.`,
      unavailableSavedId,
      suggestedAlternatives,
    };
  }

  const effectiveSelectionMode: VoiceSelectionMode = params.selectionMode ?? 'automatic';

  // 2. Language preferred voice (or global preferredVoiceId when compatible)
  const configuredLangPreferredId = hasKnownTargetLanguage
    ? prefs.preferredByLanguage[normalizedTarget.baseLang] || null
    : null;
  const configuredGlobalPreferredId =
    params.preferredVoiceId && params.preferredVoiceId !== 'default'
      ? params.preferredVoiceId
      : prefs.preferredVoiceId || null;

  if (configuredLangPreferredId) {
    const langPreferred = findAvailable(configuredLangPreferredId);
    if (langPreferred) {
      if (!isOriginAllowed(langPreferred)) {
        return {
          voice: langPreferred,
          resolvedVoice: null,
          selectionMode: 'preferred',
          status: 'remote-consent-required',
          canSpeak: false,
          requiresUserChoice: true,
          errorCode: 'voice-unavailable',
          errorMessage: REMOTE_CONSENT_REQUIRED_MESSAGE,
          source: 'language-preferred',
          reason:
            'La voix préférée pour cette langue nécessite une autorisation d’utilisation distante.',
          unavailableSavedId: null,
          suggestedAlternatives: allowedRanked
            .filter((r) => r.voice.id !== langPreferred.id)
            .slice(0, 5)
            .map((r) => r.voice),
        };
      }
      return {
        voice: langPreferred,
        resolvedVoice: langPreferred,
        selectionMode: 'preferred',
        status: 'resolved',
        canSpeak: true,
        requiresUserChoice: false,
        errorCode: null,
        errorMessage: null,
        source: 'language-preferred',
        reason: `Voix préférée enregistrée pour la langue ${normalizedTarget.baseLang}.`,
        unavailableSavedId: null,
        suggestedAlternatives: [],
      };
    }

    unavailableSavedId = configuredLangPreferredId;
    const alt = pickBestCompatibleAlternative();
    return {
      voice: alt.voice,
      resolvedVoice: null,
      selectionMode: 'preferred',
      status: 'voice-unavailable',
      canSpeak: false,
      requiresUserChoice: true,
      errorCode: 'voice-unavailable',
      errorMessage: VOICE_UNAVAILABLE_MESSAGE,
      source: alt.source,
      reason: `La voix préférée (${configuredLangPreferredId}) pour ${normalizedTarget.baseLang} n'est plus disponible.`,
      unavailableSavedId,
      suggestedAlternatives,
    };
  }

  if (configuredGlobalPreferredId) {
    const globalPref = findAvailable(configuredGlobalPreferredId);
    if (globalPref) {
      const langCompatible =
        !hasKnownTargetLanguage || globalPref.baseLang === normalizedTarget.baseLang;
      if (langCompatible) {
        if (!isOriginAllowed(globalPref)) {
          return {
            voice: globalPref,
            resolvedVoice: null,
            selectionMode: 'preferred',
            status: 'remote-consent-required',
            canSpeak: false,
            requiresUserChoice: true,
            errorCode: 'voice-unavailable',
            errorMessage: REMOTE_CONSENT_REQUIRED_MESSAGE,
            source: 'language-preferred',
            reason:
              'La voix préférée nécessite une autorisation d’utilisation distante.',
            unavailableSavedId: null,
            suggestedAlternatives: allowedRanked
              .filter((r) => r.voice.id !== globalPref.id)
              .slice(0, 5)
              .map((r) => r.voice),
          };
        }
        return {
          voice: globalPref,
          resolvedVoice: globalPref,
          selectionMode: 'preferred',
          status: 'resolved',
          canSpeak: true,
          requiresUserChoice: false,
          errorCode: null,
          errorMessage: null,
          source: 'language-preferred',
          reason: 'Voix préférée enregistrée par l’utilisateur.',
          unavailableSavedId: null,
          suggestedAlternatives: [],
        };
      }
    } else if (!unavailableSavedId) {
      unavailableSavedId = configuredGlobalPreferredId;
      const alt = pickBestCompatibleAlternative();
      return {
        voice: alt.voice,
        resolvedVoice: null,
        selectionMode: 'preferred',
        status: 'voice-unavailable',
        canSpeak: false,
        requiresUserChoice: true,
        errorCode: 'voice-unavailable',
        errorMessage: VOICE_UNAVAILABLE_MESSAGE,
        source: alt.source,
        reason: `La voix préférée (${configuredGlobalPreferredId}) n'est plus disponible sur cet appareil.`,
        unavailableSavedId,
        suggestedAlternatives,
      };
    }
  }

  if (hasKnownTargetLanguage) {
    // 3. Exact locale match (language + region)
    if (normalizedTarget.region) {
      const exactMatchAllowed = allowedRanked.find(
        (r) =>
          r.voice.baseLang === normalizedTarget.baseLang &&
          r.voice.region === normalizedTarget.region
      );
      if (exactMatchAllowed) {
        return {
          voice: exactMatchAllowed.voice,
          resolvedVoice: exactMatchAllowed.voice,
          selectionMode: effectiveSelectionMode,
          status: 'resolved',
          canSpeak: true,
          requiresUserChoice: false,
          errorCode: null,
          errorMessage: null,
          source: 'exact-locale',
          reason: `Correspondance exacte langue et région (${normalizedTarget.lang}).`,
          unavailableSavedId,
          suggestedAlternatives: [],
        };
      }
    }

    // 4. Compatible base language match
    const compatibleMatchAllowed = allowedRanked.find(
      (r) => r.voice.baseLang === normalizedTarget.baseLang
    );
    if (compatibleMatchAllowed) {
      return {
        voice: compatibleMatchAllowed.voice,
        resolvedVoice: compatibleMatchAllowed.voice,
        selectionMode: effectiveSelectionMode,
        status: 'resolved',
        canSpeak: true,
        requiresUserChoice: false,
        errorCode: null,
        errorMessage: null,
        source: 'compatible-language',
        reason: `Voix compatible avec la langue (${normalizedTarget.baseLang}).`,
        unavailableSavedId,
        suggestedAlternatives: [],
      };
    }

    // Check if compatible language voices exist but were blocked by origin policy
    const blockedCompatible = ranked.find(
      (r) => r.voice.baseLang === normalizedTarget.baseLang
    );
    if (blockedCompatible) {
      return {
        voice: blockedCompatible.voice,
        resolvedVoice: null,
        selectionMode: effectiveSelectionMode,
        status: 'remote-consent-required',
        canSpeak: false,
        requiresUserChoice: true,
        errorCode: 'voice-unavailable',
        errorMessage: REMOTE_CONSENT_REQUIRED_MESSAGE,
        source: 'compatible-language',
        reason: `Seule une voix distante ou d'origine inconnue est disponible pour ${normalizedTarget.baseLang}.`,
        unavailableSavedId,
        suggestedAlternatives,
      };
    }
  }

  // 5. Compatible system default (or system default when target language is unknown)
  const compatibleSystemDefault = hasKnownTargetLanguage
    ? catalog.find(
        (v) =>
          v.isDefault &&
          v.baseLang === normalizedTarget.baseLang &&
          isOriginAllowed(v)
      )
    : null;
  const anySystemDefault = catalog.find((v) => v.isDefault);

  if (!hasKnownTargetLanguage) {
    if (anySystemDefault) {
      if (isOriginAllowed(anySystemDefault)) {
        return {
          voice: anySystemDefault,
          resolvedVoice: anySystemDefault,
          selectionMode: effectiveSelectionMode,
          status: 'resolved',
          canSpeak: true,
          requiresUserChoice: false,
          errorCode: null,
          errorMessage: null,
          source: 'system-default',
          reason:
            'Langue du document non précisée, utilisation de la voix système par défaut.',
          unavailableSavedId,
          suggestedAlternatives: [],
        };
      }
      return {
        voice: anySystemDefault,
        resolvedVoice: null,
        selectionMode: effectiveSelectionMode,
        status: 'remote-consent-required',
        canSpeak: false,
        requiresUserChoice: true,
        errorCode: 'voice-unavailable',
        errorMessage: REMOTE_CONSENT_REQUIRED_MESSAGE,
        source: 'system-default',
        reason:
          "La voix système par défaut nécessite une autorisation pour la synthèse distante ou d'origine inconnue.",
        unavailableSavedId,
        suggestedAlternatives,
      };
    }

    const fallbackAllowed = allowedRanked[0]?.voice || null;
    if (fallbackAllowed) {
      return {
        voice: fallbackAllowed,
        resolvedVoice: fallbackAllowed,
        selectionMode: effectiveSelectionMode,
        status: 'resolved',
        canSpeak: true,
        requiresUserChoice: false,
        errorCode: null,
        errorMessage: null,
        source: 'manual-fallback',
        reason: 'Repli sur la première voix disponible.',
        unavailableSavedId,
        suggestedAlternatives: [],
      };
    }

    return {
      voice: ranked[0]?.voice || null,
      resolvedVoice: null,
      selectionMode: effectiveSelectionMode,
      status: catalog.length ? 'remote-consent-required' : 'no-compatible-voice',
      canSpeak: false,
      requiresUserChoice: true,
      errorCode: 'voice-unavailable',
      errorMessage: catalog.length
        ? REMOTE_CONSENT_REQUIRED_MESSAGE
        : VOICE_UNAVAILABLE_MESSAGE,
      source: 'manual-fallback',
      reason: catalog.length
        ? "Aucune voix autorisée par la politique d'origine."
        : 'Aucune voix détectée sur cet appareil.',
      unavailableSavedId,
      suggestedAlternatives,
    };
  }

  // Known target language, no exact or base-language voice matched
  if (compatibleSystemDefault) {
    return {
      voice: compatibleSystemDefault,
      resolvedVoice: compatibleSystemDefault,
      selectionMode: effectiveSelectionMode,
      status: 'resolved',
      canSpeak: true,
      requiresUserChoice: false,
      errorCode: null,
      errorMessage: null,
      source: 'system-default',
      reason: 'Utilisation de la voix système compatible par défaut.',
      unavailableSavedId,
      suggestedAlternatives: [],
    };
  }

  const strictLang = params.strictLanguageMatch !== false;
  const fallbackVoice = anySystemDefault || allowedRanked[0]?.voice || ranked[0]?.voice || null;
  const fallbackSource: VoiceResolutionResult['source'] = anySystemDefault
    ? 'system-default'
    : 'manual-fallback';

  if (strictLang || !fallbackVoice || !isOriginAllowed(fallbackVoice)) {
    return {
      voice: fallbackVoice,
      resolvedVoice: null,
      selectionMode: effectiveSelectionMode,
      status: 'language-unavailable',
      canSpeak: false,
      requiresUserChoice: true,
      errorCode: 'language-unavailable',
      errorMessage: LANGUAGE_UNAVAILABLE_MESSAGE,
      source: fallbackSource,
      reason: `Aucune voix compatible avec la langue demandée (${normalizedTarget.lang}) n'est disponible.`,
      unavailableSavedId,
      suggestedAlternatives,
    };
  }

  return {
    voice: fallbackVoice,
    resolvedVoice: fallbackVoice,
    selectionMode: effectiveSelectionMode,
    status: 'resolved',
    canSpeak: true,
    requiresUserChoice: false,
    errorCode: null,
    errorMessage: null,
    source: fallbackSource,
    reason: 'Aucune voix compatible trouvée, repli sur la voix système.',
    unavailableSavedId,
    suggestedAlternatives: [],
  };
}

export function resolveVoiceOptionForPlayback(
  params: ResolveVoicePlaybackParams
): {
  resolution: VoiceResolutionResult;
  voiceOption: VoiceOption | null;
} {
  const resolution = resolveVoiceForPlayback(params);
  return {
    resolution,
    voiceOption: resolution.resolvedVoice ? toVoiceOption(resolution.resolvedVoice) : null,
  };
}

/**
 * Evaluates whether a calm, non-intrusive adaptive recommendation banner should be proposed.
 * Never switches voice automatically.
 */
export function evaluateAdaptiveVoiceSuggestion(params: {
  currentVoiceId: string;
  currentVoiceName?: string;
  targetLanguage?: string | null;
  catalog?: NormalizedVoice[];
  performanceByVoiceId?: Record<string, VoicePerformanceStats>;
  preferences?: SmartVoicePreferencesState;
  isPaused?: boolean;
  hasActiveError?: boolean;
  nowMs?: number;
  config?: Partial<SmartVoiceConfig>;
}): AdaptiveRecommendation {
  const cfg = mergeSmartVoiceConfig(params.config);
  const nowMs = params.nowMs ?? Date.now();
  const catalog = params.catalog ?? getSmartVoiceCatalog();
  const prefs = params.preferences ?? loadVoicePreferences();
  const perfMap = params.performanceByVoiceId ?? getAllVoicePerformance(cfg);

  const currentVoice = catalog.find(
    (v) =>
      v.id === params.currentVoiceId ||
      v.voiceURI === params.currentVoiceId ||
      v.rawName === params.currentVoiceId
  );
  const currentVoiceName =
    params.currentVoiceName || currentVoice?.displayName || params.currentVoiceId;

  const blocked = (blockedBy: string, reason: string): AdaptiveRecommendation => ({
    shouldSuggest: false,
    currentVoiceId: params.currentVoiceId,
    currentVoiceName,
    reason,
    message: ADAPTIVE_SUGGESTION_MESSAGE,
    suggestedAlternatives: [],
    blockedBy,
  });

  if (params.isPaused) {
    return blocked('paused', 'Lecture en pause.');
  }
  if (params.hasActiveError) {
    return blocked('active-error', 'Erreur de lecture active.');
  }

  const dismissedUntil = prefs.adaptiveSuggestionDismissals[params.currentVoiceId];
  if (typeof dismissedUntil === 'number' && dismissedUntil > nowMs) {
    return blocked('dismissed', 'Suggestion masquée temporairement par l’utilisateur.');
  }

  if (
    prefs.lastAdaptiveSuggestionAtMs !== null &&
    nowMs - prefs.lastAdaptiveSuggestionAtMs < cfg.adaptive.cooldownMs
  ) {
    return blocked('cooldown', 'Délai de refroidissement actif entre deux suggestions.');
  }

  const currentPerf =
    perfMap[params.currentVoiceId] ||
    createEmptyVoicePerformance(
      params.currentVoiceId,
      currentVoiceName,
      currentVoice?.lang || params.targetLanguage || 'fr-FR'
    );

  if (currentPerf.validSampleCount < cfg.adaptive.minSamples) {
    return blocked(
      'insufficient-samples',
      `Nombre insuffisant de démarrages mesurés (${currentPerf.validSampleCount}/${cfg.adaptive.minSamples}).`
    );
  }

  if (currentPerf.over2000MsCount < cfg.adaptive.minHighStartupsCount) {
    return blocked(
      'acceptable-latency',
      'Pas assez de démarrages > 2000 ms répétés pour déclencher une suggestion.'
    );
  }

  const effectiveTargetLang =
    params.targetLanguage ||
    (currentVoice && currentVoice.baseLang !== 'und' ? currentVoice.lang : null);

  const ranked = rankVoices({
    catalog,
    performanceByVoiceId: perfMap,
    preferences: prefs,
    targetLanguage: effectiveTargetLang,
    config: cfg,
  });

  const currentMedian = currentPerf.medianStartupMs ?? currentPerf.avgStartupMs ?? 0;

  const alternatives = ranked.filter((candidate) => {
    if (candidate.voice.id === params.currentVoiceId) return false;
    // Must match compatible language if known
    if (effectiveTargetLang && candidate.languageMatchTier > 1) return false;

    // Prefer genuinely faster evaluated alternatives, or unmeasured local alternatives when current is remote/slow
    if (candidate.performance.hasEnoughData) {
      const candMedian =
        candidate.performance.medianStartupMs ?? candidate.performance.avgStartupMs ?? Infinity;
      return (
        candMedian < cfg.adaptive.highStartupThresholdMs &&
        candMedian < currentMedian * 0.75
      );
    }

    // If not yet evaluated, suggest local voice alternative only when current voice is remote or > 2000ms
    return candidate.voice.localService === true;
  });

  if (alternatives.length === 0) {
    return blocked(
      'no-better-alternative',
      'Aucune meilleure alternative compatible disponible.'
    );
  }

  return {
    shouldSuggest: true,
    currentVoiceId: params.currentVoiceId,
    currentVoiceName,
    reason: `Temps de démarrage élevés répétés (${currentPerf.over2000MsCount} fois > ${cfg.adaptive.highStartupThresholdMs} ms).`,
    message: ADAPTIVE_SUGGESTION_MESSAGE,
    suggestedAlternatives: alternatives.slice(0, cfg.adaptive.maxAlternatives),
  };
}
