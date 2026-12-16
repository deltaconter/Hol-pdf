/// <reference lib="webworker" />

import { init as initUccharan, kokoroIds, loadLanguage, phonemizeSync } from 'uccharan';
import {
  DEFAULT_LOCAL_SPEED,
  LOW_MEMORY_MAX_FRAGMENT_CHARS,
  NEURAL_ACTIVE_VOICE_ID,
  NEURAL_CACHE_NAME,
  NEURAL_MODEL_FILE_BYTE_LENGTH,
  NEURAL_SAMPLE_RATE,
  STANDARD_MAX_FRAGMENT_CHARS,
} from './localConfig';
import {
  detectMemoryAllocationFailure,
  MEMORY_ALLOCATION_USER_MESSAGE,
} from './localDiagnostics';
import {
  KOKORO_V1_MANIFEST,
  NEURAL_RUNTIME_BASE_PATH,
  ORT_PINNED_VERSION,
} from './modelManifest';
import {
  KOKORO_MAX_STYLE_INDEX,
  KOKORO_MAX_TOKEN_IDS,
  splitFrenchNeuralChunks as splitFrenchNeuralChunksShared,
  prepareTokenBoundedNeuralFragments,
} from './neuralTextSplitter';
import type {
  GenerationPipelineStage,
  ModelLoadStage,
  NeuralBackend,
  NeuralMemoryMode,
  NeuralSynthesisChunkMeta,
  WorkerCommand,
  WorkerEvent,
} from './localTypes';

interface OrtTensorLike {
  data: Float32Array | BigInt64Array;
  dims: readonly number[];
  location?: string;
  getData?: (releaseData?: boolean) => Promise<Float32Array | BigInt64Array>;
  dispose?: () => void;
}

interface OrtSessionLike {
  inputNames: readonly string[];
  outputNames: readonly string[];
  run(feeds: Record<string, unknown>): Promise<Record<string, OrtTensorLike>>;
  release?: () => Promise<void> | void;
}

interface WebGpuDeviceLike {
  lost?: Promise<{ reason?: string; message?: string }>;
  onuncapturederror?: ((event: { error?: { message?: string } }) => void) | null;
}

export interface OrtSessionCreateOptions {
  executionProviders: string[];
  enableCpuMemArena?: boolean;
  enableMemPattern?: boolean;
  executionMode?: 'sequential' | 'parallel';
  graphOptimizationLevel?: 'disabled' | 'basic' | 'extended' | 'layout' | 'all';
}

interface OrtModuleLike {
  versions?: {
    web?: string;
    common?: string;
  };
  env: {
    wasm: {
      wasmPaths?: string | { wasm?: string; mjs?: string };
      wasmBinary?: ArrayBufferLike | Uint8Array;
      numThreads?: number;
      proxy?: boolean;
      simd?: boolean;
    };
    webgpu?: {
      device?: WebGpuDeviceLike;
    };
  };
  Tensor: new (
    type: string,
    data: Float32Array | BigInt64Array | Int32Array,
    dims: readonly number[]
  ) => OrtTensorLike;
  InferenceSession: {
    create(
      modelOrUri: ArrayBuffer | Uint8Array | string,
      options?: OrtSessionCreateOptions
    ): Promise<OrtSessionLike>;
  };
}

export function buildOrtSessionOptions(
  backend: 'webgpu' | 'wasm',
  memoryMode: NeuralMemoryMode
): OrtSessionCreateOptions {
  if (memoryMode === 'low-memory') {
    return {
      executionProviders: [backend],
      enableCpuMemArena: false,
      enableMemPattern: false,
      executionMode: 'sequential',
      graphOptimizationLevel: 'basic',
    };
  }
  return {
    executionProviders: [backend],
  };
}

const workerScope = (
  typeof self !== 'undefined' ? self : undefined
) as unknown as DedicatedWorkerGlobalScope | undefined;

let ortModule: OrtModuleLike | null = null;
let loadedOrtFlavor: 'webgpu' | 'wasm' | null = null;
let loadedSession: OrtSessionLike | null = null;
let voiceEmbeddings: Float32Array | null = null;
let activeBackend: NeuralBackend | null = null;
let activeMemoryMode: NeuralMemoryMode = 'standard';
let activeThreadCount = 1;
let activeWasmSimd = true;
let g2pInitialized = false;
let isLoading = false;
let isGenerating = false;
let gpuDeviceLostReason: string | null = null;
let lastWebGpuUncapturedError: string | null = null;
let monitoredGpuDevice: WebGpuDeviceLike | null = null;

const cancelledOperations = new Set<string>();
let currentLoadOpId: string | null = null;
let currentGenOpId: string | null = null;

function postWorkerEvent(event: WorkerEvent, transfer?: Transferable[]): void {
  if (!workerScope || typeof workerScope.postMessage !== 'function') return;
  if (transfer && transfer.length > 0) {
    workerScope.postMessage(event, transfer);
  } else {
    workerScope.postMessage(event);
  }
}

function isCancelled(opId: string): boolean {
  return cancelledOperations.has(opId);
}

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

function emitStage(
  operationId: string,
  stage: GenerationPipelineStage,
  extra?: Record<string, unknown>
): void {
  postWorkerEvent({
    type: 'GENERATION_STAGE',
    operationId,
    payload: {
      stage,
      timestampMs: Math.round(nowMs()),
      backend: activeBackend,
      ...extra,
    },
  });
}

function sanitizeErrorCause(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? 'Unknown worker error');
  return raw.slice(0, 300);
}

function attachGpuDeviceMonitors(ort: OrtModuleLike): void {
  const gpuDevice = ort.env.webgpu?.device;
  if (!gpuDevice || gpuDevice === monitoredGpuDevice) return;
  monitoredGpuDevice = gpuDevice;
  gpuDeviceLostReason = null;
  lastWebGpuUncapturedError = null;

  gpuDevice.onuncapturederror = (ev) => {
    const msg = ev?.error?.message || 'WebGPU uncaptured validation/compute error';
    lastWebGpuUncapturedError = msg.slice(0, 240);
  };

  if (gpuDevice.lost && typeof gpuDevice.lost.then === 'function') {
    void gpuDevice.lost.then((info) => {
      const reason = info?.reason || 'unknown';
      const detail = info?.message ? `:${info.message}` : '';
      gpuDeviceLostReason = `GPU_DEVICE_LOST:${reason}${detail}`.slice(0, 240);
      const activeOp = currentGenOpId || currentLoadOpId;
      if (activeOp && activeBackend === 'webgpu') {
        postWorkerEvent({
          type: 'GENERATION_ERROR',
          operationId: activeOp,
          payload: {
            code: 'gpu-device-lost',
            message: 'Le périphérique graphique WebGPU a été réinitialisé pendant la synthèse.',
            cause: gpuDeviceLostReason,
          },
        });
      }
    });
  }
}

if (workerScope && typeof workerScope.addEventListener === 'function') {
  workerScope.addEventListener('error', (event: ErrorEvent) => {
    const activeOp = currentGenOpId || currentLoadOpId;
    if (!activeOp) return;
    postWorkerEvent({
      type: 'GENERATION_ERROR',
      operationId: activeOp,
      payload: {
        code: 'worker-error',
        message: 'Erreur interne non gérée dans le worker vocal local.',
        cause: `WORKER_UNCAUGHT_ERROR:${(event?.message || 'unknown').slice(0, 220)}`,
      },
    });
  });

  workerScope.addEventListener('unhandledrejection', (event: PromiseRejectionEvent) => {
    const activeOp = currentGenOpId || currentLoadOpId;
    if (!activeOp) return;
    postWorkerEvent({
      type: 'GENERATION_ERROR',
      operationId: activeOp,
      payload: {
        code: 'worker-error',
        message: 'Rejet asynchrone non géré dans le worker vocal local.',
        cause: `WORKER_UNHANDLED_REJECTION:${sanitizeErrorCause(event?.reason)}`,
      },
    });
  });
}

export function prepareFrenchNeuralChunks(rawText: string): string[] {
  return splitFrenchNeuralChunksShared(rawText);
}

async function readArtifactFromCache(cache: Cache, cacheKey: string): Promise<ArrayBuffer> {
  const resp = await cache.match(cacheKey);
  if (!resp) {
    throw new Error(`MISSING_CACHED_ARTIFACT:${cacheKey}`);
  }
  const buf = await resp.arrayBuffer();
  if (buf.byteLength === 0) {
    throw new Error(`EMPTY_CACHED_ARTIFACT:${cacheKey}`);
  }
  return buf;
}

function emitLoadStage(
  operationId: string,
  stage: ModelLoadStage,
  extra?: {
    loadedArtifacts?: string[];
    modelByteLength?: number | null;
    memoryMode?: NeuralMemoryMode;
    isFailure?: boolean;
  }
): void {
  postWorkerEvent({
    type: 'MODEL_LOAD_STAGE',
    operationId,
    payload: {
      stage,
      loadedArtifacts: extra?.loadedArtifacts,
      modelByteLength: extra?.modelByteLength,
      memoryMode: extra?.memoryMode ?? activeMemoryMode,
      isFailure: Boolean(extra?.isFailure),
    },
  });
}

function getArtifactDescriptor(artifactId: string) {
  return KOKORO_V1_MANIFEST.artifacts.find((a) => a.id === artifactId);
}

async function readSingleArtifactById(cache: Cache, artifactId: string): Promise<ArrayBuffer> {
  const descriptor = getArtifactDescriptor(artifactId);
  if (!descriptor) {
    throw new Error(`MISSING_CACHED_ARTIFACT:${artifactId}`);
  }
  return readArtifactFromCache(cache, descriptor.cacheKey);
}

async function importOrtForBackend(flavor: 'webgpu' | 'wasm'): Promise<OrtModuleLike> {
  if (ortModule && loadedOrtFlavor === flavor) {
    return ortModule;
  }
  if (flavor === 'webgpu') {
    const mod = (await import('onnxruntime-web/webgpu')) as unknown as OrtModuleLike;
    ortModule = mod;
    loadedOrtFlavor = 'webgpu';
    return mod;
  }
  const mod = (await import('onnxruntime-web/wasm')) as unknown as OrtModuleLike;
  ortModule = mod;
  loadedOrtFlavor = 'wasm';
  return mod;
}

async function disposeSessionOnly(): Promise<void> {
  if (loadedSession && typeof loadedSession.release === 'function') {
    try {
      await loadedSession.release();
    } catch {
      // Ignore release errors
    }
  }
  loadedSession = null;
  voiceEmbeddings = null;
  activeBackend = null;
  gpuDeviceLostReason = null;
  lastWebGpuUncapturedError = null;
  monitoredGpuDevice = null;
  if (ortModule?.env?.wasm) {
    ortModule.env.wasm.wasmBinary = undefined;
  }
}

async function createSessionFromCachedModel(
  cache: Cache,
  ort: OrtModuleLike,
  backend: 'webgpu' | 'wasm',
  memoryMode: NeuralMemoryMode
): Promise<{ session: OrtSessionLike; modelByteLength: number }> {
  const modelDescriptor = getArtifactDescriptor('kokoro-model-q8');
  if (!modelDescriptor) {
    throw new Error('MISSING_CACHED_ARTIFACT:kokoro-model-q8');
  }
  const resp = await cache.match(modelDescriptor.cacheKey);
  if (!resp) {
    throw new Error(`MISSING_CACHED_ARTIFACT:${modelDescriptor.cacheKey}`);
  }

  const sessionOptions = buildOrtSessionOptions(backend, memoryMode);

  // In low-memory mode on browsers supporting Blob URLs, let ORT's internal loader
  // fetch & release the temporary Uint8Array inside fetchModelAndCopyToWasmMemory
  // rather than retaining a persistent 92 MB ArrayBuffer reference in JS scope.
  if (
    memoryMode === 'low-memory' &&
    typeof resp.blob === 'function' &&
    typeof URL !== 'undefined' &&
    typeof URL.createObjectURL === 'function'
  ) {
    let modelBlob: Blob | null = await resp.blob();
    const modelByteLength = modelBlob.size;
    if (modelByteLength === 0) {
      modelBlob = null;
      throw new Error(`EMPTY_CACHED_ARTIFACT:${modelDescriptor.cacheKey}`);
    }
    const blobUrl = URL.createObjectURL(modelBlob);
    modelBlob = null;
    try {
      const session = await ort.InferenceSession.create(blobUrl, sessionOptions);
      return { session, modelByteLength };
    } finally {
      try {
        URL.revokeObjectURL(blobUrl);
      } catch {
        // Ignore revoke errors
      }
    }
  }

  let modelBuf: ArrayBuffer | null = await resp.arrayBuffer();
  const modelByteLength = modelBuf.byteLength;
  if (modelByteLength === 0) {
    modelBuf = null;
    throw new Error(`EMPTY_CACHED_ARTIFACT:${modelDescriptor.cacheKey}`);
  }
  try {
    const modelView = new Uint8Array(modelBuf);
    const session = await ort.InferenceSession.create(modelView, sessionOptions);
    return { session, modelByteLength };
  } finally {
    modelBuf = null;
  }
}

async function handleLoadModel(
  operationId: string,
  requestedBackend: NeuralBackend,
  forceReload: boolean = false,
  requestedMemoryMode: NeuralMemoryMode = 'standard'
): Promise<void> {
  const targetFlavor: 'webgpu' | 'wasm' = requestedBackend === 'webgpu' ? 'webgpu' : 'wasm';
  const memoryMode: NeuralMemoryMode =
    requestedMemoryMode === 'low-memory' ? 'low-memory' : 'standard';

  // Strict flavor & memory-mode match: reload when switching memoryMode or backend!
  if (
    !forceReload &&
    loadedSession &&
    voiceEmbeddings &&
    activeBackend === targetFlavor &&
    activeMemoryMode === memoryMode &&
    !gpuDeviceLostReason
  ) {
    postWorkerEvent({
      type: 'MODEL_READY',
      operationId,
      payload: {
        backend: activeBackend,
        memoryMode: activeMemoryMode,
        loadMs: 0,
        reused: true,
        fallbackUsed: false,
        threadCount: activeThreadCount,
        wasmSimd: activeWasmSimd,
        voiceId: NEURAL_ACTIVE_VOICE_ID,
        sampleRate: NEURAL_SAMPLE_RATE,
        modelByteLength: NEURAL_MODEL_FILE_BYTE_LENGTH,
      },
    });
    return;
  }

  if (
    forceReload ||
    (loadedSession && (activeBackend !== targetFlavor || activeMemoryMode !== memoryMode)) ||
    gpuDeviceLostReason
  ) {
    await disposeSessionOnly();
  }

  if (isLoading) {
    postWorkerEvent({
      type: 'GENERATION_ERROR',
      operationId,
      payload: {
        code: 'init-failed',
        message: 'Le chargement du modèle neuronal est déjà en cours.',
      },
    });
    return;
  }

  isLoading = true;
  currentLoadOpId = operationId;
  activeMemoryMode = memoryMode;
  const loadStart = nowMs();
  const loadedArtifacts: string[] = [];
  let currentStage: ModelLoadStage = 'runtime-init';
  let modelByteLength: number | null = NEURAL_MODEL_FILE_BYTE_LENGTH;

  try {
    if (typeof caches === 'undefined') {
      throw new Error('CACHE_UNAVAILABLE');
    }

    const cache = await caches.open(NEURAL_CACHE_NAME);

    // Phase 1: Runtime configuration (load ONLY runtime wasm + glue first)
    currentStage = 'runtime-init';
    emitLoadStage(operationId, 'runtime-init', {
      loadedArtifacts: [...loadedArtifacts],
      memoryMode,
    });

    const threadCount =
      memoryMode === 'low-memory'
        ? 1
        : workerScope?.crossOriginIsolated
        ? Math.min(4, Math.max(1, workerScope?.navigator?.hardwareConcurrency || 2))
        : 1;
    activeThreadCount = threadCount;
    activeWasmSimd = true;

    let resolvedBackend: NeuralBackend = targetFlavor;
    let fallbackUsed = false;
    let fallbackReason: string | null = null;
    const blobUrlsToRevoke: string[] = [];

    const configureOrtRuntimeFromCache = async (
      targetOrt: OrtModuleLike,
      flavor: 'webgpu' | 'wasm'
    ) => {
      if (targetOrt.versions?.web && targetOrt.versions.web !== ORT_PINNED_VERSION) {
        throw new Error(
          `RUNTIME_VERSION_MISMATCH:expected=${ORT_PINNED_VERSION}:actual=${targetOrt.versions.web}`
        );
      }
      targetOrt.env.wasm.numThreads = threadCount;
      targetOrt.env.wasm.proxy = false;
      targetOrt.env.wasm.simd = true;

      const ortWasmId = flavor === 'webgpu' ? 'ort-webgpu-wasm' : 'ort-wasm-simd';
      const ortGlueId = flavor === 'webgpu' ? 'ort-webgpu-glue' : 'ort-wasm-glue';

      let wasmBuf: ArrayBuffer | null = await readSingleArtifactById(cache, ortWasmId);
      loadedArtifacts.push(ortWasmId);
      targetOrt.env.wasm.wasmBinary = new Uint8Array(wasmBuf);
      wasmBuf = null;

      let glueBuf: ArrayBuffer | null = await readSingleArtifactById(cache, ortGlueId);
      loadedArtifacts.push(ortGlueId);
      if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
        const glueUrl = URL.createObjectURL(
          new Blob([glueBuf], { type: 'text/javascript' })
        );
        blobUrlsToRevoke.push(glueUrl);
        targetOrt.env.wasm.wasmPaths = { mjs: glueUrl };
      } else {
        targetOrt.env.wasm.wasmPaths = NEURAL_RUNTIME_BASE_PATH;
      }
      glueBuf = null;
    };

    try {
      const ort = await importOrtForBackend(targetFlavor);
      await configureOrtRuntimeFromCache(ort, targetFlavor);

      if (isCancelled(operationId)) {
        postWorkerEvent({ type: 'CANCELLED', operationId });
        return;
      }

      // Phase 2 & 3: Model read + InferenceSession creation BEFORE loading G2P or voice embeddings
      currentStage = 'model-read';
      emitLoadStage(operationId, 'model-read', {
        loadedArtifacts: [...loadedArtifacts],
        memoryMode,
      });

      currentStage = 'session-create';
      emitLoadStage(operationId, 'session-create', {
        loadedArtifacts: [...loadedArtifacts],
        memoryMode,
      });

      try {
        const created = await createSessionFromCachedModel(cache, ort, targetFlavor, memoryMode);
        loadedSession = created.session;
        modelByteLength = created.modelByteLength;
        loadedArtifacts.push('kokoro-model-q8');
        if (targetFlavor === 'webgpu') {
          attachGpuDeviceMonitors(ort);
        }
      } catch (primaryErr) {
        const primaryMsg = sanitizeErrorCause(primaryErr);
        const primaryIsMem = detectMemoryAllocationFailure(primaryMsg).matched;
        // In low-memory mode or when WebGPU memory allocation failed, never fall back implicitly
        if (targetFlavor === 'webgpu' && !primaryIsMem && memoryMode !== 'low-memory') {
          fallbackUsed = true;
          fallbackReason = primaryMsg;
          resolvedBackend = 'wasm';
          const wasmOnlyOrt = await importOrtForBackend('wasm');
          await configureOrtRuntimeFromCache(wasmOnlyOrt, 'wasm');
          const fallbackCreated = await createSessionFromCachedModel(
            cache,
            wasmOnlyOrt,
            'wasm',
            memoryMode
          );
          loadedSession = fallbackCreated.session;
          modelByteLength = fallbackCreated.modelByteLength;
          loadedArtifacts.push('kokoro-model-q8');
        } else {
          throw primaryErr;
        }
      }
    } finally {
      // Immediately release runtime glue Blob URLs and cached wasmBinary reference once session is instantiated
      if (ortModule?.env?.wasm) {
        ortModule.env.wasm.wasmBinary = undefined;
      }
      for (const u of blobUrlsToRevoke) {
        try {
          URL.revokeObjectURL(u);
        } catch {
          // ignore
        }
      }
    }

    if (isCancelled(operationId)) {
      await disposeSessionOnly();
      postWorkerEvent({ type: 'CANCELLED', operationId });
      return;
    }

    // Phase 4: Phonemizer loading (loaded strictly after ONNX session creation to minimize peak overlap)
    currentStage = 'g2p-load';
    emitLoadStage(operationId, 'g2p-load', {
      loadedArtifacts: [...loadedArtifacts],
      modelByteLength,
      memoryMode,
    });

    if (!g2pInitialized) {
      let ucWasmBuf: ArrayBuffer | null = await readSingleArtifactById(cache, 'uccharan-wasm');
      loadedArtifacts.push('uccharan-wasm');
      await initUccharan({
        wasm: ucWasmBuf,
        dataBaseUrl: NEURAL_RUNTIME_BASE_PATH,
      });
      ucWasmBuf = null;

      let frPackBuf: ArrayBuffer | null = await readSingleArtifactById(cache, 'uccharan-fr-pack');
      loadedArtifacts.push('uccharan-fr-pack');
      await loadLanguage('fr', new Uint8Array(frPackBuf));
      frPackBuf = null;
      g2pInitialized = true;
    } else {
      loadedArtifacts.push('uccharan-wasm', 'uccharan-fr-pack');
    }

    if (isCancelled(operationId)) {
      await disposeSessionOnly();
      postWorkerEvent({ type: 'CANCELLED', operationId });
      return;
    }

    // Phase 5: Voice embeddings loading (~522 KB)
    currentStage = 'voice-load';
    emitLoadStage(operationId, 'voice-load', {
      loadedArtifacts: [...loadedArtifacts],
      modelByteLength,
      memoryMode,
    });

    let voiceBuf: ArrayBuffer | null = await readSingleArtifactById(cache, 'voice-ff-siwis');
    loadedArtifacts.push('voice-ff-siwis');
    voiceEmbeddings = new Float32Array(voiceBuf);
    voiceBuf = null;

    if (isCancelled(operationId)) {
      await disposeSessionOnly();
      postWorkerEvent({ type: 'CANCELLED', operationId });
      return;
    }

    // Phase 6: Final readiness check
    activeBackend = resolvedBackend;
    const loadMs = Math.max(0, Math.round(nowMs() - loadStart));
    currentStage = 'ready';
    emitLoadStage(operationId, 'ready', {
      loadedArtifacts: [...loadedArtifacts],
      modelByteLength,
      memoryMode,
    });

    postWorkerEvent({
      type: 'MODEL_READY',
      operationId,
      payload: {
        backend: resolvedBackend,
        memoryMode,
        loadMs,
        reused: false,
        fallbackUsed,
        fallbackReason,
        threadCount: activeThreadCount,
        wasmSimd: activeWasmSimd,
        voiceId: NEURAL_ACTIVE_VOICE_ID,
        sampleRate: NEURAL_SAMPLE_RATE,
        modelByteLength,
        loadedArtifacts: [...loadedArtifacts],
      },
    });
  } catch (err: unknown) {
    await disposeSessionOnly();
    const rawMsg = sanitizeErrorCause(err);
    const memInfo = detectMemoryAllocationFailure(rawMsg);
    let code: string = 'init-failed';
    let message = 'Impossible de charger le modèle vocal local.';

    if (rawMsg.includes('MISSING_CACHED_ARTIFACT') || rawMsg.includes('EMPTY_CACHED_ARTIFACT')) {
      code = 'missing-resource';
      message =
        'Des fichiers requis du modèle sont absents ou incomplets dans le stockage local.';
    } else if (memInfo.matched) {
      code = 'memory-allocation-failed';
      message = MEMORY_ALLOCATION_USER_MESSAGE;
    } else if (/webgpu|gpu/i.test(rawMsg)) {
      code = 'webgpu-failed';
      message = "L'accélération WebGPU a échoué et le repli WebAssembly n'a pas pu démarrer.";
    }

    emitLoadStage(operationId, currentStage, {
      loadedArtifacts: [...loadedArtifacts],
      modelByteLength,
      memoryMode,
      isFailure: true,
    });

    postWorkerEvent({
      type: 'GENERATION_ERROR',
      operationId,
      payload: {
        code,
        message,
        cause: rawMsg,
        allocationRequestedBytes: memInfo.allocationRequestedBytes,
        failureStage: currentStage,
        loadedArtifacts: [...loadedArtifacts],
        modelByteLength,
      },
    });
  } finally {
    isLoading = false;
    if (currentLoadOpId === operationId) {
      currentLoadOpId = null;
    }
  }
}

async function extractWaveformFloat32(tensor: OrtTensorLike): Promise<Float32Array> {
  let rawData: Float32Array | BigInt64Array;
  if (typeof tensor.getData === 'function') {
    rawData = await tensor.getData(true);
  } else {
    rawData = tensor.data;
  }
  if (!(rawData instanceof Float32Array)) {
    throw new Error(`INVALID_WAVEFORM_TENSOR_TYPE:${rawData?.constructor?.name || typeof rawData}`);
  }
  if (rawData.length === 0) {
    throw new Error('EMPTY_WAVEFORM_TENSOR');
  }
  return new Float32Array(rawData);
}

async function handleGenerate(
  operationId: string,
  payload: Record<string, unknown> | undefined
): Promise<void> {
  currentGenOpId = operationId;
  emitStage(operationId, 'worker-received');

  if (gpuDeviceLostReason && activeBackend === 'webgpu') {
    postWorkerEvent({
      type: 'GENERATION_ERROR',
      operationId,
      payload: {
        code: 'gpu-device-lost',
        message: 'Le périphérique WebGPU a été perdu avant le démarrage de la synthèse.',
        cause: gpuDeviceLostReason,
      },
    });
    currentGenOpId = null;
    return;
  }

  if (!loadedSession || !voiceEmbeddings || !ortModule || !activeBackend || !g2pInitialized) {
    postWorkerEvent({
      type: 'GENERATION_ERROR',
      operationId,
      payload: {
        code: 'init-failed',
        message: "Le modèle vocal local n'est pas encore chargé en mémoire.",
        cause: 'SESSION_NOT_READY',
      },
    });
    currentGenOpId = null;
    return;
  }

  // Verify session input & output contract explicitly
  const inputNames = Array.isArray(loadedSession.inputNames) ? loadedSession.inputNames : [];
  if (
    inputNames.length > 0 &&
    (!inputNames.includes('input_ids') ||
      !inputNames.includes('style') ||
      !inputNames.includes('speed'))
  ) {
    postWorkerEvent({
      type: 'GENERATION_ERROR',
      operationId,
      payload: {
        code: 'invalid-model',
        message: 'La signature des tenseurs du modèle ONNX est incompatible.',
        cause: `UNEXPECTED_INPUT_NAMES:${inputNames.join(',')}`,
      },
    });
    currentGenOpId = null;
    return;
  }

  emitStage(operationId, 'session-verified');

  const rawText = typeof payload?.text === 'string' ? payload.text.trim() : '';
  if (!rawText) {
    postWorkerEvent({
      type: 'GENERATION_ERROR',
      operationId,
      payload: {
        code: 'generation-failed',
        message: 'Le texte à synthétiser est vide.',
        cause: 'EMPTY_TEXT',
      },
    });
    currentGenOpId = null;
    return;
  }

  const requestedVoiceId =
    typeof payload?.voiceId === 'string' && payload.voiceId.trim()
      ? payload.voiceId.trim()
      : NEURAL_ACTIVE_VOICE_ID;

  if (requestedVoiceId !== NEURAL_ACTIVE_VOICE_ID) {
    postWorkerEvent({
      type: 'GENERATION_ERROR',
      operationId,
      payload: {
        code: 'voice-unavailable',
        message: `La voix neuronale demandée (${requestedVoiceId}) n'est pas disponible dans ce prototype.`,
        cause: `UNSUPPORTED_VOICE:${requestedVoiceId}`,
      },
    });
    currentGenOpId = null;
    return;
  }

  const speedRaw = typeof payload?.speed === 'number' ? payload.speed : DEFAULT_LOCAL_SPEED;
  const speed = Math.max(0.5, Math.min(2.0, Number.isFinite(speedRaw) ? speedRaw : 1.0));

  isGenerating = true;

  postWorkerEvent({
    type: 'GENERATION_STARTED',
    operationId,
    payload: {
      voiceId: NEURAL_ACTIVE_VOICE_ID,
      backend: activeBackend,
    },
  });

  const totalStart = nowMs();

  try {
    emitStage(operationId, 'text-normalized');

    const maxFragmentLength =
      activeMemoryMode === 'low-memory'
        ? LOW_MEMORY_MAX_FRAGMENT_CHARS
        : STANDARD_MAX_FRAGMENT_CHARS;

    const pStart = nowMs();
    const { preparedText, fragments, totalTokens, totalPhonemesLength } =
      prepareTokenBoundedNeuralFragments(
        rawText,
        (chunk) =>
          phonemizeSync(chunk, {
            lang: 'fr',
            profile: 'kokoro',
            normalize: 'natural',
            punctuation: true,
          }),
        (phonemes) => kokoroIds(phonemes),
        KOKORO_MAX_TOKEN_IDS,
        { maxFragmentLength }
      );
    const phonemizationMs = nowMs() - pStart;

    emitStage(operationId, 'phonemized', {
      fragmentCount: fragments.length,
    });
    emitStage(operationId, 'tokenized', {
      tokenCount: totalTokens,
      fragmentCount: fragments.length,
    });

    const waveParts: Float32Array[] = [];
    const chunksMeta: NeuralSynthesisChunkMeta[] = [];
    let inferenceMs = 0;
    let synthesizedCharCount = 0;
    const silenceSamplesCount = Math.round(NEURAL_SAMPLE_RATE * 0.12);
    const silenceGap = fragments.length > 1 ? new Float32Array(silenceSamplesCount) : null;

    for (let i = 0; i < fragments.length; i += 1) {
      if (isCancelled(operationId)) {
        postWorkerEvent({ type: 'CANCELLED', operationId });
        return;
      }
      if (gpuDeviceLostReason && activeBackend === 'webgpu') {
        throw new Error(gpuDeviceLostReason);
      }

      const frag = fragments[i];
      if (frag.tokenIds.length === 0 || frag.tokenIds.length > KOKORO_MAX_TOKEN_IDS) {
        throw new Error(`INVALID_TOKEN_LENGTH:${frag.tokenIds.length}`);
      }

      const styleIndex = Math.max(0, Math.min(KOKORO_MAX_STYLE_INDEX, frag.tokenIds.length - 2));
      const styleOffset = styleIndex * 256;
      if (styleOffset + 256 > voiceEmbeddings.length) {
        throw new Error(`EMBEDDING_OUT_OF_BOUNDS:${styleOffset}:${voiceEmbeddings.length}`);
      }
      const styleSlice = voiceEmbeddings.slice(styleOffset, styleOffset + 256);

      emitStage(operationId, 'embeddings-prepared', {
        fragmentCount: fragments.length,
        currentFragmentIndex: i + 1,
        tokenCount: totalTokens,
      });

      const inputIdsBigInt = new BigInt64Array(frag.tokenIds.length);
      for (let t = 0; t < frag.tokenIds.length; t += 1) {
        inputIdsBigInt[t] = BigInt(frag.tokenIds[t]);
      }

      let inputIdsTensor: OrtTensorLike | null = null;
      let styleTensor: OrtTensorLike | null = null;
      let speedTensor: OrtTensorLike | null = null;
      let outputs: Record<string, OrtTensorLike> | null = null;

      try {
        inputIdsTensor = new ortModule.Tensor('int64', inputIdsBigInt, [
          1,
          frag.tokenIds.length,
        ]);
        styleTensor = new ortModule.Tensor('float32', styleSlice, [1, 256]);
        speedTensor = new ortModule.Tensor('float32', new Float32Array([speed]), [1]);

        emitStage(operationId, 'tensors-built', {
          fragmentCount: fragments.length,
          currentFragmentIndex: i + 1,
        });

        if (isCancelled(operationId)) {
          postWorkerEvent({ type: 'CANCELLED', operationId });
          return;
        }

        emitStage(operationId, 'inference-started', {
          fragmentCount: fragments.length,
          currentFragmentIndex: i + 1,
        });

        const infStart = nowMs();
        outputs = await loadedSession.run({
          input_ids: inputIdsTensor,
          style: styleTensor,
          speed: speedTensor,
        });
        inferenceMs += nowMs() - infStart;

        if (gpuDeviceLostReason && activeBackend === 'webgpu') {
          throw new Error(gpuDeviceLostReason);
        }

        emitStage(operationId, 'inference-completed', {
          fragmentCount: fragments.length,
          currentFragmentIndex: i + 1,
        });

        if (isCancelled(operationId)) {
          postWorkerEvent({ type: 'CANCELLED', operationId });
          return;
        }

        const waveformTensor = outputs.waveform || Object.values(outputs)[0];
        if (!waveformTensor) {
          throw new Error('MISSING_WAVEFORM_OUTPUT');
        }

        const chunkSamples = await extractWaveformFloat32(waveformTensor);
        if (chunkSamples.length === 0) {
          throw new Error(`EMPTY_FRAGMENT_WAVEFORM:${i}`);
        }

        emitStage(operationId, 'waveform-extracted', {
          fragmentCount: fragments.length,
          currentFragmentIndex: i + 1,
          waveformSampleCount: chunkSamples.length,
        });

        if (silenceGap && waveParts.length > 0) {
          waveParts.push(silenceGap);
        }
        waveParts.push(chunkSamples);
        synthesizedCharCount += frag.text.length;
        chunksMeta.push({
          index: i,
          charCount: frag.text.length,
          tokenCount: frag.tokenIds.length,
          durationSec: Number((chunkSamples.length / NEURAL_SAMPLE_RATE).toFixed(4)),
        });
      } finally {
        try {
          inputIdsTensor?.dispose?.();
        } catch {
          // ignore
        }
        try {
          styleTensor?.dispose?.();
        } catch {
          // ignore
        }
        try {
          speedTensor?.dispose?.();
        } catch {
          // ignore
        }
        if (outputs) {
          for (const outTensor of Object.values(outputs)) {
            try {
              outTensor?.dispose?.();
            } catch {
              // ignore
            }
          }
        }
      }
    }

    if (waveParts.length === 0 || chunksMeta.length !== fragments.length) {
      throw new Error('INCOMPLETE_SYNTHESIS');
    }

    let merged: Float32Array;
    if (waveParts.length === 1) {
      merged = waveParts[0];
    } else {
      const totalLen = waveParts.reduce((acc, part) => acc + part.length, 0);
      merged = new Float32Array(totalLen);
      let offset = 0;
      for (const part of waveParts) {
        merged.set(part, offset);
        offset += part.length;
      }
    }
    waveParts.length = 0;

    for (let i = 0; i < merged.length; i += 1) {
      if (!Number.isFinite(merged[i])) {
        throw new Error('NON_FINITE_AUDIO');
      }
    }

    emitStage(operationId, 'buffer-validated', {
      waveformSampleCount: merged.length,
      fragmentCount: fragments.length,
      tokenCount: totalTokens,
    });

    const generationMs = Math.max(1, nowMs() - totalStart);
    const durationSec = merged.length / NEURAL_SAMPLE_RATE;
    const rtf = durationSec > 0 ? Number((generationMs / (durationSec * 1000)).toFixed(4)) : 999;

    emitStage(operationId, 'buffer-transferred', {
      waveformSampleCount: merged.length,
      fragmentCount: fragments.length,
      tokenCount: totalTokens,
    });

    try {
      postWorkerEvent(
        {
          type: 'GENERATION_COMPLETE',
          operationId,
          payload: {
            voiceId: NEURAL_ACTIVE_VOICE_ID,
            backend: activeBackend,
            memoryMode: activeMemoryMode,
            sampleRate: NEURAL_SAMPLE_RATE,
            samplesBuffer: merged.buffer,
            sampleCount: merged.length,
            durationSec,
            generationMs: Math.round(generationMs),
            phonemizationMs: Math.round(phonemizationMs),
            inferenceMs: Math.round(inferenceMs),
            rtf,
            tokenCount: totalTokens,
            phonemesLength: totalPhonemesLength,
            charCount: preparedText.length,
            synthesizedCharCount,
            fragmentCount: fragments.length,
            completenessVerified: chunksMeta.length === fragments.length,
            threadCount: activeThreadCount,
            wasmSimd: activeWasmSimd,
            chunksMeta,
          },
        },
        [merged.buffer]
      );
    } catch (transferErr: unknown) {
      throw new Error(`BUFFER_TRANSFER_FAILED:${sanitizeErrorCause(transferErr)}`);
    }
  } catch (err: unknown) {
    const rawMsg = sanitizeErrorCause(err);
    const combinedCause =
      lastWebGpuUncapturedError && !rawMsg.includes(lastWebGpuUncapturedError)
        ? `${rawMsg} | GPU: ${lastWebGpuUncapturedError}`
        : rawMsg;

    const isGpuLost =
      rawMsg.includes('GPU_DEVICE_LOST') || /device lost|gpudevice/i.test(rawMsg);
    const memInfo = detectMemoryAllocationFailure(rawMsg);
    const isTransferErr = rawMsg.includes('BUFFER_TRANSFER_FAILED');
    const isInvalidAudio =
      rawMsg.includes('EMPTY_WAVEFORM') ||
      rawMsg.includes('EMPTY_FRAGMENT_WAVEFORM') ||
      rawMsg.includes('INVALID_WAVEFORM_TENSOR') ||
      rawMsg.includes('MISSING_WAVEFORM_OUTPUT') ||
      rawMsg === 'NON_FINITE_AUDIO' ||
      rawMsg === 'INCOMPLETE_SYNTHESIS';
    const isWebGpuFailure = activeBackend === 'webgpu' && !isInvalidAudio && !isTransferErr && !memInfo.matched;

    postWorkerEvent({
      type: 'GENERATION_ERROR',
      operationId,
      payload: {
        code: isGpuLost
          ? 'gpu-device-lost'
          : memInfo.matched
          ? 'memory-allocation-failed'
          : isTransferErr
          ? 'generation-failed'
          : isInvalidAudio
          ? 'invalid-audio'
          : isWebGpuFailure
          ? 'webgpu-failed'
          : 'generation-failed',
        message: isGpuLost
          ? 'Le périphérique WebGPU a été perdu pendant la génération.'
          : memInfo.matched
          ? MEMORY_ALLOCATION_USER_MESSAGE
          : isTransferErr
          ? 'Le transfert du buffer audio généré vers le lecteur a échoué.'
          : isInvalidAudio
          ? 'La synthèse locale a produit un flux audio invalide ou incomplet.'
          : rawMsg.startsWith('PHONEMIZATION_EMPTY')
          ? 'Impossible de phonétiser un segment du texte demandé.'
          : isWebGpuFailure
          ? 'L’inférence WebGPU a échoué sur cet appareil.'
          : 'La génération vocale locale a échoué.',
        cause: combinedCause,
        allocationRequestedBytes: memInfo.allocationRequestedBytes,
      },
    });
  } finally {
    isGenerating = false;
    if (currentGenOpId === operationId) {
      currentGenOpId = null;
    }
  }
}

if (workerScope) {
  workerScope.onmessage = async (event: MessageEvent<WorkerCommand>) => {
  const cmd = event.data;
  if (!cmd || !cmd.type || !cmd.operationId) return;

  switch (cmd.type) {
    case 'INITIALIZE': {
      postWorkerEvent({
        type: 'STATUS',
        operationId: cmd.operationId,
        payload: {
          initialized: true,
          modelLoaded: Boolean(loadedSession),
          isLoading,
          isGenerating,
          backend: activeBackend,
        },
      });
      break;
    }

    case 'DOWNLOAD_MODEL': {
      postWorkerEvent({
        type: 'GENERATION_ERROR',
        operationId: cmd.operationId,
        payload: {
          code: 'init-failed',
          message: 'Le téléchargement est orchestré via NeuralModelManager avec consentement explicite.',
        },
      });
      break;
    }

    case 'LOAD_MODEL': {
      const requestedBackend =
        cmd.payload?.backend === 'webgpu' ? 'webgpu' : ('wasm' as NeuralBackend);
      const forceReload = Boolean(cmd.payload?.forceReload);
      const requestedMemoryMode: NeuralMemoryMode =
        cmd.payload?.memoryMode === 'low-memory' ? 'low-memory' : 'standard';
      await handleLoadModel(cmd.operationId, requestedBackend, forceReload, requestedMemoryMode);
      break;
    }

    case 'GENERATE': {
      await handleGenerate(cmd.operationId, cmd.payload);
      break;
    }

    case 'CANCEL': {
      const targetOp =
        typeof cmd.payload?.targetOperationId === 'string'
          ? cmd.payload.targetOperationId
          : currentGenOpId || currentLoadOpId;
      if (targetOp) {
        cancelledOperations.add(targetOp);
      }
      postWorkerEvent({
        type: 'CANCELLED',
        operationId: cmd.operationId,
        payload: { targetOperationId: targetOp ?? null },
      });
      break;
    }

    case 'DISPOSE': {
      if (currentGenOpId) cancelledOperations.add(currentGenOpId);
      if (currentLoadOpId) cancelledOperations.add(currentLoadOpId);
      await disposeSessionOnly();
      postWorkerEvent({
        type: 'DISPOSED',
        operationId: cmd.operationId,
      });
      break;
    }

    case 'GET_STATUS': {
      postWorkerEvent({
        type: 'STATUS',
        operationId: cmd.operationId,
        payload: {
          modelLoaded: Boolean(loadedSession),
          isLoading,
          isGenerating,
          backend: activeBackend,
        },
      });
      break;
    }
  }
  };
}
