export type NeuralBackend = 'webgpu' | 'wasm' | 'unavailable';

export type NeuralModelStatus =
  | 'not-downloaded'
  | 'downloading'
  | 'incomplete'
  | 'downloaded'
  | 'loading'
  | 'ready'
  | 'error';

export type NeuralOfflineStatus =
  | 'online-only'
  | 'downloaded-unverified'
  | 'offline-verified';

export type NeuralErrorCode =
  | 'incompatible-device'
  | 'init-failed'
  | 'insufficient-storage'
  | 'download-interrupted'
  | 'download-cancelled'
  | 'missing-resource'
  | 'invalid-model'
  | 'voice-unavailable'
  | 'worker-error'
  | 'webgpu-failed'
  | 'out-of-memory'
  | 'generation-failed'
  | 'invalid-audio'
  | 'offline-unavailable'
  | 'disabled';

export interface NeuralErrorInfo {
  code: NeuralErrorCode;
  message: string;
  recoverable: boolean;
  canRetry: boolean;
  canDeleteModel: boolean;
  canFallbackToStandard: boolean;
  cause?: string;
}

export interface StorageEstimateInfo {
  quotaBytes: number | null;
  usageBytes: number | null;
  availableBytes: number | null;
}

export interface DeviceCapabilitiesReport {
  webAssembly: boolean;
  webGpu: boolean;
  webGpuAdapterAvailable: boolean | null;
  webWorkers: boolean;
  audioContext: boolean;
  cacheStorage: boolean;
  indexedDB: boolean;
  crossOriginIsolated: boolean;
  deviceMemoryGb: number | null;
  hardwareConcurrency: number | null;
  storageEstimate: StorageEstimateInfo;
  recommendedBackend: NeuralBackend;
  supportsAnyBackend: boolean;
  checkedAtMs: number;
}

export type ArtifactKind = 'model' | 'voice' | 'tokenizer' | 'config' | 'phonemizer-data' | 'phonemizer-wasm' | 'ort-wasm' | 'ort-glue';

export interface ModelArtifactDescriptor {
  id: string;
  label: string;
  kind: ArtifactKind;
  url: string;
  cacheKey: string;
  sizeBytes: number | null;
  sha256: string | null;
  requiredForOffline: boolean;
  backend?: 'wasm' | 'webgpu' | 'all';
}

export interface NeuralVoiceDescriptor {
  id: string;
  displayName: string;
  language: string;
  gender: 'Femme' | 'Homme';
  qualityGrade: string;
  license: string;
  attributionUrl?: string;
  sampleRate: number;
}

export interface ModelManifest {
  id: string;
  displayName: string;
  version: string;
  revision: string;
  quantization: 'q8' | 'fp16' | 'fp32' | 'q4';
  quantizationLabel: string;
  supportedBackends: Array<'webgpu' | 'wasm'>;
  supportedLanguages: string[];
  voice: NeuralVoiceDescriptor;
  sampleRate: number;
  licenses: {
    model: string;
    voice: string;
    runtime: string;
    phonemizer: string;
  };
  artifacts: ModelArtifactDescriptor[];
  supportsPartialResume: boolean;
}

export interface DownloadProgressInfo {
  phase: 'downloading' | 'verifying' | 'completed' | 'cancelled' | 'error';
  loadedBytes: number;
  totalBytes: number | null;
  percent: number | null;
  currentArtifactId: string | null;
  currentArtifactLabel: string | null;
  completedArtifacts: number;
  totalArtifacts: number;
}

export interface StoredModelMetadata {
  modelId: string;
  revision: string;
  quantization: string;
  voiceId: string;
  backend: NeuralBackend;
  downloadedAtMs: number;
  downloadDurationMs: number | null;
  totalDownloadedBytes: number;
  artifactIds: string[];
  integrityVerified: boolean;
  offlineVerifiedAtMs: number | null;
  supportsOfflineAfterReload: boolean;
}

export type LocalEngineState =
  | 'idle'
  | 'loading'
  | 'generating'
  | 'ready'
  | 'playing'
  | 'paused'
  | 'stopped'
  | 'error'
  | 'disposed';

export interface NeuralSynthesisChunkMeta {
  index: number;
  charCount: number;
  tokenCount: number;
  durationSec: number;
}

export interface NeuralSynthesisResult {
  operationId: string;
  voiceId: string;
  backend: NeuralBackend;
  sampleRate: number;
  samples: Float32Array;
  durationSec: number;
  generationMs: number;
  phonemizationMs: number;
  inferenceMs: number;
  rtf: number;
  tokenCount: number;
  phonemesLength: number;
  charCount?: number;
  synthesizedCharCount?: number;
  fragmentCount?: number;
  completenessVerified?: boolean;
  threadCount?: number;
  wasmSimd?: boolean;
  chunksMeta?: NeuralSynthesisChunkMeta[];
}

export type RtfCategory = 'Très favorable' | 'Favorable' | 'À surveiller' | 'Risque d’interruptions';

export type RtfRecommendationLabel =
  | 'Excellent pour la lecture continue'
  | 'Favorable'
  | 'Lecture continue à surveiller'
  | 'Préparation audio recommandée';

export interface NeuralBenchmarkSample {
  id: string;
  timestampMs: number;
  extractLabel: string;
  voiceId: string;
  backend: NeuralBackend;
  isFirstGenerationAfterLoad: boolean;
  generationMs: number;
  phonemizationMs: number;
  inferenceMs: number;
  audioDurationMs: number;
  timeToFirstSoundMs: number | null;
  rtf: number;
  rtfCategory: RtfCategory;
  rtfRecommendation?: RtfRecommendationLabel;
  tokenCount: number;
  charCount?: number;
  fragmentCount?: number;
  threadCount?: number;
  wasmSimd?: boolean;
  sampleRate: number;
  error?: string | null;
}

export interface NeuralBenchmarkSummary {
  sampleCount: number;
  modelLoadMs: number | null;
  downloadDurationMs: number | null;
  downloadedBytes: number | null;
  backendUsed: NeuralBackend | null;
  firstGenerationMs: number | null;
  subsequentAvgGenerationMs: number | null;
  avgRtf: number | null;
  medianRtf: number | null;
  bestRtf: number | null;
  worstRtf: number | null;
  rtfCategory: RtfCategory | null;
  rtfRecommendation: RtfRecommendationLabel | null;
  initErrorCount: number;
  generationErrorCount: number;
  cancellationCount: number;
  webGpuFallbackCount: number;
}

export interface NeuralTechnicalReport {
  schemaVersion: 'holpdf-neural-report-v1';
  generatedAtIso: string;
  enabled: boolean;
  model: {
    modelId: string;
    version: string;
    revision: string;
    quantization: string;
    voiceId: string;
    sampleRate: number;
    status: NeuralModelStatus;
    offlineStatus: NeuralOfflineStatus;
    totalKnownBytes: number | null;
    downloadedBytes: number | null;
    integrityVerified: boolean;
  };
  backend: {
    activeBackend: NeuralBackend | null;
    threadCount: number;
    wasmSimd: boolean;
    crossOriginIsolated: boolean;
    webGpuFallbackCount: number;
  };
  capabilities: DeviceCapabilitiesReport | null;
  metrics: NeuralBenchmarkSummary;
  samples: NeuralBenchmarkSample[];
  errors: {
    initErrorCount: number;
    generationErrorCount: number;
    cancellationCount: number;
    lastError: {
      code: NeuralErrorCode;
      message: string;
      recoverable: boolean;
    } | null;
  };
}

export interface NeuralDiagnosticsSnapshot {
  enabled: boolean;
  modelStatus: NeuralModelStatus;
  offlineStatus: NeuralOfflineStatus;
  activeBackend: NeuralBackend | null;
  capabilities: DeviceCapabilitiesReport | null;
  modelInfo: {
    modelId: string;
    revision: string;
    quantization: string;
    voiceId: string;
    totalKnownBytes: number | null;
    downloadedBytes: number | null;
    integrityVerified: boolean;
    offlineVerifiedAtMs: number | null;
  };
  benchmark: NeuralBenchmarkSummary;
  recentSamples: NeuralBenchmarkSample[];
  lastError: NeuralErrorInfo | null;
}

export type WorkerCommandType =
  | 'INITIALIZE'
  | 'DOWNLOAD_MODEL'
  | 'LOAD_MODEL'
  | 'GENERATE'
  | 'CANCEL'
  | 'DISPOSE'
  | 'GET_STATUS';

export interface WorkerCommand {
  type: WorkerCommandType;
  operationId: string;
  payload?: Record<string, unknown>;
}

export type WorkerEventType =
  | 'DOWNLOAD_PROGRESS'
  | 'MODEL_READY'
  | 'GENERATION_STARTED'
  | 'GENERATION_COMPLETE'
  | 'GENERATION_ERROR'
  | 'CANCELLED'
  | 'DISPOSED'
  | 'STATUS';

export interface WorkerEvent {
  type: WorkerEventType;
  operationId: string;
  payload?: Record<string, unknown>;
}
