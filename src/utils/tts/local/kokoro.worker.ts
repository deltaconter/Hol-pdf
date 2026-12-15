/// <reference lib="webworker" />

import { init as initUccharan, kokoroIds, loadLanguage, phonemizeSync } from 'uccharan';
import {
  DEFAULT_LOCAL_SPEED,
  NEURAL_ACTIVE_VOICE_ID,
  NEURAL_CACHE_NAME,
  NEURAL_SAMPLE_RATE,
} from './localConfig';
import {
  getArtifactsForBackend,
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
import type { NeuralBackend, NeuralSynthesisChunkMeta, WorkerCommand, WorkerEvent } from './localTypes';

interface OrtTensorLike {
  data: Float32Array | BigInt64Array;
  dims: readonly number[];
}

interface OrtSessionLike {
  inputNames: readonly string[];
  outputNames: readonly string[];
  run(feeds: Record<string, unknown>): Promise<Record<string, OrtTensorLike>>;
  release?: () => Promise<void> | void;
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
  };
  Tensor: new (
    type: string,
    data: Float32Array | BigInt64Array | Int32Array,
    dims: readonly number[]
  ) => unknown;
  InferenceSession: {
    create(
      buffer: ArrayBuffer | Uint8Array,
      options?: { executionProviders?: string[] }
    ): Promise<OrtSessionLike>;
  };
}

const workerScope = self as unknown as DedicatedWorkerGlobalScope;

let ortModule: OrtModuleLike | null = null;
let loadedOrtFlavor: 'webgpu' | 'wasm' | null = null;
let loadedSession: OrtSessionLike | null = null;
let voiceEmbeddings: Float32Array | null = null;
let activeBackend: NeuralBackend | null = null;
let activeThreadCount = 1;
let activeWasmSimd = true;
let cachedSpeedValue: number | null = null;
let cachedSpeedTensor: unknown | null = null;
let g2pInitialized = false;
let isLoading = false;
let isGenerating = false;

const cancelledOperations = new Set<string>();
let currentLoadOpId: string | null = null;
let currentGenOpId: string | null = null;

function postWorkerEvent(event: WorkerEvent, transfer?: Transferable[]): void {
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
  cachedSpeedValue = null;
  cachedSpeedTensor = null;
}

async function handleLoadModel(
  operationId: string,
  requestedBackend: NeuralBackend,
  forceReload: boolean = false
): Promise<void> {
  const targetFlavor: 'webgpu' | 'wasm' = requestedBackend === 'webgpu' ? 'webgpu' : 'wasm';

  if (
    !forceReload &&
    loadedSession &&
    voiceEmbeddings &&
    activeBackend &&
    (activeBackend === targetFlavor || targetFlavor === 'wasm')
  ) {
    postWorkerEvent({
      type: 'MODEL_READY',
      operationId,
      payload: {
        backend: activeBackend,
        loadMs: 0,
        reused: true,
        fallbackUsed: false,
        threadCount: activeThreadCount,
        wasmSimd: activeWasmSimd,
        voiceId: NEURAL_ACTIVE_VOICE_ID,
        sampleRate: NEURAL_SAMPLE_RATE,
      },
    });
    return;
  }

  if (forceReload && loadedSession) {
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
  const loadStart = nowMs();

  try {
    if (typeof caches === 'undefined') {
      throw new Error('CACHE_UNAVAILABLE');
    }

    const cache = await caches.open(NEURAL_CACHE_NAME);
    const required = getArtifactsForBackend(targetFlavor, KOKORO_V1_MANIFEST);
    const buffers = new Map<string, ArrayBuffer>();

    for (const artifact of required) {
      if (isCancelled(operationId)) {
        postWorkerEvent({ type: 'CANCELLED', operationId });
        return;
      }
      buffers.set(artifact.id, await readArtifactFromCache(cache, artifact.cacheKey));
    }

    const ucWasmBuf = buffers.get('uccharan-wasm');
    const frPackBuf = buffers.get('uccharan-fr-pack');
    const modelBuf = buffers.get('kokoro-model-q8');
    const voiceBuf = buffers.get('voice-ff-siwis');

    if (!ucWasmBuf || !frPackBuf || !modelBuf || !voiceBuf) {
      throw new Error('MISSING_CACHED_ARTIFACT:core');
    }

    if (!g2pInitialized) {
      await initUccharan({
        wasm: ucWasmBuf,
        dataBaseUrl: NEURAL_RUNTIME_BASE_PATH,
      });
      await loadLanguage('fr', new Uint8Array(frPackBuf));
      g2pInitialized = true;
    }
    buffers.delete('uccharan-wasm');
    buffers.delete('uccharan-fr-pack');

    if (isCancelled(operationId)) {
      buffers.clear();
      postWorkerEvent({ type: 'CANCELLED', operationId });
      return;
    }

    const threadCount = workerScope.crossOriginIsolated
      ? Math.min(4, Math.max(1, workerScope.navigator?.hardwareConcurrency || 2))
      : 1;
    activeThreadCount = threadCount;
    activeWasmSimd = true;

    let resolvedBackend: NeuralBackend = targetFlavor;
    let fallbackUsed = false;
    let fallbackReason: string | null = null;
    let ort: OrtModuleLike;
    const blobUrlsToRevoke: string[] = [];

    const configureOrtWasmFromCache = (
      targetOrt: OrtModuleLike,
      wasmBuf: ArrayBuffer | undefined,
      glueBuf: ArrayBuffer | undefined
    ) => {
      if (targetOrt.versions?.web && targetOrt.versions.web !== ORT_PINNED_VERSION) {
        throw new Error(
          `RUNTIME_VERSION_MISMATCH:expected=${ORT_PINNED_VERSION}:actual=${targetOrt.versions.web}`
        );
      }
      targetOrt.env.wasm.numThreads = threadCount;
      targetOrt.env.wasm.proxy = false;
      targetOrt.env.wasm.simd = true;

      if (wasmBuf) {
        targetOrt.env.wasm.wasmBinary = new Uint8Array(wasmBuf);
      }
      if (glueBuf && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
        const glueUrl = URL.createObjectURL(
          new Blob([glueBuf], { type: 'text/javascript' })
        );
        blobUrlsToRevoke.push(glueUrl);
        targetOrt.env.wasm.wasmPaths = { mjs: glueUrl };
      } else {
        targetOrt.env.wasm.wasmPaths = NEURAL_RUNTIME_BASE_PATH;
      }
    };

    try {
      try {
        ort = await importOrtForBackend(targetFlavor);
        const ortWasmKey = targetFlavor === 'webgpu' ? 'ort-webgpu-wasm' : 'ort-wasm-simd';
        const ortGlueKey = targetFlavor === 'webgpu' ? 'ort-webgpu-glue' : 'ort-wasm-glue';
        configureOrtWasmFromCache(ort, buffers.get(ortWasmKey), buffers.get(ortGlueKey));

        loadedSession = await ort.InferenceSession.create(new Uint8Array(modelBuf), {
          executionProviders: [targetFlavor],
        });
      } catch (primaryErr) {
        if (targetFlavor === 'webgpu') {
          fallbackUsed = true;
          fallbackReason = primaryErr instanceof Error ? primaryErr.message : String(primaryErr);
          resolvedBackend = 'wasm';

          try {
            const fallbackOrt = await importOrtForBackend(loadedOrtFlavor ?? 'wasm');
            const cachedWasm = buffers.get(
              loadedOrtFlavor === 'webgpu' ? 'ort-webgpu-wasm' : 'ort-wasm-simd'
            );
            const cachedGlue = buffers.get(
              loadedOrtFlavor === 'webgpu' ? 'ort-webgpu-glue' : 'ort-wasm-glue'
            );
            configureOrtWasmFromCache(fallbackOrt, cachedWasm, cachedGlue);

            loadedSession = await fallbackOrt.InferenceSession.create(new Uint8Array(modelBuf), {
              executionProviders: ['wasm'],
            });
          } catch (wasmFallbackErr) {
            const wasmArtifact = KOKORO_V1_MANIFEST.artifacts.find(
              (a) => a.id === 'ort-wasm-simd'
            );
            const glueArtifact = KOKORO_V1_MANIFEST.artifacts.find(
              (a) => a.id === 'ort-wasm-glue'
            );
            const wasmCacheResp = wasmArtifact
              ? await cache.match(wasmArtifact.cacheKey)
              : undefined;
            const glueCacheResp = glueArtifact
              ? await cache.match(glueArtifact.cacheKey)
              : undefined;
            if (!wasmCacheResp) {
              throw wasmFallbackErr;
            }
            const wasmOnlyOrt = await importOrtForBackend('wasm');
            configureOrtWasmFromCache(
              wasmOnlyOrt,
              await wasmCacheResp.arrayBuffer(),
              glueCacheResp ? await glueCacheResp.arrayBuffer() : undefined
            );
            loadedSession = await wasmOnlyOrt.InferenceSession.create(new Uint8Array(modelBuf), {
              executionProviders: ['wasm'],
            });
          }
        } else {
          throw primaryErr;
        }
      }
    } finally {
      // Immediately release large 92 MB model + 28 MB WASM temporary buffers and glue Blob URLs
      buffers.clear();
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

    voiceEmbeddings = new Float32Array(voiceBuf);
    activeBackend = resolvedBackend;
    cachedSpeedValue = null;
    cachedSpeedTensor = null;
    const loadMs = Math.max(0, Math.round(nowMs() - loadStart));

    postWorkerEvent({
      type: 'MODEL_READY',
      operationId,
      payload: {
        backend: resolvedBackend,
        loadMs,
        reused: false,
        fallbackUsed,
        fallbackReason,
        threadCount: activeThreadCount,
        wasmSimd: activeWasmSimd,
        voiceId: NEURAL_ACTIVE_VOICE_ID,
        sampleRate: NEURAL_SAMPLE_RATE,
      },
    });
  } catch (err: unknown) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    let code: string = 'init-failed';
    let message = 'Impossible de charger le modèle vocal local.';

    if (rawMsg.includes('MISSING_CACHED_ARTIFACT') || rawMsg.includes('EMPTY_CACHED_ARTIFACT')) {
      code = 'missing-resource';
      message =
        'Des fichiers requis du modèle sont absents ou incomplets dans le stockage local.';
    } else if (/memory|oom|allocation/i.test(rawMsg)) {
      code = 'out-of-memory';
      message = 'Mémoire insuffisante sur cet appareil pour charger le modèle neuronal.';
    } else if (/webgpu|gpu/i.test(rawMsg)) {
      code = 'webgpu-failed';
      message = "L'accélération WebGPU a échoué et le repli WebAssembly n'a pas pu démarrer.";
    }

    postWorkerEvent({
      type: 'GENERATION_ERROR',
      operationId,
      payload: {
        code,
        message,
        cause: rawMsg,
      },
    });
  } finally {
    isLoading = false;
    if (currentLoadOpId === operationId) {
      currentLoadOpId = null;
    }
  }
}

async function handleGenerate(
  operationId: string,
  payload: Record<string, unknown> | undefined
): Promise<void> {
  if (!loadedSession || !voiceEmbeddings || !ortModule || !activeBackend || !g2pInitialized) {
    postWorkerEvent({
      type: 'GENERATION_ERROR',
      operationId,
      payload: {
        code: 'init-failed',
        message: "Le modèle vocal local n'est pas encore chargé en mémoire.",
      },
    });
    return;
  }

  const rawText = typeof payload?.text === 'string' ? payload.text.trim() : '';
  if (!rawText) {
    postWorkerEvent({
      type: 'GENERATION_ERROR',
      operationId,
      payload: {
        code: 'generation-failed',
        message: 'Le texte à synthétiser est vide.',
      },
    });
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
      },
    });
    return;
  }

  const speedRaw = typeof payload?.speed === 'number' ? payload.speed : DEFAULT_LOCAL_SPEED;
  const speed = Math.max(0.5, Math.min(2.0, Number.isFinite(speedRaw) ? speedRaw : 1.0));

  isGenerating = true;
  currentGenOpId = operationId;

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
    // 1. Pre-phonemize and token-bound ALL fragments upfront (fail-fast, zero silent drops)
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
        KOKORO_MAX_TOKEN_IDS
      );
    const phonemizationMs = nowMs() - pStart;

    if (cachedSpeedTensor === null || cachedSpeedValue !== speed) {
      cachedSpeedTensor = new ortModule.Tensor('float32', new Float32Array([speed]), [1]);
      cachedSpeedValue = speed;
    }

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

      const frag = fragments[i];
      const styleIndex = Math.max(0, Math.min(KOKORO_MAX_STYLE_INDEX, frag.tokenIds.length - 2));
      const styleOffset = styleIndex * 256;
      const styleSlice = voiceEmbeddings.slice(styleOffset, styleOffset + 256);

      const inputIdsBigInt = new BigInt64Array(frag.tokenIds.length);
      for (let t = 0; t < frag.tokenIds.length; t += 1) {
        inputIdsBigInt[t] = BigInt(frag.tokenIds[t]);
      }

      const inputIdsTensor = new ortModule.Tensor('int64', inputIdsBigInt, [
        1,
        frag.tokenIds.length,
      ]);
      const styleTensor = new ortModule.Tensor('float32', styleSlice, [1, 256]);

      if (isCancelled(operationId)) {
        postWorkerEvent({ type: 'CANCELLED', operationId });
        return;
      }

      const infStart = nowMs();
      const outputs = await loadedSession.run({
        input_ids: inputIdsTensor,
        style: styleTensor,
        speed: cachedSpeedTensor,
      });
      inferenceMs += nowMs() - infStart;

      if (isCancelled(operationId)) {
        postWorkerEvent({ type: 'CANCELLED', operationId });
        return;
      }

      const waveformTensor = outputs.waveform || Object.values(outputs)[0];
      if (!waveformTensor || !(waveformTensor.data instanceof Float32Array)) {
        throw new Error('INVALID_WAVEFORM_TENSOR');
      }
      if (waveformTensor.data.length === 0) {
        throw new Error(`EMPTY_FRAGMENT_WAVEFORM:${i}`);
      }

      // Copy out of WASM heap so ORT can reuse/free internal output buffers cleanly
      const chunkSamples = new Float32Array(waveformTensor.data);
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
    }

    if (waveParts.length === 0 || chunksMeta.length !== fragments.length) {
      throw new Error('INCOMPLETE_SYNTHESIS');
    }

    // Fast path for single fragment: transfer chunk buffer directly without intermediate concat copy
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

    for (let i = 0; i < merged.length; i += 1) {
      if (!Number.isFinite(merged[i])) {
        throw new Error('NON_FINITE_AUDIO');
      }
    }

    const generationMs = Math.max(1, nowMs() - totalStart);
    const durationSec = merged.length / NEURAL_SAMPLE_RATE;
    const rtf = durationSec > 0 ? Number((generationMs / (durationSec * 1000)).toFixed(4)) : 999;

    postWorkerEvent(
      {
        type: 'GENERATION_COMPLETE',
        operationId,
        payload: {
          voiceId: NEURAL_ACTIVE_VOICE_ID,
          backend: activeBackend,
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
  } catch (err: unknown) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    const isOom = /memory|oom|allocation/i.test(rawMsg);
    const isInvalidAudio =
      rawMsg.includes('EMPTY_WAVEFORM') ||
      rawMsg.includes('EMPTY_FRAGMENT_WAVEFORM') ||
      rawMsg === 'INVALID_WAVEFORM_TENSOR' ||
      rawMsg === 'NON_FINITE_AUDIO' ||
      rawMsg === 'INCOMPLETE_SYNTHESIS';

    postWorkerEvent({
      type: 'GENERATION_ERROR',
      operationId,
      payload: {
        code: isOom ? 'out-of-memory' : isInvalidAudio ? 'invalid-audio' : 'generation-failed',
        message: isOom
          ? 'Mémoire insuffisante pendant la synthèse vocale locale.'
          : isInvalidAudio
          ? 'La synthèse locale a produit un flux audio invalide ou incomplet.'
          : rawMsg.startsWith('PHONEMIZATION_EMPTY')
          ? 'Impossible de phonétiser un segment du texte demandé.'
          : 'La génération vocale locale a échoué.',
        cause: rawMsg,
      },
    });
  } finally {
    isGenerating = false;
    if (currentGenOpId === operationId) {
      currentGenOpId = null;
    }
  }
}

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
      await handleLoadModel(cmd.operationId, requestedBackend, forceReload);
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
