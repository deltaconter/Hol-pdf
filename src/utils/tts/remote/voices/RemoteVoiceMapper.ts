import { REMOTE_VOICE_CATALOG, getRemoteVoiceById } from './RemoteVoiceCatalog';
import type { RemoteTTSErrorCode, RemoteVoice } from '../RemoteTypes';

export const SUPPORTED_KOKORO_LANGUAGE_TAGS = [
  'fr-FR',
  'en-US',
  'en-GB',
  'es-ES',
  'it-IT',
  'pt-BR',
  'hi-IN',
  'ja-JP',
  'zh-CN',
] as const;

export type RemoteVoiceFamily = 'kokoro' | 'generic-rest';

export type VoiceMappingResult =
  | {
      ok: true;
      holpdfVoiceId: string;
      displayName: string;
      language: string;
      providerVoiceId: string;
      providerLanguage: string;
    }
  | {
      ok: false;
      errorCode: Extract<RemoteTTSErrorCode, 'voice-unavailable' | 'language-unavailable'>;
      errorMessage: string;
    };

/**
 * Bidirectional mapper between vendor-independent HolPdf voice IDs
 * (e.g. `holpdf-fr-lucie`) and provider technical IDs (e.g. `ff_siwis`).
 *
 * Refuses unavailable voices strictly (e.g. `holpdf-fr-thomas`).
 * Never simulates a male voice by modifying pitch.
 */
export function resolveProviderVoiceMapping(params: {
  voiceId: string;
  language?: string | null;
  providerFamily?: RemoteVoiceFamily;
  catalog?: RemoteVoice[];
}): VoiceMappingResult {
  const catalog = params.catalog ?? REMOTE_VOICE_CATALOG;
  const rawId = (params.voiceId || '').trim();
  const requestedBaseLang = (params.language || '').trim().split('-')[0].toLowerCase();

  if (!rawId) {
    return {
      ok: false,
      errorCode: 'voice-unavailable',
      errorMessage: 'Aucune voix sélectionnée.',
    };
  }

  const matched = getRemoteVoiceById(rawId, catalog);
  if (!matched) {
    return {
      ok: false,
      errorCode: 'voice-unavailable',
      errorMessage: `La voix "${rawId}" n'est pas reconnue dans le catalogue vocal en ligne.`,
    };
  }

  if (!matched.available || !matched.providerVoiceId) {
    return {
      ok: false,
      errorCode: 'voice-unavailable',
      errorMessage:
        matched.unavailableReason ||
        `La voix "${matched.displayName}" n'est pas disponible actuellement.`,
    };
  }

  if (
    requestedBaseLang &&
    requestedBaseLang !== 'und' &&
    requestedBaseLang !== matched.baseLang &&
    params.language &&
    params.language.trim() !== ''
  ) {
    const anyForLanguage = catalog.some(
      (v) => v.available && v.baseLang === requestedBaseLang
    );
    if (!anyForLanguage) {
      return {
        ok: false,
        errorCode: 'language-unavailable',
        errorMessage: `La langue "${params.language}" n'est pas prise en charge par ce service vocal.`,
      };
    }
  }

  const providerFamily = params.providerFamily ?? 'kokoro';
  if (providerFamily === 'kokoro') {
    return {
      ok: true,
      holpdfVoiceId: matched.id,
      displayName: matched.displayName,
      language: matched.language,
      providerVoiceId: matched.providerVoiceId,
      providerLanguage: matched.providerLanguage || 'French',
    };
  }

  return {
    ok: true,
    holpdfVoiceId: matched.id,
    displayName: matched.displayName,
    language: matched.language,
    providerVoiceId: matched.id,
    providerLanguage: matched.language,
  };
}

/**
 * Resolves the best matching HolPdf voice preference when migrating to a new provider.
 * Preserves the exact voice ID whenever the new provider genuinely supports it.
 */
export function remapVoicePreferenceForProvider(
  preferredHolpdfVoiceId: string | null | undefined,
  availableProviderVoices: RemoteVoice[]
): RemoteVoice | null {
  if (!preferredHolpdfVoiceId) return null;
  const exact = availableProviderVoices.find(
    (v) => v.available && v.id === preferredHolpdfVoiceId
  );
  return exact || null;
}

export function getRemoteVoiceLanguages(
  catalog: RemoteVoice[] = REMOTE_VOICE_CATALOG
): Array<{ code: string; label: string; availableCount: number }> {
  const map = new Map<string, { code: string; label: string; availableCount: number }>();
  for (const voice of catalog) {
    const key = voice.language;
    const existing = map.get(key);
    if (existing) {
      if (voice.available) existing.availableCount += 1;
    } else {
      map.set(key, {
        code: voice.language,
        label: voice.languageLabel,
        availableCount: voice.available ? 1 : 0,
      });
    }
  }
  return Array.from(map.values());
}
