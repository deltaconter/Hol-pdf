import type { VoiceOption } from '../../../../types';
import type { RemoteVoice } from '../RemoteTypes';

/**
 * HolPdf-owned independent voice catalog.
 *
 * Design rules:
 * - Every voice carries a vendor-independent HolPdf identifier (`holpdf-<lang>-<name>`).
 * - `holpdf-fr-lucie` maps to Kokoro `ff_siwis` when using a Kokoro-backed provider.
 * - `holpdf-fr-thomas` stays strictly `available: false` until a genuine male French
 *   voice is integrated (never simulated by pitching Lucie down).
 * - Contains the 8 real Kokoro-82M v1.0 language families (with 49+ verified voices
 *   depending on whether en-US & en-GB are grouped as English): zero invented voices.
 */
interface VoiceSeed {
  id: string;
  displayName: string;
  language: string;
  languageLabel: string;
  baseLang: string;
  region: string | null;
  gender: 'Femme' | 'Homme' | 'Neutre';
  providerVoiceId: string;
  providerLanguage: string;
  available?: boolean;
  unavailableReason?: string;
}

const KOKORO_VOICE_SEEDS: VoiceSeed[] = [
  // French (fr-FR)
  {
    id: 'holpdf-fr-lucie',
    displayName: 'Lucie',
    language: 'fr-FR',
    languageLabel: 'Français',
    baseLang: 'fr',
    region: 'FR',
    gender: 'Femme',
    providerVoiceId: 'ff_siwis',
    providerLanguage: 'French',
  },
  {
    id: 'holpdf-fr-thomas',
    displayName: 'Thomas',
    language: 'fr-FR',
    languageLabel: 'Français',
    baseLang: 'fr',
    region: 'FR',
    gender: 'Homme',
    providerVoiceId: '',
    providerLanguage: 'French',
    available: false,
    unavailableReason:
      'Voix masculine française non disponible pour le moment. Aucune voix modifiée artificiellement n’est proposée.',
  },

  // English — American (en-US) — 11 female + 9 male = 20
  { id: 'holpdf-en-us-heart', displayName: 'Heart', language: 'en-US', languageLabel: 'Anglais (US)', baseLang: 'en', region: 'US', gender: 'Femme', providerVoiceId: 'af_heart', providerLanguage: 'American English' },
  { id: 'holpdf-en-us-alloy', displayName: 'Alloy', language: 'en-US', languageLabel: 'Anglais (US)', baseLang: 'en', region: 'US', gender: 'Femme', providerVoiceId: 'af_alloy', providerLanguage: 'American English' },
  { id: 'holpdf-en-us-aoede', displayName: 'Aoede', language: 'en-US', languageLabel: 'Anglais (US)', baseLang: 'en', region: 'US', gender: 'Femme', providerVoiceId: 'af_aoede', providerLanguage: 'American English' },
  { id: 'holpdf-en-us-bella', displayName: 'Bella', language: 'en-US', languageLabel: 'Anglais (US)', baseLang: 'en', region: 'US', gender: 'Femme', providerVoiceId: 'af_bella', providerLanguage: 'American English' },
  { id: 'holpdf-en-us-jessica', displayName: 'Jessica', language: 'en-US', languageLabel: 'Anglais (US)', baseLang: 'en', region: 'US', gender: 'Femme', providerVoiceId: 'af_jessica', providerLanguage: 'American English' },
  { id: 'holpdf-en-us-kore', displayName: 'Kore', language: 'en-US', languageLabel: 'Anglais (US)', baseLang: 'en', region: 'US', gender: 'Femme', providerVoiceId: 'af_kore', providerLanguage: 'American English' },
  { id: 'holpdf-en-us-nicole', displayName: 'Nicole', language: 'en-US', languageLabel: 'Anglais (US)', baseLang: 'en', region: 'US', gender: 'Femme', providerVoiceId: 'af_nicole', providerLanguage: 'American English' },
  { id: 'holpdf-en-us-nova', displayName: 'Nova', language: 'en-US', languageLabel: 'Anglais (US)', baseLang: 'en', region: 'US', gender: 'Femme', providerVoiceId: 'af_nova', providerLanguage: 'American English' },
  { id: 'holpdf-en-us-river', displayName: 'River', language: 'en-US', languageLabel: 'Anglais (US)', baseLang: 'en', region: 'US', gender: 'Femme', providerVoiceId: 'af_river', providerLanguage: 'American English' },
  { id: 'holpdf-en-us-sarah', displayName: 'Sarah', language: 'en-US', languageLabel: 'Anglais (US)', baseLang: 'en', region: 'US', gender: 'Femme', providerVoiceId: 'af_sarah', providerLanguage: 'American English' },
  { id: 'holpdf-en-us-sky', displayName: 'Sky', language: 'en-US', languageLabel: 'Anglais (US)', baseLang: 'en', region: 'US', gender: 'Femme', providerVoiceId: 'af_sky', providerLanguage: 'American English' },
  { id: 'holpdf-en-us-adam', displayName: 'Adam', language: 'en-US', languageLabel: 'Anglais (US)', baseLang: 'en', region: 'US', gender: 'Homme', providerVoiceId: 'am_adam', providerLanguage: 'American English' },
  { id: 'holpdf-en-us-echo', displayName: 'Echo', language: 'en-US', languageLabel: 'Anglais (US)', baseLang: 'en', region: 'US', gender: 'Homme', providerVoiceId: 'am_echo', providerLanguage: 'American English' },
  { id: 'holpdf-en-us-eric', displayName: 'Eric', language: 'en-US', languageLabel: 'Anglais (US)', baseLang: 'en', region: 'US', gender: 'Homme', providerVoiceId: 'am_eric', providerLanguage: 'American English' },
  { id: 'holpdf-en-us-fenrir', displayName: 'Fenrir', language: 'en-US', languageLabel: 'Anglais (US)', baseLang: 'en', region: 'US', gender: 'Homme', providerVoiceId: 'am_fenrir', providerLanguage: 'American English' },
  { id: 'holpdf-en-us-liam', displayName: 'Liam', language: 'en-US', languageLabel: 'Anglais (US)', baseLang: 'en', region: 'US', gender: 'Homme', providerVoiceId: 'am_liam', providerLanguage: 'American English' },
  { id: 'holpdf-en-us-michael', displayName: 'Michael', language: 'en-US', languageLabel: 'Anglais (US)', baseLang: 'en', region: 'US', gender: 'Homme', providerVoiceId: 'am_michael', providerLanguage: 'American English' },
  { id: 'holpdf-en-us-onyx', displayName: 'Onyx', language: 'en-US', languageLabel: 'Anglais (US)', baseLang: 'en', region: 'US', gender: 'Homme', providerVoiceId: 'am_onyx', providerLanguage: 'American English' },
  { id: 'holpdf-en-us-puck', displayName: 'Puck', language: 'en-US', languageLabel: 'Anglais (US)', baseLang: 'en', region: 'US', gender: 'Homme', providerVoiceId: 'am_puck', providerLanguage: 'American English' },
  { id: 'holpdf-en-us-santa', displayName: 'Santa', language: 'en-US', languageLabel: 'Anglais (US)', baseLang: 'en', region: 'US', gender: 'Homme', providerVoiceId: 'am_santa', providerLanguage: 'American English' },

  // English — British (en-GB) — 4 female + 4 male = 8
  { id: 'holpdf-en-gb-alice', displayName: 'Alice', language: 'en-GB', languageLabel: 'Anglais (UK)', baseLang: 'en', region: 'GB', gender: 'Femme', providerVoiceId: 'bf_alice', providerLanguage: 'British English' },
  { id: 'holpdf-en-gb-emma', displayName: 'Emma', language: 'en-GB', languageLabel: 'Anglais (UK)', baseLang: 'en', region: 'GB', gender: 'Femme', providerVoiceId: 'bf_emma', providerLanguage: 'British English' },
  { id: 'holpdf-en-gb-isabella', displayName: 'Isabella', language: 'en-GB', languageLabel: 'Anglais (UK)', baseLang: 'en', region: 'GB', gender: 'Femme', providerVoiceId: 'bf_isabella', providerLanguage: 'British English' },
  { id: 'holpdf-en-gb-lily', displayName: 'Lily', language: 'en-GB', languageLabel: 'Anglais (UK)', baseLang: 'en', region: 'GB', gender: 'Femme', providerVoiceId: 'bf_lily', providerLanguage: 'British English' },
  { id: 'holpdf-en-gb-daniel', displayName: 'Daniel', language: 'en-GB', languageLabel: 'Anglais (UK)', baseLang: 'en', region: 'GB', gender: 'Homme', providerVoiceId: 'bm_daniel', providerLanguage: 'British English' },
  { id: 'holpdf-en-gb-fable', displayName: 'Fable', language: 'en-GB', languageLabel: 'Anglais (UK)', baseLang: 'en', region: 'GB', gender: 'Homme', providerVoiceId: 'bm_fable', providerLanguage: 'British English' },
  { id: 'holpdf-en-gb-george', displayName: 'George', language: 'en-GB', languageLabel: 'Anglais (UK)', baseLang: 'en', region: 'GB', gender: 'Homme', providerVoiceId: 'bm_george', providerLanguage: 'British English' },
  { id: 'holpdf-en-gb-lewis', displayName: 'Lewis', language: 'en-GB', languageLabel: 'Anglais (UK)', baseLang: 'en', region: 'GB', gender: 'Homme', providerVoiceId: 'bm_lewis', providerLanguage: 'British English' },

  // Spanish (es-ES) — 3
  { id: 'holpdf-es-dora', displayName: 'Dora', language: 'es-ES', languageLabel: 'Espagnol', baseLang: 'es', region: 'ES', gender: 'Femme', providerVoiceId: 'ef_dora', providerLanguage: 'Spanish' },
  { id: 'holpdf-es-alex', displayName: 'Alex', language: 'es-ES', languageLabel: 'Espagnol', baseLang: 'es', region: 'ES', gender: 'Homme', providerVoiceId: 'em_alex', providerLanguage: 'Spanish' },
  { id: 'holpdf-es-santa', displayName: 'Santa (ES)', language: 'es-ES', languageLabel: 'Espagnol', baseLang: 'es', region: 'ES', gender: 'Homme', providerVoiceId: 'em_santa', providerLanguage: 'Spanish' },

  // Italian (it-IT) — 2
  { id: 'holpdf-it-sara', displayName: 'Sara', language: 'it-IT', languageLabel: 'Italien', baseLang: 'it', region: 'IT', gender: 'Femme', providerVoiceId: 'if_sara', providerLanguage: 'Italian' },
  { id: 'holpdf-it-nicola', displayName: 'Nicola', language: 'it-IT', languageLabel: 'Italien', baseLang: 'it', region: 'IT', gender: 'Homme', providerVoiceId: 'im_nicola', providerLanguage: 'Italian' },

  // Portuguese (pt-BR) — 3
  { id: 'holpdf-pt-dora', displayName: 'Dora (PT)', language: 'pt-BR', languageLabel: 'Portugais (BR)', baseLang: 'pt', region: 'BR', gender: 'Femme', providerVoiceId: 'pf_dora', providerLanguage: 'Brazilian Portuguese' },
  { id: 'holpdf-pt-alex', displayName: 'Alex (PT)', language: 'pt-BR', languageLabel: 'Portugais (BR)', baseLang: 'pt', region: 'BR', gender: 'Homme', providerVoiceId: 'pm_alex', providerLanguage: 'Brazilian Portuguese' },
  { id: 'holpdf-pt-santa', displayName: 'Santa (PT)', language: 'pt-BR', languageLabel: 'Portugais (BR)', baseLang: 'pt', region: 'BR', gender: 'Homme', providerVoiceId: 'pm_santa', providerLanguage: 'Brazilian Portuguese' },

  // Hindi (hi-IN) — 4
  { id: 'holpdf-hi-alpha', displayName: 'Alpha (HI)', language: 'hi-IN', languageLabel: 'Hindi', baseLang: 'hi', region: 'IN', gender: 'Femme', providerVoiceId: 'hf_alpha', providerLanguage: 'Hindi' },
  { id: 'holpdf-hi-beta', displayName: 'Beta (HI)', language: 'hi-IN', languageLabel: 'Hindi', baseLang: 'hi', region: 'IN', gender: 'Femme', providerVoiceId: 'hf_beta', providerLanguage: 'Hindi' },
  { id: 'holpdf-hi-omega', displayName: 'Omega (HI)', language: 'hi-IN', languageLabel: 'Hindi', baseLang: 'hi', region: 'IN', gender: 'Homme', providerVoiceId: 'hm_omega', providerLanguage: 'Hindi' },
  { id: 'holpdf-hi-psi', displayName: 'Psi (HI)', language: 'hi-IN', languageLabel: 'Hindi', baseLang: 'hi', region: 'IN', gender: 'Homme', providerVoiceId: 'hm_psi', providerLanguage: 'Hindi' },

  // Japanese (ja-JP) — 5
  { id: 'holpdf-ja-alpha', displayName: 'Alpha (JA)', language: 'ja-JP', languageLabel: 'Japonais', baseLang: 'ja', region: 'JP', gender: 'Femme', providerVoiceId: 'jf_alpha', providerLanguage: 'Japanese' },
  { id: 'holpdf-ja-gongitsune', displayName: 'Gongitsune', language: 'ja-JP', languageLabel: 'Japonais', baseLang: 'ja', region: 'JP', gender: 'Femme', providerVoiceId: 'jf_gongitsune', providerLanguage: 'Japanese' },
  { id: 'holpdf-ja-nezumi', displayName: 'Nezumi', language: 'ja-JP', languageLabel: 'Japonais', baseLang: 'ja', region: 'JP', gender: 'Femme', providerVoiceId: 'jf_nezumi', providerLanguage: 'Japanese' },
  { id: 'holpdf-ja-tebukuro', displayName: 'Tebukuro', language: 'ja-JP', languageLabel: 'Japonais', baseLang: 'ja', region: 'JP', gender: 'Femme', providerVoiceId: 'jf_tebukuro', providerLanguage: 'Japanese' },
  { id: 'holpdf-ja-kumo', displayName: 'Kumo', language: 'ja-JP', languageLabel: 'Japonais', baseLang: 'ja', region: 'JP', gender: 'Homme', providerVoiceId: 'jm_kumo', providerLanguage: 'Japanese' },

  // Mandarin Chinese (zh-CN) — 3 verified core voices? No: official Kokoro v1.0 has 8 Mandarin voices.
  { id: 'holpdf-zh-xiaobei', displayName: 'Xiaobei', language: 'zh-CN', languageLabel: 'Chinois (Mandarin)', baseLang: 'zh', region: 'CN', gender: 'Femme', providerVoiceId: 'zf_xiaobei', providerLanguage: 'Mandarin Chinese' },
  { id: 'holpdf-zh-xiaoni', displayName: 'Xiaoni', language: 'zh-CN', languageLabel: 'Chinois (Mandarin)', baseLang: 'zh', region: 'CN', gender: 'Femme', providerVoiceId: 'zf_xiaoni', providerLanguage: 'Mandarin Chinese' },
  { id: 'holpdf-zh-xiaoxiao', displayName: 'Xiaoxiao', language: 'zh-CN', languageLabel: 'Chinois (Mandarin)', baseLang: 'zh', region: 'CN', gender: 'Femme', providerVoiceId: 'zf_xiaoxiao', providerLanguage: 'Mandarin Chinese' },
  { id: 'holpdf-zh-xiaoyi', displayName: 'Xiaoyi', language: 'zh-CN', languageLabel: 'Chinois (Mandarin)', baseLang: 'zh', region: 'CN', gender: 'Femme', providerVoiceId: 'zf_xiaoyi', providerLanguage: 'Mandarin Chinese' },
  { id: 'holpdf-zh-yunjian', displayName: 'Yunjian', language: 'zh-CN', languageLabel: 'Chinois (Mandarin)', baseLang: 'zh', region: 'CN', gender: 'Homme', providerVoiceId: 'zm_yunjian', providerLanguage: 'Mandarin Chinese' },
  { id: 'holpdf-zh-yunxi', displayName: 'Yunxi', language: 'zh-CN', languageLabel: 'Chinois (Mandarin)', baseLang: 'zh', region: 'CN', gender: 'Homme', providerVoiceId: 'zm_yunxi', providerLanguage: 'Mandarin Chinese' },
  { id: 'holpdf-zh-yunxia', displayName: 'Yunxia', language: 'zh-CN', languageLabel: 'Chinois (Mandarin)', baseLang: 'zh', region: 'CN', gender: 'Homme', providerVoiceId: 'zm_yunxia', providerLanguage: 'Mandarin Chinese' },
  { id: 'holpdf-zh-yunyang', displayName: 'Yunyang', language: 'zh-CN', languageLabel: 'Chinois (Mandarin)', baseLang: 'zh', region: 'CN', gender: 'Homme', providerVoiceId: 'zm_yunyang', providerLanguage: 'Mandarin Chinese' },
];

export const REMOTE_VOICE_CATALOG: RemoteVoice[] = KOKORO_VOICE_SEEDS.map((seed) => ({
  id: seed.id,
  displayName: seed.displayName,
  language: seed.language,
  languageLabel: seed.languageLabel,
  baseLang: seed.baseLang,
  region: seed.region,
  gender: seed.gender,
  available: seed.available !== false,
  unavailableReason: seed.unavailableReason,
  providerVoiceId: seed.providerVoiceId || undefined,
  providerLanguage: seed.providerLanguage,
  modelFamily: 'kokoro-82m-v1.0',
  license: 'Apache-2.0',
}));

export function getRemoteVoiceCatalog(options?: {
  includeUnavailable?: boolean;
  language?: string;
}): RemoteVoice[] {
  const includeUnavailable = options?.includeUnavailable ?? true;
  const langFilter = (options?.language || '').trim().toLowerCase();

  return REMOTE_VOICE_CATALOG.filter((voice) => {
    if (!includeUnavailable && !voice.available) return false;
    if (langFilter && langFilter !== 'all') {
      return (
        voice.baseLang === langFilter ||
        voice.language.toLowerCase() === langFilter
      );
    }
    return true;
  }).map((v) => ({ ...v }));
}

export function getRemoteVoiceById(
  voiceId: string | null | undefined,
  catalog: RemoteVoice[] = REMOTE_VOICE_CATALOG
): RemoteVoice | null {
  if (!voiceId) return null;
  const clean = voiceId.trim().toLowerCase();
  return (
    catalog.find(
      (v) =>
        v.id.toLowerCase() === clean ||
        (v.providerVoiceId && v.providerVoiceId.toLowerCase() === clean)
    ) || null
  );
}

export function getDefaultRemoteVoiceOption(): VoiceOption {
  const lucie = getRemoteVoiceById('holpdf-fr-lucie') || REMOTE_VOICE_CATALOG[0];
  return remoteVoiceToVoiceOption(lucie);
}

export function remoteVoiceToVoiceOption(voice: RemoteVoice): VoiceOption {
  return {
    id: voice.id,
    name: voice.displayName,
    gender: voice.gender === 'Homme' ? 'Homme' : voice.gender === 'Femme' ? 'Femme' : undefined,
    language: voice.language,
    tone: 'Naturelle',
    rate: 1,
    pitch: 1,
    isPremiumOnly: false,
    isGeminiHd: false,
    engine: 'remote',
  };
}

export function isRemoteVoiceId(voiceId: string | null | undefined): boolean {
  if (!voiceId) return false;
  return voiceId.trim().toLowerCase().startsWith('holpdf-');
}
