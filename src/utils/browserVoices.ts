import { VoiceOption } from '../types';
import {
  buildVoiceCatalogFromRaw,
  normalizeBcp47Tag,
  toVoiceOption,
} from './voices/voiceCatalog';
import { loadVoicePreferences } from './voices/voicePreferences';
import {
  resolveVoiceForPlayback,
  VOICE_UNAVAILABLE_MESSAGE,
} from './voices/voiceRecommendation';
import type {
  VoiceResolutionResult,
  VoiceResolutionStatus,
  VoiceSelectionMode,
} from './voices/voiceTypes';

export type VoiceQualityLabel = 'Naturelle' | 'Bonne' | 'Standard';

export interface SpeechVoiceResolutionPolicy {
  targetLanguage?: string | null;
  selectionMode?: VoiceSelectionMode;
  allowRemote?: boolean;
  requireLocal?: boolean;
  allowUnknownOrigin?: boolean;
  remoteConsentGranted?: boolean;
  strictLanguageMatch?: boolean;
}

export interface SpeechVoiceResolution {
  ok: boolean;
  status: VoiceResolutionStatus;
  speechVoice: SpeechSynthesisVoice | null;
  resolvedOption: VoiceOption | null;
  errorCode: 'voice-unavailable' | 'language-unavailable' | null;
  errorMessage: string | null;
  unavailableVoiceId: string | null;
  suggestedAlternatives: VoiceOption[];
  resolution: VoiceResolutionResult | null;
}

let cachedVoices: SpeechSynthesisVoice[] = [];
let cachedFrenchVoices: SpeechSynthesisVoice[] | null = null;
const listeners = new Set<(voices: SpeechSynthesisVoice[]) => void>();
let boundSpeechSynthesis: SpeechSynthesis | null = null;

function hasSpeechSynthesis(): boolean {
  return (
    typeof window !== 'undefined' &&
    'speechSynthesis' in window &&
    typeof window.speechSynthesis?.getVoices === 'function'
  );
}

function refreshVoicesCache(): SpeechSynthesisVoice[] {
  if (!hasSpeechSynthesis()) {
    cachedVoices = [];
    cachedFrenchVoices = null;
    return cachedVoices;
  }
  try {
    const list = window.speechSynthesis.getVoices();
    if (Array.isArray(list)) {
      cachedVoices = list;
      cachedFrenchVoices = null;
    }
  } catch {
    // Ignore browser speechSynthesis errors
  }
  return cachedVoices;
}

function ensureVoicesChangedListener(): void {
  if (!hasSpeechSynthesis()) return;
  const synth = window.speechSynthesis;
  if (boundSpeechSynthesis === synth) return;
  boundSpeechSynthesis = synth;
  cachedVoices = [];
  cachedFrenchVoices = null;

  const handleVoicesChanged = () => {
    if (typeof window === 'undefined' || window.speechSynthesis !== synth) return;
    const updated = refreshVoicesCache();
    listeners.forEach((cb) => {
      try {
        cb(updated);
      } catch (err) {
        console.error('Error in voice listener:', err);
      }
    });
  };

  try {
    if (typeof synth.addEventListener === 'function') {
      synth.addEventListener('voiceschanged', handleVoicesChanged);
    } else {
      synth.onvoiceschanged = handleVoicesChanged;
    }
  } catch {
    // Ignore listener attachment errors
  }
}

export function ensureVoicesLoaded(): Promise<SpeechSynthesisVoice[]> {
  if (!hasSpeechSynthesis()) {
    return Promise.resolve([]);
  }

  ensureVoicesChangedListener();
  const initial = refreshVoicesCache();
  if (initial.length > 0) {
    return Promise.resolve(initial);
  }

  return new Promise((resolve) => {
    let settled = false;
    let timeoutId: ReturnType<typeof setTimeout> | null = null;

    const finish = () => {
      if (settled) return;
      settled = true;
      if (timeoutId !== null) {
        clearTimeout(timeoutId);
        timeoutId = null;
      }
      unsubscribe();
      resolve(refreshVoicesCache());
    };

    const unsubscribe = subscribeToVoices((voices) => {
      if (voices.length > 0) {
        finish();
      }
    });

    timeoutId = setTimeout(() => {
      finish();
    }, 2000);
  });
}

export function subscribeToVoices(
  callback: (voices: SpeechSynthesisVoice[]) => void
): () => void {
  ensureVoicesChangedListener();
  listeners.add(callback);
  return () => {
    listeners.delete(callback);
  };
}

function getAllVoices(): SpeechSynthesisVoice[] {
  ensureVoicesChangedListener();
  if (cachedVoices.length > 0) {
    return cachedVoices;
  }
  return refreshVoicesCache();
}

export function getAllBrowserVoices(): SpeechSynthesisVoice[] {
  ensureVoicesChangedListener();
  return refreshVoicesCache();
}

function scoreVoice(voice: SpeechSynthesisVoice): number {
  const name = voice.name || '';
  let score = 0;

  if (/neural|natural|naturelle|online/i.test(name)) {
    score += 50;
  }
  if (/premium|enhanced|am[eé]lior[eé]e/i.test(name)) {
    score += 40;
  }
  if (/google/i.test(name)) {
    score += 30;
  }
  if (voice.localService === false) {
    score += 20;
  }
  if (/^fr[-_]FR$/i.test(voice.lang || '')) {
    score += 10;
  }

  return score;
}

function getQualityLabel(voice: SpeechSynthesisVoice): VoiceQualityLabel {
  const name = voice.name || '';
  if (/neural|natural|naturelle|online|premium|enhanced|am[eé]lior[eé]e/i.test(name)) {
    return 'Naturelle';
  }
  if (/google/i.test(name) || voice.localService === false) {
    return 'Bonne';
  }
  return 'Standard';
}

export function getFrenchVoices(): SpeechSynthesisVoice[] {
  ensureVoicesChangedListener();
  const all = getAllVoices();
  if (cachedFrenchVoices !== null && cachedVoices.length > 0) {
    return cachedFrenchVoices;
  }
  const seenUris = new Set<string>();
  const french: SpeechSynthesisVoice[] = [];

  for (const voice of all) {
    if (!/^fr([-_]|$)/i.test(voice.lang || '')) continue;
    const key = voice.voiceURI || voice.name;
    if (!key || seenUris.has(key)) continue;
    seenUris.add(key);
    french.push(voice);
  }

  french.sort((a, b) => {
    const diff = scoreVoice(b) - scoreVoice(a);
    if (diff !== 0) return diff;
    return (a.name || '').localeCompare(b.name || '', 'fr');
  });

  if (cachedVoices.length > 0) {
    cachedFrenchVoices = french;
  }
  return french;
}

function getRegionLabel(lang: string): string | null {
  const normalized = (lang || '').replace('_', '-').toLowerCase();
  if (normalized === 'fr-fr') return 'France';
  if (normalized === 'fr-ca') return 'Canada';
  if (normalized === 'fr-be') return 'Belgique';
  if (normalized === 'fr-ch') return 'Suisse';
  if (normalized === 'fr-cd') return 'RD Congo';
  return null;
}

function isTechnicalVoiceName(name: string): boolean {
  const trimmed = (name || '').trim();
  if (!trimmed) return true;
  if (/^fr[-_]/i.test(trimmed)) return true;
  if (/^(com|org|net)\./i.test(trimmed)) return true;
  if (/^[a-z]{2,3}[-_][a-z]{2,4}([-_][a-z0-9]+)+$/i.test(trimmed)) return true;
  if (/-x-[a-z0-9-]+/i.test(trimmed) && !/\s/.test(trimmed)) return true;
  return false;
}

function stripProviderPrefix(name: string): string {
  const stripped = name.replace(/^(Microsoft|Google)\s+/i, '').trim();
  if (!stripped) return name.trim();
  return stripped.charAt(0).toUpperCase() + stripped.slice(1);
}

function getReadableVoiceNames(voices: SpeechSynthesisVoice[]): string[] {
  const strippedCounts = new Map<string, number>();

  const candidates = voices.map((voice) => {
    const raw = (voice.name || '').trim();
    if (isTechnicalVoiceName(raw)) {
      return { isTechnical: true, raw, stripped: raw };
    }
    const stripped = stripProviderPrefix(raw);
    const key = stripped.toLowerCase();
    strippedCounts.set(key, (strippedCounts.get(key) || 0) + 1);
    return { isTechnical: false, raw, stripped };
  });

  return candidates.map((entry, idx) => {
    if (entry.isTechnical) {
      const region = getRegionLabel(voices[idx].lang || '');
      return region
        ? `Voix française ${idx + 1} (${region})`
        : `Voix française ${idx + 1}`;
    }

    const count = strippedCounts.get(entry.stripped.toLowerCase()) || 0;
    if (count > 1) {
      return entry.raw;
    }
    return entry.stripped;
  });
}

export function getVoiceOptions(): VoiceOption[] {
  const frenchVoices = getFrenchVoices();
  const readableNames = getReadableVoiceNames(frenchVoices);

  return frenchVoices.map((voice, idx) => ({
    id: voice.voiceURI || voice.name,
    name: readableNames[idx],
    tone: getQualityLabel(voice),
    engine: 'browser',
    isPremiumOnly: false,
    isGeminiHd: false,
    language: voice.lang || 'fr-FR',
    rate: 1,
    pitch: 1,
  }));
}

export function getDefaultVoiceOption(): VoiceOption {
  const options = getVoiceOptions();
  if (options.length > 0) {
    return options[0];
  }

  return {
    id: 'default',
    name: 'Voix du navigateur',
    tone: 'Standard',
    engine: 'browser',
    isPremiumOnly: false,
    isGeminiHd: false,
    language: 'fr-FR',
    rate: 1,
    pitch: 1,
  };
}

function resolveUtteranceLang(rawLang?: string | null): string {
  const parsed = normalizeBcp47Tag(rawLang);
  if (parsed.baseLang === 'und') return 'fr-FR';
  if (parsed.region) return `${parsed.baseLang}-${parsed.region}`;
  if (parsed.baseLang === 'fr') return 'fr-FR';
  if (parsed.baseLang === 'en') return 'en-US';
  if (parsed.baseLang === 'es') return 'es-ES';
  if (parsed.baseLang === 'de') return 'de-DE';
  if (parsed.baseLang === 'it') return 'it-IT';
  if (parsed.baseLang === 'pt') return 'pt-PT';
  return parsed.lang;
}

export function resolveSpeechVoice(
  option?: VoiceOption | null,
  policy: SpeechVoiceResolutionPolicy = {}
): SpeechVoiceResolution {
  ensureVoicesChangedListener();
  const allVoices = refreshVoicesCache();
  const prefs = loadVoicePreferences();
  const catalog = buildVoiceCatalogFromRaw(allVoices, prefs);

  const explicitId =
    option?.id && option.id !== 'default' ? option.id : null;
  const selectionMode: VoiceSelectionMode =
    policy.selectionMode ?? (explicitId ? 'explicit' : 'automatic');
  const targetLanguage =
    policy.targetLanguage !== undefined
      ? policy.targetLanguage
      : option?.language || null;

  const hasSavedPreferences =
    Boolean(prefs.preferredVoiceId && prefs.preferredVoiceId !== 'default') ||
    Object.keys(prefs.preferredByLanguage).length > 0;

  // Backward-compatible automatic browser-default allowance when no voices list is exposed
  // (e.g. headless environments or empty initial list) AND no explicit/preferred voice or local policy is set.
  if (
    allVoices.length === 0 &&
    !explicitId &&
    selectionMode === 'automatic' &&
    !policy.requireLocal &&
    !hasSavedPreferences
  ) {
    return {
      ok: true,
      status: 'resolved',
      speechVoice: null,
      resolvedOption: option ?? getDefaultVoiceOption(),
      errorCode: null,
      errorMessage: null,
      unavailableVoiceId: null,
      suggestedAlternatives: [],
      resolution: null,
    };
  }

  const resolution = resolveVoiceForPlayback({
    catalog,
    targetLanguage,
    preferences: prefs,
    explicitVoiceId: explicitId,
    selectionMode,
    allowRemote: policy.allowRemote,
    requireLocal: policy.requireLocal,
    allowUnknownOrigin: policy.allowUnknownOrigin,
    remoteConsentGranted: policy.remoteConsentGranted,
    strictLanguageMatch: policy.strictLanguageMatch,
  });

  const suggestedAlternatives = resolution.suggestedAlternatives.map(toVoiceOption);

  if (!resolution.canSpeak || !resolution.resolvedVoice) {
    return {
      ok: false,
      status: resolution.status,
      speechVoice: null,
      resolvedOption: null,
      errorCode: resolution.errorCode || 'voice-unavailable',
      errorMessage: resolution.errorMessage || VOICE_UNAVAILABLE_MESSAGE,
      unavailableVoiceId: resolution.unavailableSavedId || explicitId || null,
      suggestedAlternatives,
      resolution,
    };
  }

  const matchedVoice =
    allVoices.find(
      (v) =>
        (v.voiceURI || v.name) === resolution.resolvedVoice!.id ||
        v.voiceURI === resolution.resolvedVoice!.voiceURI ||
        v.name === resolution.resolvedVoice!.rawName
    ) || null;

  if (!matchedVoice) {
    return {
      ok: false,
      status: 'voice-unavailable',
      speechVoice: null,
      resolvedOption: null,
      errorCode: 'voice-unavailable',
      errorMessage: VOICE_UNAVAILABLE_MESSAGE,
      unavailableVoiceId: resolution.resolvedVoice.id,
      suggestedAlternatives,
      resolution,
    };
  }

  return {
    ok: true,
    status: 'resolved',
    speechVoice: matchedVoice,
    resolvedOption: toVoiceOption(resolution.resolvedVoice),
    errorCode: null,
    errorMessage: null,
    unavailableVoiceId: null,
    suggestedAlternatives: [],
    resolution,
  };
}

export function findSpeechVoice(
  option?: VoiceOption | null
): SpeechSynthesisVoice | null {
  ensureVoicesChangedListener();
  const allVoices = refreshVoicesCache();

  if (option?.id && option.id !== 'default') {
    return (
      allVoices.find((v) => v.voiceURI === option.id || v.name === option.id) ||
      null
    );
  }

  return resolveSpeechVoice(option, { selectionMode: 'automatic' }).speechVoice;
}

function buildUtteranceFromResolvedVoice(
  text: string,
  voice: SpeechSynthesisVoice | null,
  fallbackLanguage: string | null | undefined,
  speed: number,
  volume: number
): SpeechSynthesisUtterance {
  const utterance = new SpeechSynthesisUtterance(text);

  if (voice) {
    utterance.voice = voice;
    utterance.lang = voice.lang || resolveUtteranceLang(fallbackLanguage);
  } else {
    utterance.voice = null;
    utterance.lang = resolveUtteranceLang(fallbackLanguage);
  }

  const normalizedSpeed = Number.isFinite(speed) ? speed : 1.15;
  utterance.rate = Math.max(0.5, Math.min(2, normalizedSpeed));
  utterance.pitch = 1;

  const normalizedVolume = Number.isFinite(volume) ? volume : 0.85;
  utterance.volume = Math.max(0, Math.min(1, normalizedVolume));

  return utterance;
}

/**
 * @deprecated Utiliser `createCheckedUtterance()` afin de bloquer toute synthèse sans voix compatible
 * et d'obtenir des informations d'erreur structurées (`voice-unavailable` / `language-unavailable`).
 * Conservée pour compatibilité rétroactive : si `{ strict: true }` est fourni et qu'aucune voix
 * compatible n'est trouvée, une erreur explicite est levée.
 */
export function createUtterance(
  text: string,
  option: VoiceOption | null | undefined,
  speed: number,
  volume: number,
  options?: { strict?: boolean; policy?: SpeechVoiceResolutionPolicy }
): SpeechSynthesisUtterance {
  const checked = createCheckedUtterance(text, option, speed, volume, options?.policy);
  if (checked.utterance) {
    return checked.utterance;
  }

  if (options?.strict) {
    throw new Error(checked.resolution.errorMessage || VOICE_UNAVAILABLE_MESSAGE);
  }

  // Legacy non-throwing fallback: never substitute frenchVoices[0], bind voice = null only for direct legacy callers
  const voice = findSpeechVoice(option);
  if (!voice && option?.id && option.id !== 'default') {
    console.warn(
      `[browserVoices] createUtterance() dépréciée appelée avec une voix indisponible (${option.id}). Utilisez createCheckedUtterance().`
    );
  }
  return buildUtteranceFromResolvedVoice(
    text,
    voice,
    option?.language,
    speed,
    volume
  );
}

export function createCheckedUtterance(
  text: string,
  option: VoiceOption | null | undefined,
  speed: number,
  volume: number,
  policy: SpeechVoiceResolutionPolicy = {}
): {
  resolution: SpeechVoiceResolution;
  utterance: SpeechSynthesisUtterance | null;
} {
  const resolution = resolveSpeechVoice(option, policy);
  if (!resolution.ok) {
    return { resolution, utterance: null };
  }
  const utterance = buildUtteranceFromResolvedVoice(
    text,
    resolution.speechVoice,
    resolution.resolvedOption?.language || option?.language,
    speed,
    volume
  );
  return { resolution, utterance };
}

