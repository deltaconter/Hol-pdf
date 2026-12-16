import {
  assessRtf,
  getRtfRecommendationLabel,
  isNeuralVoiceEnabled,
  NEURAL_ACTIVE_VOICE_ID,
  NEURAL_COMPUTE_MODE_STORAGE_KEY,
  NEURAL_MEMORY_MODE_STORAGE_KEY,
  NEURAL_SAMPLE_RATE,
} from './localConfig';
import {
  getManifestKnownTotalBytes,
  KOKORO_V1_MANIFEST,
  NEURAL_ENGINE_VERSION_LABEL,
} from './modelManifest';
import type {
  AudioOutputOutcome,
  CancellationTraceEntry,
  DeviceCapabilitiesReport,
  GenerationPipelineStage,
  GenerationTraceSnapshot,
  JsHeapMemoryInfo,
  MemoryDiagnosticsSnapshot,
  ModelLoadStage,
  NeuralBackend,
  NeuralBenchmarkSample,
  NeuralBenchmarkSummary,
  NeuralCancellationReason,
  NeuralComputeMode,
  NeuralDiagnosticsSnapshot,
  NeuralErrorInfo,
  NeuralInstallationDiagnosticReport,
  NeuralMemoryMode,
  NeuralModelStatus,
  NeuralOfflineStatus,
  NeuralTechnicalReport,
} from './localTypes';

const MAX_RECENT_SAMPLES = 40;
const MAX_CANCELLATION_TRACES = 25;

export const MEMORY_ALLOCATION_USER_MESSAGE =
  "Votre appareil n'a pas pu réserver suffisamment de mémoire pour démarrer cette voix neuronale.";

function perfNowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

export function loadPersistedComputeMode(): NeuralComputeMode {
  if (typeof globalThis === 'undefined' || !('localStorage' in globalThis)) {
    return 'auto';
  }
  try {
    const raw = globalThis.localStorage.getItem(NEURAL_COMPUTE_MODE_STORAGE_KEY);
    if (raw === 'auto' || raw === 'webgpu' || raw === 'wasm') {
      return raw;
    }
  } catch {
    // Ignore storage errors
  }
  return 'auto';
}

export function savePersistedComputeMode(mode: NeuralComputeMode): void {
  if (typeof globalThis === 'undefined' || !('localStorage' in globalThis)) {
    return;
  }
  try {
    globalThis.localStorage.setItem(NEURAL_COMPUTE_MODE_STORAGE_KEY, mode);
  } catch {
    // Ignore storage errors
  }
}

export function loadPersistedMemoryMode(): NeuralMemoryMode {
  if (typeof globalThis === 'undefined' || !('localStorage' in globalThis)) {
    return 'standard';
  }
  try {
    const raw = globalThis.localStorage.getItem(NEURAL_MEMORY_MODE_STORAGE_KEY);
    if (raw === 'standard' || raw === 'low-memory') {
      return raw;
    }
  } catch {
    // Ignore storage errors
  }
  return 'standard';
}

export function savePersistedMemoryMode(mode: NeuralMemoryMode): void {
  if (typeof globalThis === 'undefined' || !('localStorage' in globalThis)) {
    return;
  }
  try {
    globalThis.localStorage.setItem(NEURAL_MEMORY_MODE_STORAGE_KEY, mode);
  } catch {
    // Ignore storage errors
  }
}

export function readJsHeapMemoryInfo(): JsHeapMemoryInfo {
  if (typeof performance === 'undefined') {
    return { usedBytes: null, totalBytes: null, limitBytes: null };
  }
  const perfWithMem = performance as Performance & {
    memory?: {
      usedJSHeapSize?: number;
      totalJSHeapSize?: number;
      jsHeapSizeLimit?: number;
    };
  };
  const mem = perfWithMem.memory;
  if (!mem || typeof mem !== 'object') {
    return { usedBytes: null, totalBytes: null, limitBytes: null };
  }
  return {
    usedBytes:
      typeof mem.usedJSHeapSize === 'number' && Number.isFinite(mem.usedJSHeapSize)
        ? mem.usedJSHeapSize
        : null,
    totalBytes:
      typeof mem.totalJSHeapSize === 'number' && Number.isFinite(mem.totalJSHeapSize)
        ? mem.totalJSHeapSize
        : null,
    limitBytes:
      typeof mem.jsHeapSizeLimit === 'number' && Number.isFinite(mem.jsHeapSizeLimit)
        ? mem.jsHeapSizeLimit
        : null,
  };
}

export function detectMemoryAllocationFailure(rawError: unknown): {
  matched: boolean;
  allocationRequestedBytes: number | null;
  pattern: string | null;
} {
  const rawMsg =
    rawError instanceof Error ? rawError.message : String(rawError ?? '');
  const lower = rawMsg.toLowerCase();

  const patterns: Array<{ label: string; regex: RegExp }> = [
    { label: 'failed to allocate a buffer', regex: /failed to allocate a buffer/i },
    { label: 'out of memory', regex: /out of memory/i },
    { label: 'allocation failed', regex: /allocation failed/i },
    { label: 'memory access out of bounds', regex: /memory access out of bounds/i },
    { label: 'WebAssembly.Memory', regex: /webassembly\.memory/i },
    { label: 'Cannot allocate memory', regex: /cannot allocate memory/i },
    { label: 'bad_alloc / array buffer allocation', regex: /\b(?:std::bad_alloc|rangeerror:.*array buffer allocation)\b/i },
  ];

  let matchedPattern: string | null = null;
  for (const p of patterns) {
    if (p.regex.test(lower)) {
      matchedPattern = p.label;
      break;
    }
  }

  let allocationRequestedBytes: number | null = null;
  const sizeMatch =
    rawMsg.match(/failed\s+to\s+allocate(?:\s+a)?\s+buffer(?:\s+of)?\s+size\s+(\d+)/i) ||
    rawMsg.match(/(?:buffer|memory|allocation)[^\d]{0,24}(\d{6,})/i);
  if (sizeMatch && sizeMatch[1]) {
    const parsed = Number(sizeMatch[1]);
    if (Number.isFinite(parsed) && parsed > 0) {
      allocationRequestedBytes = parsed;
    }
  }

  return {
    matched: Boolean(matchedPattern),
    allocationRequestedBytes,
    pattern: matchedPattern,
  };
}

export function getGenerationStageLabel(stage: GenerationPipelineStage): string {
  switch (stage) {
    case 'ui-request-received':
      return 'Demande reçue';
    case 'operation-id-assigned':
      return 'Identifiant attribué';
    case 'worker-ready':
      return 'Worker prêt';
    case 'generate-dispatched':
      return 'Envoi au worker';
    case 'worker-received':
      return 'Reçu par le worker';
    case 'session-verified':
      return 'Session ONNX vérifiée';
    case 'text-normalized':
      return 'Normalisation du texte';
    case 'phonemized':
      return 'Phonétisation française';
    case 'tokenized':
      return 'Tokenisation';
    case 'embeddings-prepared':
      return 'Préparation des embeddings';
    case 'tensors-built':
      return 'Construction des tenseurs';
    case 'inference-started':
      return 'Inférence neuronale en cours (session.run)';
    case 'inference-completed':
      return 'Inférence terminée';
    case 'waveform-extracted':
      return 'Extraction de la waveform';
    case 'buffer-validated':
      return 'Validation du buffer audio';
    case 'buffer-transferred':
      return 'Transfert audio vers le lecteur';
    case 'result-received':
      return 'Audio reçu par l’application';
    case 'audio-context-created':
      return 'Initialisation AudioContext';
    case 'audio-context-resumed':
      return 'Activation AudioContext';
    case 'playback-started':
      return 'Lecture démarrée';
    case 'playback-ended':
      return 'Lecture terminée';
    case 'cancelled':
      return 'Opération annulée';
    case 'error':
      return 'Erreur technique';
    default:
      return 'En attente';
  }
}

function createInitialGenerationTrace(): GenerationTraceSnapshot {
  return {
    generationOperationId: null,
    generationRequestedAt: null,
    generationRequestedPerfMs: null,
    workerReceivedAt: null,
    generationStage: 'idle',
    lastCompletedStage: 'idle',
    elapsedGenerationMs: null,
    phonemizationStarted: false,
    phonemizationCompleted: false,
    tokenCount: 0,
    fragmentCount: 0,
    currentFragmentIndex: 0,
    inferenceStarted: false,
    inferenceCompleted: false,
    waveformProduced: false,
    waveformSampleCount: 0,
    bufferTransferred: false,
    audioContextState: 'none',
    playbackStarted: false,
    audioOutcome: 'idle',
    cancellationReason: null,
    timeoutReason: null,
    workerError: null,
    backendUsed: null,
    fallbackAttempted: false,
    fallbackReason: null,
    stageTimestampsMs: {},
  };
}

export function computeMedian(values: number[]): number | null {
  const finite = values.filter((v) => Number.isFinite(v));
  if (finite.length === 0) return null;
  const sorted = [...finite].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return Number(sorted[mid].toFixed(4));
  }
  return Number(((sorted[mid - 1] + sorted[mid]) / 2).toFixed(4));
}

export class NeuralDiagnosticsCollector {
  private computeMode: NeuralComputeMode = loadPersistedComputeMode();
  private memoryMode: NeuralMemoryMode = loadPersistedMemoryMode();
  private modelStatus: NeuralModelStatus = 'not-downloaded';
  private offlineStatus: NeuralOfflineStatus = 'online-only';
  private activeBackend: NeuralBackend | null = null;
  private capabilities: DeviceCapabilitiesReport | null = null;
  private downloadedBytes: number | null = null;
  private downloadDurationMs: number | null = null;
  private modelLoadMs: number | null = null;
  private integrityVerified = false;
  private offlineVerifiedAtMs: number | null = null;
  private threadCount = 1;
  private wasmSimd = true;
  private lastError: NeuralErrorInfo | null = null;
  private lastInstallDiagnostic: NeuralInstallationDiagnosticReport | null = null;

  private memoryAllocationFailed = false;
  private allocationRequestedBytes: number | null = null;
  private modelByteLength: number | null = null;
  private modelLoadStage: ModelLoadStage = 'idle';
  private loadedArtifacts: string[] = [];
  private activeWorkerCount = 0;
  private activeSessionCount = 0;
  private lastSuccessfulInitializationStep: ModelLoadStage | null = null;
  private failureStage: ModelLoadStage | null = null;
  private recoveryAttempted = false;
  private recoverySuccessful: boolean | null = null;
  private wasmMemoryBytes: number | null = null;

  private samples: NeuralBenchmarkSample[] = [];
  private initErrorCount = 0;
  private generationErrorCount = 0;
  private cancellationCount = 0;
  private webGpuFallbackCount = 0;
  private hasGeneratedSinceLoad = false;

  private generationTrace: GenerationTraceSnapshot = createInitialGenerationTrace();
  private cancellationTraces: CancellationTraceEntry[] = [];

  public setComputeMode(mode: NeuralComputeMode): void {
    this.computeMode = mode;
    savePersistedComputeMode(mode);
  }

  public getComputeMode(): NeuralComputeMode {
    return this.computeMode;
  }

  public setMemoryMode(mode: NeuralMemoryMode): void {
    this.memoryMode = mode;
    savePersistedMemoryMode(mode);
  }

  public getMemoryMode(): NeuralMemoryMode {
    return this.memoryMode;
  }

  public recordModelLoadStage(
    stage: ModelLoadStage,
    meta?: {
      loadedArtifacts?: string[];
      modelByteLength?: number | null;
      wasmMemoryBytes?: number | null;
      activeSessionCount?: number;
      activeWorkerCount?: number;
      isFailure?: boolean;
    }
  ): void {
    this.modelLoadStage = stage;
    if (stage !== 'idle' && stage !== 'error' && !meta?.isFailure) {
      this.lastSuccessfulInitializationStep = stage;
    }
    if (meta?.isFailure || stage === 'error') {
      this.failureStage = this.failureStage ?? stage;
    } else if (stage === 'runtime-init') {
      this.failureStage = null;
      this.memoryAllocationFailed = false;
      this.allocationRequestedBytes = null;
    }
    if (Array.isArray(meta?.loadedArtifacts)) {
      this.loadedArtifacts = [...meta.loadedArtifacts];
    }
    if (typeof meta?.modelByteLength === 'number' && Number.isFinite(meta.modelByteLength)) {
      this.modelByteLength = meta.modelByteLength;
    }
    if (meta?.wasmMemoryBytes !== undefined) {
      this.wasmMemoryBytes = meta.wasmMemoryBytes;
    }
    if (typeof meta?.activeSessionCount === 'number') {
      this.activeSessionCount = Math.max(0, meta.activeSessionCount);
    }
    if (typeof meta?.activeWorkerCount === 'number') {
      this.activeWorkerCount = Math.max(0, meta.activeWorkerCount);
    }
  }

  public setRuntimeCounts(counts: {
    activeWorkerCount?: number;
    activeSessionCount?: number;
    wasmMemoryBytes?: number | null;
  }): void {
    if (typeof counts.activeWorkerCount === 'number') {
      this.activeWorkerCount = Math.max(0, counts.activeWorkerCount);
    }
    if (typeof counts.activeSessionCount === 'number') {
      this.activeSessionCount = Math.max(0, counts.activeSessionCount);
    }
    if (counts.wasmMemoryBytes !== undefined) {
      this.wasmMemoryBytes = counts.wasmMemoryBytes;
    }
  }

  public recordMemoryRecoveryAttempt(attempted: boolean, successful: boolean | null): void {
    this.recoveryAttempted = attempted;
    this.recoverySuccessful = successful;
  }

  public getMemoryDiagnostics(): MemoryDiagnosticsSnapshot {
    return {
      memoryMode: this.memoryMode,
      memoryAllocationFailed: this.memoryAllocationFailed,
      allocationRequestedBytes: this.allocationRequestedBytes,
      modelByteLength: this.modelByteLength,
      modelLoadStage: this.modelLoadStage,
      loadedArtifacts: [...this.loadedArtifacts],
      activeWorkerCount: this.activeWorkerCount,
      activeSessionCount: this.activeSessionCount,
      lastSuccessfulInitializationStep: this.lastSuccessfulInitializationStep,
      failureStage: this.failureStage,
      recoveryAttempted: this.recoveryAttempted,
      recoverySuccessful: this.recoverySuccessful,
      wasmMemoryBytes: this.wasmMemoryBytes,
      jsHeap: readJsHeapMemoryInfo(),
    };
  }

  public setInstallDiagnostic(report: NeuralInstallationDiagnosticReport | null): void {
    this.lastInstallDiagnostic = report;
  }

  public getInstallDiagnostic(): NeuralInstallationDiagnosticReport | null {
    return this.lastInstallDiagnostic;
  }

  public setCapabilities(capabilities: DeviceCapabilitiesReport | null): void {
    this.capabilities = capabilities;
  }

  public beginGenerationTrace(params?: {
    operationId?: string | null;
    backend?: NeuralBackend | null;
    fallbackAttempted?: boolean;
    fallbackReason?: string | null;
  }): void {
    const reqPerf = Math.round(perfNowMs());
    this.generationTrace = {
      ...createInitialGenerationTrace(),
      generationOperationId: params?.operationId ?? null,
      generationRequestedAt: Date.now(),
      generationRequestedPerfMs: reqPerf,
      generationStage: 'ui-request-received',
      lastCompletedStage: 'ui-request-received',
      elapsedGenerationMs: 0,
      backendUsed: params?.backend ?? this.activeBackend ?? null,
      fallbackAttempted: Boolean(params?.fallbackAttempted),
      fallbackReason: params?.fallbackReason ?? null,
      stageTimestampsMs: {
        'ui-request-received': reqPerf,
      },
    };
  }

  public recordGenerationStage(
    stage: GenerationPipelineStage,
    meta?: {
      operationId?: string | null;
      timestampMs?: number;
      backend?: NeuralBackend | null;
      tokenCount?: number;
      fragmentCount?: number;
      currentFragmentIndex?: number;
      waveformSampleCount?: number;
      audioContextState?: 'none' | 'suspended' | 'running' | 'closed';
      audioOutcome?: AudioOutputOutcome;
      workerError?: string | null;
      timeoutReason?: string | null;
      cancellationReason?: NeuralCancellationReason | null;
      fallbackAttempted?: boolean;
      fallbackReason?: string | null;
    }
  ): void {
    if (
      meta?.operationId &&
      this.generationTrace.generationOperationId &&
      meta.operationId !== this.generationTrace.generationOperationId
    ) {
      // Only update trace for the current operation unless setting a new operation
      return;
    }

    const perfStamp =
      typeof meta?.timestampMs === 'number' && Number.isFinite(meta.timestampMs)
        ? Math.round(meta.timestampMs)
        : Math.round(perfNowMs());

    if (meta?.operationId && !this.generationTrace.generationOperationId) {
      this.generationTrace.generationOperationId = meta.operationId;
    }
    if (this.generationTrace.generationRequestedAt === null) {
      this.generationTrace.generationRequestedAt = Date.now();
    }
    if (this.generationTrace.generationRequestedPerfMs === null) {
      this.generationTrace.generationRequestedPerfMs = perfStamp;
    }

    this.generationTrace.generationStage = stage;
    if (stage !== 'cancelled' && stage !== 'error') {
      this.generationTrace.lastCompletedStage = stage;
    }
    this.generationTrace.stageTimestampsMs[stage] = perfStamp;

    if (this.generationTrace.generationRequestedPerfMs !== null) {
      this.generationTrace.elapsedGenerationMs = Math.max(
        0,
        Math.round(perfNowMs() - this.generationTrace.generationRequestedPerfMs)
      );
    }

    if (stage === 'worker-received' && this.generationTrace.workerReceivedAt === null) {
      this.generationTrace.workerReceivedAt = Date.now();
    }
    if (stage === 'text-normalized' || stage === 'phonemized') {
      this.generationTrace.phonemizationStarted = true;
    }
    if (stage === 'phonemized' || stage === 'tokenized') {
      this.generationTrace.phonemizationStarted = true;
      this.generationTrace.phonemizationCompleted = true;
    }
    if (stage === 'inference-started') {
      this.generationTrace.inferenceStarted = true;
    }
    if (stage === 'inference-completed') {
      this.generationTrace.inferenceStarted = true;
      this.generationTrace.inferenceCompleted = true;
    }
    if (stage === 'waveform-extracted' || stage === 'buffer-validated') {
      this.generationTrace.waveformProduced = true;
    }
    if (stage === 'buffer-transferred' || stage === 'result-received') {
      this.generationTrace.waveformProduced = true;
      this.generationTrace.bufferTransferred = true;
    }
    if (stage === 'playback-started') {
      this.generationTrace.playbackStarted = true;
      this.generationTrace.audioOutcome = 'playback-started';
    }
    if (stage === 'playback-ended') {
      this.generationTrace.playbackStarted = true;
      this.generationTrace.audioOutcome = 'playback-ended';
    }

    if (meta?.backend !== undefined) {
      this.generationTrace.backendUsed = meta.backend;
    }
    if (typeof meta?.tokenCount === 'number' && meta.tokenCount >= 0) {
      this.generationTrace.tokenCount = meta.tokenCount;
    }
    if (typeof meta?.fragmentCount === 'number' && meta.fragmentCount >= 0) {
      this.generationTrace.fragmentCount = meta.fragmentCount;
    }
    if (typeof meta?.currentFragmentIndex === 'number' && meta.currentFragmentIndex >= 0) {
      this.generationTrace.currentFragmentIndex = meta.currentFragmentIndex;
    }
    if (typeof meta?.waveformSampleCount === 'number' && meta.waveformSampleCount >= 0) {
      this.generationTrace.waveformSampleCount = meta.waveformSampleCount;
    }
    if (meta?.audioContextState !== undefined) {
      this.generationTrace.audioContextState = meta.audioContextState;
    }
    if (meta?.audioOutcome !== undefined) {
      this.generationTrace.audioOutcome = meta.audioOutcome;
    }
    if (meta?.workerError !== undefined) {
      this.generationTrace.workerError = meta.workerError;
    }
    if (meta?.timeoutReason !== undefined) {
      this.generationTrace.timeoutReason = meta.timeoutReason;
    }
    if (meta?.cancellationReason !== undefined) {
      this.generationTrace.cancellationReason = meta.cancellationReason;
    }
    if (meta?.fallbackAttempted !== undefined) {
      this.generationTrace.fallbackAttempted = meta.fallbackAttempted;
    }
    if (meta?.fallbackReason !== undefined) {
      this.generationTrace.fallbackReason = meta.fallbackReason;
    }
  }

  public getGenerationTrace(): GenerationTraceSnapshot {
    const isTerminal =
      this.generationTrace.generationStage === 'idle' ||
      this.generationTrace.generationStage === 'playback-ended' ||
      this.generationTrace.generationStage === 'cancelled' ||
      this.generationTrace.generationStage === 'error';

    const elapsedGenerationMs =
      !isTerminal && this.generationTrace.generationRequestedPerfMs !== null
        ? Math.max(0, Math.round(perfNowMs() - this.generationTrace.generationRequestedPerfMs))
        : this.generationTrace.elapsedGenerationMs;

    return {
      ...this.generationTrace,
      elapsedGenerationMs,
      stageTimestampsMs: { ...this.generationTrace.stageTimestampsMs },
    };
  }

  public setModelState(params: {
    status?: NeuralModelStatus;
    offlineStatus?: NeuralOfflineStatus;
    backend?: NeuralBackend | null;
    downloadedBytes?: number | null;
    integrityVerified?: boolean;
    offlineVerifiedAtMs?: number | null;
  }): void {
    if (params.status !== undefined) {
      if (params.status === 'loading' || params.status === 'not-downloaded') {
        this.hasGeneratedSinceLoad = false;
      }
      this.modelStatus = params.status;
    }
    if (params.offlineStatus !== undefined) {
      this.offlineStatus = params.offlineStatus;
    }
    if (params.backend !== undefined) {
      this.activeBackend = params.backend;
    }
    if (params.downloadedBytes !== undefined) {
      this.downloadedBytes = params.downloadedBytes;
    }
    if (params.integrityVerified !== undefined) {
      this.integrityVerified = params.integrityVerified;
    }
    if (params.offlineVerifiedAtMs !== undefined) {
      this.offlineVerifiedAtMs = params.offlineVerifiedAtMs;
    }
  }

  public recordDownloadCompleted(durationMs: number, downloadedBytes: number): void {
    this.downloadDurationMs = Math.max(0, Math.round(durationMs));
    this.downloadedBytes = downloadedBytes;
    this.integrityVerified = true;
    this.modelStatus = 'downloaded';
    this.offlineStatus = 'downloaded-unverified';
    this.lastError = null;
  }

  public recordModelLoaded(
    loadMs: number,
    backend: NeuralBackend,
    runtimeMeta?: {
      threadCount?: number;
      wasmSimd?: boolean;
      loadedArtifacts?: string[];
      modelByteLength?: number | null;
      wasmMemoryBytes?: number | null;
      memoryMode?: NeuralMemoryMode;
    }
  ): void {
    this.modelLoadMs = Math.max(0, Math.round(loadMs));
    this.activeBackend = backend;
    this.modelStatus = 'ready';
    this.hasGeneratedSinceLoad = false;
    this.lastError = null;
    this.memoryAllocationFailed = false;
    this.allocationRequestedBytes = null;
    this.failureStage = null;
    this.modelLoadStage = 'ready';
    this.lastSuccessfulInitializationStep = 'ready';
    this.activeSessionCount = 1;
    if (Array.isArray(runtimeMeta?.loadedArtifacts)) {
      this.loadedArtifacts = [...runtimeMeta.loadedArtifacts];
    }
    if (
      typeof runtimeMeta?.modelByteLength === 'number' &&
      Number.isFinite(runtimeMeta.modelByteLength)
    ) {
      this.modelByteLength = runtimeMeta.modelByteLength;
    }
    if (runtimeMeta?.wasmMemoryBytes !== undefined) {
      this.wasmMemoryBytes = runtimeMeta.wasmMemoryBytes;
    }
    if (runtimeMeta?.memoryMode) {
      this.memoryMode = runtimeMeta.memoryMode;
    }
    if (typeof runtimeMeta?.threadCount === 'number' && runtimeMeta.threadCount >= 1) {
      this.threadCount = runtimeMeta.threadCount;
    }
    if (typeof runtimeMeta?.wasmSimd === 'boolean') {
      this.wasmSimd = runtimeMeta.wasmSimd;
    }
  }

  public recordWebGpuFallback(reason?: string): void {
    this.webGpuFallbackCount += 1;
    this.generationTrace.fallbackAttempted = true;
    if (reason) {
      this.generationTrace.fallbackReason = reason;
    }
  }

  public recordGeneration(params: {
    extractLabel: string;
    voiceId: string;
    backend: NeuralBackend;
    generationMs: number;
    phonemizationMs: number;
    inferenceMs: number;
    audioDurationSec: number;
    timeToFirstSoundMs: number | null;
    tokenCount: number;
    charCount?: number;
    fragmentCount?: number;
    threadCount?: number;
    wasmSimd?: boolean;
    sampleRate: number;
    error?: string | null;
  }): NeuralBenchmarkSample {
    const audioDurationMs = Math.max(1, params.audioDurationSec * 1000);
    const generationMs = Math.max(0, params.generationMs);
    const rtf = Number((generationMs / audioDurationMs).toFixed(4));
    const isFirst = !this.hasGeneratedSinceLoad;
    this.hasGeneratedSinceLoad = true;

    if (typeof params.threadCount === 'number' && params.threadCount >= 1) {
      this.threadCount = params.threadCount;
    }
    if (typeof params.wasmSimd === 'boolean') {
      this.wasmSimd = params.wasmSimd;
    }

    const safeLabel = (params.extractLabel || 'Personnalisé').slice(0, 48);

    const sample: NeuralBenchmarkSample = {
      id: `neural-${Date.now()}-${this.samples.length + 1}`,
      timestampMs: Date.now(),
      // Only store a safe extract category label, never personal user text
      extractLabel: safeLabel,
      voiceId: params.voiceId,
      backend: params.backend,
      isFirstGenerationAfterLoad: isFirst,
      generationMs: Math.round(generationMs),
      phonemizationMs: Math.round(params.phonemizationMs),
      inferenceMs: Math.round(params.inferenceMs),
      audioDurationMs: Math.round(audioDurationMs),
      timeToFirstSoundMs:
        params.timeToFirstSoundMs !== null ? Math.round(params.timeToFirstSoundMs) : null,
      rtf,
      rtfCategory: assessRtf(rtf),
      rtfRecommendation: getRtfRecommendationLabel(rtf),
      tokenCount: params.tokenCount,
      charCount: params.charCount,
      fragmentCount: params.fragmentCount,
      threadCount: params.threadCount ?? this.threadCount,
      wasmSimd: params.wasmSimd ?? this.wasmSimd,
      sampleRate: params.sampleRate,
      error: params.error ?? null,
    };

    this.samples.push(sample);
    if (this.samples.length > MAX_RECENT_SAMPLES) {
      this.samples.shift();
    }
    this.lastError = null;
    return sample;
  }

  public recordError(error: NeuralErrorInfo, kind: 'init' | 'generation' = 'generation'): void {
    this.lastError = error;
    if (kind === 'init') {
      this.initErrorCount += 1;
    } else {
      this.generationErrorCount += 1;
    }
    if (error.code === 'memory-allocation-failed' || error.code === 'out-of-memory') {
      this.memoryAllocationFailed = true;
      if (
        typeof error.allocationRequestedBytes === 'number' &&
        Number.isFinite(error.allocationRequestedBytes)
      ) {
        this.allocationRequestedBytes = error.allocationRequestedBytes;
      } else {
        const parsed = detectMemoryAllocationFailure(error.cause || error.message);
        if (parsed.allocationRequestedBytes !== null) {
          this.allocationRequestedBytes = parsed.allocationRequestedBytes;
        }
      }
      if (error.failureStage) {
        this.failureStage = error.failureStage;
      } else if (this.modelLoadStage !== 'ready' && this.modelLoadStage !== 'idle') {
        this.failureStage = this.modelLoadStage;
      }
    } else if (kind === 'init' && error.failureStage) {
      this.failureStage = error.failureStage;
    }
    if (error.code === 'worker-timeout') {
      this.generationTrace.timeoutReason = error.cause || error.message;
    }
    if (
      error.code === 'worker-error' ||
      error.code === 'gpu-device-lost' ||
      error.code === 'webgpu-failed' ||
      error.code === 'generation-failed' ||
      error.code === 'memory-allocation-failed'
    ) {
      this.generationTrace.workerError = error.cause || error.message;
    }
    if (error.code === 'audio-blocked') {
      this.generationTrace.audioOutcome = 'audio-blocked';
    } else if (kind === 'generation' && error.code !== 'download-cancelled') {
      this.generationTrace.audioOutcome = 'generation-failed';
      this.generationTrace.generationStage = 'error';
    }
  }

  public recordCancellation(detail?: {
    operationId?: string | null;
    reason?: NeuralCancellationReason;
    stageReached?: GenerationPipelineStage;
    elapsedMs?: number;
    backend?: NeuralBackend | null;
    origin?: string;
  }): void {
    const reason: NeuralCancellationReason = detail?.reason ?? 'unknown';
    const isTechnicalFailure = reason === 'worker-timeout' || reason === 'worker-failure';

    if (!isTechnicalFailure) {
      this.cancellationCount += 1;
    }

    const entry: CancellationTraceEntry = {
      operationId: detail?.operationId ?? this.generationTrace.generationOperationId,
      reason,
      stageReached: detail?.stageReached ?? this.generationTrace.lastCompletedStage,
      elapsedMs:
        typeof detail?.elapsedMs === 'number'
          ? Math.max(0, Math.round(detail.elapsedMs))
          : this.getGenerationTrace().elapsedGenerationMs ?? 0,
      backend: detail?.backend !== undefined ? detail.backend : this.activeBackend,
      origin: detail?.origin || 'unspecified',
      timestampMs: Date.now(),
    };

    this.cancellationTraces.push(entry);
    if (this.cancellationTraces.length > MAX_CANCELLATION_TRACES) {
      this.cancellationTraces.shift();
    }

    if (
      !detail?.operationId ||
      !this.generationTrace.generationOperationId ||
      detail.operationId === this.generationTrace.generationOperationId
    ) {
      this.generationTrace.cancellationReason = reason;
      if (reason === 'worker-timeout') {
        this.generationTrace.timeoutReason = detail?.origin || 'worker-timeout';
      }
      if (reason === 'worker-failure') {
        this.generationTrace.workerError = detail?.origin || 'worker-failure';
      }
      this.generationTrace.elapsedGenerationMs = entry.elapsedMs;
      this.generationTrace.generationStage = isTechnicalFailure ? 'error' : 'cancelled';
    }
  }

  public getStatus(): {
    enabled: boolean;
    computeMode: NeuralComputeMode;
    modelStatus: NeuralModelStatus;
    offlineStatus: NeuralOfflineStatus;
    activeBackend: NeuralBackend | null;
    lastError: NeuralErrorInfo | null;
  } {
    return {
      enabled: isNeuralVoiceEnabled(),
      computeMode: this.computeMode,
      modelStatus: this.modelStatus,
      offlineStatus: this.offlineStatus,
      activeBackend: this.activeBackend,
      lastError: this.lastError,
    };
  }

  public getCapabilities(): DeviceCapabilitiesReport | null {
    return this.capabilities;
  }

  public getModelInfo() {
    const backendForManifest = this.activeBackend ?? this.capabilities?.recommendedBackend ?? 'wasm';
    return {
      modelId: KOKORO_V1_MANIFEST.id,
      revision: KOKORO_V1_MANIFEST.revision,
      quantization: KOKORO_V1_MANIFEST.quantization,
      voiceId: NEURAL_ACTIVE_VOICE_ID,
      totalKnownBytes: getManifestKnownTotalBytes(backendForManifest),
      downloadedBytes: this.downloadedBytes,
      integrityVerified: this.integrityVerified,
      offlineVerifiedAtMs: this.offlineVerifiedAtMs,
    };
  }

  public getBenchmarkResults(): NeuralBenchmarkSummary {
    const validSamples = this.samples.filter((s) => !s.error);
    const firstSample =
      validSamples.find((s) => s.isFirstGenerationAfterLoad) || validSamples[0] || null;
    const subsequent = validSamples.filter((s) => s !== firstSample);
    const subsequentAvgGenerationMs =
      subsequent.length > 0
        ? Math.round(subsequent.reduce((acc, s) => acc + s.generationMs, 0) / subsequent.length)
        : null;

    const avgRtf =
      validSamples.length > 0
        ? Number((validSamples.reduce((acc, s) => acc + s.rtf, 0) / validSamples.length).toFixed(4))
        : null;
    const medianRtf = computeMedian(validSamples.map((s) => s.rtf));
    const bestRtf =
      validSamples.length > 0 ? Math.min(...validSamples.map((s) => s.rtf)) : null;
    const worstRtf =
      validSamples.length > 0 ? Math.max(...validSamples.map((s) => s.rtf)) : null;
    const referenceRtf = medianRtf ?? avgRtf;

    return {
      sampleCount: validSamples.length,
      modelLoadMs: this.modelLoadMs,
      downloadDurationMs: this.downloadDurationMs,
      downloadedBytes: this.downloadedBytes,
      backendUsed: this.activeBackend,
      firstGenerationMs: firstSample ? firstSample.generationMs : null,
      subsequentAvgGenerationMs,
      avgRtf,
      medianRtf,
      bestRtf,
      worstRtf,
      rtfCategory: referenceRtf !== null ? assessRtf(referenceRtf) : null,
      rtfRecommendation:
        referenceRtf !== null ? getRtfRecommendationLabel(referenceRtf) : null,
      initErrorCount: this.initErrorCount,
      generationErrorCount: this.generationErrorCount,
      cancellationCount: this.cancellationCount,
      webGpuFallbackCount: this.webGpuFallbackCount,
    };
  }

  public exportReport(): NeuralDiagnosticsSnapshot {
    return {
      enabled: isNeuralVoiceEnabled(),
      computeMode: this.computeMode,
      memoryMode: this.memoryMode,
      modelStatus: this.modelStatus,
      offlineStatus: this.offlineStatus,
      activeBackend: this.activeBackend,
      capabilities: this.capabilities,
      modelInfo: this.getModelInfo(),
      memoryDiagnostics: this.getMemoryDiagnostics(),
      benchmark: this.getBenchmarkResults(),
      recentSamples: [...this.samples],
      lastError: this.lastError ? { ...this.lastError } : null,
      generationTrace: this.getGenerationTrace(),
      cancellations: [...this.cancellationTraces],
    };
  }

  /**
   * Builds a strictly anonymized technical JSON report containing ONLY hardware,
   * model version/quantization, memory allocation diagnostics, latency, RTF, pipeline stage trace,
   * and error codes — never user text, PDF contents, passwords, API keys, or authentication tokens.
   */
  public buildAnonymizedTechnicalReport(): NeuralTechnicalReport {
    const modelInfo = this.getModelInfo();
    const metrics = this.getBenchmarkResults();
    const trace = this.getGenerationTrace();
    const memDiag = this.getMemoryDiagnostics();
    const lastCancellation =
      this.cancellationTraces.length > 0
        ? { ...this.cancellationTraces[this.cancellationTraces.length - 1] }
        : null;

    const sanitizedCapabilities: DeviceCapabilitiesReport | null = this.capabilities
      ? {
          webAssembly: Boolean(this.capabilities.webAssembly),
          webGpu: Boolean(this.capabilities.webGpu),
          webGpuAdapterAvailable: this.capabilities.webGpuAdapterAvailable,
          webWorkers: Boolean(this.capabilities.webWorkers),
          audioContext: Boolean(this.capabilities.audioContext),
          cacheStorage: Boolean(this.capabilities.cacheStorage),
          indexedDB: Boolean(this.capabilities.indexedDB),
          crossOriginIsolated: Boolean(this.capabilities.crossOriginIsolated),
          deviceMemoryGb: this.capabilities.deviceMemoryGb,
          hardwareConcurrency: this.capabilities.hardwareConcurrency,
          storageEstimate: {
            quotaBytes: this.capabilities.storageEstimate?.quotaBytes ?? null,
            usageBytes: this.capabilities.storageEstimate?.usageBytes ?? null,
            availableBytes: this.capabilities.storageEstimate?.availableBytes ?? null,
          },
          recommendedBackend: this.capabilities.recommendedBackend,
          supportsAnyBackend: Boolean(this.capabilities.supportsAnyBackend),
          checkedAtMs: this.capabilities.checkedAtMs,
        }
      : null;

    const sanitizedSamples: NeuralBenchmarkSample[] = this.samples.map((s) => ({
      id: s.id,
      timestampMs: s.timestampMs,
      extractLabel: s.extractLabel,
      voiceId: s.voiceId,
      backend: s.backend,
      isFirstGenerationAfterLoad: s.isFirstGenerationAfterLoad,
      generationMs: s.generationMs,
      phonemizationMs: s.phonemizationMs,
      inferenceMs: s.inferenceMs,
      audioDurationMs: s.audioDurationMs,
      timeToFirstSoundMs: s.timeToFirstSoundMs,
      rtf: s.rtf,
      rtfCategory: s.rtfCategory,
      rtfRecommendation: s.rtfRecommendation,
      tokenCount: s.tokenCount,
      charCount: s.charCount,
      fragmentCount: s.fragmentCount,
      threadCount: s.threadCount,
      wasmSimd: s.wasmSimd,
      sampleRate: s.sampleRate,
      error: s.error ?? null,
    }));

    return {
      schemaVersion: 'holpdf-neural-report-v1',
      generatedAtIso: new Date().toISOString(),
      enabled: isNeuralVoiceEnabled(),
      computeMode: this.computeMode,
      memoryMode: memDiag.memoryMode,
      memoryAllocationFailed: memDiag.memoryAllocationFailed,
      allocationRequestedBytes: memDiag.allocationRequestedBytes,
      modelByteLength: memDiag.modelByteLength,
      modelLoadStage: memDiag.modelLoadStage,
      loadedArtifacts: memDiag.loadedArtifacts,
      activeWorkerCount: memDiag.activeWorkerCount,
      activeSessionCount: memDiag.activeSessionCount,
      threadCount: this.threadCount,
      deviceMemoryGb: sanitizedCapabilities?.deviceMemoryGb ?? null,
      hardwareConcurrency: sanitizedCapabilities?.hardwareConcurrency ?? null,
      runtimeVersion: NEURAL_ENGINE_VERSION_LABEL,
      lastSuccessfulInitializationStep: memDiag.lastSuccessfulInitializationStep,
      failureStage: memDiag.failureStage,
      recoveryAttempted: memDiag.recoveryAttempted,
      recoverySuccessful: memDiag.recoverySuccessful,
      errorCode: this.lastError?.code ?? null,
      sanitizedErrorMessage: this.lastError?.cause
        ? this.lastError.cause.slice(0, 300)
        : this.lastError?.message ?? null,
      wasmMemoryBytes: memDiag.wasmMemoryBytes,
      jsHeap: memDiag.jsHeap,
      model: {
        modelId: modelInfo.modelId,
        version: KOKORO_V1_MANIFEST.version,
        revision: modelInfo.revision,
        quantization: modelInfo.quantization,
        voiceId: modelInfo.voiceId,
        sampleRate: NEURAL_SAMPLE_RATE,
        status: this.modelStatus,
        offlineStatus: this.offlineStatus,
        totalKnownBytes: modelInfo.totalKnownBytes,
        downloadedBytes: modelInfo.downloadedBytes,
        integrityVerified: modelInfo.integrityVerified,
      },
      backend: {
        activeBackend: this.activeBackend,
        threadCount: this.threadCount,
        wasmSimd: this.wasmSimd,
        crossOriginIsolated: Boolean(this.capabilities?.crossOriginIsolated),
        webGpuFallbackCount: this.webGpuFallbackCount,
      },
      capabilities: sanitizedCapabilities,
      metrics,
      samples: sanitizedSamples,
      errors: {
        initErrorCount: this.initErrorCount,
        generationErrorCount: this.generationErrorCount,
        cancellationCount: this.cancellationCount,
        lastCancellation,
        lastError: this.lastError
          ? {
              code: this.lastError.code,
              message: this.lastError.message,
              recoverable: this.lastError.recoverable,
              ...(this.lastError.cause ? { cause: this.lastError.cause } : {}),
            }
          : null,
      },
      generationOperationId: trace.generationOperationId,
      generationRequestedAt: trace.generationRequestedAt,
      workerReceivedAt: trace.workerReceivedAt,
      generationStage: trace.generationStage,
      lastCompletedStage: trace.lastCompletedStage,
      elapsedGenerationMs: trace.elapsedGenerationMs,
      phonemizationStarted: trace.phonemizationStarted,
      phonemizationCompleted: trace.phonemizationCompleted,
      tokenCount: trace.tokenCount,
      fragmentCount: trace.fragmentCount,
      inferenceStarted: trace.inferenceStarted,
      inferenceCompleted: trace.inferenceCompleted,
      waveformProduced: trace.waveformProduced,
      waveformSampleCount: trace.waveformSampleCount,
      bufferTransferred: trace.bufferTransferred,
      audioContextState: trace.audioContextState,
      playbackStarted: trace.playbackStarted,
      audioOutcome: trace.audioOutcome,
      cancellationReason: trace.cancellationReason,
      timeoutReason: trace.timeoutReason,
      workerError: trace.workerError,
      backendUsed: trace.backendUsed,
      fallbackAttempted: trace.fallbackAttempted,
      fallbackReason: trace.fallbackReason,
      stageTimestampsMs: trace.stageTimestampsMs,
    };
  }

  public buildInstallationDiagnosticReport(
    override?: Partial<NeuralInstallationDiagnosticReport>
  ): NeuralInstallationDiagnosticReport {
    const base = this.lastInstallDiagnostic;
    const backendForManifest =
      override?.backend ??
      base?.backend ??
      this.activeBackend ??
      this.capabilities?.recommendedBackend ??
      'wasm';

    const report: NeuralInstallationDiagnosticReport = {
      schemaVersion: 'holpdf-neural-install-diag-v1',
      generatedAtIso: new Date().toISOString(),
      failedArtifactId:
        override?.failedArtifactId ??
        base?.failedArtifactId ??
        this.lastError?.failedArtifactId ??
        null,
      failedStage: override?.failedStage ?? base?.failedStage ?? null,
      backend: backendForManifest,
      engineVersion: NEURAL_ENGINE_VERSION_LABEL,
      expectedBytes: override?.expectedBytes ?? base?.expectedBytes ?? null,
      receivedBytes: override?.receivedBytes ?? base?.receivedBytes ?? null,
      expectedSha256: override?.expectedSha256 ?? base?.expectedSha256 ?? null,
      receivedSha256: override?.receivedSha256 ?? base?.receivedSha256 ?? null,
      httpStatus: override?.httpStatus ?? base?.httpStatus ?? null,
      mimeType: override?.mimeType ?? base?.mimeType ?? null,
      anomaly:
        override?.anomaly ??
        base?.anomaly ??
        this.lastError?.anomaly ??
        'none',
      validArtifactIds: override?.validArtifactIds ?? base?.validArtifactIds ?? [],
      missingOrInvalidArtifactIds:
        override?.missingOrInvalidArtifactIds ?? base?.missingOrInvalidArtifactIds ?? [],
      totalRequiredBytes:
        override?.totalRequiredBytes ??
        base?.totalRequiredBytes ??
        getManifestKnownTotalBytes(backendForManifest),
      verifiedBytes: override?.verifiedBytes ?? base?.verifiedBytes ?? this.downloadedBytes ?? 0,
      remainingBytes: override?.remainingBytes ?? base?.remainingBytes ?? null,
      storageEstimate:
        override?.storageEstimate ??
        base?.storageEstimate ??
        (this.capabilities?.storageEstimate
          ? {
              quotaBytes: this.capabilities.storageEstimate.quotaBytes ?? null,
              usageBytes: this.capabilities.storageEstimate.usageBytes ?? null,
              availableBytes: this.capabilities.storageEstimate.availableBytes ?? null,
            }
          : null),
      cacheStatus:
        override?.cacheStatus ??
        base?.cacheStatus ??
        (this.capabilities?.cacheStorage === false ? 'unavailable' : 'available'),
      technicalErrorCode:
        override?.technicalErrorCode ??
        base?.technicalErrorCode ??
        this.lastError?.code ??
        null,
      technicalCause:
        override?.technicalCause ??
        base?.technicalCause ??
        this.lastError?.cause ??
        null,
      artifacts: override?.artifacts ?? base?.artifacts ?? [],
    };
    return report;
  }

  public clear(): void {
    this.samples = [];
    this.initErrorCount = 0;
    this.generationErrorCount = 0;
    this.cancellationCount = 0;
    this.webGpuFallbackCount = 0;
    this.downloadDurationMs = null;
    this.modelLoadMs = null;
    this.hasGeneratedSinceLoad = false;
    this.lastError = null;
    this.lastInstallDiagnostic = null;
    this.memoryAllocationFailed = false;
    this.allocationRequestedBytes = null;
    this.modelByteLength = null;
    this.modelLoadStage = 'idle';
    this.loadedArtifacts = [];
    this.activeWorkerCount = 0;
    this.activeSessionCount = 0;
    this.lastSuccessfulInitializationStep = null;
    this.failureStage = null;
    this.recoveryAttempted = false;
    this.recoverySuccessful = null;
    this.wasmMemoryBytes = null;
    this.generationTrace = createInitialGenerationTrace();
    this.cancellationTraces = [];
  }
}

export const neuralDiagnostics = new NeuralDiagnosticsCollector();

export function registerNeuralDiagnosticsHooks(): void {
  if (typeof globalThis === 'undefined') return;
  const g = globalThis as Record<string, unknown>;
  if (g.__HOLPDF_NEURAL_DIAGNOSTICS__) return;

  g.__HOLPDF_NEURAL_DIAGNOSTICS__ = {
    getStatus: () => neuralDiagnostics.getStatus(),
    getCapabilities: () => neuralDiagnostics.getCapabilities(),
    getModelInfo: () => neuralDiagnostics.getModelInfo(),
    getMemoryDiagnostics: () => neuralDiagnostics.getMemoryDiagnostics(),
    getBenchmarkResults: () => neuralDiagnostics.getBenchmarkResults(),
    getGenerationTrace: () => neuralDiagnostics.getGenerationTrace(),
    exportReport: () => neuralDiagnostics.exportReport(),
    exportTechnicalReport: () => neuralDiagnostics.buildAnonymizedTechnicalReport(),
    exportInstallDiagnostic: () => neuralDiagnostics.buildInstallationDiagnosticReport(),
    clear: () => neuralDiagnostics.clear(),
  };
}
