import { ratingToSatisfactionLabel } from './voiceConfig';
import type {
  SmartVoicePreferencesState,
  VoiceRatingRecord,
  VoiceSatisfactionLabel,
} from './voiceTypes';

const PREFS_KEY_PREFIX = 'holpdf_smart_voices_v1_';
const PREFS_VERSION = 1;
const MAX_FAVORITES = 100;
const MAX_RATINGS = 200;
const MAX_DISMISSALS = 100;
const MAX_LANG_PREFS = 50;

let activeUserId: string | null = null;
const memoryFallbackStore = new Map<string, string>();
const preferenceListeners = new Set<(state: SmartVoicePreferencesState) => void>();

function normalizeUserKey(userId: string | null): string {
  const clean = (userId || '').trim();
  return `${PREFS_KEY_PREFIX}${clean || 'anon'}`;
}

function getStorage(): Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> {
  if (
    typeof globalThis !== 'undefined' &&
    'localStorage' in globalThis &&
    globalThis.localStorage &&
    typeof globalThis.localStorage.getItem === 'function'
  ) {
    return globalThis.localStorage;
  }
  return {
    getItem: (key: string) => memoryFallbackStore.get(key) ?? null,
    setItem: (key: string, val: string) => {
      memoryFallbackStore.set(key, val);
    },
    removeItem: (key: string) => {
      memoryFallbackStore.delete(key);
    },
  };
}

export function createEmptyVoicePreferences(): SmartVoicePreferencesState {
  return {
    version: PREFS_VERSION,
    preferredVoiceId: null,
    preferredByLanguage: {},
    favorites: [],
    ratings: {},
    adaptiveSuggestionDismissals: {},
    lastAdaptiveSuggestionAtMs: null,
    offlineVerifiedVoiceIds: [],
  };
}

function sanitizePreferences(raw: unknown): SmartVoicePreferencesState {
  const empty = createEmptyVoicePreferences();
  if (!raw || typeof raw !== 'object') return empty;

  const obj = raw as Record<string, unknown>;
  const favorites = Array.isArray(obj.favorites)
    ? Array.from(
        new Set(obj.favorites.filter((v): v is string => typeof v === 'string' && v.trim().length > 0))
      ).slice(0, MAX_FAVORITES)
    : [];

  const preferredVoiceId =
    typeof obj.preferredVoiceId === 'string' && obj.preferredVoiceId.trim()
      ? obj.preferredVoiceId.trim()
      : null;

  const preferredByLanguage: Record<string, string> = {};
  if (obj.preferredByLanguage && typeof obj.preferredByLanguage === 'object') {
    for (const [k, v] of Object.entries(obj.preferredByLanguage as Record<string, unknown>).slice(
      0,
      MAX_LANG_PREFS
    )) {
      if (typeof k === 'string' && typeof v === 'string' && k.trim() && v.trim()) {
        preferredByLanguage[k.trim().toLowerCase()] = v.trim();
      }
    }
  }

  const ratings: Record<string, VoiceRatingRecord> = {};
  if (obj.ratings && typeof obj.ratings === 'object') {
    for (const [voiceId, rec] of Object.entries(obj.ratings as Record<string, unknown>).slice(
      0,
      MAX_RATINGS
    )) {
      if (!voiceId || !rec || typeof rec !== 'object') continue;
      const rObj = rec as Record<string, unknown>;
      const num = typeof rObj.rating === 'number' ? Math.max(1, Math.min(5, Math.round(rObj.rating))) : null;
      if (num === null) continue;
      const label =
        typeof rObj.label === 'string'
          ? (rObj.label as VoiceSatisfactionLabel)
          : ratingToSatisfactionLabel(num);
      ratings[voiceId] = {
        rating: num,
        label,
        updatedAt: typeof rObj.updatedAt === 'number' ? rObj.updatedAt : Date.now(),
      };
    }
  }

  const adaptiveSuggestionDismissals: Record<string, number> = {};
  if (obj.adaptiveSuggestionDismissals && typeof obj.adaptiveSuggestionDismissals === 'object') {
    for (const [voiceId, until] of Object.entries(
      obj.adaptiveSuggestionDismissals as Record<string, unknown>
    ).slice(0, MAX_DISMISSALS)) {
      if (voiceId && typeof until === 'number' && Number.isFinite(until)) {
        adaptiveSuggestionDismissals[voiceId] = until;
      }
    }
  }

  const offlineVerifiedVoiceIds = Array.isArray(obj.offlineVerifiedVoiceIds)
    ? Array.from(
        new Set(
          obj.offlineVerifiedVoiceIds.filter(
            (v): v is string => typeof v === 'string' && v.trim().length > 0
          )
        )
      ).slice(0, MAX_FAVORITES)
    : [];

  return {
    version: PREFS_VERSION,
    preferredVoiceId,
    preferredByLanguage,
    favorites,
    ratings,
    adaptiveSuggestionDismissals,
    lastAdaptiveSuggestionAtMs:
      typeof obj.lastAdaptiveSuggestionAtMs === 'number' &&
      Number.isFinite(obj.lastAdaptiveSuggestionAtMs)
        ? obj.lastAdaptiveSuggestionAtMs
        : null,
    offlineVerifiedVoiceIds,
  };
}

function notifyPreferenceListeners(state: SmartVoicePreferencesState): void {
  preferenceListeners.forEach((cb) => {
    try {
      cb(state);
    } catch {
      // Ignore subscriber errors
    }
  });
}

export function subscribeVoicePreferences(
  callback: (state: SmartVoicePreferencesState) => void
): () => void {
  preferenceListeners.add(callback);
  return () => {
    preferenceListeners.delete(callback);
  };
}

export function setVoicePreferencesUser(userId: string | null): SmartVoicePreferencesState {
  activeUserId = userId ? userId.trim() || null : null;
  const loaded = loadVoicePreferences();
  notifyPreferenceListeners(loaded);
  return loaded;
}

export function getVoicePreferencesUserId(): string | null {
  return activeUserId;
}

export function loadVoicePreferences(userId: string | null = activeUserId): SmartVoicePreferencesState {
  try {
    const key = normalizeUserKey(userId);
    const raw = getStorage().getItem(key);
    if (!raw) return createEmptyVoicePreferences();
    return sanitizePreferences(JSON.parse(raw));
  } catch {
    return createEmptyVoicePreferences();
  }
}

export function saveVoicePreferences(
  state: SmartVoicePreferencesState,
  userId: string | null = activeUserId
): void {
  const sanitized = sanitizePreferences(state);
  try {
    getStorage().setItem(normalizeUserKey(userId), JSON.stringify(sanitized));
  } catch {
    // Ignore quota/storage errors
  }
  if (userId === activeUserId) {
    notifyPreferenceListeners(sanitized);
  }
}

export function removeStoredVoicePreferences(userId: string): void {
  if (!userId || !userId.trim()) return;
  try {
    getStorage().removeItem(normalizeUserKey(userId));
  } catch {
    // Ignore removal errors
  }
  if (activeUserId === userId.trim()) {
    notifyPreferenceListeners(createEmptyVoicePreferences());
  }
}

export function toggleFavoriteVoice(voiceId: string): boolean {
  const current = loadVoicePreferences();
  const exists = current.favorites.includes(voiceId);
  const favorites = exists
    ? current.favorites.filter((id) => id !== voiceId)
    : [voiceId, ...current.favorites].slice(0, MAX_FAVORITES);

  saveVoicePreferences({
    ...current,
    favorites,
  });
  return !exists;
}

export function setVoiceRating(
  voiceId: string,
  rating: number | null,
  customLabel?: VoiceSatisfactionLabel
): SmartVoicePreferencesState {
  const current = loadVoicePreferences();
  const nextRatings = { ...current.ratings };

  if (rating === null) {
    delete nextRatings[voiceId];
  } else {
    const clamped = Math.max(1, Math.min(5, Math.round(rating)));
    nextRatings[voiceId] = {
      rating: clamped,
      label: customLabel || ratingToSatisfactionLabel(clamped),
      updatedAt: Date.now(),
    };
  }

  const nextState: SmartVoicePreferencesState = {
    ...current,
    ratings: nextRatings,
  };
  saveVoicePreferences(nextState);
  return nextState;
}

export function setPreferredVoice(
  voiceId: string | null,
  languageCode?: string
): SmartVoicePreferencesState {
  const current = loadVoicePreferences();
  const nextPreferredByLang = { ...current.preferredByLanguage };
  if (languageCode && languageCode.trim()) {
    const base = languageCode.trim().replace('_', '-').split('-')[0].toLowerCase();
    if (voiceId) {
      nextPreferredByLang[base] = voiceId;
    } else {
      delete nextPreferredByLang[base];
    }
  }

  const nextState: SmartVoicePreferencesState = {
    ...current,
    preferredVoiceId: voiceId,
    preferredByLanguage: nextPreferredByLang,
  };
  saveVoicePreferences(nextState);
  return nextState;
}

export function markAdaptiveSuggestionShown(nowMs = Date.now()): void {
  const current = loadVoicePreferences();
  saveVoicePreferences({
    ...current,
    lastAdaptiveSuggestionAtMs: nowMs,
  });
}

export function dismissAdaptiveSuggestion(
  voiceId: string,
  durationMs: number,
  nowMs = Date.now()
): void {
  const current = loadVoicePreferences();
  saveVoicePreferences({
    ...current,
    lastAdaptiveSuggestionAtMs: nowMs,
    adaptiveSuggestionDismissals: {
      ...current.adaptiveSuggestionDismissals,
      [voiceId]: nowMs + Math.max(0, durationMs),
    },
  });
}

export function markVoiceOfflineVerified(voiceId: string, verified = true): void {
  const current = loadVoicePreferences();
  const next = verified
    ? Array.from(new Set([...current.offlineVerifiedVoiceIds, voiceId]))
    : current.offlineVerifiedVoiceIds.filter((id) => id !== voiceId);
  saveVoicePreferences({
    ...current,
    offlineVerifiedVoiceIds: next,
  });
}

export function resetVoicePreferencesForTests(): void {
  activeUserId = null;
  memoryFallbackStore.clear();
  try {
    if (
      typeof globalThis !== 'undefined' &&
      'localStorage' in globalThis &&
      globalThis.localStorage
    ) {
      const storage = globalThis.localStorage;
      const keysToDelete: string[] = [];
      for (let i = 0; i < storage.length; i += 1) {
        const k = storage.key(i);
        if (k && k.startsWith(PREFS_KEY_PREFIX)) {
          keysToDelete.push(k);
        }
      }
      keysToDelete.forEach((k) => storage.removeItem(k));
    }
  } catch {
    // Ignore test cleanup errors
  }
}
