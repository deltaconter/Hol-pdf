import { detectDeviceCapabilities } from './deviceCapabilities';
import {
  DEFAULT_GENERATION_TIMEOUT_MS,
  DEFAULT_LOCAL_SPEED,
  isNeuralVoiceEnabled,
  MAX_LOCAL_SYNTHESIS_CHARS,
  NEURAL_ACTIVE_VOICE_ID,
  NEURAL_SAMPLE_RATE,
  QUICK_TEST_EXTRACT_ID,
} from './localConfig';
import {
  detectMemoryAllocationFailure,
  MEMORY_ALLOCATION_USER_MESSAGE,
  neuralDiagnostics,
} from './localDiagnostics';
import { createNeuralError, neuralModelManager, NeuralModelManager } from './modelManager';
import {
  prepareFrenchNeuralText,
  splitFrenchNeuralChunks,
} from './neuralTextSplitter';
import type {
  DeviceCapabilitiesReport,
  DownloadProgressInfo,
  GenerationPipelineStage,
  ModelLoadStage,
  NeuralBackend,
  NeuralCancellationReason,
  NeuralComputeMode,
  NeuralErrorCode,
  NeuralErrorInfo,
  NeuralMemoryMode,
  NeuralModelStatus,
  NeuralSynthesisChunkMeta,
  NeuralSynthesisResult,
  WorkerCommand,
  WorkerEvent,
} from './localTypes';

export { prepareFrenchNeuralText, splitFrenchNeuralChunks };

export interface NeuralWorkerLike {
  onmessage: ((event: MessageEvent<WorkerEvent>) => void) | null;
  onerror: ((event: ErrorEvent) => void) | null;
  onmessageerror?: ((event: MessageEvent) => void) | null;
  postMessage(command: WorkerCommand): void;
  terminate(): void;
}

export type NeuralWorkerFactory = () => NeuralWorkerLike;

function defaultWorkerFactory(): NeuralWorkerLike {
  if (typeof Worker === 'undefined') {
    throw new Error('WEB_WORKERS_UNAVAILABLE');
  }
  return new Worker(new URL('./kokoro.worker.ts', import.meta.url), {
    type: 'module',
  }) as unknown as NeuralWorkerLike;
}

/**
 * Utilitaire réservé au champ "Texte libre" de l'interface de prévisualisation.
 * N'est plus appliqué dans kokoroRuntime.generate() afin d'éviter toute troncature silencieuse.
 */
export function clampNeuralSynthesisText(
  text: string,
  maxChars: number = MAX_LOCAL_SYNTHESIS_CHARS
): { text: string; wasTruncated: boolean } {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) {
    return { text: trimmed, wasTruncated: false };
  }
  return {
    text: trimmed.slice(0, maxChars).trim(),
    wasTruncated: true,
  };
}

export function computeAdaptiveTimeoutMs(
  charCount: number,
  baseTimeoutMs: number = DEFAULT_GENERATION_TIMEOUT_MS,
  measuredRtf: number | null = null
): number {
  const normalizedBase =
    typeof baseTimeoutMs === 'number' && Number.isFinite(baseTimeoutMs) && baseTimeoutMs > 0
      ? baseTimeoutMs
      : DEFAULT_GENERATION_TIMEOUT_MS;
  if (normalizedBase < 5000) {
    // Allow fast deterministic timeouts in automated unit tests
    return normalizedBase;
  }
  const safeChars = Math.max(1, charCount);
  const estimatedAudioSec = Math.max(2, safeChars / 14);
  const rtfFactor =
    typeof measuredRtf === 'number' && Number.isFinite(measuredRtf) && measuredRtf > 0
      ? Math.max(1.5, Math.min(8, measuredRtf * 3))
      : 3.5;
  const adaptiveMs = Math.round(estimatedAudioSec * rtfFactor * 1000) + 45000;
  return Math.max(normalizedBase, Math.min(300000, adaptiveMs));
}

export interface BackendSwitchInspection {
  targetMode: NeuralComputeMode;
  targetBackend: NeuralBackend;
  readyToUse: boolean;
  missingArtifactIds: string[];
  missingArtifactLabels: string[];
  missingBytes: number;
  commonArtifactsPreserved: boolean;
}

export interface KokoroRuntimeStateSnapshot {
  modelStatus: NeuralModelStatus;
  computeMode: NeuralComputeMode;
  memoryMode: NeuralMemoryMode;
  activeBackend: NeuralBackend | null;
  isWorkerActive: boolean;
  activeWorkerCount: number;
  activeSessionCount: number;
  modelLoadStage: ModelLoadStage;
  isGenerating: boolean;
  isLoadingModel: boolean;
  currentStage: GenerationPipelineStage;
  elapsedMs: number | null;
  fragmentIndex: number;
  fragmentCount: number;
  lastBackendFallbackReason: string | null;
  preservedFailedText: string | null;
  capabilities: DeviceCapabilitiesReport | null;
  lastError: NeuralErrorInfo | null;
}

interface PendingOp {
  resolve: (event: WorkerEvent) => void;
  reject: (err: NeuralErrorInfo) => void;
  timeoutId: ReturnType<typeof setTimeout> | null;
  resetTimeout: () => void;
}

export interface KokoroRuntimeOptions {
  generationTimeoutMs?: number;
  loadTimeoutMs?: number;
}

function isWebGpuRecoverableErrorCode(code: NeuralErrorCode): boolean {
  return (
    code === 'webgpu-failed' ||
    code === 'gpu-device-lost' ||
    code === 'worker-timeout' ||
    code === 'worker-error' ||
    code === 'init-failed'
  );
}

function isMemoryAllocationError(err: NeuralErrorInfo): boolean {
  if (err.code === 'memory-allocation-failed' || err.code === 'out-of-memory') {
    return true;
  }
  if (err.code === 'worker-error') {
    return false;
  }
  return detectMemoryAllocationFailure(err.cause || err.message).matched;
}

function inferExtractId(explicitId?: string, extractLabel?: string): string {
  if (explicitId && explicitId.trim()) {
    return explicitId.trim().toLowerCase();
  }
  const normalized = (extractLabel || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
  if (normalized === 'test rapide' || normalized === 'quick-test') {
    return QUICK_TEST_EXTRACT_ID;
  }
  if (normalized === 'narration') return 'narration';
  if (normalized === 'dialogue') return 'dialogue';
  if (normalized === 'educatif') return 'educational';
  if (normalized === 'personnalise') return 'custom';
  return normalized.replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'custom';
}

export class KokoroRuntimeController {
  private worker: NeuralWorkerLike | null = null;
  private capabilities: DeviceCapabilitiesReport | null = null;
  private modelStatus: NeuralModelStatus = 'not-downloaded';
  private computeMode: NeuralComputeMode = neuralDiagnostics.getComputeMode();
  private memoryMode: NeuralMemoryMode = neuralDiagnostics.getMemoryMode();
  private activeMemoryMode: NeuralMemoryMode | null = null;
  private activeBackend: NeuralBackend | null = null;
  private isGeneratingFlag = false;
  private isPreparingGeneration = false;
  private abortPrepareRequested = false;
  private lastError: NeuralErrorInfo | null = null;

  private currentStage: GenerationPipelineStage = 'idle';
  private fragmentIndex = 0;
  private fragmentCount = 0;
  private lastBackendFallbackReason: string | null = null;
  private preservedFailedText: string | null = null;

  private opCounter = 0;
  private currentLoadOpId: string | null = null;
  private currentGenerationOpId: string | null = null;
  private loadPromise: Promise<
    { ok: true; backend: NeuralBackend } | { ok: false; error: NeuralErrorInfo }
  > | null = null;
  private pendingOps = new Map<string, PendingOp>();
  private listeners = new Set<(snap: KokoroRuntimeStateSnapshot) => void>();

  private generationTimeoutMs: number;
  private loadTimeoutMs: number;

  constructor(
    private modelManager: NeuralModelManager = neuralModelManager,
    private createWorker: NeuralWorkerFactory = defaultWorkerFactory,
    private detectCapabilitiesFn: (options?: {
      disableWebGpu?: boolean;
    }) => Promise<DeviceCapabilitiesReport> = (options) =>
      detectDeviceCapabilities({
        probeWebGpuAdapter: true,
        disableWebGpu: options?.disableWebGpu,
      }),
    options?: KokoroRuntimeOptions
  ) {
    this.generationTimeoutMs = options?.generationTimeoutMs ?? DEFAULT_GENERATION_TIMEOUT_MS;
    this.loadTimeoutMs = options?.loadTimeoutMs ?? 120000;
  }

  public subscribe(listener: (snap: KokoroRuntimeStateSnapshot) => void): () => void {
    this.listeners.add(listener);
    listener(this.getSnapshot());
    return () => {
      this.listeners.delete(listener);
    };
  }

  public getSnapshot(): KokoroRuntimeStateSnapshot {
    const trace = neuralDiagnostics.getGenerationTrace();
    const memDiag = neuralDiagnostics.getMemoryDiagnostics();
    return {
      modelStatus: this.modelStatus,
      computeMode: this.computeMode,
      memoryMode: this.memoryMode,
      activeBackend: this.activeBackend,
      isWorkerActive: Boolean(this.worker),
      activeWorkerCount: this.worker ? 1 : 0,
      activeSessionCount: this.activeBackend ? 1 : 0,
      modelLoadStage: memDiag.modelLoadStage,
      isGenerating: this.isGeneratingFlag,
      isLoadingModel: Boolean(this.loadPromise),
      currentStage: this.currentStage,
      elapsedMs:
        this.isGeneratingFlag || this.isPreparingGeneration || Boolean(this.loadPromise)
          ? trace.elapsedGenerationMs
          : null,
      fragmentIndex: this.fragmentIndex,
      fragmentCount: this.fragmentCount,
      lastBackendFallbackReason: this.lastBackendFallbackReason,
      preservedFailedText: this.preservedFailedText,
      capabilities: this.capabilities,
      lastError: this.lastError,
    };
  }

  private notify(): void {
    const snap = this.getSnapshot();
    this.listeners.forEach((fn) => {
      try {
        fn(snap);
      } catch {
        // Ignore subscriber errors
      }
    });
  }

  private nextOperationId(prefix: string): string {
    this.opCounter += 1;
    return `${prefix}-${Date.now()}-${this.opCounter}`;
  }

  public getComputeMode(): NeuralComputeMode {
    return this.computeMode;
  }

  public setComputeMode(mode: NeuralComputeMode): void {
    this.computeMode = mode;
    neuralDiagnostics.setComputeMode(mode);
    this.notify();
  }

  public getMemoryMode(): NeuralMemoryMode {
    return this.memoryMode;
  }

  public setMemoryMode(mode: NeuralMemoryMode): void {
    this.memoryMode = mode;
    neuralDiagnostics.setMemoryMode(mode);
    this.notify();
  }

  public async switchMemoryMode(
    targetMode: NeuralMemoryMode,
    options?: { resetSession?: boolean }
  ): Promise<void> {
    if (this.currentGenerationOpId) {
      this.cancelActiveGeneration('backend-change', 'KokoroRuntimeController.switchMemoryMode');
    }

    const changed = this.memoryMode !== targetMode || this.activeMemoryMode !== targetMode;
    this.setMemoryMode(targetMode);

    if (options?.resetSession !== false && changed && (this.worker || this.activeBackend)) {
      this.terminateWorkerInstance('memory-mode-change');
      const backendToCheck = this.activeBackend ?? 'wasm';
      const inspection = await this.modelManager.inspectStoredModel(backendToCheck, {
        silent: true,
      });
      this.modelStatus = inspection.status;
      neuralDiagnostics.setModelState({
        status: this.modelStatus,
        backend: null,
      });
    }

    this.notify();
  }

  private resolveTargetBackend(
    caps: DeviceCapabilitiesReport,
    explicitPreferred?: NeuralBackend
  ): NeuralBackend {
    if (explicitPreferred && explicitPreferred !== 'unavailable') {
      return explicitPreferred;
    }
    if (this.computeMode === 'wasm') {
      return 'wasm';
    }
    if (this.computeMode === 'webgpu') {
      return 'webgpu';
    }
    return caps.recommendedBackend === 'unavailable' ? 'wasm' : caps.recommendedBackend;
  }

  public async inspectBackendSwitch(targetMode: NeuralComputeMode): Promise<BackendSwitchInspection> {
    const caps = this.capabilities ?? (await this.refreshCapabilities());
    const targetBackend: NeuralBackend =
      targetMode === 'wasm'
        ? 'wasm'
        : targetMode === 'webgpu'
        ? 'webgpu'
        : caps.recommendedBackend === 'unavailable'
        ? 'wasm'
        : caps.recommendedBackend;

    const inspection = await this.modelManager.inspectStoredModel(targetBackend, { silent: true });
    const missingEntries = inspection.entries.filter((e) => e.status !== 'valid');
    const missingBytes = missingEntries.reduce(
      (sum, entry) => sum + (entry.expectedBytes ?? 0),
      0
    );

    return {
      targetMode,
      targetBackend,
      readyToUse: inspection.status === 'downloaded',
      missingArtifactIds: inspection.missingArtifactIds,
      missingArtifactLabels: missingEntries.map((e) => e.label),
      missingBytes,
      commonArtifactsPreserved: inspection.commonArtifactsAllValid,
    };
  }

  public async downloadMissingBackendArtifacts(
    backend: 'webgpu' | 'wasm',
    onProgress?: (progress: DownloadProgressInfo) => void
  ): Promise<{ ok: true } | { ok: false; error: NeuralErrorInfo }> {
    const res = await this.modelManager.downloadModel({
      consentGranted: true,
      backend,
      repairMode: true,
      onProgress,
    });
    if (res.ok === false) {
      this.lastError = res.error;
      this.notify();
      return { ok: false, error: res.error };
    }
    this.modelStatus = 'downloaded';
    this.lastError = null;
    this.notify();
    return { ok: true };
  }

  public async switchComputeMode(
    targetMode: NeuralComputeMode,
    options?: { resetSession?: boolean }
  ): Promise<BackendSwitchInspection> {
    if (this.currentGenerationOpId) {
      this.cancelActiveGeneration('backend-change', 'KokoroRuntimeController.switchComputeMode');
    }

    this.setComputeMode(targetMode);
    const inspection = await this.inspectBackendSwitch(targetMode);

    if (
      options?.resetSession !== false &&
      this.activeBackend &&
      this.activeBackend !== inspection.targetBackend
    ) {
      this.activeBackend = null;
      this.modelStatus = inspection.readyToUse ? 'downloaded' : this.modelStatus;
      neuralDiagnostics.setModelState({
        status: this.modelStatus,
        backend: null,
      });
    }

    this.notify();
    return inspection;
  }

  public async refreshCapabilities(options?: {
    disableWebGpu?: boolean;
  }): Promise<DeviceCapabilitiesReport> {
    const caps = await this.detectCapabilitiesFn({
      disableWebGpu: options?.disableWebGpu,
    });
    this.capabilities = caps;
    neuralDiagnostics.setCapabilities(caps);

    const defaultBackend = this.resolveTargetBackend(caps);
    let inspection = await this.modelManager.inspectStoredModel(defaultBackend);
    if (
      this.computeMode === 'auto' &&
      inspection.status !== 'downloaded' &&
      defaultBackend === 'webgpu' &&
      inspection.metadata?.backend === 'wasm'
    ) {
      const wasmInspection = await this.modelManager.inspectStoredModel('wasm');
      if (wasmInspection.status === 'downloaded') {
        inspection = wasmInspection;
      }
    }
    if (!this.loadPromise && this.modelStatus !== 'ready' && this.modelStatus !== 'loading') {
      this.modelStatus = inspection.status;
    }
    this.notify();
    return caps;
  }

  private ensureWorker(): NeuralWorkerLike {
    if (this.worker) return this.worker;

    const worker = this.createWorker();
    worker.onmessage = (event: MessageEvent<WorkerEvent>) => {
      this.handleWorkerEvent(event.data);
    };
    worker.onerror = (errEvent: ErrorEvent) => {
      const err = createNeuralError(
        'worker-error',
        'Le moteur vocal local a rencontré une erreur interne et a été arrêté proprement.',
        {
          canRetry: true,
          canDeleteModel: true,
          canFallbackToWasm: this.activeBackend === 'webgpu',
          cause: errEvent?.message || 'Worker error',
        }
      );
      this.handleWorkerFailure(err);
    };
    worker.onmessageerror = () => {
      const err = createNeuralError(
        'worker-error',
        'Communication interrompue avec le worker vocal local.',
        {
          canRetry: true,
          canFallbackToWasm: this.activeBackend === 'webgpu',
        }
      );
      this.handleWorkerFailure(err);
    };

    this.worker = worker;
    neuralDiagnostics.setRuntimeCounts({
      activeWorkerCount: 1,
      activeSessionCount: this.activeBackend ? 1 : 0,
    });
    this.notify();
    return worker;
  }

  private terminateWorkerInstance(reason?: string): void {
    const worker = this.worker;
    this.worker = null;
    if (worker) {
      try {
        worker.terminate();
      } catch {
        // Ignore worker termination errors
      }
    }
    if (reason) {
      this.activeBackend = null;
      this.activeMemoryMode = null;
    }
    neuralDiagnostics.setRuntimeCounts({
      activeWorkerCount: 0,
      activeSessionCount: this.activeBackend ? 1 : 0,
    });
  }

  private handleWorkerFailure(err: NeuralErrorInfo): void {
    const activeOp = this.currentGenerationOpId;
    const failedBackend = this.activeBackend;
    const stageAtFailure = this.currentStage;

    const pendingEntries = Array.from(this.pendingOps.values());
    this.pendingOps.clear();

    for (const pending of pendingEntries) {
      if (pending.timeoutId) clearTimeout(pending.timeoutId);
      pending.reject(err);
    }

    if (activeOp) {
      neuralDiagnostics.recordCancellation({
        operationId: activeOp,
        reason: 'worker-failure',
        stageReached: stageAtFailure,
        backend: failedBackend,
        origin: err.cause || err.message,
      });
    }

    this.isGeneratingFlag = false;
    this.currentGenerationOpId = null;
    this.currentLoadOpId = null;
    this.loadPromise = null;
    this.activeBackend = null;
    this.currentStage = 'error';
    this.modelStatus = 'error';
    this.lastError = err;
    neuralDiagnostics.recordError(err, 'generation');
    neuralDiagnostics.setModelState({ status: 'error', backend: null });

    this.terminateWorkerInstance(err.cause);
    this.notify();
  }

  private handleWorkerEvent(event: WorkerEvent | undefined): void {
    if (!event || !event.operationId) return;

    if (event.type === 'GENERATION_STARTED') {
      return;
    }

    if (event.type === 'MODEL_LOAD_STAGE') {
      const payload = event.payload || {};
      const stage =
        typeof payload.stage === 'string' ? (payload.stage as ModelLoadStage) : 'idle';
      neuralDiagnostics.recordModelLoadStage(stage, {
        loadedArtifacts: Array.isArray(payload.loadedArtifacts)
          ? (payload.loadedArtifacts as string[])
          : undefined,
        modelByteLength:
          typeof payload.modelByteLength === 'number' ? payload.modelByteLength : undefined,
        wasmMemoryBytes:
          typeof payload.wasmMemoryBytes === 'number' ? payload.wasmMemoryBytes : undefined,
        activeWorkerCount: this.worker ? 1 : 0,
        activeSessionCount: stage === 'ready' ? 1 : 0,
        isFailure: Boolean(payload.isFailure),
      });
      const pendingLoadOp = this.pendingOps.get(event.operationId);
      if (pendingLoadOp) {
        pendingLoadOp.resetTimeout();
      }
      this.notify();
      return;
    }

    if (event.type === 'GENERATION_STAGE') {
      const payload = event.payload || {};
      const stage =
        typeof payload.stage === 'string'
          ? (payload.stage as GenerationPipelineStage)
          : null;
      if (stage && (!this.currentGenerationOpId || event.operationId === this.currentGenerationOpId)) {
        this.currentStage = stage;
        if (typeof payload.currentFragmentIndex === 'number') {
          this.fragmentIndex = payload.currentFragmentIndex;
        }
        if (typeof payload.fragmentCount === 'number') {
          this.fragmentCount = payload.fragmentCount;
        }
        neuralDiagnostics.recordGenerationStage(stage, {
          operationId: event.operationId,
          timestampMs:
            typeof payload.timestampMs === 'number' ? payload.timestampMs : undefined,
          backend:
            payload.backend === 'webgpu' || payload.backend === 'wasm'
              ? (payload.backend as NeuralBackend)
              : this.activeBackend,
          tokenCount: typeof payload.tokenCount === 'number' ? payload.tokenCount : undefined,
          fragmentCount:
            typeof payload.fragmentCount === 'number' ? payload.fragmentCount : undefined,
          currentFragmentIndex:
            typeof payload.currentFragmentIndex === 'number'
              ? payload.currentFragmentIndex
              : undefined,
          waveformSampleCount:
            typeof payload.waveformSampleCount === 'number'
              ? payload.waveformSampleCount
              : undefined,
        });

        const pendingStageOp = this.pendingOps.get(event.operationId);
        if (pendingStageOp) {
          pendingStageOp.resetTimeout();
        }
        this.notify();
      }
      return;
    }

    const pending = this.pendingOps.get(event.operationId);
    if (!pending) {
      // Stale / superseded operation event: ignore cleanly
      return;
    }

    if (event.type === 'DOWNLOAD_PROGRESS') {
      return;
    }

    if (pending.timeoutId) clearTimeout(pending.timeoutId);
    this.pendingOps.delete(event.operationId);

    if (event.type === 'GENERATION_ERROR') {
      const payload = event.payload || {};
      const rawCause = typeof payload.cause === 'string' ? payload.cause : undefined;
      const rawMsg =
        typeof payload.message === 'string'
          ? payload.message
          : 'Une erreur est survenue dans le moteur vocal local.';
      const memDetected = detectMemoryAllocationFailure(
        `${rawMsg} ${rawCause || ''}`.trim()
      );
      let code = (typeof payload.code === 'string'
        ? payload.code
        : 'generation-failed') as NeuralErrorCode;
      if (memDetected.matched && code !== 'memory-allocation-failed') {
        code = 'memory-allocation-failed';
      }
      const isMemErr = code === 'memory-allocation-failed' || code === 'out-of-memory';
      const allocationRequestedBytes =
        typeof payload.allocationRequestedBytes === 'number'
          ? payload.allocationRequestedBytes
          : memDetected.allocationRequestedBytes;
      const failureStage =
        typeof payload.failureStage === 'string'
          ? (payload.failureStage as ModelLoadStage)
          : undefined;
      const err = createNeuralError(
        code,
        isMemErr ? MEMORY_ALLOCATION_USER_MESSAGE : rawMsg,
        {
          canRetry: true,
          canDeleteModel:
            !isMemErr && (code === 'missing-resource' || code === 'invalid-model'),
          canRepair: false,
          canFallbackToStandard: isMemErr ? true : undefined,
          canTryLowMemory: isMemErr,
          allocationRequestedBytes,
          failureStage,
          canFallbackToWasm:
            !isMemErr &&
            (code === 'webgpu-failed' ||
              code === 'gpu-device-lost' ||
              this.activeBackend === 'webgpu'),
          cause: rawCause,
        }
      );
      pending.reject(err);
      return;
    }

    pending.resolve(event);
  }

  private sendCommand(
    command: WorkerCommand,
    timeoutMs: number = DEFAULT_GENERATION_TIMEOUT_MS
  ): Promise<WorkerEvent> {
    const worker = this.ensureWorker();
    return new Promise((resolve, reject) => {
      let timeoutId: ReturnType<typeof setTimeout> | null = null;

      const scheduleTimeout = () => {
        if (timeoutId) clearTimeout(timeoutId);
        timeoutId = setTimeout(() => {
          if (this.pendingOps.has(command.operationId)) {
            this.pendingOps.delete(command.operationId);
            const stageLabel = this.currentStage !== 'idle' ? ` (étape : ${this.currentStage})` : '';
            reject(
              createNeuralError(
                'worker-timeout',
                `Le moteur vocal local a dépassé le délai maximal de réponse${stageLabel}.`,
                {
                  canRetry: true,
                  canFallbackToWasm: this.activeBackend === 'webgpu',
                  cause: `WORKER_TIMEOUT:${command.type}:${this.currentStage}`,
                }
              )
            );
          }
        }, timeoutMs);
        const existing = this.pendingOps.get(command.operationId);
        if (existing) {
          existing.timeoutId = timeoutId;
        }
      };

      this.pendingOps.set(command.operationId, {
        resolve,
        reject,
        timeoutId: null,
        resetTimeout: scheduleTimeout,
      });
      scheduleTimeout();

      try {
        worker.postMessage(command);
      } catch (err) {
        if (timeoutId) clearTimeout(timeoutId);
        this.pendingOps.delete(command.operationId);
        reject(
          createNeuralError(
            'worker-error',
            "Impossible d'envoyer la commande au moteur vocal local.",
            { cause: err instanceof Error ? err.message : String(err) }
          )
        );
      }
    });
  }

  public async ensureModelLoaded(options?: {
    preferredBackend?: NeuralBackend;
    forceReload?: boolean;
  }): Promise<
    | { ok: true; backend: NeuralBackend }
    | { ok: false; error: NeuralErrorInfo }
  > {
    if (!isNeuralVoiceEnabled()) {
      const err = createNeuralError(
        'disabled',
        'Holpdf Neural Voice est désactivé dans la configuration.'
      );
      this.lastError = err;
      this.notify();
      return { ok: false, error: err };
    }

    const explicitBackendMatchesActive =
      !options?.preferredBackend ||
      options.preferredBackend === 'unavailable' ||
      options.preferredBackend === this.activeBackend;
    const modeMatchesActive =
      options?.preferredBackend !== undefined ||
      this.computeMode === 'auto' ||
      this.computeMode === this.activeBackend;
    const memoryModeMatchesActive =
      !this.activeMemoryMode || this.activeMemoryMode === this.memoryMode;

    if (
      !options?.forceReload &&
      this.modelStatus === 'ready' &&
      this.activeBackend &&
      this.worker &&
      explicitBackendMatchesActive &&
      modeMatchesActive &&
      memoryModeMatchesActive
    ) {
      return { ok: true, backend: this.activeBackend };
    }

    // Single-load guard: reuse in-flight load promise instead of loading twice
    if (this.loadPromise && !options?.forceReload) {
      return this.loadPromise;
    }

    this.loadPromise = (async () => {
      const caps = this.capabilities ?? (await this.refreshCapabilities());
      if (!caps.supportsAnyBackend || !caps.webWorkers) {
        const err = createNeuralError(
          'incompatible-device',
          'Cet appareil ne prend pas en charge les Web Workers ou WebAssembly nécessaires au modèle vocal local.',
          { canRetry: false }
        );
        this.modelStatus = 'error';
        this.lastError = err;
        neuralDiagnostics.recordError(err, 'init');
        this.notify();
        return { ok: false as const, error: err };
      }

      let targetBackend = this.resolveTargetBackend(caps, options?.preferredBackend);

      if (targetBackend === 'webgpu' && (!caps.webGpu || caps.webGpuAdapterAvailable === false)) {
        if (this.computeMode === 'webgpu' || options?.preferredBackend === 'webgpu') {
          const err = createNeuralError(
            'webgpu-failed',
            'WebGPU est indisponible ou sans adaptateur compatible sur cet appareil.',
            { canFallbackToWasm: true, canRetry: false, cause: 'WEBGPU_ADAPTER_UNAVAILABLE' }
          );
          this.modelStatus = 'downloaded';
          this.lastError = err;
          neuralDiagnostics.recordError(err, 'init');
          this.notify();
          return { ok: false as const, error: err };
        }
        targetBackend = 'wasm';
      }

      let inspection = await this.modelManager.inspectStoredModel(targetBackend);
      if (
        !options?.preferredBackend &&
        this.computeMode === 'auto' &&
        inspection.status !== 'downloaded' &&
        targetBackend === 'webgpu' &&
        inspection.metadata?.backend === 'wasm'
      ) {
        const wasmInspection = await this.modelManager.inspectStoredModel('wasm');
        if (wasmInspection.status === 'downloaded') {
          targetBackend = 'wasm';
          inspection = wasmInspection;
        }
      }

      if (inspection.status !== 'downloaded') {
        const err = createNeuralError(
          inspection.status === 'incomplete' ? 'invalid-model' : 'missing-resource',
          inspection.status === 'incomplete'
            ? 'Le modèle local est incomplet ou obsolète. Vous pouvez réparer l’installation sans tout supprimer.'
            : targetBackend === 'wasm'
            ? 'Les fichiers du moteur WebAssembly ne sont pas encore installés localement (~14,2 Mo).'
            : 'Téléchargez le modèle local avant de démarrer la synthèse vocale.',
          {
            canDeleteModel: inspection.status === 'incomplete',
            canRepair: inspection.status === 'incomplete',
            canFallbackToWasm:
              (inspection.status === 'incomplete' || inspection.status === 'not-downloaded') &&
              targetBackend === 'webgpu',
          }
        );
        this.modelStatus = inspection.status;
        this.lastError = err;
        neuralDiagnostics.recordError(err, 'init');
        this.notify();
        return { ok: false as const, error: err };
      }

      this.modelStatus = 'loading';
      this.lastError = null;
      neuralDiagnostics.setModelState({ status: 'loading' });
      this.notify();

      const loadOpId = this.nextOperationId('load');
      this.currentLoadOpId = loadOpId;

      try {
        const evt = await this.sendCommand(
          {
            type: 'LOAD_MODEL',
            operationId: loadOpId,
            payload: {
              backend: targetBackend,
              memoryMode: this.memoryMode,
              forceReload: Boolean(
                options?.forceReload ||
                  (this.activeBackend && this.activeBackend !== targetBackend) ||
                  (this.activeMemoryMode && this.activeMemoryMode !== this.memoryMode)
              ),
            },
          },
          this.loadTimeoutMs
        );

        if (evt.type === 'CANCELLED') {
          const cancelErr = createNeuralError(
            'download-cancelled',
            'Chargement du modèle annulé.'
          );
          this.modelStatus = 'downloaded';
          this.lastError = cancelErr;
          this.notify();
          return { ok: false as const, error: cancelErr };
        }

        const resolvedBackend =
          evt.payload?.backend === 'webgpu' || evt.payload?.backend === 'wasm'
            ? (evt.payload.backend as NeuralBackend)
            : targetBackend;
        const resolvedMemoryMode: NeuralMemoryMode =
          evt.payload?.memoryMode === 'low-memory' ? 'low-memory' : this.memoryMode;
        const loadMs =
          typeof evt.payload?.loadMs === 'number' ? evt.payload.loadMs : 0;

        if (evt.payload?.fallbackUsed) {
          neuralDiagnostics.recordWebGpuFallback('worker-load-fallback');
          this.lastBackendFallbackReason = 'worker-load-fallback';
        }

        this.activeBackend = resolvedBackend;
        this.activeMemoryMode = resolvedMemoryMode;
        this.modelStatus = 'ready';
        this.lastError = null;
        neuralDiagnostics.recordModelLoaded(loadMs, resolvedBackend, {
          threadCount:
            typeof evt.payload?.threadCount === 'number' ? evt.payload.threadCount : 1,
          wasmSimd:
            typeof evt.payload?.wasmSimd === 'boolean' ? evt.payload.wasmSimd : true,
          loadedArtifacts: Array.isArray(evt.payload?.loadedArtifacts)
            ? (evt.payload.loadedArtifacts as string[])
            : undefined,
          modelByteLength:
            typeof evt.payload?.modelByteLength === 'number'
              ? evt.payload.modelByteLength
              : undefined,
          wasmMemoryBytes:
            typeof evt.payload?.wasmMemoryBytes === 'number'
              ? evt.payload.wasmMemoryBytes
              : undefined,
          memoryMode: resolvedMemoryMode,
        });
        this.notify();

        return { ok: true as const, backend: resolvedBackend };
      } catch (err: unknown) {
        const rawErr =
          err && typeof err === 'object' && 'code' in err
            ? (err as NeuralErrorInfo)
            : createNeuralError('init-failed', 'Échec du chargement du modèle local.');

        const memCheck = detectMemoryAllocationFailure(
          `${rawErr.message} ${rawErr.cause || ''}`.trim()
        );
        const isMemError =
          rawErr.code === 'memory-allocation-failed' ||
          rawErr.code === 'out-of-memory' ||
          memCheck.matched;

        const neuralErr: NeuralErrorInfo = isMemError
          ? createNeuralError('memory-allocation-failed', MEMORY_ALLOCATION_USER_MESSAGE, {
              canRetry: true,
              canDeleteModel: false,
              canRepair: false,
              canFallbackToStandard: true,
              canTryLowMemory: true,
              allocationRequestedBytes:
                rawErr.allocationRequestedBytes ?? memCheck.allocationRequestedBytes,
              failureStage: rawErr.failureStage ?? neuralDiagnostics.getMemoryDiagnostics().modelLoadStage,
              cause: rawErr.cause || rawErr.message,
            })
          : rawErr;

        if (isMemError) {
          this.terminateWorkerInstance('memory-allocation-failed');
          // Keep downloaded files intact & never mark model corrupt/incomplete
          this.modelStatus = 'downloaded';
          this.activeBackend = null;
          this.activeMemoryMode = null;
          this.lastError = neuralErr;
          neuralDiagnostics.recordError(neuralErr, 'init');
          neuralDiagnostics.setModelState({ status: 'downloaded', backend: null });
          this.notify();
          return { ok: false as const, error: neuralErr };
        }

        if (neuralErr.code === 'worker-timeout' || neuralErr.code === 'gpu-device-lost') {
          this.terminateWorkerInstance(neuralErr.cause);
        }

        // Single automatic fallback from WebGPU load failure to cached WASM when computeMode is auto
        if (
          this.computeMode === 'auto' &&
          !options?.preferredBackend &&
          targetBackend === 'webgpu' &&
          isWebGpuRecoverableErrorCode(neuralErr.code)
        ) {
          const wasmCheck = await this.modelManager.inspectStoredModel('wasm', { silent: true });
          if (wasmCheck.status === 'downloaded') {
            const reason = `webgpu-load-failed:${neuralErr.code}`;
            neuralDiagnostics.recordWebGpuFallback(reason);
            this.lastBackendFallbackReason = reason;
            this.terminateWorkerInstance(reason);
            try {
              const fallbackOpId = this.nextOperationId('load');
              this.currentLoadOpId = fallbackOpId;
              const wasmEvt = await this.sendCommand(
                {
                  type: 'LOAD_MODEL',
                  operationId: fallbackOpId,
                  payload: {
                    backend: 'wasm',
                    memoryMode: this.memoryMode,
                    forceReload: true,
                  },
                },
                this.loadTimeoutMs
              );
              const wasmMs =
                typeof wasmEvt.payload?.loadMs === 'number' ? wasmEvt.payload.loadMs : 0;
              this.activeBackend = 'wasm';
              this.activeMemoryMode = this.memoryMode;
              this.modelStatus = 'ready';
              this.lastError = null;
              neuralDiagnostics.recordModelLoaded(wasmMs, 'wasm', {
                threadCount:
                  typeof wasmEvt.payload?.threadCount === 'number'
                    ? wasmEvt.payload.threadCount
                    : 1,
                wasmSimd:
                  typeof wasmEvt.payload?.wasmSimd === 'boolean'
                    ? wasmEvt.payload.wasmSimd
                    : true,
                loadedArtifacts: Array.isArray(wasmEvt.payload?.loadedArtifacts)
                  ? (wasmEvt.payload.loadedArtifacts as string[])
                  : undefined,
                modelByteLength:
                  typeof wasmEvt.payload?.modelByteLength === 'number'
                    ? wasmEvt.payload.modelByteLength
                    : undefined,
                wasmMemoryBytes:
                  typeof wasmEvt.payload?.wasmMemoryBytes === 'number'
                    ? wasmEvt.payload.wasmMemoryBytes
                    : undefined,
                memoryMode: this.memoryMode,
              });
              this.notify();
              return { ok: true as const, backend: 'wasm' as NeuralBackend };
            } catch (fallbackErr: unknown) {
              const fbRaw =
                fallbackErr && typeof fallbackErr === 'object' && 'code' in fallbackErr
                  ? (fallbackErr as NeuralErrorInfo)
                  : null;
              if (fbRaw && isMemoryAllocationError(fbRaw)) {
                this.terminateWorkerInstance('memory-allocation-failed');
                this.modelStatus = 'downloaded';
                this.activeBackend = null;
                this.activeMemoryMode = null;
                this.lastError = fbRaw;
                neuralDiagnostics.recordError(fbRaw, 'init');
                neuralDiagnostics.setModelState({ status: 'downloaded', backend: null });
                this.notify();
                return { ok: false as const, error: fbRaw };
              }
            }
          }
        }

        this.modelStatus = 'error';
        this.activeBackend = null;
        this.activeMemoryMode = null;
        this.lastError = neuralErr;
        neuralDiagnostics.recordError(neuralErr, 'init');
        neuralDiagnostics.setModelState({ status: 'error', backend: null });
        this.notify();
        return { ok: false as const, error: neuralErr };
      } finally {
        this.currentLoadOpId = null;
        this.loadPromise = null;
      }
    })();

    return this.loadPromise;
  }

  public async retryWithLowMemory(params: {
    text: string;
    speed?: number;
    voiceId?: string;
    extractId?: string;
    extractLabel?: string;
  }): Promise<NeuralSynthesisResult> {
    neuralDiagnostics.recordMemoryRecoveryAttempt(true, null);
    await this.switchMemoryMode('low-memory', { resetSession: true });
    try {
      const result = await this.generate({
        ...params,
        forceBackendReload: true,
        allowLowMemoryRecovery: false,
      });
      neuralDiagnostics.recordMemoryRecoveryAttempt(true, true);
      this.notify();
      return result;
    } catch (err) {
      neuralDiagnostics.recordMemoryRecoveryAttempt(true, false);
      this.notify();
      throw err;
    }
  }

  public async generate(params: {
    text: string;
    speed?: number;
    voiceId?: string;
    extractId?: string;
    extractLabel?: string;
    preferredBackend?: NeuralBackend;
    forceBackendReload?: boolean;
    rejectIfConcurrent?: boolean;
    fallbackToWasmOnFailure?: boolean;
    allowLowMemoryRecovery?: boolean;
  }): Promise<NeuralSynthesisResult> {
    if (!isNeuralVoiceEnabled()) {
      const err = createNeuralError(
        'disabled',
        'Holpdf Neural Voice est actuellement désactivé.'
      );
      this.lastError = err;
      this.notify();
      throw err;
    }

    const fullText = params.text.trim();
    if (!fullText) {
      const err = createNeuralError(
        'generation-failed',
        'Saisissez ou sélectionnez un texte avant de lancer la génération.'
      );
      this.lastError = err;
      this.notify();
      throw err;
    }

    // Reject concurrent requests while loading model or preparing generation
    if (this.loadPromise !== null || this.isPreparingGeneration) {
      const busyErr = createNeuralError(
        'generation-in-progress',
        'Le modèle local ou une synthèse précédente est déjà en cours. Patientez ou annulez d’abord.',
        { canRetry: true }
      );
      this.lastError = busyErr;
      this.notify();
      throw busyErr;
    }

    if (this.currentGenerationOpId) {
      if (params.rejectIfConcurrent) {
        const busyErr = createNeuralError(
          'generation-in-progress',
          'Une génération vocale est déjà en cours. Patientez ou annulez d’abord.',
          { canRetry: true }
        );
        this.lastError = busyErr;
        this.notify();
        throw busyErr;
      }
      this.cancelActiveGeneration('generation-replaced', 'KokoroRuntimeController.generate');
    }

    this.preservedFailedText = fullText;

    const canAttemptLowMemoryRecovery =
      params.allowLowMemoryRecovery !== false && this.memoryMode === 'standard';

    try {
      return await this.executeGenerateAttempt(fullText, params, false, null);
    } catch (err: unknown) {
      if (
        canAttemptLowMemoryRecovery &&
        err &&
        typeof err === 'object' &&
        'code' in err &&
        isMemoryAllocationError(err as NeuralErrorInfo)
      ) {
        // Single controlled recovery attempt in low-memory mode (never loops)
        neuralDiagnostics.recordMemoryRecoveryAttempt(true, null);
        await this.switchMemoryMode('low-memory', { resetSession: true });
        try {
          const recovered = await this.executeGenerateAttempt(
            fullText,
            {
              ...params,
              forceBackendReload: true,
              allowLowMemoryRecovery: false,
            },
            false,
            'memory-allocation-recovery:low-memory'
          );
          neuralDiagnostics.recordMemoryRecoveryAttempt(true, true);
          this.notify();
          return recovered;
        } catch (retryErr: unknown) {
          neuralDiagnostics.recordMemoryRecoveryAttempt(true, false);
          this.notify();
          throw retryErr;
        }
      }
      throw err;
    }
  }

  private async executeGenerateAttempt(
    fullText: string,
    params: {
      speed?: number;
      voiceId?: string;
      extractId?: string;
      extractLabel?: string;
      preferredBackend?: NeuralBackend;
      forceBackendReload?: boolean;
      fallbackToWasmOnFailure?: boolean;
      allowLowMemoryRecovery?: boolean;
    },
    fallbackAttempted: boolean,
    fallbackReason: string | null
  ): Promise<NeuralSynthesisResult> {
    this.isPreparingGeneration = true;
    this.abortPrepareRequested = false;
    this.currentStage = 'ui-request-received';
    this.fragmentIndex = 0;
    this.fragmentCount = 0;

    if (!fallbackAttempted) {
      neuralDiagnostics.beginGenerationTrace({
        backend: params.preferredBackend ?? this.activeBackend,
        fallbackAttempted: false,
        fallbackReason: null,
      });
    } else {
      neuralDiagnostics.recordGenerationStage('ui-request-received', {
        backend: 'wasm',
        fallbackAttempted: true,
        fallbackReason,
      });
    }
    this.notify();

    let loaded:
      | { ok: true; backend: NeuralBackend }
      | { ok: false; error: NeuralErrorInfo };
    try {
      loaded = await this.ensureModelLoaded({
        preferredBackend: params.preferredBackend,
        forceReload: params.forceBackendReload || fallbackAttempted,
      });
    } finally {
      this.isPreparingGeneration = false;
    }

    if (this.abortPrepareRequested) {
      this.abortPrepareRequested = false;
      this.currentStage = 'cancelled';
      this.notify();
      throw createNeuralError('download-cancelled', 'Génération vocale annulée.');
    }

    if (loaded.ok === false) {
      this.currentStage = 'error';
      this.notify();
      throw loaded.error;
    }

    const opId = this.nextOperationId('gen');
    this.currentGenerationOpId = opId;
    this.isGeneratingFlag = true;
    this.lastError = null;
    this.currentStage = 'operation-id-assigned';
    neuralDiagnostics.recordGenerationStage('operation-id-assigned', {
      operationId: opId,
      backend: loaded.backend,
      fallbackAttempted,
      fallbackReason,
    });
    this.notify();

    try {
      this.ensureWorker();
      this.currentStage = 'worker-ready';
      neuralDiagnostics.recordGenerationStage('worker-ready', {
        operationId: opId,
        backend: loaded.backend,
      });

      const speed =
        typeof params.speed === 'number' && Number.isFinite(params.speed)
          ? params.speed
          : DEFAULT_LOCAL_SPEED;

      const measuredRtf = neuralDiagnostics.getBenchmarkResults().medianRtf;
      const timeoutMs = computeAdaptiveTimeoutMs(
        fullText.length,
        this.generationTimeoutMs,
        measuredRtf
      );

      this.currentStage = 'generate-dispatched';
      neuralDiagnostics.recordGenerationStage('generate-dispatched', {
        operationId: opId,
        backend: loaded.backend,
      });
      this.notify();

      const evt = await this.sendCommand(
        {
          type: 'GENERATE',
          operationId: opId,
          payload: {
            text: fullText,
            speed,
            voiceId: params.voiceId || NEURAL_ACTIVE_VOICE_ID,
          },
        },
        timeoutMs
      );

      // Ignore stale result if a newer generation or cancel occurred
      if (opId !== this.currentGenerationOpId) {
        throw createNeuralError(
          'download-cancelled',
          'Génération remplacée par une demande plus récente.'
        );
      }

      if (evt.type === 'CANCELLED') {
        throw createNeuralError('download-cancelled', 'Génération vocale annulée.');
      }

      const payload = evt.payload || {};
      if (payload.completenessVerified === false) {
        throw createNeuralError(
          'generation-failed',
          'La synthèse vocale locale est incomplète.'
        );
      }

      const samplesBuffer = payload.samplesBuffer as ArrayBuffer | undefined;
      if (!(samplesBuffer instanceof ArrayBuffer) || samplesBuffer.byteLength === 0) {
        throw createNeuralError('invalid-audio', 'Audio généré manquant ou vide.');
      }

      const samples = new Float32Array(samplesBuffer);
      const sampleRate =
        typeof payload.sampleRate === 'number' ? payload.sampleRate : NEURAL_SAMPLE_RATE;
      const durationSec =
        typeof payload.durationSec === 'number'
          ? payload.durationSec
          : samples.length / sampleRate;
      const generationMs =
        typeof payload.generationMs === 'number' ? payload.generationMs : 0;
      const phonemizationMs =
        typeof payload.phonemizationMs === 'number' ? payload.phonemizationMs : 0;
      const inferenceMs =
        typeof payload.inferenceMs === 'number' ? payload.inferenceMs : 0;
      const rtf =
        typeof payload.rtf === 'number'
          ? payload.rtf
          : durationSec > 0
          ? Number((generationMs / (durationSec * 1000)).toFixed(4))
          : 999;
      const tokenCount =
        typeof payload.tokenCount === 'number' ? payload.tokenCount : 0;
      const phonemesLength =
        typeof payload.phonemesLength === 'number' ? payload.phonemesLength : 0;
      const charCount =
        typeof payload.charCount === 'number' ? payload.charCount : fullText.length;
      const synthesizedCharCount =
        typeof payload.synthesizedCharCount === 'number'
          ? payload.synthesizedCharCount
          : charCount;
      const fragmentCount =
        typeof payload.fragmentCount === 'number' ? payload.fragmentCount : 1;
      const threadCount =
        typeof payload.threadCount === 'number' ? payload.threadCount : 1;
      const wasmSimd =
        typeof payload.wasmSimd === 'boolean' ? payload.wasmSimd : true;
      const chunksMeta = Array.isArray(payload.chunksMeta)
        ? (payload.chunksMeta as NeuralSynthesisChunkMeta[])
        : undefined;
      const backend =
        payload.backend === 'webgpu' || payload.backend === 'wasm'
          ? (payload.backend as NeuralBackend)
          : loaded.backend;

      const resolvedExtractLabel = params.extractLabel || 'Personnalisé';
      const resolvedExtractId = inferExtractId(params.extractId, resolvedExtractLabel);
      const resolvedMemoryMode: NeuralMemoryMode =
        payload.memoryMode === 'low-memory' ? 'low-memory' : this.memoryMode;

      this.currentStage = 'result-received';
      neuralDiagnostics.recordGenerationStage('result-received', {
        operationId: opId,
        backend,
        tokenCount,
        fragmentCount,
        waveformSampleCount: samples.length,
        audioOutcome: 'audio-generated',
        fallbackAttempted,
        fallbackReason,
      });

      neuralDiagnostics.recordGeneration({
        extractLabel: resolvedExtractLabel,
        voiceId: NEURAL_ACTIVE_VOICE_ID,
        backend,
        generationMs,
        phonemizationMs,
        inferenceMs,
        audioDurationSec: durationSec,
        timeToFirstSoundMs: generationMs,
        tokenCount,
        charCount,
        fragmentCount,
        threadCount,
        wasmSimd,
        sampleRate,
      });

      this.isGeneratingFlag = false;
      this.currentGenerationOpId = null;
      this.preservedFailedText = null;
      this.notify();

      return {
        operationId: opId,
        generationId: opId,
        extractId: resolvedExtractId,
        extractLabel: resolvedExtractLabel,
        generatedAt: Date.now(),
        voiceId: NEURAL_ACTIVE_VOICE_ID,
        backend,
        memoryMode: resolvedMemoryMode,
        sampleRate,
        samples,
        durationSec,
        generationMs,
        phonemizationMs,
        inferenceMs,
        rtf,
        tokenCount,
        phonemesLength,
        charCount,
        synthesizedCharCount,
        fragmentCount,
        completenessVerified: true,
        threadCount,
        wasmSimd,
        chunksMeta,
        fallbackAttempted,
        fallbackReason,
      };
    } catch (err: unknown) {
      const neuralErr =
        err && typeof err === 'object' && 'code' in err
          ? (err as NeuralErrorInfo)
          : createNeuralError('generation-failed', 'La génération audio locale a échoué.');

      const wasMemoryErr = isMemoryAllocationError(neuralErr);
      const wasTimeout = neuralErr.code === 'worker-timeout';
      const wasGpuLost = neuralErr.code === 'gpu-device-lost';
      const wasWebGpuErr = neuralErr.code === 'webgpu-failed';

      if (wasMemoryErr) {
        this.terminateWorkerInstance(neuralErr.cause || 'memory-allocation-failed');
        this.modelStatus = 'downloaded';
        neuralDiagnostics.setModelState({ status: 'downloaded', backend: null });
      } else if (wasTimeout) {
        // Record technical failure in trace without incrementing voluntary cancellationCount
        neuralDiagnostics.recordCancellation({
          operationId: opId,
          reason: 'worker-timeout',
          stageReached: this.currentStage,
          backend: loaded.backend,
          origin: neuralErr.cause || 'worker-timeout',
        });
        this.terminateWorkerInstance(neuralErr.cause || 'worker-timeout');
        this.modelStatus = 'downloaded';
        neuralDiagnostics.setModelState({ status: 'downloaded', backend: null });
      } else if (wasGpuLost || wasWebGpuErr) {
        neuralDiagnostics.recordCancellation({
          operationId: opId,
          reason: 'worker-failure',
          stageReached: this.currentStage,
          backend: loaded.backend,
          origin: neuralErr.cause || neuralErr.code,
        });
        this.terminateWorkerInstance(neuralErr.cause || neuralErr.code);
        this.modelStatus = 'downloaded';
        neuralDiagnostics.setModelState({ status: 'downloaded', backend: null });
      }

      if (opId === this.currentGenerationOpId) {
        this.isGeneratingFlag = false;
        this.currentGenerationOpId = null;
      }

      const allowAutoFallback =
        params.fallbackToWasmOnFailure !== undefined
          ? params.fallbackToWasmOnFailure
          : this.computeMode === 'auto';

      const canAttemptAutoWasmFallback =
        !fallbackAttempted &&
        allowAutoFallback &&
        loaded.backend === 'webgpu' &&
        isWebGpuRecoverableErrorCode(neuralErr.code);

      if (canAttemptAutoWasmFallback) {
        const wasmInspection = await this.modelManager.inspectStoredModel('wasm', {
          silent: true,
        });
        const reason = `webgpu-generation-failed:${neuralErr.code}:${this.currentStage}`;
        if (wasmInspection.status === 'downloaded') {
          neuralDiagnostics.recordWebGpuFallback(reason);
          this.lastBackendFallbackReason = reason;
          this.terminateWorkerInstance(reason);
          this.modelStatus = 'downloaded';
          this.notify();

          return this.executeGenerateAttempt(
            fullText,
            {
              ...params,
              preferredBackend: 'wasm',
              forceBackendReload: true,
            },
            true,
            reason
          );
        }

        const missingWasmErr = createNeuralError(
          neuralErr.code,
          `${neuralErr.message} Les fichiers WebAssembly ne sont pas encore en cache (~14,2 Mo) : cliquez sur « Essayer avec WebAssembly » sans perdre votre texte.`,
          {
            canRetry: true,
            canFallbackToWasm: true,
            canFallbackToStandard: false,
            cause: neuralErr.cause || reason,
          }
        );
        this.currentStage = 'error';
        this.lastError = missingWasmErr;
        neuralDiagnostics.recordError(missingWasmErr, 'generation');
        this.notify();
        throw missingWasmErr;
      }

      if (neuralErr.code !== 'download-cancelled') {
        this.currentStage = 'error';
        this.lastError = neuralErr;
        neuralDiagnostics.recordError(neuralErr, 'generation');
      } else {
        this.currentStage = 'cancelled';
        this.lastError = neuralErr;
      }
      this.notify();
      throw neuralErr;
    }
  }

  public cancelActiveGeneration(
    reason: NeuralCancellationReason = 'user-cancel',
    origin: string = 'runtime'
  ): boolean {
    if (!this.currentGenerationOpId && this.isPreparingGeneration) {
      this.abortPrepareRequested = true;
      neuralDiagnostics.recordCancellation({
        operationId: this.currentLoadOpId,
        reason,
        stageReached: this.currentStage,
        backend: this.activeBackend,
        origin,
      });
      if (this.currentLoadOpId) {
        const pendingLoad = this.pendingOps.get(this.currentLoadOpId);
        if (pendingLoad) {
          if (pendingLoad.timeoutId) clearTimeout(pendingLoad.timeoutId);
          this.pendingOps.delete(this.currentLoadOpId);
          pendingLoad.reject(
            createNeuralError('download-cancelled', 'Chargement du modèle annulé.')
          );
        }
      }
      this.currentStage = 'cancelled';
      this.notify();
      return true;
    }

    const activeOpId = this.currentGenerationOpId;
    if (!activeOpId) return false;

    const stageBeforeCancel = this.currentStage;
    const backendBeforeCancel = this.activeBackend;

    neuralDiagnostics.recordCancellation({
      operationId: activeOpId,
      reason,
      stageReached: stageBeforeCancel,
      backend: backendBeforeCancel,
      origin,
    });

    this.currentGenerationOpId = null;
    this.isGeneratingFlag = false;
    this.currentStage = 'cancelled';

    const pending = this.pendingOps.get(activeOpId);
    if (pending) {
      if (pending.timeoutId) clearTimeout(pending.timeoutId);
      this.pendingOps.delete(activeOpId);
      pending.reject(
        createNeuralError('download-cancelled', 'Génération vocale annulée.')
      );
    }

    const shouldTerminateBlockedWorker =
      reason !== 'generation-replaced' &&
      stageBeforeCancel === 'inference-started' &&
      backendBeforeCancel === 'webgpu';

    if (shouldTerminateBlockedWorker) {
      this.terminateWorkerInstance(`cancelled-at-${stageBeforeCancel}`);
      this.modelStatus = 'downloaded';
      neuralDiagnostics.setModelState({ status: 'downloaded', backend: null });
    } else if (this.worker) {
      try {
        this.worker.postMessage({
          type: 'CANCEL',
          operationId: this.nextOperationId('cancel'),
          payload: { targetOperationId: activeOpId },
        });
      } catch {
        // Ignore
      }
    }

    this.notify();
    return true;
  }

  public async dispose(): Promise<void> {
    this.cancelActiveGeneration('runtime-dispose', 'KokoroRuntimeController.dispose');

    const worker = this.worker;
    this.worker = null;
    this.activeBackend = null;
    this.activeMemoryMode = null;
    this.loadPromise = null;
    this.currentLoadOpId = null;
    this.isGeneratingFlag = false;
    this.isPreparingGeneration = false;
    this.currentStage = 'idle';
    neuralDiagnostics.setRuntimeCounts({
      activeWorkerCount: 0,
      activeSessionCount: 0,
      wasmMemoryBytes: null,
    });

    const pendingEntries = Array.from(this.pendingOps.values());
    this.pendingOps.clear();
    for (const p of pendingEntries) {
      if (p.timeoutId) clearTimeout(p.timeoutId);
      p.reject(createNeuralError('download-cancelled', 'Moteur local libéré.'));
    }

    if (worker) {
      try {
        worker.postMessage({
          type: 'DISPOSE',
          operationId: this.nextOperationId('dispose'),
        });
      } catch {
        // Ignore
      }
      try {
        worker.terminate();
      } catch {
        // Ignore
      }
    }

    const defaultBackend = this.capabilities
      ? this.resolveTargetBackend(this.capabilities)
      : 'wasm';
    let inspection = await this.modelManager.inspectStoredModel(defaultBackend);
    if (
      this.computeMode === 'auto' &&
      inspection.status !== 'downloaded' &&
      defaultBackend === 'webgpu' &&
      inspection.metadata?.backend === 'wasm'
    ) {
      const wasmInspection = await this.modelManager.inspectStoredModel('wasm');
      if (wasmInspection.status === 'downloaded') {
        inspection = wasmInspection;
      }
    }
    this.modelStatus = inspection.status;
    this.notify();
  }

  public async deleteDownloadedModel(): Promise<void> {
    await this.dispose();
    await this.modelManager.deleteModel();
    this.modelStatus = 'not-downloaded';
    this.lastError = null;
    this.preservedFailedText = null;
    this.lastBackendFallbackReason = null;
    this.notify();
  }
}

export const kokoroRuntime = new KokoroRuntimeController();
