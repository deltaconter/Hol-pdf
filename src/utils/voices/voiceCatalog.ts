import type { VoiceOption } from '../../types';
import {
  ensureVoicesLoaded,
  getAllBrowserVoices,
  subscribeToVoices,
} from '../browserVoices';
import { classifyVoice } from './voiceClassifier';
import { loadVoicePreferences } from './voicePreferences';
import type {
  NormalizedVoice,
  SmartVoicePreferencesState,
  VoiceCatalogFilter,
} from './voiceTypes';

const LANGUAGE_LABELS: Record<string, string> = {
  fr: 'Français',
  en: 'Anglais',
  es: 'Espagnol',
  de: 'Allemand',
  it: 'Italien',
  pt: 'Portugais',
  ar: 'Arabe',
  nl: 'Néerlandais',
  ru: 'Russe',
  zh: 'Chinois',
  ja: 'Japonais',
  ko: 'Coréen',
};

const REGION_LABELS: Record<string, string> = {
  FR: 'France',
  CA: 'Canada',
  BE: 'Belgique',
  CH: 'Suisse',
  CD: 'RD Congo',
  LU: 'Luxembourg',
  MC: 'Monaco',
  SN: 'Sénégal',
  CI: "Côte d'Ivoire",
  US: 'États-Unis',
  GB: 'Royaume-Uni',
  UK: 'Royaume-Uni',
  AU: 'Australie',
  IE: 'Irlande',
  ES: 'Espagne',
  MX: 'Mexique',
  AR: 'Argentine',
  DE: 'Allemagne',
  AT: 'Autriche',
  IT: 'Italie',
  BR: 'Brésil',
  PT: 'Portugal',
};

export interface RawSpeechVoiceLike {
  voiceURI?: string;
  name?: string;
  lang?: string;
  localService?: boolean;
  default?: boolean;
}

const LANGUAGE_NAME_ALIASES: Record<string, string> = {
  français: 'fr',
  francais: 'fr',
  french: 'fr',
  anglais: 'en',
  english: 'en',
  espagnol: 'es',
  espanol: 'es',
  spanish: 'es',
  español: 'es',
  allemand: 'de',
  german: 'de',
  deutsch: 'de',
  italien: 'it',
  italian: 'it',
  italiano: 'it',
  portugais: 'pt',
  portuguese: 'pt',
  português: 'pt',
  arabe: 'ar',
  arabic: 'ar',
  néerlandais: 'nl',
  neerlandais: 'nl',
  dutch: 'nl',
  nederlands: 'nl',
  russe: 'ru',
  russian: 'ru',
  chinois: 'zh',
  chinese: 'zh',
  japonais: 'ja',
  japanese: 'ja',
  coréen: 'ko',
  coreen: 'ko',
  korean: 'ko',
};

export function normalizeBcp47Tag(rawLang?: string | null): {
  lang: string;
  baseLang: string;
  region: string | null;
} {
  const cleaned = (rawLang || '').trim().replace(/_/g, '-');
  if (!cleaned) {
    return { lang: 'und', baseLang: 'und', region: null };
  }

  const alias = LANGUAGE_NAME_ALIASES[cleaned.toLowerCase()];
  if (alias) {
    return { lang: alias, baseLang: alias, region: null };
  }

  const parts = cleaned.split('-').filter(Boolean);
  const rawBase = (parts[0] || 'und').toLowerCase();
  const baseLang = LANGUAGE_NAME_ALIASES[rawBase] || rawBase;

  let region: string | null = null;
  for (let i = 1; i < parts.length; i += 1) {
    const token = parts[i];
    if (/^[a-z]{2}$/i.test(token) || /^\d{3}$/.test(token)) {
      region = token.toUpperCase();
      break;
    }
  }

  const normalizedLang = region ? `${baseLang}-${region}` : baseLang;
  return {
    lang: normalizedLang,
    baseLang,
    region,
  };
}

export function getLanguageDisplayLabel(baseLang: string): string {
  if (!baseLang || baseLang === 'und') return 'Langue non précisée';
  return LANGUAGE_LABELS[baseLang.toLowerCase()] || baseLang.toUpperCase();
}

export function getRegionDisplayLabel(region: string | null): string | null {
  if (!region) return null;
  return REGION_LABELS[region.toUpperCase()] || region.toUpperCase();
}

function isTechnicalVoiceName(name: string): boolean {
  const trimmed = (name || '').trim();
  if (!trimmed) return true;
  if (/^[a-z]{2,3}[-_][a-z]{2,4}$/i.test(trimmed)) return true;
  if (/^(com|org|net)\./i.test(trimmed)) return true;
  if (/^[a-z]{2,3}[-_][a-z]{2,4}([-_][a-z0-9]+)+$/i.test(trimmed)) return true;
  if (/-x-[a-z0-9-]+/i.test(trimmed) && !/\s/.test(trimmed)) return true;
  return false;
}

function stripProviderPrefix(name: string): string {
  const stripped = name.replace(/^(Microsoft|Google|Apple)\s+/i, '').trim();
  if (!stripped) return name.trim();
  return stripped.charAt(0).toUpperCase() + stripped.slice(1);
}

export function buildVoiceCatalogFromRaw(
  rawVoices: RawSpeechVoiceLike[],
  preferences: SmartVoicePreferencesState = loadVoicePreferences()
): NormalizedVoice[] {
  const deduped = new Map<string, RawSpeechVoiceLike>();

  for (const raw of rawVoices || []) {
    const rawName = (raw?.name || '').trim();
    const rawUri = (raw?.voiceURI || '').trim();
    const id = rawUri || rawName;
    if (!id) continue;

    const existing = deduped.get(id);
    if (!existing) {
      deduped.set(id, raw);
    } else {
      // Keep descriptor with explicit default / localService / richer lang info
      const existingScore =
        (existing.default ? 2 : 0) +
        (typeof existing.localService === 'boolean' ? 1 : 0) +
        ((existing.lang || '').includes('-') ? 1 : 0);
      const nextScore =
        (raw.default ? 2 : 0) +
        (typeof raw.localService === 'boolean' ? 1 : 0) +
        ((raw.lang || '').includes('-') ? 1 : 0);
      if (nextScore > existingScore) {
        deduped.set(id, raw);
      }
    }
  }

  const entries = Array.from(deduped.values());
  const strippedCounts = new Map<string, number>();

  const candidates = entries.map((voice) => {
    const rawName = (voice.name || voice.voiceURI || '').trim();
    if (isTechnicalVoiceName(rawName)) {
      return { isTechnical: true, rawName, stripped: rawName };
    }
    const stripped = stripProviderPrefix(rawName);
    const key = stripped.toLowerCase();
    strippedCounts.set(key, (strippedCounts.get(key) || 0) + 1);
    return { isTechnical: false, rawName, stripped };
  });

  const offlineSet = new Set(preferences.offlineVerifiedVoiceIds || []);

  return entries.map((raw, idx) => {
    const rawUri = (raw.voiceURI || '').trim();
    const rawName = (raw.name || rawUri || `Voix ${idx + 1}`).trim();
    const id = rawUri || rawName;
    const { lang, baseLang, region } = normalizeBcp47Tag(raw.lang);
    const languageLabel = getLanguageDisplayLabel(baseLang);
    const regionLabel = getRegionDisplayLabel(region);
    const candidate = candidates[idx];

    let displayName: string;
    if (candidate.isTechnical) {
      displayName = regionLabel
        ? `Voix ${languageLabel} ${idx + 1} (${regionLabel})`
        : `Voix ${languageLabel} ${idx + 1}`;
    } else if ((strippedCounts.get(candidate.stripped.toLowerCase()) || 0) > 1) {
      displayName = candidate.rawName;
    } else {
      displayName = candidate.stripped;
    }

    const localService =
      typeof raw.localService === 'boolean' ? raw.localService : null;

    const classification = classifyVoice({
      name: rawName,
      localService,
      offlineVerified: offlineSet.has(id),
    });

    return {
      id,
      voiceURI: rawUri,
      rawName,
      displayName,
      lang,
      baseLang,
      region,
      languageLabel,
      regionLabel,
      engine: 'browser',
      localService,
      isDefault: Boolean(raw.default),
      classification,
    };
  });
}

export function getSmartVoiceCatalog(
  preferences: SmartVoicePreferencesState = loadVoicePreferences()
): NormalizedVoice[] {
  return buildVoiceCatalogFromRaw(getAllBrowserVoices(), preferences);
}

export async function ensureSmartVoiceCatalogLoaded(
  preferences?: SmartVoicePreferencesState
): Promise<NormalizedVoice[]> {
  await ensureVoicesLoaded();
  return getSmartVoiceCatalog(preferences);
}

export function subscribeSmartVoiceCatalog(
  callback: (catalog: NormalizedVoice[]) => void
): () => void {
  return subscribeToVoices(() => {
    callback(getSmartVoiceCatalog());
  });
}

export function toVoiceOption(voice: NormalizedVoice): VoiceOption {
  return {
    id: voice.id,
    name: voice.displayName,
    tone: voice.classification.declaredTone,
    engine: 'browser',
    isPremiumOnly: false,
    isGeminiHd: false,
    language: voice.lang !== 'und' ? voice.lang : voice.languageLabel,
    rate: 1,
    pitch: 1,
  };
}

export function findCatalogVoiceOptionById(
  voiceId: string | null | undefined,
  catalog: NormalizedVoice[] = getSmartVoiceCatalog()
): VoiceOption | null {
  if (!voiceId || voiceId === 'default') return null;
  const matched = catalog.find(
    (v) => v.id === voiceId || v.voiceURI === voiceId || v.rawName === voiceId
  );
  return matched ? toVoiceOption(matched) : null;
}

export function isVoiceIdAvailable(
  voiceId: string | null | undefined,
  catalog: NormalizedVoice[] = getSmartVoiceCatalog()
): boolean {
  if (!voiceId || voiceId === 'default') return false;
  return catalog.some(
    (v) => v.id === voiceId || v.voiceURI === voiceId || v.rawName === voiceId
  );
}

function normalizeSearchToken(value: string): string {
  return (value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

export function filterVoiceCatalog<T extends { voice: NormalizedVoice; isFavorite?: boolean }>(
  items: T[],
  filter: VoiceCatalogFilter,
  preferences?: SmartVoicePreferencesState
): T[] {
  const favSet = new Set(preferences?.favorites || []);
  const query = normalizeSearchToken(filter.searchQuery || '');
  const langFilter = (filter.language || 'all').toLowerCase();
  const regionFilter = (filter.region || 'all').toUpperCase();
  const originFilter = filter.origin || 'all';

  return items.filter((item) => {
    const v = item.voice;
    const isFav = item.isFavorite ?? favSet.has(v.id);

    if (filter.favoritesOnly && !isFav) {
      return false;
    }

    if (langFilter !== 'all' && v.baseLang !== langFilter) {
      return false;
    }

    if (regionFilter !== 'all' && (v.region || '') !== regionFilter) {
      return false;
    }

    if (originFilter === 'local' && v.classification.locality !== 'local') {
      return false;
    }
    if (originFilter === 'remote' && v.classification.locality !== 'remote') {
      return false;
    }

    if (query) {
      const searchable = normalizeSearchToken(
        [
          v.displayName,
          v.rawName,
          v.languageLabel,
          v.regionLabel || '',
          v.lang,
          v.classification.originLabel,
        ].join(' ')
      );
      if (!searchable.includes(query)) {
        return false;
      }
    }

    return true;
  });
}
