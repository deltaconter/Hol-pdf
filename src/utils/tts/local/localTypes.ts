export type NeuralBackend = 'webgpu' | 'wasm' | 'unavailable';

export type NeuralComputeMode = 'auto' | 'webgpu' | 'wasm';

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

export type NeuralMemoryMode = 'standard' | 'low-memory';

export type ModelLoadStage =
  | 'idle'
  | 'runtime-init'
  | 'model-read'
  | 'session-create'
  | 'g2p-load'
  | 'voice-load'
  | 'ready'
  | 'error';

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
  | 'gpu-device-lost'
  | 'worker-timeout'
  | 'generation-in-progress'
  | 'memory-allocation-failed'
  | 'out-of-memory'
  | 'generation-failed'
  | 'invalid-audio'
  | 'audio-blocked'
  | 'offline-unavailable'
  | 'disabled';

export type GenerationPipelineStage =
  | 'idle'
  | 'ui-request-received'
  | 'operation-id-assigned'
  | 'worker-ready'
  | 'generate-dispatched'
  | 'worker-received'
  | 'session-verified'
  | 'text-normalized'
  | 'phonemized'
  | 'tokenized'
  | 'embeddings-prepared'
  | 'tensors-built'
  | 'inference-started'
  | 'inference-completed'
  | 'waveform-extracted'
  | 'buffer-validated'
  | 'buffer-transferred'
  | 'result-received'
  | 'audio-context-created'
  | 'audio-context-resumed'
  | 'playback-started'
  | 'playback-ended'
  | 'cancelled'
  | 'error';

export type NeuralCancellationReason =
  | 'user-cancel'
  | 'component-unmount'
  | 'generation-replaced'
  | 'backend-change'
  | 'benchmark-cancel'
  | 'worker-timeout'
  | 'worker-failure'
  | 'runtime-dispose'
  | 'unknown';

export type AudioOutputOutcome =
  | 'idle'
  | 'generation-failed'
  | 'generation-slow'
  | 'audio-generated'
  | 'audio-blocked'
  | 'playback-started'
  | 'playback-ended';

export interface CancellationTraceEntry {
  operationId: string | null;
  reason: NeuralCancellationReason;
  stageReached: GenerationPipelineStage;
  elapsedMs: number;
  backend: NeuralBackend | null;
  origin: string;
  timestampMs: number;
}

export interface GenerationTraceSnapshot {
  generationOperationId: string | null;
  generationRequestedAt: number | null;
  generationRequestedPerfMs: number | null;
  workerReceivedAt: number | null;
  generationStage: GenerationPipelineStage;
  lastCompletedStage: GenerationPipelineStage;
  elapsedGenerationMs: number | null;
  phonemizationStarted: boolean;
  phonemizationCompleted: boolean;
  tokenCount: number;
  fragmentCount: number;
  currentFragmentIndex: number;
  inferenceStarted: boolean;
  inferenceCompleted: boolean;
  waveformProduced: boolean;
  waveformSampleCount: number;
  bufferTransferred: boolean;
  audioContextState: 'none' | 'suspended' | 'running' | 'closed';
  playbackStarted: boolean;
  audioOutcome: AudioOutputOutcome;
  cancellationReason: NeuralCancellationReason | null;
  timeoutReason: string | null;
  workerError: string | null;
  backendUsed: NeuralBackend | null;
  fallbackAttempted: boolean;
  fallbackReason: string | null;
  stageTimestampsMs: Partial<Record<GenerationPipelineStage, number>>;
}

export type ArtifactAnomalyKind =
  | 'none'
  | 'size-mismatch'
  | 'sha256-mismatch'
  | 'missing-resource'
  | 'html-instead-of-binary'
  | 'download-error'
  | 'cache-write-error'
  | 'metadata-error'
  | 'storage-error'
  | 'runtime-version-mismatch';

export interface NeuralErrorInfo {
  code: NeuralErrorCode;
  message: string;
  recoverable: boolean;
  canRetry: boolean;
  canDeleteModel: boolean;
  canFallbackToStandard: boolean;
  canRepair?: boolean;
  canFallbackToWasm?: boolean;
  canTryLowMemory?: boolean;
  allocationRequestedBytes?: number | null;
  failureStage?: ModelLoadStage | null;
  failedArtifactId?: string | null;
  anomaly?: ArtifactAnomalyKind;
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

export type DownloadStage =
  | 'prepare'
  | 'download-model'
  | 'download-voice'
  | 'download-runtime'
  | 'verify-integrity'
  | 'save-local'
  | 'completed'
  | 'cancelled'
  | 'error';

export interface DownloadProgressInfo {
  phase: 'downloading' | 'verifying' | 'completed' | 'cancelled' | 'error';
  stage?: DownloadStage;
  stageLabel?: string;
  loadedBytes: number;
  totalBytes: number | null;
  percent: number | null;
  currentArtifactId: string | null;
  currentArtifactLabel: string | null;
  completedArtifacts: number;
  totalArtifacts: number;
  validArtifactsCount?: number;
  repairArtifactsCount?: number;
  verifiedBytes?: number;
  remainingBytes?: number | null;
}

export interface ArtifactInspectionEntry {
  id: string;
  label: string;
  kind: ArtifactKind;
  source: 'local' | 'remote';
  requestedUrl: string;
  finalUrl: string | null;
  httpStatus: number | null;
  mimeType: string | null;
  expectedBytes: number | null;
  receivedBytes: number | null;
  expectedSha256: string | null;
  receivedSha256: string | null;
  cached: boolean;
  expectedRevision: string;
  runtimeVersion: string;
  status: 'valid' | 'missing' | 'corrupt' | 'error';
  anomaly: ArtifactAnomalyKind;
  errorMessage?: string;
}

export interface NeuralInstallationDiagnosticReport {
  schemaVersion: 'holpdf-neural-install-diag-v1';
  generatedAtIso: string;
  failedArtifactId: string | null;
  failedStage: DownloadStage | null;
  backend: NeuralBackend | null;
  engineVersion: string;
  expectedBytes: number | null;
  receivedBytes: number | null;
  expectedSha256: string | null;
  receivedSha256: string | null;
  httpStatus: number | null;
  mimeType: string | null;
  anomaly: ArtifactAnomalyKind;
  validArtifactIds: string[];
  missingOrInvalidArtifactIds: string[];
  totalRequiredBytes: number | null;
  verifiedBytes: number;
  remainingBytes: number | null;
  storageEstimate: StorageEstimateInfo | null;
  cacheStatus: 'available' | 'unavailable' | 'quota-exceeded' | 'write-failed';
  technicalErrorCode: NeuralErrorCode | null;
  technicalCause: string | null;
  artifacts: ArtifactInspectionEntry[];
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
  generationId?: string;
  extractId?: string;
  extractLabel?: string;
  generatedAt?: number;
  voiceId: string;
  backend: NeuralBackend;
  memoryMode?: NeuralMemoryMode;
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
  fallbackAttempted?: boolean;
  fallbackReason?: string | null;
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

export interface JsHeapMemoryInfo {
  usedBytes: number | null;
  totalBytes: number | null;
  limitBytes: number | null;
}

export interface MemoryDiagnosticsSnapshot {
  memoryMode: NeuralMemoryMode;
  memoryAllocationFailed: boolean;
  allocationRequestedBytes: number | null;
  modelByteLength: number | null;
  modelLoadStage: ModelLoadStage;
  loadedArtifacts: string[];
  activeWorkerCount: number;
  activeSessionCount: number;
  lastSuccessfulInitializationStep: ModelLoadStage | null;
  failureStage: ModelLoadStage | null;
  recoveryAttempted: boolean;
  recoverySuccessful: boolean | null;
  wasmMemoryBytes: number | null;
  jsHeap: JsHeapMemoryInfo;
}

export interface NeuralTechnicalReport {
  schemaVersion: 'holpdf-neural-report-v1';
  generatedAtIso: string;
  enabled: boolean;
  computeMode: NeuralComputeMode;
  memoryMode: NeuralMemoryMode;
  memoryAllocationFailed: boolean;
  allocationRequestedBytes: number | null;
  modelByteLength: number | null;
  modelLoadStage: ModelLoadStage;
  loadedArtifacts: string[];
  activeWorkerCount: number;
  activeSessionCount: number;
  threadCount: number;
  deviceMemoryGb: number | null;
  hardwareConcurrency: number | null;
  runtimeVersion: string;
  lastSuccessfulInitializationStep: ModelLoadStage | null;
  failureStage: ModelLoadStage | null;
  recoveryAttempted: boolean;
  recoverySuccessful: boolean | null;
  errorCode: NeuralErrorCode | null;
  sanitizedErrorMessage: string | null;
  wasmMemoryBytes: number | null;
  jsHeap: JsHeapMemoryInfo;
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
    lastCancellation: CancellationTraceEntry | null;
    lastError: {
      code: NeuralErrorCode;
      message: string;
      recoverable: boolean;
      cause?: string;
    } | null;
  };
  // Detailed anonymized generation pipeline trace (Phase 4.1.3)
  generationOperationId: string | null;
  generationRequestedAt: number | null;
  workerReceivedAt: number | null;
  generationStage: GenerationPipelineStage;
  lastCompletedStage: GenerationPipelineStage;
  elapsedGenerationMs: number | null;
  phonemizationStarted: boolean;
  phonemizationCompleted: boolean;
  tokenCount: number;
  fragmentCount: number;
  inferenceStarted: boolean;
  inferenceCompleted: boolean;
  waveformProduced: boolean;
  waveformSampleCount: number;
  bufferTransferred: boolean;
  audioContextState: 'none' | 'suspended' | 'running' | 'closed';
  playbackStarted: boolean;
  audioOutcome: AudioOutputOutcome;
  cancellationReason: NeuralCancellationReason | null;
  timeoutReason: string | null;
  workerError: string | null;
  backendUsed: NeuralBackend | null;
  fallbackAttempted: boolean;
  fallbackReason: string | null;
  stageTimestampsMs: Partial<Record<GenerationPipelineStage, number>>;
}

export interface NeuralDiagnosticsSnapshot {
  enabled: boolean;
  computeMode: NeuralComputeMode;
  memoryMode: NeuralMemoryMode;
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
  memoryDiagnostics: MemoryDiagnosticsSnapshot;
  benchmark: NeuralBenchmarkSummary;
  recentSamples: NeuralBenchmarkSample[];
  lastError: NeuralErrorInfo | null;
  generationTrace: GenerationTraceSnapshot;
  cancellations: CancellationTraceEntry[];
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
  | 'MODEL_LOAD_STAGE'
  | 'MODEL_READY'
  | 'GENERATION_STARTED'
  | 'GENERATION_STAGE'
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
