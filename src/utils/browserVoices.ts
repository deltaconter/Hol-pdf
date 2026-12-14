import { VoiceOption } from '../types';

export type VoiceQualityLabel = 'Naturelle' | 'Bonne' | 'Standard';

let cachedVoices: SpeechSynthesisVoice[] = [];
let cachedFrenchVoices: SpeechSynthesisVoice[] | null = null;
const listeners = new Set<(voices: SpeechSynthesisVoice[]) => void>();
let voicesChangedBound = false;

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
  if (voicesChangedBound || !hasSpeechSynthesis()) return;
  voicesChangedBound = true;

  const handleVoicesChanged = () => {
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
    if (typeof window.speechSynthesis.addEventListener === 'function') {
      window.speechSynthesis.addEventListener('voiceschanged', handleVoicesChanged);
    } else {
      window.speechSynthesis.onvoiceschanged = handleVoicesChanged;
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
  if (cachedVoices.length > 0) {
    return cachedVoices;
  }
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
    language: 'Français',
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
    language: 'Français',
    rate: 1,
    pitch: 1,
  };
}

export function findSpeechVoice(
  option?: VoiceOption | null
): SpeechSynthesisVoice | null {
  const frenchVoices = getFrenchVoices();
  if (frenchVoices.length === 0) {
    return null;
  }

  if (option?.id && option.id !== 'default') {
    const matched = frenchVoices.find(
      (v) => v.voiceURI === option.id || v.name === option.id
    );
    if (matched) {
      return matched;
    }
  }

  return frenchVoices[0] || null;
}

export function createUtterance(
  text: string,
  option: VoiceOption | null | undefined,
  speed: number,
  volume: number
): SpeechSynthesisUtterance {
  const utterance = new SpeechSynthesisUtterance(text);
  const voice = findSpeechVoice(option);

  if (voice) {
    utterance.voice = voice;
    utterance.lang = voice.lang || 'fr-FR';
  } else {
    utterance.lang = 'fr-FR';
  }

  const normalizedSpeed = Number.isFinite(speed) ? speed : 1.15;
  utterance.rate = Math.max(0.5, Math.min(2, normalizedSpeed));
  utterance.pitch = 1;

  const normalizedVolume = Number.isFinite(volume) ? volume : 0.85;
  utterance.volume = Math.max(0, Math.min(1, normalizedVolume));

  return utterance;
}
