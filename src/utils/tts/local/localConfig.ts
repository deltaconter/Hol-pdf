import type { RtfCategory, RtfRecommendationLabel } from './localTypes';

/**
 * Interrupteur centralisé permettant de désactiver intégralement
 * la fonctionnalité expérimentale Holpdf Neural Voice.
 */
let neuralVoiceRuntimeEnabled = true;

export function isNeuralVoiceEnabled(): boolean {
  return neuralVoiceRuntimeEnabled;
}

export function setNeuralVoiceEnabled(enabled: boolean): void {
  neuralVoiceRuntimeEnabled = Boolean(enabled);
}

export const NEURAL_CACHE_NAME = 'holpdf-neural-models-v1';
export const NEURAL_METADATA_STORAGE_KEY = 'holpdf_neural_model_meta_v1';
export const NEURAL_COMPUTE_MODE_STORAGE_KEY = 'holpdf_neural_compute_mode_v1';
export const NEURAL_MEMORY_MODE_STORAGE_KEY = 'holpdf_neural_memory_mode_v1';
export const NEURAL_ACTIVE_VOICE_ID = 'ff_siwis';
export const NEURAL_SAMPLE_RATE = 24000;
export const NEURAL_MODEL_FILE_BYTE_LENGTH = 92361116;
export const MAX_LOCAL_SYNTHESIS_CHARS = 600;
export const STANDARD_MAX_FRAGMENT_CHARS = 190;
export const LOW_MEMORY_MAX_FRAGMENT_CHARS = 120;
export const DEFAULT_LOCAL_SPEED = 1.0;
export const DEFAULT_LOCAL_VOLUME = 0.9;
export const DEFAULT_GENERATION_TIMEOUT_MS = 180000;
export const QUICK_TEST_EXTRACT_ID = 'quick-test';
export const QUICK_TEST_PHRASE_FR = 'Bonjour Holsen. Bienvenue dans Holpdf.';
export const GENERATION_WAIT_THRESHOLDS_MS = {
  preparing: 5000,
  generatingLocally: 15000,
  takingLonger: 30000,
  suggestWasmFallback: 45000,
} as const;

export interface NeuralDemoExtract {
  id: 'narration' | 'dialogue' | 'educational';
  label: string;
  title: string;
  text: string;
}

export const NEURAL_DEMO_EXTRACTS: NeuralDemoExtract[] = [
  {
    id: 'narration',
    label: 'Narration',
    title: 'Extrait 1 — Narration',
    text: "Le soleil venait à peine de se lever lorsque la ville commença doucement à reprendre vie. Dans cette lumière encore fragile, chaque rue semblait raconter une histoire différente.",
  },
  {
    id: 'dialogue',
    label: 'Dialogue',
    title: 'Extrait 2 — Dialogue',
    text: "Tu crois vraiment que nous allons réussir ? demanda-t-elle. Il sourit quelques secondes avant de répondre : nous avons déjà fait le plus difficile. Nous avons commencé.",
  },
  {
    id: 'educational',
    label: 'Éducatif',
    title: 'Extrait 3 — Document éducatif',
    text: "L'intelligence artificielle permet à certaines machines d'analyser des informations, de reconnaître des structures et d'effectuer des tâches complexes.",
  },
];

export const RTF_THRESHOLDS = {
  veryFavorableMax: 0.5,
  favorableMax: 0.8,
  watchMax: 1.0,
};

export function assessRtf(rtf: number): RtfCategory {
  if (!Number.isFinite(rtf) || rtf < 0) {
    return 'Risque d’interruptions';
  }
  if (rtf < RTF_THRESHOLDS.veryFavorableMax) {
    return 'Très favorable';
  }
  if (rtf < RTF_THRESHOLDS.favorableMax) {
    return 'Favorable';
  }
  if (rtf <= RTF_THRESHOLDS.watchMax) {
    return 'À surveiller';
  }
  return 'Risque d’interruptions';
}

export function getRtfRecommendationLabel(rtf: number): RtfRecommendationLabel {
  if (!Number.isFinite(rtf) || rtf < 0) {
    return 'Préparation audio recommandée';
  }
  if (rtf < RTF_THRESHOLDS.veryFavorableMax) {
    return 'Excellent pour la lecture continue';
  }
  if (rtf < RTF_THRESHOLDS.favorableMax) {
    return 'Favorable';
  }
  if (rtf <= RTF_THRESHOLDS.watchMax) {
    return 'Lecture continue à surveiller';
  }
  return 'Préparation audio recommandée';
}
