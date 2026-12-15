import { detectDeviceCapabilities } from './deviceCapabilities';
import {
  DEFAULT_LOCAL_SPEED,
  isNeuralVoiceEnabled,
  MAX_LOCAL_SYNTHESIS_CHARS,
  NEURAL_ACTIVE_VOICE_ID,
  NEURAL_SAMPLE_RATE,
} from './localConfig';
import { neuralDiagnostics } from './localDiagnostics';
import { createNeuralError, neuralModelManager, NeuralModelManager } from './modelManager';
import {
  prepareFrenchNeuralText,
  splitFrenchNeuralChunks,
} from './neuralTextSplitter';
import type {
  DeviceCapabilitiesReport,
  NeuralBackend,
  NeuralErrorCode,
  NeuralErrorInfo,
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

export interface KokoroRuntimeStateSnapshot {
  modelStatus: NeuralModelStatus;
  activeBackend: NeuralBackend | null;
  isWorkerActive: boolean;
  isGenerating: boolean;
  capabilities: DeviceCapabilitiesReport | null;
  lastError: NeuralErrorInfo | null;
}

interface PendingOp {
  resolve: (event: WorkerEvent) => void;
  reject: (err: NeuralErrorInfo) => void;
  timeoutId: ReturnType<typeof setTimeout> | null;
}

export class KokoroRuntimeController {
  private worker: NeuralWorkerLike | null = null;
  private capabilities: DeviceCapabilitiesReport | null = null;
  private modelStatus: NeuralModelStatus = 'not-downloaded';
  private activeBackend: NeuralBackend | null = null;
  private isGeneratingFlag = false;
  private lastError: NeuralErrorInfo | null = null;

  private opCounter = 0;
  private currentGenerationOpId: string | null = null;
  private loadPromise: Promise<{ ok: true; backend: NeuralBackend } | { ok: false; error: NeuralErrorInfo }> | null = null;
  private pendingOps = new Map<string, PendingOp>();
  private listeners = new Set<(snap: KokoroRuntimeStateSnapshot) => void>();

  constructor(
    private modelManager: NeuralModelManager = neuralModelManager,
    private createWorker: NeuralWorkerFactory = defaultWorkerFactory,
    private detectCapabilitiesFn: (options?: {
      disableWebGpu?: boolean;
    }) => Promise<DeviceCapabilitiesReport> = (options) =>
      detectDeviceCapabilities({
        probeWebGpuAdapter: true,
        disableWebGpu: options?.disableWebGpu,
      })
  ) {}

  public subscribe(listener: (snap: KokoroRuntimeStateSnapshot) => void): () => void {
    this.listeners.add(listener);
    listener(this.getSnapshot());
    return () => {
      this.listeners.delete(listener);
    };
  }

  public getSnapshot(): KokoroRuntimeStateSnapshot {
    return {
      modelStatus: this.modelStatus,
      activeBackend: this.activeBackend,
      isWorkerActive: Boolean(this.worker),
      isGenerating: this.isGeneratingFlag,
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

  public async refreshCapabilities(options?: { disableWebGpu?: boolean }): Promise<DeviceCapabilitiesReport> {
    const caps = await this.detectCapabilitiesFn({
      disableWebGpu: options?.disableWebGpu,
    });
    this.capabilities = caps;
    neuralDiagnostics.setCapabilities(caps);

    const defaultBackend =
      caps.recommendedBackend === 'unavailable' ? 'wasm' : caps.recommendedBackend;
    let inspection = await this.modelManager.inspectStoredModel(defaultBackend);
    if (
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
          cause: errEvent?.message || 'Worker error',
        }
      );
      this.handleWorkerFailure(err);
    };
    worker.onmessageerror = () => {
      const err = createNeuralError(
        'worker-error',
        'Communication interrompue avec le worker vocal local.',
        { canRetry: true }
      );
      this.handleWorkerFailure(err);
    };

    this.worker = worker;
    this.notify();
    return worker;
  }

  private handleWorkerFailure(err: NeuralErrorInfo): void {
    const pendingEntries = Array.from(this.pendingOps.values());
    this.pendingOps.clear();

    for (const pending of pendingEntries) {
      if (pending.timeoutId) clearTimeout(pending.timeoutId);
      pending.reject(err);
    }

    this.isGeneratingFlag = false;
    this.currentGenerationOpId = null;
    this.loadPromise = null;
    this.activeBackend = null;
    this.modelStatus = 'error';
    this.lastError = err;
    neuralDiagnostics.recordError(err, 'generation');
    neuralDiagnostics.setModelState({ status: 'error', backend: null });

    if (this.worker) {
      try {
        this.worker.terminate();
      } catch {
        // ignore
      }
      this.worker = null;
    }
    this.notify();
  }

  private handleWorkerEvent(event: WorkerEvent | undefined): void {
    if (!event || !event.operationId) return;

    if (event.type === 'GENERATION_STARTED') {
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
      const code = (typeof payload.code === 'string'
        ? payload.code
        : 'generation-failed') as NeuralErrorCode;
      const msg =
        typeof payload.message === 'string'
          ? payload.message
          : 'Une erreur est survenue dans le moteur vocal local.';
      const err = createNeuralError(code, msg, {
        canRetry: true,
        canDeleteModel: code === 'missing-resource' || code === 'invalid-model',
        cause: typeof payload.cause === 'string' ? payload.cause : undefined,
      });
      pending.reject(err);
      return;
    }

    pending.resolve(event);
  }

  private sendCommand(
    command: WorkerCommand,
    timeoutMs: number = 90000
  ): Promise<WorkerEvent> {
    const worker = this.ensureWorker();
    return new Promise((resolve, reject) => {
      const timeoutId = setTimeout(() => {
        if (this.pendingOps.has(command.operationId)) {
          this.pendingOps.delete(command.operationId);
          reject(
            createNeuralError(
              'generation-failed',
              'Le moteur vocal local a dépassé le délai maximal de réponse.',
              { canRetry: true }
            )
          );
        }
      }, timeoutMs);

      this.pendingOps.set(command.operationId, {
        resolve,
        reject,
        timeoutId,
      });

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

    if (
      !options?.forceReload &&
      this.modelStatus === 'ready' &&
      this.activeBackend &&
      this.worker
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

      let targetBackend =
        options?.preferredBackend && options.preferredBackend !== 'unavailable'
          ? options.preferredBackend
          : caps.recommendedBackend;

      let inspection = await this.modelManager.inspectStoredModel(targetBackend);
      if (
        !options?.preferredBackend &&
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
            : 'Téléchargez le modèle local avant de démarrer la synthèse vocale.',
          {
            canDeleteModel: inspection.status === 'incomplete',
            canRepair: inspection.status === 'incomplete',
            canFallbackToWasm:
              inspection.status === 'incomplete' && targetBackend === 'webgpu',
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

      try {
        const opId = this.nextOperationId('load');
        const evt = await this.sendCommand(
          {
            type: 'LOAD_MODEL',
            operationId: opId,
            payload: {
              backend: targetBackend,
              forceReload: Boolean(options?.forceReload),
            },
          },
          120000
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
        const loadMs =
          typeof evt.payload?.loadMs === 'number' ? evt.payload.loadMs : 0;

        if (evt.payload?.fallbackUsed) {
          neuralDiagnostics.recordWebGpuFallback();
        }

        this.activeBackend = resolvedBackend;
        this.modelStatus = 'ready';
        this.lastError = null;
        neuralDiagnostics.recordModelLoaded(loadMs, resolvedBackend, {
          threadCount:
            typeof evt.payload?.threadCount === 'number' ? evt.payload.threadCount : 1,
          wasmSimd:
            typeof evt.payload?.wasmSimd === 'boolean' ? evt.payload.wasmSimd : true,
        });
        this.notify();

        return { ok: true as const, backend: resolvedBackend };
      } catch (err: unknown) {
        const neuralErr =
          err && typeof err === 'object' && 'code' in err
            ? (err as NeuralErrorInfo)
            : createNeuralError('init-failed', 'Échec du chargement du modèle local.');

        this.modelStatus = 'error';
        this.activeBackend = null;
        this.lastError = neuralErr;
        neuralDiagnostics.recordError(neuralErr, 'init');
        neuralDiagnostics.setModelState({ status: 'error', backend: null });
        this.notify();
        return { ok: false as const, error: neuralErr };
      } finally {
        this.loadPromise = null;
      }
    })();

    return this.loadPromise;
  }

  public async generate(params: {
    text: string;
    speed?: number;
    voiceId?: string;
    extractLabel?: string;
    preferredBackend?: NeuralBackend;
    forceBackendReload?: boolean;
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

    // Cancel any previous in-flight generation before starting a new one
    if (this.currentGenerationOpId) {
      this.cancelActiveGeneration();
    }

    const loaded = await this.ensureModelLoaded({
      preferredBackend: params.preferredBackend,
      forceReload: params.forceBackendReload,
    });
    if (loaded.ok === false) {
      throw loaded.error;
    }

    const opId = this.nextOperationId('gen');
    this.currentGenerationOpId = opId;
    this.isGeneratingFlag = true;
    this.lastError = null;
    this.notify();

    try {
      const speed =
        typeof params.speed === 'number' && Number.isFinite(params.speed)
          ? params.speed
          : DEFAULT_LOCAL_SPEED;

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
        180000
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
        throw createNeuralError(
          'invalid-audio',
          'Audio généré manquant ou vide.'
        );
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

      neuralDiagnostics.recordGeneration({
        extractLabel: params.extractLabel || 'Personnalisé',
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
      this.notify();

      return {
        operationId: opId,
        voiceId: NEURAL_ACTIVE_VOICE_ID,
        backend,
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
      };
    } catch (err: unknown) {
      const neuralErr =
        err && typeof err === 'object' && 'code' in err
          ? (err as NeuralErrorInfo)
          : createNeuralError('generation-failed', 'La génération audio locale a échoué.');

      if (opId === this.currentGenerationOpId) {
        this.isGeneratingFlag = false;
        this.currentGenerationOpId = null;
        this.lastError = neuralErr;
        if (neuralErr.code !== 'download-cancelled') {
          neuralDiagnostics.recordError(neuralErr, 'generation');
        }
        this.notify();
      }
      throw neuralErr;
    }
  }

  public cancelActiveGeneration(): boolean {
    const activeOpId = this.currentGenerationOpId;
    if (!activeOpId) return false;

    this.currentGenerationOpId = null;
    this.isGeneratingFlag = false;
    neuralDiagnostics.recordCancellation();

    const pending = this.pendingOps.get(activeOpId);
    if (pending) {
      if (pending.timeoutId) clearTimeout(pending.timeoutId);
      this.pendingOps.delete(activeOpId);
      pending.reject(
        createNeuralError('download-cancelled', 'Génération vocale annulée.')
      );
    }

    if (this.worker) {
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
    this.cancelActiveGeneration();

    const worker = this.worker;
    this.worker = null;
    this.activeBackend = null;
    this.loadPromise = null;
    this.isGeneratingFlag = false;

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

    const defaultBackend = this.capabilities?.recommendedBackend ?? 'wasm';
    let inspection = await this.modelManager.inspectStoredModel(defaultBackend);
    if (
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
    this.notify();
  }
}

export const kokoroRuntime = new KokoroRuntimeController();
