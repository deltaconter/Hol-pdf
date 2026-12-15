import { NEURAL_ACTIVE_VOICE_ID, NEURAL_SAMPLE_RATE } from './localConfig';
import type { ModelArtifactDescriptor, ModelManifest, NeuralBackend } from './localTypes';

export const KOKORO_MODEL_ID = 'onnx-community/Kokoro-82M-v1.0-ONNX';
export const KOKORO_MODEL_VERSION = '1.0';
export const KOKORO_MODEL_REVISION = '1939ad2a8e416c0acfeecc08a694d14ef25f2231';

export const ORT_PINNED_VERSION = '1.31.1';
export const UCCHARAN_PINNED_VERSION = '1.2.2';
export const NEURAL_RUNTIME_VERSION_TAG = `ort-${ORT_PINNED_VERSION}-ucc-${UCCHARAN_PINNED_VERSION}`;
export const NEURAL_RUNTIME_BASE_PATH = `/neural-runtime/${NEURAL_RUNTIME_VERSION_TAG}/`;
export const NEURAL_ENGINE_VERSION_LABEL = `onnxruntime-web@${ORT_PINNED_VERSION} / uccharan@${UCCHARAN_PINNED_VERSION}`;

const HF_BASE_URL = `https://huggingface.co/${KOKORO_MODEL_ID}/resolve/${KOKORO_MODEL_REVISION}`;

export const KOKORO_V1_ARTIFACTS: ModelArtifactDescriptor[] = [
  {
    id: 'kokoro-model-q8',
    label: 'Modèle Kokoro-82M quantifié (q8 / INT8)',
    kind: 'model',
    url: `${HF_BASE_URL}/onnx/model_quantized.onnx`,
    cacheKey: `${HF_BASE_URL}/onnx/model_quantized.onnx`,
    sizeBytes: 92361116,
    sha256: 'fbae9257e1e05ffc727e951ef9b9c98418e6d79f1c9b6b13bd59f5c9028a1478',
    requiredForOffline: true,
    backend: 'all',
  },
  {
    id: 'voice-ff-siwis',
    label: 'Voix française ff_siwis (embeddings)',
    kind: 'voice',
    url: `${HF_BASE_URL}/voices/ff_siwis.bin`,
    cacheKey: `${HF_BASE_URL}/voices/ff_siwis.bin`,
    sizeBytes: 522240,
    sha256: 'a35f5675ad08948e326ae75fd0ea16ba5d0042e4f76b5f3d1df77d0a48c54861',
    requiredForOffline: true,
    backend: 'all',
  },
  {
    id: 'kokoro-tokenizer',
    label: 'Tokenizer phonémique Kokoro',
    kind: 'tokenizer',
    url: `${HF_BASE_URL}/tokenizer.json`,
    cacheKey: `${HF_BASE_URL}/tokenizer.json`,
    sizeBytes: 3497,
    sha256: null,
    requiredForOffline: true,
    backend: 'all',
  },
  {
    id: 'kokoro-config',
    label: 'Configuration du modèle',
    kind: 'config',
    url: `${HF_BASE_URL}/config.json`,
    cacheKey: `${HF_BASE_URL}/config.json`,
    sizeBytes: 44,
    sha256: null,
    requiredForOffline: true,
    backend: 'all',
  },
  {
    id: 'uccharan-fr-pack',
    label: 'Dictionnaire phonétique français (fr.ucd)',
    kind: 'phonemizer-data',
    url: `${NEURAL_RUNTIME_BASE_PATH}fr.ucd`,
    cacheKey: `${NEURAL_RUNTIME_BASE_PATH}fr.ucd`,
    sizeBytes: 181277,
    sha256: 'f09e6d36ebf29950099d3df4b4587ce9409b68f52085d700b6418ba11ca2dec9',
    requiredForOffline: true,
    backend: 'all',
  },
  {
    id: 'uccharan-wasm',
    label: 'Moteur phonétique local (WASM)',
    kind: 'phonemizer-wasm',
    url: `${NEURAL_RUNTIME_BASE_PATH}uccharan_wasm_bg.wasm`,
    cacheKey: `${NEURAL_RUNTIME_BASE_PATH}uccharan_wasm_bg.wasm`,
    sizeBytes: 2838956,
    sha256: '7b4f782e3b2c82c9ea6cd65f5d1fa89c6b72aa21120f64b7eada644aebf2e220',
    requiredForOffline: true,
    backend: 'all',
  },
  {
    id: 'ort-wasm-simd',
    label: 'Runtime ONNX WebAssembly (SIMD)',
    kind: 'ort-wasm',
    url: `${NEURAL_RUNTIME_BASE_PATH}ort-wasm-simd-threaded.wasm`,
    cacheKey: `${NEURAL_RUNTIME_BASE_PATH}ort-wasm-simd-threaded.wasm`,
    sizeBytes: 14848852,
    sha256: '4b884c203b0fa48d057be3332c65513ff85aa3c5bddd6946acc0fab7ecda001d',
    requiredForOffline: true,
    backend: 'wasm',
  },
  {
    id: 'ort-wasm-glue',
    label: 'Chargeur ONNX WebAssembly',
    kind: 'ort-glue',
    url: `${NEURAL_RUNTIME_BASE_PATH}ort-wasm-simd-threaded.mjs`,
    cacheKey: `${NEURAL_RUNTIME_BASE_PATH}ort-wasm-simd-threaded.mjs`,
    sizeBytes: 24738,
    sha256: '30ed0b5cd1182ede931fea448afb567d4dc705ec957af09f108a2be5f770dac3',
    requiredForOffline: true,
    backend: 'wasm',
  },
  {
    id: 'ort-webgpu-wasm',
    label: 'Runtime ONNX WebGPU / Asyncify (WASM)',
    kind: 'ort-wasm',
    url: `${NEURAL_RUNTIME_BASE_PATH}ort-wasm-simd-threaded.asyncify.wasm`,
    cacheKey: `${NEURAL_RUNTIME_BASE_PATH}ort-wasm-simd-threaded.asyncify.wasm`,
    sizeBytes: 28747738,
    sha256: 'ca319e9539cd0f1e291cf56074760121eaf39650f5dbf84b6e52c07f4b2944ec',
    requiredForOffline: true,
    backend: 'webgpu',
  },
  {
    id: 'ort-webgpu-glue',
    label: 'Chargeur ONNX WebGPU / Asyncify',
    kind: 'ort-glue',
    url: `${NEURAL_RUNTIME_BASE_PATH}ort-wasm-simd-threaded.asyncify.mjs`,
    cacheKey: `${NEURAL_RUNTIME_BASE_PATH}ort-wasm-simd-threaded.asyncify.mjs`,
    sizeBytes: 53457,
    sha256: '59cf781530e1a16df2a291d78798e3ec1152467edaec402d6f9599d85047c302',
    requiredForOffline: true,
    backend: 'webgpu',
  },
];

export const KOKORO_V1_MANIFEST: ModelManifest = {
  id: KOKORO_MODEL_ID,
  displayName: 'Kokoro-82M v1.0 (ONNX quantifié q8)',
  version: KOKORO_MODEL_VERSION,
  revision: KOKORO_MODEL_REVISION,
  quantization: 'q8',
  quantizationLabel: 'INT8 / q8 (recommandé mobile & navigateur)',
  supportedBackends: ['webgpu', 'wasm'],
  supportedLanguages: ['fr-FR'],
  voice: {
    id: NEURAL_ACTIVE_VOICE_ID,
    displayName: 'Siwis (Français · Neuronale)',
    language: 'fr-FR',
    gender: 'Femme',
    qualityGrade: 'B-',
    license: 'Apache-2.0 / CC BY 4.0 (corpus SIWIS)',
    attributionUrl: 'https://datashare.ed.ac.uk/handle/10283/2353',
    sampleRate: NEURAL_SAMPLE_RATE,
  },
  sampleRate: NEURAL_SAMPLE_RATE,
  licenses: {
    model: 'Apache-2.0 (hexgrad/Kokoro-82M & onnx-community/Kokoro-82M-v1.0-ONNX)',
    voice: 'Apache-2.0 / CC BY 4.0 (SIWIS French Speech Synthesis Database)',
    runtime: 'MIT (onnxruntime-web)',
    phonemizer: 'Apache-2.0 (uccharan)',
  },
  artifacts: KOKORO_V1_ARTIFACTS,
  supportsPartialResume: false,
};

export function getArtifactsForBackend(
  backend: NeuralBackend,
  manifest: ModelManifest = KOKORO_V1_MANIFEST
): ModelArtifactDescriptor[] {
  const effectiveBackend = backend === 'webgpu' ? 'webgpu' : 'wasm';
  return manifest.artifacts.filter(
    (artifact) =>
      artifact.backend === 'all' ||
      artifact.backend === undefined ||
      artifact.backend === effectiveBackend
  );
}

export function getCommonArtifacts(
  manifest: ModelManifest = KOKORO_V1_MANIFEST
): ModelArtifactDescriptor[] {
  return manifest.artifacts.filter(
    (artifact) => artifact.backend === 'all' || artifact.backend === undefined
  );
}

export function getManifestKnownTotalBytes(
  backend: NeuralBackend = 'wasm',
  manifest: ModelManifest = KOKORO_V1_MANIFEST
): number | null {
  const artifacts = getArtifactsForBackend(backend, manifest);
  if (artifacts.length === 0) return null;
  let total = 0;
  for (const artifact of artifacts) {
    if (typeof artifact.sizeBytes !== 'number' || !Number.isFinite(artifact.sizeBytes)) {
      return null;
    }
    total += artifact.sizeBytes;
  }
  return total;
}

export function getModelWeightsOnlyBytes(manifest: ModelManifest = KOKORO_V1_MANIFEST): number | null {
  let total = 0;
  for (const artifact of manifest.artifacts) {
    if (artifact.kind === 'ort-wasm' || artifact.kind === 'ort-glue') continue;
    if (typeof artifact.sizeBytes !== 'number' || !Number.isFinite(artifact.sizeBytes)) {
      return null;
    }
    total += artifact.sizeBytes;
  }
  return total;
}

export function formatBytesHuman(bytes: number | null | undefined): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) {
    return 'Taille inconnue';
  }
  if (bytes < 1024) return `${bytes} o`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} Ko`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(1)} Mo`;
  return `${(mb / 1024).toFixed(2)} Go`;
}
