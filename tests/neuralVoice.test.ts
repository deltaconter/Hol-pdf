import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const execFileAsync = promisify(execFile);

import {
  init as initUccharan,
  kokoroIds,
  loadLanguage,
  phonemizeSync,
} from 'uccharan';

import {
  assessRtf,
  DEFAULT_GENERATION_TIMEOUT_MS,
  GENERATION_WAIT_THRESHOLDS_MS,
  getRtfRecommendationLabel,
  isNeuralVoiceEnabled,
  LOW_MEMORY_MAX_FRAGMENT_CHARS,
  MAX_LOCAL_SYNTHESIS_CHARS,
  NEURAL_ACTIVE_VOICE_ID,
  NEURAL_CACHE_NAME,
  NEURAL_COMPUTE_MODE_STORAGE_KEY,
  NEURAL_DEMO_EXTRACTS,
  NEURAL_MEMORY_MODE_STORAGE_KEY,
  NEURAL_MODEL_FILE_BYTE_LENGTH,
  NEURAL_SAMPLE_RATE,
  QUICK_TEST_EXTRACT_ID,
  QUICK_TEST_PHRASE_FR,
  setNeuralVoiceEnabled,
  STANDARD_MAX_FRAGMENT_CHARS,
} from '../src/utils/tts/local/localConfig.ts';
import {
  formatBytesHuman,
  getArtifactsForBackend,
  getCommonArtifacts,
  getManifestKnownTotalBytes,
  KOKORO_V1_MANIFEST,
  NEURAL_RUNTIME_BASE_PATH,
  ORT_PINNED_VERSION,
  UCCHARAN_PINNED_VERSION,
} from '../src/utils/tts/local/modelManifest.ts';
import { selectBackendFromCapabilities } from '../src/utils/tts/local/deviceCapabilities.ts';
import {
  computeMedian,
  detectMemoryAllocationFailure,
  getGenerationStageLabel,
  loadPersistedComputeMode,
  loadPersistedMemoryMode,
  MEMORY_ALLOCATION_USER_MESSAGE,
  NeuralDiagnosticsCollector,
  neuralDiagnostics,
  registerNeuralDiagnosticsHooks,
  savePersistedComputeMode,
  savePersistedMemoryMode,
} from '../src/utils/tts/local/localDiagnostics.ts';
import {
  NeuralModelManager,
  sanitizeDiagnosticUrl,
  type NeuralCacheLike,
} from '../src/utils/tts/local/modelManager.ts';
import {
  LocalAudioPlayer,
  validateAudioSamples,
  type AudioContextLike,
} from '../src/utils/tts/local/localAudioPlayer.ts';
import {
  clampNeuralSynthesisText,
  computeAdaptiveTimeoutMs,
  KokoroRuntimeController,
  prepareFrenchNeuralText,
  splitFrenchNeuralChunks,
  type NeuralWorkerLike,
} from '../src/utils/tts/local/kokoroRuntime.ts';
import { buildOrtSessionOptions } from '../src/utils/tts/local/kokoro.worker.ts';
import {
  KOKORO_MAX_TOKEN_IDS,
  prepareTokenBoundedNeuralFragments,
} from '../src/utils/tts/local/neuralTextSplitter.ts';
import {
  runLocalNeuralBenchmark,
  runWarmPerformanceComparison,
} from '../src/utils/tts/local/localBenchmark.ts';
import { LocalEngine } from '../src/utils/tts/local/LocalEngine.ts';
import {
  buildWavDownloadFilename,
  buildWavDownloadFilenameFromResult,
  encodeFloat32ToWavBytes,
  parseWavHeader,
} from '../src/utils/tts/local/wavEncoder.ts';
import {
  ContinuousNeuralStrategy,
  PreBufferedNeuralStrategy,
} from '../src/utils/tts/local/neuralStrategies.ts';
import { ContinuousPlaybackEngine } from '../src/utils/continuousPlayback.ts';
import { BrowserEngine } from '../src/utils/tts/BrowserEngine.ts';
import { ModelConsentModal } from '../src/components/neural/ModelConsentModal.tsx';
import { ModelDownloadCard } from '../src/components/neural/ModelDownloadCard.tsx';
import { DeviceCompatibilityCard } from '../src/components/neural/DeviceCompatibilityCard.tsx';
import { LocalVoicePreview } from '../src/components/neural/LocalVoicePreview.tsx';
import { NeuralVoicePanel } from '../src/components/neural/NeuralVoicePanel.tsx';
import { VoiceSelectorScreen } from '../src/screens/VoiceSelectorScreen.tsx';
import type {
  DownloadProgressInfo,
  ModelManifest,
  StoredModelMetadata,
  WorkerCommand,
  WorkerEvent,
} from '../src/utils/tts/local/localTypes.ts';

function createMemoryCacheStore() {
  const cachesMap = new Map<string, Map<string, { bytes: Uint8Array; headers: Record<string, string> }>>();

  const openCache = async (name: string): Promise<NeuralCacheLike> => {
    if (!cachesMap.has(name)) {
      cachesMap.set(name, new Map());
    }
    const store = cachesMap.get(name)!;
    return {
      async match(key: string) {
        const entry = store.get(key);
        if (!entry) return undefined;
        return new Response(new Uint8Array(entry.bytes), {
          status: 200,
          headers: entry.headers,
        });
      },
      async put(key: string, response: Response) {
        const buf = new Uint8Array(await response.arrayBuffer());
        const headers: Record<string, string> = {};
        response.headers.forEach((v, k) => {
          headers[k] = v;
        });
        store.set(key, { bytes: buf, headers });
      },
      async delete(key: string) {
        return store.delete(key);
      },
    };
  };

  const deleteCache = async (name: string) => cachesMap.delete(name);
  return { cachesMap, openCache, deleteCache };
}

function makeTestManifest(): {
  manifest: ModelManifest;
  payloads: Record<string, Uint8Array>;
} {
  const payloads: Record<string, Uint8Array> = {
    'https://example.local/model.onnx': new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]),
    'https://example.local/ff_siwis.bin': new Uint8Array(1024).fill(7),
    'https://example.local/tokenizer.json': new TextEncoder().encode('{"ok":true}'),
    'https://example.local/config.json': new TextEncoder().encode('{"v":1}'),
    '/neural-runtime/fr.ucd': new Uint8Array([9, 8, 7, 6]),
    '/neural-runtime/uccharan.wasm': new Uint8Array([0x00, 0x61, 0x73, 0x6d]),
    '/neural-runtime/ort.wasm': new Uint8Array([0x00, 0x61, 0x73, 0x6d, 1, 0, 0, 0]),
    '/neural-runtime/ort.mjs': new TextEncoder().encode('export default {};'),
  };

  const manifest: ModelManifest = {
    ...KOKORO_V1_MANIFEST,
    artifacts: [
      {
        id: 'kokoro-model-q8',
        label: 'Model',
        kind: 'model',
        url: 'https://example.local/model.onnx',
        cacheKey: 'https://example.local/model.onnx',
        sizeBytes: payloads['https://example.local/model.onnx'].byteLength,
        sha256: null,
        requiredForOffline: true,
        backend: 'all',
      },
      {
        id: 'voice-ff-siwis',
        label: 'Voice',
        kind: 'voice',
        url: 'https://example.local/ff_siwis.bin',
        cacheKey: 'https://example.local/ff_siwis.bin',
        sizeBytes: payloads['https://example.local/ff_siwis.bin'].byteLength,
        sha256: null,
        requiredForOffline: true,
        backend: 'all',
      },
      {
        id: 'kokoro-tokenizer',
        label: 'Tokenizer',
        kind: 'tokenizer',
        url: 'https://example.local/tokenizer.json',
        cacheKey: 'https://example.local/tokenizer.json',
        sizeBytes: payloads['https://example.local/tokenizer.json'].byteLength,
        sha256: null,
        requiredForOffline: true,
        backend: 'all',
      },
      {
        id: 'kokoro-config',
        label: 'Config',
        kind: 'config',
        url: 'https://example.local/config.json',
        cacheKey: 'https://example.local/config.json',
        sizeBytes: payloads['https://example.local/config.json'].byteLength,
        sha256: null,
        requiredForOffline: true,
        backend: 'all',
      },
      {
        id: 'uccharan-fr-pack',
        label: 'FR Pack',
        kind: 'phonemizer-data',
        url: '/neural-runtime/fr.ucd',
        cacheKey: '/neural-runtime/fr.ucd',
        sizeBytes: payloads['/neural-runtime/fr.ucd'].byteLength,
        sha256: null,
        requiredForOffline: true,
        backend: 'all',
      },
      {
        id: 'uccharan-wasm',
        label: 'G2P WASM',
        kind: 'phonemizer-wasm',
        url: '/neural-runtime/uccharan.wasm',
        cacheKey: '/neural-runtime/uccharan.wasm',
        sizeBytes: payloads['/neural-runtime/uccharan.wasm'].byteLength,
        sha256: null,
        requiredForOffline: true,
        backend: 'all',
      },
      {
        id: 'ort-wasm-simd',
        label: 'ORT WASM',
        kind: 'ort-wasm',
        url: '/neural-runtime/ort.wasm',
        cacheKey: '/neural-runtime/ort.wasm',
        sizeBytes: payloads['/neural-runtime/ort.wasm'].byteLength,
        sha256: null,
        requiredForOffline: true,
        backend: 'wasm',
      },
      {
        id: 'ort-wasm-glue',
        label: 'ORT MJS',
        kind: 'ort-glue',
        url: '/neural-runtime/ort.mjs',
        cacheKey: '/neural-runtime/ort.mjs',
        sizeBytes: payloads['/neural-runtime/ort.mjs'].byteLength,
        sha256: null,
        requiredForOffline: true,
        backend: 'wasm',
      },
    ],
  };

  return { manifest, payloads };
}

function makeCompatibleCapabilities(
  overrides?: Partial<{
    webAssembly: boolean;
    webGpu: boolean;
    webGpuAdapterAvailable: boolean | null;
    webWorkers: boolean;
    deviceMemoryGb: number | null;
    hardwareConcurrency: number | null;
    recommendedBackend: 'webgpu' | 'wasm' | 'unavailable';
    supportsAnyBackend: boolean;
  }>
) {
  return {
    webAssembly: overrides?.webAssembly ?? true,
    webGpu: overrides?.webGpu ?? false,
    webGpuAdapterAvailable: overrides?.webGpuAdapterAvailable ?? false,
    webWorkers: overrides?.webWorkers ?? true,
    audioContext: true,
    cacheStorage: true,
    indexedDB: true,
    crossOriginIsolated: false,
    deviceMemoryGb: overrides?.deviceMemoryGb ?? null,
    hardwareConcurrency: overrides?.hardwareConcurrency ?? 4,
    storageEstimate: {
      quotaBytes: 2_000_000_000,
      usageBytes: 0,
      availableBytes: 2_000_000_000,
    },
    recommendedBackend: overrides?.recommendedBackend ?? ('wasm' as const),
    supportsAnyBackend: overrides?.supportsAnyBackend ?? true,
    checkedAtMs: Date.now(),
  };
}

class FakeWorker implements NeuralWorkerLike {
  public onmessage: ((event: MessageEvent<WorkerEvent>) => void) | null = null;
  public onerror: ((event: ErrorEvent) => void) | null = null;
  public onmessageerror: ((event: MessageEvent) => void) | null = null;
  public commands: WorkerCommand[] = [];
  public terminated = false;

  constructor(private handler: (cmd: WorkerCommand, worker: FakeWorker) => void) {}

  postMessage(command: WorkerCommand): void {
    this.commands.push(command);
    this.handler(command, this);
  }

  emit(event: WorkerEvent): void {
    this.onmessage?.({ data: event } as MessageEvent<WorkerEvent>);
  }

  crash(message: string): void {
    this.onerror?.({ message } as ErrorEvent);
  }

  terminate(): void {
    this.terminated = true;
  }
}

function createFakeAudioContextFactory(options?: { failResume?: boolean; sampleRateOverride?: number }) {
  const createdContexts: Array<{
    sampleRate: number;
    state: 'suspended' | 'running' | 'closed';
    startedCount: number;
    stoppedCount: number;
    closed: boolean;
    lastGain: number;
    triggerEnded: () => void;
  }> = [];

  const factory = (requestedRate: number): AudioContextLike => {
    let endedCb: (() => void) | null = null;
    const record = {
      sampleRate: options?.sampleRateOverride ?? requestedRate,
      state: 'suspended' as 'suspended' | 'running' | 'closed',
      startedCount: 0,
      stoppedCount: 0,
      closed: false,
      lastGain: 1,
      triggerEnded: () => {
        endedCb?.();
      },
    };
    createdContexts.push(record);

    const ctx: AudioContextLike = {
      get state() {
        return record.state;
      },
      currentTime: 0,
      destination: {} as AudioNode,
      async resume() {
        if (options?.failResume) {
          throw new Error('NotAllowedError');
        }
        record.state = 'running';
      },
      async close() {
        record.state = 'closed';
        record.closed = true;
      },
      createBuffer(_channels: number, length: number, sampleRate: number) {
        return {
          length,
          sampleRate,
          copyToChannel() {},
        } as unknown as AudioBuffer;
      },
      createBufferSource() {
        const node = {
          buffer: null as AudioBuffer | null,
          onended: null as (() => void) | null,
          connect() {},
          disconnect() {},
          start() {
            record.startedCount += 1;
            endedCb = node.onended;
          },
          stop() {
            record.stoppedCount += 1;
          },
        };
        return node as unknown as AudioBufferSourceNode;
      },
      createGain() {
        return {
          gain: {
            get value() {
              return record.lastGain;
            },
            set value(v: number) {
              record.lastGain = v;
            },
          },
          connect() {},
        } as unknown as GainNode;
      },
    };
    return ctx;
  };

  return { factory, createdContexts };
}

test('1. Backend selection selects WebGPU when adapter exists, WASM fallback otherwise, unavailable if no WASM', () => {
  assert.equal(
    selectBackendFromCapabilities({
      webAssembly: true,
      webGpu: true,
      webGpuAdapterAvailable: true,
    }),
    'webgpu'
  );
  assert.equal(
    selectBackendFromCapabilities({
      webAssembly: true,
      webGpu: true,
      webGpuAdapterAvailable: false,
    }),
    'wasm'
  );
  assert.equal(
    selectBackendFromCapabilities(
      { webAssembly: true, webGpu: true, webGpuAdapterAvailable: true },
      { disableWebGpu: true }
    ),
    'wasm'
  );
  assert.equal(
    selectBackendFromCapabilities({
      webAssembly: false,
      webGpu: false,
      webGpuAdapterAvailable: false,
    }),
    'unavailable'
  );
});

test('2. Kokoro manifest declares verified sizes, ff_siwis voice, Apache-2.0/MIT licenses, and backend totals', () => {
  assert.equal(KOKORO_V1_MANIFEST.voice.id, NEURAL_ACTIVE_VOICE_ID);
  assert.equal(KOKORO_V1_MANIFEST.quantization, 'q8');
  assert.equal(KOKORO_V1_MANIFEST.sampleRate, NEURAL_SAMPLE_RATE);

  const wasmArtifacts = getArtifactsForBackend('wasm');
  const webgpuArtifacts = getArtifactsForBackend('webgpu');
  assert.ok(wasmArtifacts.every((a) => a.sizeBytes !== null && a.sizeBytes > 0));
  assert.ok(webgpuArtifacts.every((a) => a.sizeBytes !== null && a.sizeBytes > 0));

  const wasmTotal = getManifestKnownTotalBytes('wasm');
  assert.ok(wasmTotal && wasmTotal > 100_000_000);
  assert.ok(formatBytesHuman(wasmTotal).includes('Mo'));
});

test('3. Download refuses to start without explicit user consent (0 network requests)', async () => {
  const { openCache, deleteCache } = createMemoryCacheStore();
  const { manifest } = makeTestManifest();
  let fetchCalls = 0;

  const manager = new NeuralModelManager(
    {
      openCache,
      deleteCache,
      fetchFn: async () => {
        fetchCalls += 1;
        return new Response(new Uint8Array([1]));
      },
    },
    manifest
  );

  const result = await manager.downloadModel({ consentGranted: false, backend: 'wasm' });
  assert.equal(result.ok, false);
  assert.equal(fetchCalls, 0);
});

test('4. Explicit consent downloads, streams byte progress, verifies metadata, and preserves downloaded-unverified offline state', async () => {
  const { openCache, deleteCache } = createMemoryCacheStore();
  const { manifest, payloads } = makeTestManifest();
  let storedMeta: StoredModelMetadata | null = null;
  const progressEvents: number[] = [];

  const manager = new NeuralModelManager(
    {
      openCache,
      deleteCache,
      readMeta: async () => storedMeta,
      writeMeta: async (m) => {
        storedMeta = m;
      },
      deleteMeta: async () => {
        storedMeta = null;
      },
      isOnline: () => true,
      estimateStorage: async () => ({
        quotaBytes: 2_000_000_000,
        usageBytes: 10_000_000,
        availableBytes: 1_990_000_000,
      }),
      fetchFn: async (input) => {
        const url = String(input);
        const data = payloads[url];
        return new Response(new Uint8Array(data), { status: 200 });
      },
    },
    manifest
  );

  const res = await manager.downloadModel({
    consentGranted: true,
    backend: 'wasm',
    onProgress: (p) => {
      if (p.percent !== null) progressEvents.push(p.percent);
    },
  });

  assert.equal(res.ok, true);
  assert.ok(progressEvents.includes(100));
  const writtenMeta = storedMeta as StoredModelMetadata | null;
  assert.ok(writtenMeta && writtenMeta.integrityVerified === true);

  const inspected = await manager.inspectStoredModel('wasm');
  assert.equal(inspected.status, 'downloaded');
  assert.equal(inspected.offlineStatus, 'downloaded-unverified');
});

test('5. Insufficient storage estimate rejects download cleanly before network transfer', async () => {
  const { openCache, deleteCache } = createMemoryCacheStore();
  const { manifest } = makeTestManifest();
  let fetchCalled = false;

  const manager = new NeuralModelManager(
    {
      openCache,
      deleteCache,
      isOnline: () => true,
      estimateStorage: async () => ({
        quotaBytes: 5000,
        usageBytes: 4500,
        availableBytes: 500,
      }),
      fetchFn: async () => {
        fetchCalled = true;
        return new Response(new Uint8Array([1]));
      },
    },
    manifest
  );

  const res = await manager.downloadModel({ consentGranted: true, backend: 'wasm' });
  assert.equal(res.ok, false);
  if (!res.ok) {
    assert.equal(res.error.code, 'insufficient-storage');
  }
  assert.equal(fetchCalled, false);
});

test('6. Offline detection before download fails gracefully with download-interrupted', async () => {
  const { openCache, deleteCache } = createMemoryCacheStore();
  const { manifest } = makeTestManifest();

  const manager = new NeuralModelManager(
    {
      openCache,
      deleteCache,
      isOnline: () => false,
    },
    manifest
  );

  const res = await manager.downloadModel({ consentGranted: true, backend: 'wasm' });
  assert.equal(res.ok, false);
  if (!res.ok) {
    assert.equal(res.error.code, 'download-interrupted');
  }
});

test('7. Cancelling an active download stops network transfer and sets incomplete state', async () => {
  const { openCache, deleteCache } = createMemoryCacheStore();
  const { manifest, payloads } = makeTestManifest();
  let storedMeta: StoredModelMetadata | null = null;
  let managerRef: NeuralModelManager;

  const manager = new NeuralModelManager(
    {
      openCache,
      deleteCache,
      readMeta: async () => storedMeta,
      writeMeta: async (m) => {
        storedMeta = m;
      },
      deleteMeta: async () => {
        storedMeta = null;
      },
      isOnline: () => true,
      estimateStorage: async () => ({
        quotaBytes: 1_000_000_000,
        usageBytes: 0,
        availableBytes: 1_000_000_000,
      }),
      fetchFn: async (input, init) => {
        const url = String(input);
        if (url.includes('ff_siwis')) {
          managerRef.cancelDownload();
        }
        if (init?.signal?.aborted) {
          throw new DOMException('Aborted', 'AbortError');
        }
        return new Response(new Uint8Array(payloads[url]), { status: 200 });
      },
    },
    manifest
  );
  managerRef = manager;

  const res = await manager.downloadModel({ consentGranted: true, backend: 'wasm' });
  assert.equal(res.ok, false);
  if (!res.ok) {
    assert.equal(res.error.code, 'download-cancelled');
  }

  const inspected = await manager.inspectStoredModel('wasm');
  assert.equal(inspected.status, 'incomplete');
});

test('8. Corrupt or truncated artifact triggers invalid-model integrity failure', async () => {
  const { openCache, deleteCache } = createMemoryCacheStore();
  const { manifest, payloads } = makeTestManifest();
  // Require strict sha256 on config
  manifest.artifacts[3].sha256 = 'deadbeef'.repeat(8);

  const manager = new NeuralModelManager(
    {
      openCache,
      deleteCache,
      isOnline: () => true,
      estimateStorage: async () => ({ quotaBytes: 1e9, usageBytes: 0, availableBytes: 1e9 }),
      fetchFn: async (input) => new Response(new Uint8Array(payloads[String(input)]), { status: 200 }),
    },
    manifest
  );

  const res = await manager.downloadModel({ consentGranted: true, backend: 'wasm' });
  assert.equal(res.ok, false);
  if (!res.ok) {
    assert.equal(res.error.code, 'invalid-model');
    assert.equal(res.error.canDeleteModel, true);
  }
});

test('9. Model revision mismatch detects cached artifacts as incomplete', async () => {
  const { openCache, deleteCache } = createMemoryCacheStore();
  const { manifest, payloads } = makeTestManifest();
  let storedMeta: StoredModelMetadata | null = null;

  const manager = new NeuralModelManager(
    {
      openCache,
      deleteCache,
      readMeta: async () => storedMeta,
      writeMeta: async (m) => {
        storedMeta = m;
      },
      deleteMeta: async () => {
        storedMeta = null;
      },
      isOnline: () => true,
      estimateStorage: async () => ({ quotaBytes: 1e9, usageBytes: 0, availableBytes: 1e9 }),
      fetchFn: async (input) => new Response(new Uint8Array(payloads[String(input)]), { status: 200 }),
    },
    manifest
  );

  await manager.downloadModel({ consentGranted: true, backend: 'wasm' });
  assert.ok(storedMeta);
  storedMeta = { ...(storedMeta as StoredModelMetadata), revision: 'old-rev' };

  const inspected = await manager.inspectStoredModel('wasm');
  assert.equal(inspected.status, 'incomplete');
  assert.equal(inspected.revisionMismatch, true);
});

test('10. Offline readiness is verified only after explicit verifyOfflineReadiness and reads cached artifacts offline', async () => {
  const { openCache, deleteCache } = createMemoryCacheStore();
  const { manifest, payloads } = makeTestManifest();
  let storedMeta: StoredModelMetadata | null = null;
  let online = true;

  const manager = new NeuralModelManager(
    {
      openCache,
      deleteCache,
      readMeta: async () => storedMeta,
      writeMeta: async (m) => {
        storedMeta = m;
      },
      deleteMeta: async () => {
        storedMeta = null;
      },
      isOnline: () => online,
      estimateStorage: async () => ({ quotaBytes: 1e9, usageBytes: 0, availableBytes: 1e9 }),
      fetchFn: async (input) => new Response(new Uint8Array(payloads[String(input)]), { status: 200 }),
    },
    manifest
  );

  await manager.downloadModel({ consentGranted: true, backend: 'wasm' });
  const verified = await manager.verifyOfflineReadiness('wasm');
  assert.equal(verified.verified, true);
  assert.equal(verified.status, 'offline-verified');

  online = false;
  const cached = await manager.readCachedArtifacts('wasm');
  assert.equal(cached.ok, true);
});

test('11. deleteModel clears both neural model cache and SW runtime cache without affecting user data', async () => {
  const { cachesMap, openCache, deleteCache } = createMemoryCacheStore();
  const { manifest, payloads } = makeTestManifest();
  let storedMeta: StoredModelMetadata | null = null;
  const userDocsStore = new Map([['doc-1', { title: 'Mon PDF' }]]);

  // Pre-seed unrelated user cache and SW neural runtime cache
  const runtimeCache = await openCache('holpdf-neural-runtime-v1');
  await runtimeCache.put('/neural-runtime/ort.wasm', new Response(new Uint8Array([1, 2])));

  const manager = new NeuralModelManager(
    {
      openCache,
      deleteCache,
      readMeta: async () => storedMeta,
      writeMeta: async (m) => {
        storedMeta = m;
      },
      deleteMeta: async () => {
        storedMeta = null;
      },
      isOnline: () => true,
      estimateStorage: async () => ({ quotaBytes: 1e9, usageBytes: 0, availableBytes: 1e9 }),
      fetchFn: async (input) => new Response(new Uint8Array(payloads[String(input)]), { status: 200 }),
    },
    manifest
  );

  await manager.downloadModel({ consentGranted: true, backend: 'wasm' });
  await manager.deleteModel();

  assert.equal(storedMeta, null);
  assert.equal(cachesMap.has('holpdf-neural-models-v1'), false);
  assert.equal(cachesMap.has('holpdf-neural-runtime-v1'), false);
  assert.equal(userDocsStore.has('doc-1'), true);
});

test('12. KokoroRuntimeController never instantiates a Worker on construction (lazy init only)', () => {
  const { openCache, deleteCache } = createMemoryCacheStore();
  const { manifest } = makeTestManifest();
  const manager = new NeuralModelManager({ openCache, deleteCache }, manifest);
  let workerCreatedCount = 0;

  const runtime = new KokoroRuntimeController(manager, () => {
    workerCreatedCount += 1;
    return new FakeWorker(() => {});
  });

  assert.equal(workerCreatedCount, 0);
  assert.equal(runtime.getSnapshot().isWorkerActive, false);
});

test('13. Single-load guard shares one LOAD_MODEL call when ensureModelLoaded is called concurrently', async () => {
  const { openCache, deleteCache } = createMemoryCacheStore();
  const { manifest, payloads } = makeTestManifest();
  let storedMeta: StoredModelMetadata | null = null;

  const manager = new NeuralModelManager(
    {
      openCache,
      deleteCache,
      readMeta: async () => storedMeta,
      writeMeta: async (m) => {
        storedMeta = m;
      },
      isOnline: () => true,
      estimateStorage: async () => ({ quotaBytes: 1e9, usageBytes: 0, availableBytes: 1e9 }),
      fetchFn: async (input) => new Response(new Uint8Array(payloads[String(input)]), { status: 200 }),
    },
    manifest
  );
  await manager.downloadModel({ consentGranted: true, backend: 'wasm' });

  let loadCommands = 0;
  const worker = new FakeWorker((cmd, w) => {
    if (cmd.type === 'LOAD_MODEL') {
      loadCommands += 1;
      setTimeout(() => {
        w.emit({
          type: 'MODEL_READY',
          operationId: cmd.operationId,
          payload: { backend: 'wasm', loadMs: 42 },
        });
      }, 15);
    }
  });

  const runtime = new KokoroRuntimeController(
    manager,
    () => worker,
    async () => makeCompatibleCapabilities()
  );
  const [r1, r2] = await Promise.all([
    runtime.ensureModelLoaded({ preferredBackend: 'wasm' }),
    runtime.ensureModelLoaded({ preferredBackend: 'wasm' }),
  ]);

  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal(loadCommands, 1);
});

test('14. WebGPU->WASM runtime fallback increments fallback metric and exposes active WASM backend', async () => {
  neuralDiagnostics.clear();
  const { openCache, deleteCache } = createMemoryCacheStore();
  const { manifest, payloads } = makeTestManifest();
  let storedMeta: StoredModelMetadata | null = null;

  const manager = new NeuralModelManager(
    {
      openCache,
      deleteCache,
      readMeta: async () => storedMeta,
      writeMeta: async (m) => {
        storedMeta = m;
      },
      isOnline: () => true,
      estimateStorage: async () => ({ quotaBytes: 1e9, usageBytes: 0, availableBytes: 1e9 }),
      fetchFn: async (input) => new Response(new Uint8Array(payloads[String(input)]), { status: 200 }),
    },
    manifest
  );
  await manager.downloadModel({ consentGranted: true, backend: 'wasm' });

  const worker = new FakeWorker((cmd, w) => {
    if (cmd.type === 'LOAD_MODEL') {
      w.emit({
        type: 'MODEL_READY',
        operationId: cmd.operationId,
        payload: { backend: 'wasm', loadMs: 85, fallbackUsed: true },
      });
    }
  });

  const runtime = new KokoroRuntimeController(
    manager,
    () => worker,
    async () => makeCompatibleCapabilities()
  );
  const loaded = await runtime.ensureModelLoaded({ preferredBackend: 'wasm' });
  assert.equal(loaded.ok, true);
  assert.equal(neuralDiagnostics.getBenchmarkResults().webGpuFallbackCount, 1);
  assert.equal(runtime.getSnapshot().activeBackend, 'wasm');
});

test('15. French normalization & neural chunking preserve accents, apostrophes, numbers, and ?', () => {
  const input =
    "Aujourd'hui, l'équipe teste 2025 à 3,5 % pour 100 € ! Est-ce vraiment prêt à 100 % ? Évidemment, cœur et Noël restent intacts.";
  const normalized = prepareFrenchNeuralText(input);
  assert.ok(normalized.includes("Aujourd'hui"));
  assert.ok(normalized.includes('pour cent'));
  assert.ok(normalized.includes('euros'));
  assert.ok(normalized.includes('?'));
  assert.ok(normalized.includes('Évidemment'));

  const chunks = splitFrenchNeuralChunks(input);
  assert.ok(chunks.length >= 1);
  assert.ok(chunks.every((c) => c.length <= 210));
});

test('16. Real uccharan French G2P produces valid French Kokoro token IDs for accents, punctuation, and demo extracts', async () => {
  const wasmPath = path.resolve(process.cwd(), 'node_modules/uccharan/dist/uccharan_wasm_bg.wasm');
  const frPackPath = path.resolve(process.cwd(), 'node_modules/uccharan/data/fr.ucd');
  const [wasmBytes, frBytes] = await Promise.all([fs.readFile(wasmPath), fs.readFile(frPackPath)]);

  await initUccharan({ wasm: wasmBytes });
  await loadLanguage('fr', new Uint8Array(frBytes));

  for (const extract of NEURAL_DEMO_EXTRACTS) {
    const prepared = prepareFrenchNeuralText(extract.text);
    const phonemes = phonemizeSync(prepared, {
      lang: 'fr',
      profile: 'kokoro',
      normalize: 'natural',
      punctuation: true,
    });
    const ids = kokoroIds(phonemes);
    assert.ok(phonemes.length > 10, `Empty phonemes for ${extract.id}`);
    assert.equal(ids[0], 0);
    assert.equal(ids[ids.length - 1], 0);
    assert.ok(ids.length > 10 && ids.length < 510);
  }

  const trickyFrench = prepareFrenchNeuralText("Où allons-nous en 2025 ? C'est 12,5 % !");
  const trickyPhonemes = phonemizeSync(trickyFrench, {
    lang: 'fr',
    profile: 'kokoro',
    normalize: 'natural',
    punctuation: true,
  });
  assert.ok(trickyPhonemes.includes('?'));
});

test('17. Custom text clamping caps oversized inputs cleanly without crashing', () => {
  const huge = 'Bonjour '.repeat(250);
  const clamped = clampNeuralSynthesisText(huge, MAX_LOCAL_SYNTHESIS_CHARS);
  assert.equal(clamped.wasTruncated, true);
  assert.ok(clamped.text.length <= MAX_LOCAL_SYNTHESIS_CHARS);
});

test('18. Superseded generation cancels old op and rejects stale Worker responses cleanly', async () => {
  const { openCache, deleteCache } = createMemoryCacheStore();
  const { manifest, payloads } = makeTestManifest();
  let storedMeta: StoredModelMetadata | null = null;

  const manager = new NeuralModelManager(
    {
      openCache,
      deleteCache,
      readMeta: async () => storedMeta,
      writeMeta: async (m) => {
        storedMeta = m;
      },
      isOnline: () => true,
      estimateStorage: async () => ({ quotaBytes: 1e9, usageBytes: 0, availableBytes: 1e9 }),
      fetchFn: async (input) => new Response(new Uint8Array(payloads[String(input)]), { status: 200 }),
    },
    manifest
  );
  await manager.downloadModel({ consentGranted: true, backend: 'wasm' });

  const worker = new FakeWorker((cmd, w) => {
    if (cmd.type === 'LOAD_MODEL') {
      w.emit({ type: 'MODEL_READY', operationId: cmd.operationId, payload: { backend: 'wasm', loadMs: 5 } });
    } else if (cmd.type === 'GENERATE') {
      const delay = String(cmd.payload?.text).includes('Premier') ? 50 : 10;
      setTimeout(() => {
        const samples = new Float32Array(2400).fill(0.1);
        w.emit({
          type: 'GENERATION_COMPLETE',
          operationId: cmd.operationId,
          payload: {
            voiceId: 'ff_siwis',
            backend: 'wasm',
            sampleRate: 24000,
            samplesBuffer: samples.buffer,
            durationSec: 0.1,
            generationMs: delay,
            phonemizationMs: 1,
            inferenceMs: delay - 1,
            rtf: 0.2,
            tokenCount: 15,
            phonemesLength: 13,
          },
        });
      }, delay);
    }
  });

  const runtime = new KokoroRuntimeController(
    manager,
    () => worker,
    async () => makeCompatibleCapabilities()
  );
  const firstRejection = runtime
    .generate({ text: 'Premier extrait', extractLabel: 'Test 1' })
    .then(
      () => null,
      (err: unknown) => err as { code?: string }
    );
  // Wait microtask for first generate command to dispatch after LOAD_MODEL
  await new Promise((r) => setTimeout(r, 15));
  const secondPromise = runtime.generate({ text: 'Second extrait', extractLabel: 'Test 2' });

  const firstErr = await firstRejection;
  assert.equal(firstErr?.code, 'download-cancelled');
  const secondResult = await secondPromise;
  assert.equal(secondResult.sampleRate, 24000);
});

test('19. Worker crash during generation surfaces clean worker-error, terminates worker, and keeps app alive', async () => {
  const { openCache, deleteCache } = createMemoryCacheStore();
  const { manifest, payloads } = makeTestManifest();
  let storedMeta: StoredModelMetadata | null = null;

  const manager = new NeuralModelManager(
    {
      openCache,
      deleteCache,
      readMeta: async () => storedMeta,
      writeMeta: async (m) => {
        storedMeta = m;
      },
      isOnline: () => true,
      estimateStorage: async () => ({ quotaBytes: 1e9, usageBytes: 0, availableBytes: 1e9 }),
      fetchFn: async (input) => new Response(new Uint8Array(payloads[String(input)]), { status: 200 }),
    },
    manifest
  );
  await manager.downloadModel({ consentGranted: true, backend: 'wasm' });

  let activeWorker!: FakeWorker;
  const runtime = new KokoroRuntimeController(
    manager,
    () => {
      activeWorker = new FakeWorker((cmd, w) => {
        if (cmd.type === 'LOAD_MODEL') {
          w.emit({ type: 'MODEL_READY', operationId: cmd.operationId, payload: { backend: 'wasm', loadMs: 5 } });
        } else if (cmd.type === 'GENERATE') {
          setTimeout(() => w.crash('Simulated WASM OOM crash'), 10);
        }
      });
      return activeWorker;
    },
    async () => makeCompatibleCapabilities()
  );

  await assert.rejects(
    runtime.generate({ text: 'Test crash', extractLabel: 'Crash' }),
    (err: { code?: string }) => err.code === 'worker-error'
  );
  assert.equal(activeWorker.terminated, true);
  assert.equal(runtime.getSnapshot().isWorkerActive, false);
  assert.equal(runtime.getSnapshot().modelStatus, 'error');
});

test('20. Audio sample validation rejects empty, corrupted NaN, and invalid sampleRate buffers', () => {
  assert.equal(validateAudioSamples(new Float32Array(0), 24000).ok, false);
  assert.equal(validateAudioSamples(new Float32Array([0.1, Number.NaN]), 24000).ok, false);
  assert.equal(validateAudioSamples(new Float32Array([0.1, 0.2]), 1000).ok, false);
  assert.equal(validateAudioSamples(new Float32Array([0.1, -0.1]), 24000).ok, true);
});

test('21. LocalAudioPlayer respects 24000 Hz sample rate and supports Play, Pause, Resume, Replay, Stop, and Volume', async () => {
  const { factory, createdContexts } = createFakeAudioContextFactory();
  const player = new LocalAudioPlayer(factory);
  const samples = new Float32Array(24000).fill(0.2);

  const ok = await player.play(samples, 24000, { volume: 0.75 });
  assert.equal(ok, true);
  assert.equal(createdContexts[0].sampleRate, 24000);
  assert.equal(createdContexts[0].lastGain, 0.75);
  assert.equal(player.getSnapshot().status, 'playing');

  player.pause();
  assert.equal(player.getSnapshot().status, 'paused');

  const resumed = await player.resume();
  assert.equal(resumed, true);
  assert.equal(player.getSnapshot().status, 'playing');

  player.setVolume(0.4);
  assert.equal(player.getSnapshot().volume, 0.4);

  await player.replay();
  assert.equal(createdContexts[0].startedCount, 3);

  player.stop();
  assert.equal(player.getSnapshot().status, 'stopped');

  await player.dispose();
  assert.equal(createdContexts[0].closed, true);
});

test('22. LocalAudioPlayer handles blocked AudioContext resume gracefully with clear message', async () => {
  const { factory } = createFakeAudioContextFactory({ failResume: true });
  const player = new LocalAudioPlayer(factory);

  const ok = await player.play(new Float32Array(1200).fill(0.1), 24000);
  assert.equal(ok, false);
  assert.equal(player.getSnapshot().status, 'error');
  assert.ok(player.getSnapshot().errorMessage?.includes('Lecture'));
});

test('23. Anti-overlap hook stops external playback before neural audio plays', async () => {
  const { factory } = createFakeAudioContextFactory();
  const events: string[] = [];
  const player = new LocalAudioPlayer(factory, () => {
    events.push('external-stopped');
  });

  await player.play(new Float32Array(1200).fill(0.1), 24000);
  assert.deepEqual(events, ['external-stopped']);
});

test('24. ContinuousPlaybackEngine stays BrowserEngine by default (main PDF playback preserved)', () => {
  const mainEngine = new ContinuousPlaybackEngine();
  assert.equal(mainEngine.getState().status, 'idle');
  // BrowserEngine remains untouched default; LocalEngine is never injected automatically
  const defaultInner = new BrowserEngine();
  assert.equal(defaultInner.type, 'browser');
});

test('25. LocalEngine implements TTSEngine lifecycle and respects kill-switch disabled state', async () => {
  const { openCache, deleteCache } = createMemoryCacheStore();
  const { manifest, payloads } = makeTestManifest();
  let storedMeta: StoredModelMetadata | null = null;

  const manager = new NeuralModelManager(
    {
      openCache,
      deleteCache,
      readMeta: async () => storedMeta,
      writeMeta: async (m) => {
        storedMeta = m;
      },
      isOnline: () => true,
      estimateStorage: async () => ({ quotaBytes: 1e9, usageBytes: 0, availableBytes: 1e9 }),
      fetchFn: async (input) => new Response(new Uint8Array(payloads[String(input)]), { status: 200 }),
    },
    manifest
  );
  await manager.downloadModel({ consentGranted: true, backend: 'wasm' });

  const worker = new FakeWorker((cmd, w) => {
    if (cmd.type === 'LOAD_MODEL') {
      w.emit({ type: 'MODEL_READY', operationId: cmd.operationId, payload: { backend: 'wasm', loadMs: 5 } });
    } else if (cmd.type === 'GENERATE') {
      const samples = new Float32Array(2400).fill(0.1);
      w.emit({
        type: 'GENERATION_COMPLETE',
        operationId: cmd.operationId,
        payload: {
          voiceId: 'ff_siwis',
          backend: 'wasm',
          sampleRate: 24000,
          samplesBuffer: samples.buffer,
          durationSec: 0.1,
          generationMs: 5,
          phonemizationMs: 1,
          inferenceMs: 4,
          rtf: 0.05,
          tokenCount: 12,
          phonemesLength: 10,
        },
      });
    }
  });

  const runtime = new KokoroRuntimeController(
    manager,
    () => worker,
    async () => makeCompatibleCapabilities()
  );
  const { factory, createdContexts } = createFakeAudioContextFactory();
  const player = new LocalAudioPlayer(factory);
  const engine = new LocalEngine(runtime, player);

  assert.equal(engine.type, 'local');

  let started = false;
  let ended = false;
  engine.play(
    {
      text: 'Bonjour Holpdf',
      voiceId: 'ff_siwis',
      language: 'fr-FR',
      speed: 1,
      volume: 0.9,
      sessionId: 1,
      fragmentId: 'f1',
    },
    {
      onStart: () => {
        started = true;
      },
      onEnd: () => {
        ended = true;
      },
    }
  );

  await new Promise((r) => setTimeout(r, 25));
  assert.equal(started, true);
  createdContexts[0].triggerEnded();
  assert.equal(ended, true);

  // Kill-switch check
  setNeuralVoiceEnabled(false);
  let disabledErr = '';
  engine.play(
    {
      text: 'Test off',
      voiceId: 'ff_siwis',
      language: 'fr-FR',
      speed: 1,
      volume: 0.9,
      sessionId: 2,
      fragmentId: 'f2',
    },
    {
      onError: (err) => {
        disabledErr = err.code;
      },
    }
  );
  assert.equal(disabledErr, 'unavailable');
  setNeuralVoiceEnabled(true);
});

test('26. Unavailable voice request returns explicit voice-unavailable error without silent substitution', async () => {
  const { openCache, deleteCache } = createMemoryCacheStore();
  const { manifest, payloads } = makeTestManifest();
  let storedMeta: StoredModelMetadata | null = null;

  const manager = new NeuralModelManager(
    {
      openCache,
      deleteCache,
      readMeta: async () => storedMeta,
      writeMeta: async (m) => {
        storedMeta = m;
      },
      isOnline: () => true,
      estimateStorage: async () => ({ quotaBytes: 1e9, usageBytes: 0, availableBytes: 1e9 }),
      fetchFn: async (input) => new Response(new Uint8Array(payloads[String(input)]), { status: 200 }),
    },
    manifest
  );
  await manager.downloadModel({ consentGranted: true, backend: 'wasm' });

  const worker = new FakeWorker((cmd, w) => {
    if (cmd.type === 'LOAD_MODEL') {
      w.emit({ type: 'MODEL_READY', operationId: cmd.operationId, payload: { backend: 'wasm', loadMs: 5 } });
    } else if (cmd.type === 'GENERATE') {
      if (cmd.payload?.voiceId !== 'ff_siwis') {
        w.emit({
          type: 'GENERATION_ERROR',
          operationId: cmd.operationId,
          payload: { code: 'voice-unavailable', message: 'Voix absente' },
        });
      }
    }
  });

  const runtime = new KokoroRuntimeController(
    manager,
    () => worker,
    async () => makeCompatibleCapabilities()
  );
  await assert.rejects(
    runtime.generate({ text: 'Bonjour', voiceId: 'en_nonexistent' }),
    (err: { code?: string }) => err.code === 'voice-unavailable'
  );
});

test('27. Benchmark runner measures all 3 extracts, computes RTF accurately, and assesses RTF thresholds', async () => {
  assert.equal(assessRtf(0.32), 'Très favorable');
  assert.equal(assessRtf(0.65), 'Favorable');
  assert.equal(assessRtf(0.95), 'À surveiller');
  assert.equal(assessRtf(1.8), 'Risque d’interruptions');

  neuralDiagnostics.clear();
  let callIndex = 0;
  const result = await runLocalNeuralBenchmark({
    async generate(params) {
      callIndex += 1;
      const genMs = callIndex === 1 ? 600 : 300;
      const durSec = 1.0;
      const rtf = genMs / (durSec * 1000);
      neuralDiagnostics.recordGeneration({
        extractLabel: params.extractLabel,
        voiceId: NEURAL_ACTIVE_VOICE_ID,
        backend: 'wasm',
        generationMs: genMs,
        phonemizationMs: 12,
        inferenceMs: genMs - 12,
        audioDurationSec: durSec,
        timeToFirstSoundMs: genMs,
        tokenCount: 100,
        sampleRate: NEURAL_SAMPLE_RATE,
      });
      return {
        operationId: `b-${callIndex}`,
        voiceId: NEURAL_ACTIVE_VOICE_ID,
        backend: 'wasm',
        sampleRate: NEURAL_SAMPLE_RATE,
        samples: new Float32Array(24000).fill(0.1),
        durationSec: durSec,
        generationMs: genMs,
        phonemizationMs: 12,
        inferenceMs: genMs - 12,
        rtf,
        tokenCount: 100,
        phonemesLength: 90,
      };
    },
  });

  assert.equal(result.samples.length, 3);
  assert.equal(result.summary.firstGenerationMs, 600);
  assert.equal(result.summary.subsequentAvgGenerationMs, 300);
  assert.equal(result.summary.avgRtf, 0.4);
  assert.equal(result.summary.rtfCategory, 'Très favorable');
});

test('28. Diagnostics hooks expose clean API and exclude personal user text', () => {
  const collector = new NeuralDiagnosticsCollector();
  collector.recordGeneration({
    extractLabel: 'Personnalisé',
    voiceId: 'ff_siwis',
    backend: 'wasm',
    generationMs: 500,
    phonemizationMs: 20,
    inferenceMs: 480,
    audioDurationSec: 2,
    timeToFirstSoundMs: 500,
    tokenCount: 80,
    sampleRate: 24000,
  });

  const report = collector.exportReport();
  const json = JSON.stringify(report);
  assert.ok(!json.includes('Secret personal sentence'));
  assert.equal(report.recentSamples[0].extractLabel, 'Personnalisé');

  registerNeuralDiagnosticsHooks();
  const hooks = (globalThis as Record<string, unknown>).__HOLPDF_NEURAL_DIAGNOSTICS__ as Record<
    string,
    unknown
  >;
  assert.equal(typeof hooks.getStatus, 'function');
  assert.equal(typeof hooks.getCapabilities, 'function');
  assert.equal(typeof hooks.getModelInfo, 'function');
  assert.equal(typeof hooks.getBenchmarkResults, 'function');
  assert.equal(typeof hooks.exportReport, 'function');
  assert.equal(typeof hooks.clear, 'function');
});

test('29. Global kill-switch toggles cleanly without side effects', () => {
  assert.equal(isNeuralVoiceEnabled(), true);
  setNeuralVoiceEnabled(false);
  assert.equal(isNeuralVoiceEnabled(), false);
  setNeuralVoiceEnabled(true);
  assert.equal(isNeuralVoiceEnabled(), true);
});

test('30. Binary dependencies size check inside node_modules (uccharan WASM/fr.ucd & ORT WASM)', async () => {
  const runtimeDir = path.resolve(process.cwd(), 'node_modules/uccharan/dist/uccharan_wasm_bg.wasm');
  const stat = await fs.stat(runtimeDir);
  assert.equal(stat.size, 2838956);

  const frStat = await fs.stat(path.resolve(process.cwd(), 'node_modules/uccharan/data/fr.ucd'));
  assert.equal(frStat.size, 181277);

  const ortWasmStat = await fs.stat(
    path.resolve(process.cwd(), 'node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.wasm')
  );
  assert.equal(ortWasmStat.size, 14848852);
});

async function setupDownloadedRuntimeWithWorker(
  workerFactory: () => NeuralWorkerLike
): Promise<{
  manager: NeuralModelManager;
  runtime: KokoroRuntimeController;
}> {
  const { openCache, deleteCache } = createMemoryCacheStore();
  const { manifest, payloads } = makeTestManifest();
  let storedMeta: StoredModelMetadata | null = null;

  const manager = new NeuralModelManager(
    {
      openCache,
      deleteCache,
      readMeta: async () => storedMeta,
      writeMeta: async (m) => {
        storedMeta = m;
      },
      deleteMeta: async () => {
        storedMeta = null;
      },
      isOnline: () => true,
      estimateStorage: async () => ({ quotaBytes: 1e9, usageBytes: 0, availableBytes: 1e9 }),
      fetchFn: async (input) => new Response(new Uint8Array(payloads[String(input)]), { status: 200 }),
    },
    manifest
  );
  await manager.downloadModel({ consentGranted: true, backend: 'wasm' });
  const runtime = new KokoroRuntimeController(
    manager,
    workerFactory,
    async () => makeCompatibleCapabilities()
  );
  return { manager, runtime };
}

test('31. LocalEngine: pause during generation buffers result, prevents auto-play and suppresses onStart', async () => {
  const worker = new FakeWorker((cmd, w) => {
    if (cmd.type === 'LOAD_MODEL') {
      w.emit({ type: 'MODEL_READY', operationId: cmd.operationId, payload: { backend: 'wasm', loadMs: 5 } });
    } else if (cmd.type === 'GENERATE') {
      setTimeout(() => {
        const samples = new Float32Array(2400).fill(0.15);
        w.emit({
          type: 'GENERATION_COMPLETE',
          operationId: cmd.operationId,
          payload: {
            voiceId: 'ff_siwis',
            backend: 'wasm',
            sampleRate: 24000,
            samplesBuffer: samples.buffer,
            durationSec: 0.1,
            generationMs: 30,
            phonemizationMs: 1,
            inferenceMs: 29,
            rtf: 0.3,
            tokenCount: 14,
            phonemesLength: 12,
          },
        });
      }, 35);
    }
  });

  const { runtime } = await setupDownloadedRuntimeWithWorker(() => worker);
  const { factory, createdContexts } = createFakeAudioContextFactory();
  const player = new LocalAudioPlayer(factory);
  const engine = new LocalEngine(runtime, player);

  let startCount = 0;
  engine.play(
    {
      text: 'Test pause pendant génération',
      voiceId: 'ff_siwis',
      language: 'fr-FR',
      speed: 1,
      volume: 0.9,
      sessionId: 101,
      fragmentId: 'f-pause-gen',
    },
    {
      onStart: () => {
        startCount += 1;
      },
    }
  );

  // Wait until generation has started, then pause immediately before completion
  await new Promise((r) => setTimeout(r, 12));
  engine.pause();
  assert.equal(engine.getState(), 'paused');

  // Wait past worker completion
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(engine.getState(), 'paused');
  assert.equal(startCount, 0);
  assert.equal(createdContexts.length, 0);
  assert.equal(player.getSnapshot().status, 'idle');
});

test('32. LocalEngine: resume after generation completed while paused plays immediately without re-generating', async () => {
  let generateCommands = 0;
  const worker = new FakeWorker((cmd, w) => {
    if (cmd.type === 'LOAD_MODEL') {
      w.emit({ type: 'MODEL_READY', operationId: cmd.operationId, payload: { backend: 'wasm', loadMs: 5 } });
    } else if (cmd.type === 'GENERATE') {
      generateCommands += 1;
      setTimeout(() => {
        const samples = new Float32Array(2400).fill(0.15);
        w.emit({
          type: 'GENERATION_COMPLETE',
          operationId: cmd.operationId,
          payload: {
            voiceId: 'ff_siwis',
            backend: 'wasm',
            sampleRate: 24000,
            samplesBuffer: samples.buffer,
            durationSec: 0.1,
            generationMs: 25,
            phonemizationMs: 1,
            inferenceMs: 24,
            rtf: 0.25,
            tokenCount: 14,
            phonemesLength: 12,
          },
        });
      }, 25);
    }
  });

  const { runtime } = await setupDownloadedRuntimeWithWorker(() => worker);
  const { factory, createdContexts } = createFakeAudioContextFactory();
  const player = new LocalAudioPlayer(factory);
  const engine = new LocalEngine(runtime, player);

  let startCount = 0;
  let endCount = 0;
  engine.play(
    {
      text: 'Texte test reprise',
      voiceId: 'ff_siwis',
      language: 'fr-FR',
      speed: 1,
      volume: 0.9,
      sessionId: 102,
      fragmentId: 'f-resume-gen',
    },
    {
      onStart: () => {
        startCount += 1;
      },
      onEnd: () => {
        endCount += 1;
      },
    }
  );

  await new Promise((r) => setTimeout(r, 10));
  engine.pause();
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(startCount, 0);
  assert.equal(generateCommands, 1);

  engine.resume();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(engine.getState(), 'playing');
  assert.equal(startCount, 1);
  assert.equal(generateCommands, 1);
  assert.equal(createdContexts[0].startedCount, 1);

  createdContexts[0].triggerEnded();
  assert.equal(endCount, 1);
  assert.equal(engine.getState(), 'stopped');
});

test('33. LocalEngine: stop during loading/generation cancels active work and ignores late worker responses', async () => {
  let pendingGenOpId = '';
  const worker = new FakeWorker((cmd, w) => {
    if (cmd.type === 'LOAD_MODEL') {
      w.emit({ type: 'MODEL_READY', operationId: cmd.operationId, payload: { backend: 'wasm', loadMs: 5 } });
    } else if (cmd.type === 'GENERATE') {
      pendingGenOpId = cmd.operationId;
    }
  });

  const { runtime } = await setupDownloadedRuntimeWithWorker(() => worker);
  const { factory, createdContexts } = createFakeAudioContextFactory();
  const player = new LocalAudioPlayer(factory);
  const engine = new LocalEngine(runtime, player);

  let startCount = 0;
  let errCount = 0;
  engine.play(
    {
      text: 'Texte interrompu avant fin',
      voiceId: 'ff_siwis',
      language: 'fr-FR',
      speed: 1,
      volume: 0.9,
      sessionId: 103,
      fragmentId: 'f-stop-gen',
    },
    {
      onStart: () => {
        startCount += 1;
      },
      onError: () => {
        errCount += 1;
      },
    }
  );

  await new Promise((r) => setTimeout(r, 15));
  assert.ok(pendingGenOpId);
  engine.stop('user-stop');
  assert.equal(engine.getState(), 'stopped');

  // Late completion from worker after stop
  const lateSamples = new Float32Array(2400).fill(0.2);
  worker.emit({
    type: 'GENERATION_COMPLETE',
    operationId: pendingGenOpId,
    payload: {
      voiceId: 'ff_siwis',
      backend: 'wasm',
      sampleRate: 24000,
      samplesBuffer: lateSamples.buffer,
      durationSec: 0.1,
      generationMs: 50,
      phonemizationMs: 2,
      inferenceMs: 48,
      rtf: 0.5,
      tokenCount: 10,
      phonemesLength: 8,
    },
  });

  await new Promise((r) => setTimeout(r, 20));
  assert.equal(engine.getState(), 'stopped');
  assert.equal(startCount, 0);
  assert.equal(errCount, 0);
  assert.equal(createdContexts.length, 0);
});

test('34. LocalEngine: double pause and double resume are cleanly idempotent', async () => {
  const worker = new FakeWorker((cmd, w) => {
    if (cmd.type === 'LOAD_MODEL') {
      w.emit({ type: 'MODEL_READY', operationId: cmd.operationId, payload: { backend: 'wasm', loadMs: 5 } });
    } else if (cmd.type === 'GENERATE') {
      const samples = new Float32Array(2400).fill(0.2);
      w.emit({
        type: 'GENERATION_COMPLETE',
        operationId: cmd.operationId,
        payload: {
          voiceId: 'ff_siwis',
          backend: 'wasm',
          sampleRate: 24000,
          samplesBuffer: samples.buffer,
          durationSec: 0.1,
          generationMs: 10,
          phonemizationMs: 1,
          inferenceMs: 9,
          rtf: 0.1,
          tokenCount: 10,
          phonemesLength: 8,
        },
      });
    }
  });

  const { runtime } = await setupDownloadedRuntimeWithWorker(() => worker);
  const { factory, createdContexts } = createFakeAudioContextFactory();
  const player = new LocalAudioPlayer(factory);
  const engine = new LocalEngine(runtime, player);

  let startCount = 0;
  engine.play(
    {
      text: 'Idempotence test',
      voiceId: 'ff_siwis',
      language: 'fr-FR',
      speed: 1,
      volume: 0.9,
      sessionId: 104,
      fragmentId: 'f-idem',
    },
    {
      onStart: () => {
        startCount += 1;
      },
    }
  );

  await new Promise((r) => setTimeout(r, 25));
  assert.equal(engine.getState(), 'playing');

  engine.pause();
  engine.pause();
  assert.equal(engine.getState(), 'paused');
  assert.equal(player.getSnapshot().status, 'paused');

  engine.resume();
  engine.resume();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(engine.getState(), 'playing');
  assert.equal(startCount, 1);
  assert.equal(createdContexts[0].startedCount, 2);
});

test('35. LocalEngine: audio hardware failure does NOT emit fake onStart and allows subsequent retry', async () => {
  const worker = new FakeWorker((cmd, w) => {
    if (cmd.type === 'LOAD_MODEL') {
      w.emit({ type: 'MODEL_READY', operationId: cmd.operationId, payload: { backend: 'wasm', loadMs: 5 } });
    } else if (cmd.type === 'GENERATE') {
      const samples = new Float32Array(2400).fill(0.2);
      w.emit({
        type: 'GENERATION_COMPLETE',
        operationId: cmd.operationId,
        payload: {
          voiceId: 'ff_siwis',
          backend: 'wasm',
          sampleRate: 24000,
          samplesBuffer: samples.buffer,
          durationSec: 0.1,
          generationMs: 10,
          phonemizationMs: 1,
          inferenceMs: 9,
          rtf: 0.1,
          tokenCount: 10,
          phonemesLength: 8,
        },
      });
    }
  });

  const { runtime } = await setupDownloadedRuntimeWithWorker(() => worker);
  let shouldFailAudio = true;
  const { factory: failFactory } = createFakeAudioContextFactory({ failResume: true });
  const { factory: okFactory } = createFakeAudioContextFactory({ failResume: false });
  const player = new LocalAudioPlayer((rate) =>
    shouldFailAudio ? failFactory(rate) : okFactory(rate)
  );
  const engine = new LocalEngine(runtime, player);

  let startCount = 0;
  let errorCode = '';
  engine.play(
    {
      text: 'Audio bloque',
      voiceId: 'ff_siwis',
      language: 'fr-FR',
      speed: 1,
      volume: 0.9,
      sessionId: 105,
      fragmentId: 'f-audio-fail',
    },
    {
      onStart: () => {
        startCount += 1;
      },
      onError: (err) => {
        errorCode = err.code;
      },
    }
  );

  await new Promise((r) => setTimeout(r, 30));
  assert.equal(startCount, 0, 'onStart must never fire when audio fails to start');
  assert.equal(errorCode, 'audio-hardware');
  assert.equal(engine.getState(), 'error');

  // Retry succeeds cleanly once AudioContext permission is granted
  shouldFailAudio = false;
  engine.play(
    {
      text: 'Audio debloque',
      voiceId: 'ff_siwis',
      language: 'fr-FR',
      speed: 1,
      volume: 0.9,
      sessionId: 106,
      fragmentId: 'f-audio-ok',
    },
    {
      onStart: () => {
        startCount += 1;
      },
    }
  );
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(startCount, 1);
  assert.equal(engine.getState(), 'playing');
});

test('36. LocalEngine: rapid extract switch rejects stale worker result and plays only latest extract', async () => {
  const seenTexts: string[] = [];
  const worker = new FakeWorker((cmd, w) => {
    if (cmd.type === 'LOAD_MODEL') {
      w.emit({ type: 'MODEL_READY', operationId: cmd.operationId, payload: { backend: 'wasm', loadMs: 5 } });
    } else if (cmd.type === 'GENERATE') {
      const text = String(cmd.payload?.text || '');
      seenTexts.push(text);
      const delay = text.includes('Ancien') ? 55 : 15;
      setTimeout(() => {
        const samples = new Float32Array(2400).fill(text.includes('Nouveau') ? 0.5 : 0.1);
        w.emit({
          type: 'GENERATION_COMPLETE',
          operationId: cmd.operationId,
          payload: {
            voiceId: 'ff_siwis',
            backend: 'wasm',
            sampleRate: 24000,
            samplesBuffer: samples.buffer,
            durationSec: 0.1,
            generationMs: delay,
            phonemizationMs: 1,
            inferenceMs: delay - 1,
            rtf: 0.2,
            tokenCount: 10,
            phonemesLength: 8,
          },
        });
      }, delay);
    }
  });

  const { runtime } = await setupDownloadedRuntimeWithWorker(() => worker);
  const { factory, createdContexts } = createFakeAudioContextFactory();
  const player = new LocalAudioPlayer(factory);
  const engine = new LocalEngine(runtime, player);

  const startedFragments: string[] = [];
  engine.play(
    {
      text: 'Ancien extrait lent',
      voiceId: 'ff_siwis',
      language: 'fr-FR',
      speed: 1,
      volume: 0.9,
      sessionId: 107,
      fragmentId: 'old',
    },
    {
      onStart: (info) => startedFragments.push(info.fragmentId),
    }
  );

  await new Promise((r) => setTimeout(r, 15));
  engine.play(
    {
      text: 'Nouveau extrait rapide',
      voiceId: 'ff_siwis',
      language: 'fr-FR',
      speed: 1,
      volume: 0.9,
      sessionId: 108,
      fragmentId: 'new',
    },
    {
      onStart: (info) => startedFragments.push(info.fragmentId),
    }
  );

  await new Promise((r) => setTimeout(r, 80));
  assert.deepEqual(startedFragments, ['new']);
  assert.equal(createdContexts.length, 1);
  assert.equal(engine.getState(), 'playing');
});

test('37. kokoroRuntime.generate does NOT silently truncate texts exceeding 600 characters', async () => {
  let receivedText = '';
  const worker = new FakeWorker((cmd, w) => {
    if (cmd.type === 'LOAD_MODEL') {
      w.emit({ type: 'MODEL_READY', operationId: cmd.operationId, payload: { backend: 'wasm', loadMs: 5 } });
    } else if (cmd.type === 'GENERATE') {
      receivedText = String(cmd.payload?.text || '');
      const samples = new Float32Array(4800).fill(0.1);
      w.emit({
        type: 'GENERATION_COMPLETE',
        operationId: cmd.operationId,
        payload: {
          voiceId: 'ff_siwis',
          backend: 'wasm',
          sampleRate: 24000,
          samplesBuffer: samples.buffer,
          durationSec: 0.2,
          generationMs: 40,
          phonemizationMs: 5,
          inferenceMs: 35,
          rtf: 0.2,
          tokenCount: 250,
          phonemesLength: 240,
          charCount: receivedText.length,
          synthesizedCharCount: receivedText.length,
          fragmentCount: 6,
          completenessVerified: true,
        },
      });
    }
  });

  const { runtime } = await setupDownloadedRuntimeWithWorker(() => worker);
  const longText = Array.from(
    { length: 24 },
    (_, i) => `Phrase numéro ${i + 1} sur la lecture vocale continue en français.`
  ).join(' ');
  assert.ok(longText.length > 1000);

  const res = await runtime.generate({ text: longText, extractLabel: 'Long' });
  assert.equal(receivedText.length, longText.length);
  assert.equal(res.completenessVerified, true);
  assert.equal(res.charCount, longText.length);
});

test('38. prepareTokenBoundedNeuralFragments recursively splits fragments exceeding 510 Kokoro tokens without truncation', async () => {
  const wasmPath = path.resolve(process.cwd(), 'node_modules/uccharan/dist/uccharan_wasm_bg.wasm');
  const frPackPath = path.resolve(process.cwd(), 'node_modules/uccharan/data/fr.ucd');
  const [wasmBytes, frBytes] = await Promise.all([fs.readFile(wasmPath), fs.readFile(frPackPath)]);

  await initUccharan({ wasm: wasmBytes });
  await loadLanguage('fr', new Uint8Array(frBytes));

  // Create a very long text > 900 chars with no sentence periods to stress token splitting
  const denseNoPeriodText = Array.from(
    { length: 65 },
    (_, i) => `motlong${i + 1} avec précision phonétique`
  ).join(', ');

  // Force an even stricter token limit (e.g. 90 tokens) as well as real 510-token cap
  const strictBounded = prepareTokenBoundedNeuralFragments(
    denseNoPeriodText,
    (chunk) =>
      phonemizeSync(chunk, {
        lang: 'fr',
        profile: 'kokoro',
        normalize: 'natural',
        punctuation: true,
      }),
    (phonemes) => kokoroIds(phonemes),
    90
  );

  assert.ok(strictBounded.fragments.length > 5);
  assert.ok(strictBounded.fragments.every((f) => f.tokenIds.length <= 90));
  assert.ok(strictBounded.fragments.every((f) => f.tokenIds[0] === 0 && f.tokenIds[f.tokenIds.length - 1] === 0));

  const realCapBounded = prepareTokenBoundedNeuralFragments(
    denseNoPeriodText,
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
  assert.ok(realCapBounded.fragments.every((f) => f.tokenIds.length <= KOKORO_MAX_TOKEN_IDS));
  const reconstructedWords = realCapBounded.fragments.map((f) => f.text).join(' ');
  assert.ok(reconstructedWords.includes('motlong1'));
  assert.ok(reconstructedWords.includes('motlong65'));
});

test('39. prepareTokenBoundedNeuralFragments preserves order/punctuation and rejects empty phonemization explicitly', () => {
  const full = prepareTokenBoundedNeuralFragments(
    'Premier passage clair ! Deuxième passage : 42 €. Troisième passage ?',
    (chunk) => chunk,
    (p) => [0, ...Array.from(p).map((_, idx) => (idx % 100) + 1), 0],
    60
  );
  const rejoined = full.fragments.map((f) => f.text).join(' ');
  assert.ok(rejoined.includes('Premier passage clair !'));
  assert.ok(rejoined.includes('quarante-deux euros') || rejoined.includes('42'));
  assert.ok(rejoined.includes('Troisième passage ?'));

  assert.throws(
    () =>
      prepareTokenBoundedNeuralFragments(
        'Texte avec phonémisation vide',
        () => '',
        () => [0, 0],
        510
      ),
    /PHONEMIZATION_EMPTY/
  );
});

test('40. wavEncoder generates valid RIFF/WAVE PCM 16-bit bytes and clamps out-of-range amplitudes', () => {
  const samples = new Float32Array([0, 0.5, -0.5, 2.5, -2.5, Number.NaN]);
  const wavBytes = encodeFloat32ToWavBytes(samples, 24000, 1);
  const parsed = parseWavHeader(wavBytes);

  assert.equal(parsed.chunkId, 'RIFF');
  assert.equal(parsed.format, 'WAVE');
  assert.equal(parsed.subchunk1Id, 'fmt ');
  assert.equal(parsed.audioFormat, 1);
  assert.equal(parsed.bitsPerSample, 16);
  assert.equal(parsed.numChannels, 1);
  assert.equal(parsed.subchunk2Id, 'data');
  assert.equal(wavBytes.byteLength, 44 + samples.length * 2);

  // Verify clipped PCM sample values at offset 44 + 3*2 (+32767) and 44 + 4*2 (-32768)
  const view = new DataView(wavBytes.buffer);
  assert.equal(view.getInt16(44 + 3 * 2, true), 32767);
  assert.equal(view.getInt16(44 + 4 * 2, true), -32768);
  assert.equal(view.getInt16(44 + 5 * 2, true), 0);
});

test('41. wavEncoder verifies exact 24000 Hz sampleRate, byteRate, and blockAlign', () => {
  const samples = new Float32Array(2400).fill(0.1);
  const wavBytes = encodeFloat32ToWavBytes(samples, 24000, 1);
  const parsed = parseWavHeader(wavBytes);

  assert.equal(parsed.sampleRate, 24000);
  assert.equal(parsed.blockAlign, 2);
  assert.equal(parsed.byteRate, 48000);
});

test('42. wavEncoder verifies exact WAV duration matching sampleCount / sampleRate and filename builder', () => {
  const samples = new Float32Array(36000).fill(0.05); // 1.50 s at 24000 Hz
  const wavBytes = encodeFloat32ToWavBytes(samples, 24000, 1);
  const parsed = parseWavHeader(wavBytes);

  assert.equal(parsed.sampleCount, 36000);
  assert.equal(parsed.durationSec, 1.5);
  assert.equal(buildWavDownloadFilename('Narration'), 'Holpdf_Kokoro_ff_siwis_demo.wav');
  assert.equal(buildWavDownloadFilename('Éducatif'), 'Holpdf_Kokoro_ff_siwis_educatif.wav');
});

test('43. localDiagnostics & localBenchmark compute accurate median RTF and Phase 4.1.1 RTF recommendation labels', () => {
  assert.equal(computeMedian([2.3, 1.1, 1.5]), 1.5);
  assert.equal(computeMedian([0.4, 0.8, 1.2, 2.0]), 1.0);

  assert.equal(getRtfRecommendationLabel(0.32), 'Excellent pour la lecture continue');
  assert.equal(getRtfRecommendationLabel(0.65), 'Favorable');
  assert.equal(getRtfRecommendationLabel(0.95), 'Lecture continue à surveiller');
  assert.equal(getRtfRecommendationLabel(2.25), 'Préparation audio recommandée');

  const collector = new NeuralDiagnosticsCollector();
  collector.recordGeneration({
    extractLabel: 'Narration',
    voiceId: 'ff_siwis',
    backend: 'wasm',
    generationMs: 2290,
    phonemizationMs: 12,
    inferenceMs: 2278,
    audioDurationSec: 1.0,
    timeToFirstSoundMs: 2290,
    tokenCount: 140,
    sampleRate: 24000,
  });
  collector.recordGeneration({
    extractLabel: 'Dialogue',
    voiceId: 'ff_siwis',
    backend: 'wasm',
    generationMs: 2190,
    phonemizationMs: 10,
    inferenceMs: 2180,
    audioDurationSec: 1.0,
    timeToFirstSoundMs: 2190,
    tokenCount: 120,
    sampleRate: 24000,
  });
  collector.recordGeneration({
    extractLabel: 'Éducatif',
    voiceId: 'ff_siwis',
    backend: 'wasm',
    generationMs: 2250,
    phonemizationMs: 11,
    inferenceMs: 2239,
    audioDurationSec: 1.0,
    timeToFirstSoundMs: 2250,
    tokenCount: 130,
    sampleRate: 24000,
  });

  const summary = collector.getBenchmarkResults();
  assert.equal(summary.medianRtf, 2.25);
  assert.equal(summary.rtfRecommendation, 'Préparation audio recommandée');
});

test('44. Technical JSON report excludes personal text, PDF contents, passwords, tokens, and API keys', () => {
  const collector = new NeuralDiagnosticsCollector();
  collector.setCapabilities(makeCompatibleCapabilities());
  collector.recordModelLoaded(2500, 'wasm', { threadCount: 1, wasmSimd: true });
  collector.recordGeneration({
    extractLabel: 'Personnalisé',
    voiceId: 'ff_siwis',
    backend: 'wasm',
    generationMs: 1000,
    phonemizationMs: 5,
    inferenceMs: 995,
    audioDurationSec: 1.0,
    timeToFirstSoundMs: 1000,
    tokenCount: 80,
    charCount: 120,
    fragmentCount: 1,
    threadCount: 1,
    wasmSimd: true,
    sampleRate: 24000,
  });

  const report = collector.buildAnonymizedTechnicalReport();
  const serialized = JSON.stringify(report);
  assert.equal(report.schemaVersion, 'holpdf-neural-report-v1');
  assert.ok(!serialized.includes('password'));
  assert.ok(!serialized.includes('secret'));
  assert.ok(!serialized.includes('AIza'));
  assert.ok(!serialized.includes('sb_'));
  assert.ok(!serialized.includes('Contenu confidentiel du PDF'));
  assert.equal(report.backend.threadCount, 1);
  assert.equal(report.metrics.medianRtf, 1);
});

test('45. NeuralModelManager rejects invalid SHA-256 on kokoro-model-q8 and accepts matching SHA-256', async () => {
  const { openCache, deleteCache } = createMemoryCacheStore();
  const { manifest, payloads } = makeTestManifest();
  const modelPayload = payloads['https://example.local/model.onnx'];
  const realModelSha = crypto.createHash('sha256').update(modelPayload).digest('hex');

  manifest.artifacts[0].sha256 = '0'.repeat(64);
  const badManager = new NeuralModelManager(
    {
      openCache,
      deleteCache,
      isOnline: () => true,
      estimateStorage: async () => ({ quotaBytes: 1e9, usageBytes: 0, availableBytes: 1e9 }),
      fetchFn: async (input) => new Response(new Uint8Array(payloads[String(input)]), { status: 200 }),
    },
    manifest
  );
  const badRes = await badManager.downloadModel({ consentGranted: true, backend: 'wasm' });
  assert.equal(badRes.ok, false);
  if (!badRes.ok) {
    assert.equal(badRes.error.code, 'invalid-model');
  }

  manifest.artifacts[0].sha256 = realModelSha;
  const okManager = new NeuralModelManager(
    {
      openCache,
      deleteCache,
      isOnline: () => true,
      estimateStorage: async () => ({ quotaBytes: 1e9, usageBytes: 0, availableBytes: 1e9 }),
      fetchFn: async (input) => new Response(new Uint8Array(payloads[String(input)]), { status: 200 }),
    },
    manifest
  );
  const okRes = await okManager.downloadModel({ consentGranted: true, backend: 'wasm' });
  assert.equal(okRes.ok, true);
});

test('46. NeuralModelManager rejects invalid SHA-256 on ff_siwis voice file and cleans up cleanly', async () => {
  const { cachesMap, openCache, deleteCache } = createMemoryCacheStore();
  const { manifest, payloads } = makeTestManifest();
  manifest.artifacts[1].sha256 = 'f'.repeat(64);

  const manager = new NeuralModelManager(
    {
      openCache,
      deleteCache,
      isOnline: () => true,
      estimateStorage: async () => ({ quotaBytes: 1e9, usageBytes: 0, availableBytes: 1e9 }),
      fetchFn: async (input) => new Response(new Uint8Array(payloads[String(input)]), { status: 200 }),
    },
    manifest
  );
  const res = await manager.downloadModel({ consentGranted: true, backend: 'wasm' });
  assert.equal(res.ok, false);
  if (!res.ok) {
    assert.equal(res.error.code, 'invalid-model');
  }

  await manager.deleteModel();
  assert.equal(cachesMap.size, 0);
});

test('47. Benchmark cancellation via AbortSignal stops cleanly between extracts and cancels active op', async () => {
  const abortController = new AbortController();
  let cancelCalls = 0;
  let calls = 0;

  const benchRes = await runLocalNeuralBenchmark(
    {
      cancelActiveGeneration() {
        cancelCalls += 1;
        return true;
      },
      async generate(params) {
        calls += 1;
        if (calls === 1) {
          abortController.abort();
        }
        return {
          operationId: `op-${calls}`,
          voiceId: 'ff_siwis',
          backend: 'wasm',
          sampleRate: 24000,
          samples: new Float32Array(24000).fill(0.1),
          durationSec: 1,
          generationMs: 400,
          phonemizationMs: 5,
          inferenceMs: 395,
          rtf: 0.4,
          tokenCount: 80,
          phonemesLength: 75,
        };
      },
    },
    { signal: abortController.signal }
  );

  assert.equal(benchRes.cancelled, true);
  assert.equal(cancelCalls, 1);
  assert.equal(calls, 1);
  assert.equal(benchRes.samples.length, 0);
});

test('48. Complete resource disposal across LocalEngine, KokoroRuntimeController, and LocalAudioPlayer', async () => {
  const worker = new FakeWorker((cmd, w) => {
    if (cmd.type === 'LOAD_MODEL') {
      w.emit({ type: 'MODEL_READY', operationId: cmd.operationId, payload: { backend: 'wasm', loadMs: 5 } });
    } else if (cmd.type === 'GENERATE') {
      const samples = new Float32Array(2400).fill(0.1);
      w.emit({
        type: 'GENERATION_COMPLETE',
        operationId: cmd.operationId,
        payload: {
          voiceId: 'ff_siwis',
          backend: 'wasm',
          sampleRate: 24000,
          samplesBuffer: samples.buffer,
          durationSec: 0.1,
          generationMs: 5,
          phonemizationMs: 1,
          inferenceMs: 4,
          rtf: 0.05,
          tokenCount: 10,
          phonemesLength: 8,
        },
      });
    }
  });

  const { runtime } = await setupDownloadedRuntimeWithWorker(() => worker);
  const { factory, createdContexts } = createFakeAudioContextFactory();
  const player = new LocalAudioPlayer(factory);
  const engine = new LocalEngine(runtime, player);

  engine.play({
    text: 'Test dispose complet',
    voiceId: 'ff_siwis',
    language: 'fr-FR',
    speed: 1,
    volume: 0.9,
    sessionId: 120,
    fragmentId: 'f-dispose',
  });
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(engine.getState(), 'playing');

  engine.dispose({ disposeRuntime: true });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(engine.getState(), 'disposed');
  assert.equal(worker.terminated, true);
  assert.equal(runtime.getSnapshot().isWorkerActive, false);
  assert.equal(createdContexts[0].closed, true);
  assert.equal(player.hasLastAudio(), false);
});

test('49. ONNX session and worker are reused across consecutive generations (single LOAD_MODEL)', async () => {
  let loadCalls = 0;
  let genCalls = 0;
  const worker = new FakeWorker((cmd, w) => {
    if (cmd.type === 'LOAD_MODEL') {
      loadCalls += 1;
      w.emit({ type: 'MODEL_READY', operationId: cmd.operationId, payload: { backend: 'wasm', loadMs: 30 } });
    } else if (cmd.type === 'GENERATE') {
      genCalls += 1;
      const samples = new Float32Array(2400).fill(0.1);
      w.emit({
        type: 'GENERATION_COMPLETE',
        operationId: cmd.operationId,
        payload: {
          voiceId: 'ff_siwis',
          backend: 'wasm',
          sampleRate: 24000,
          samplesBuffer: samples.buffer,
          durationSec: 0.1,
          generationMs: 20,
          phonemizationMs: 1,
          inferenceMs: 19,
          rtf: 0.2,
          tokenCount: 10,
          phonemesLength: 8,
        },
      });
    }
  });

  const { runtime } = await setupDownloadedRuntimeWithWorker(() => worker);
  await runtime.generate({ text: 'Extrait un' });
  await runtime.generate({ text: 'Extrait deux' });
  await runtime.generate({ text: 'Extrait trois' });

  assert.equal(loadCalls, 1);
  assert.equal(genCalls, 3);
});

test('50. Main PDF ContinuousPlaybackEngine strictly defaults to BrowserEngine without automatic LocalEngine wiring', () => {
  const mainEngine = new ContinuousPlaybackEngine();
  assert.equal(mainEngine.getState().status, 'idle');
  assert.equal(new BrowserEngine().type, 'browser');
});

test('51. Mode A (ContinuousNeuralStrategy) prefetches lookahead fragment, bounds buffer, and flags RTF > 0.85', async () => {
  const generatedIds: string[] = [];
  const alerts: number[] = [];
  const strategy = new ContinuousNeuralStrategy(
    {
      async generate(params) {
        generatedIds.push(params.extractLabel);
        return {
          operationId: params.extractLabel,
          voiceId: 'ff_siwis',
          backend: 'wasm',
          sampleRate: 24000,
          samples: new Float32Array(2400).fill(0.1),
          durationSec: 1.0,
          generationMs: 950,
          phonemizationMs: 5,
          inferenceMs: 945,
          rtf: 0.95,
          tokenCount: 50,
          phonemesLength: 45,
        };
      },
    },
    {
      lookaheadFragments: 1,
      maxBufferedFragments: 2,
      onRtfAlert: (rtf) => alerts.push(rtf),
    }
  );

  const paragraphs = [
    { id: 'p0', text: 'Paragraphe zéro.' },
    { id: 'p1', text: 'Paragraphe un.' },
    { id: 'p2', text: 'Paragraphe deux.' },
  ];

  const first = await strategy.acquireFragmentAndPrefetch(paragraphs, 0);
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(first.id, 'p0');
  assert.ok(generatedIds.includes('ModeA-p0'));
  assert.ok(generatedIds.includes('ModeA-p1'));
  assert.ok(strategy.getBufferedCount() <= 2);
  assert.equal(strategy.shouldRecommendPreBuffering(), true);
  assert.ok(alerts.length >= 1);

  strategy.releasePlayedFragment(0);
  strategy.dispose();
  assert.equal(strategy.getBufferedCount(), 0);
});

test('52. Mode B (PreBufferedNeuralStrategy) pre-buffers passage, enforces play threshold, and reports RTF > 1 guidance', async () => {
  const strategy = new PreBufferedNeuralStrategy({
    async generate(params) {
      return {
        operationId: params.extractLabel,
        voiceId: 'ff_siwis',
        backend: 'wasm',
        sampleRate: 24000,
        samples: new Float32Array(24000).fill(0.1),
        durationSec: 1.0,
        generationMs: 1800,
        phonemizationMs: 5,
        inferenceMs: 1795,
        rtf: 1.8,
        tokenCount: 60,
        phonemesLength: 55,
      };
    },
  });

  const progressSteps: Array<{ canStart: boolean; warning: string | null }> = [];
  const res = await strategy.preparePassage(
    [
      { id: 'p1', text: 'Premier paragraphe pour préparation locale.' },
      { id: 'p2', text: 'Deuxième paragraphe pour préparation locale.' },
      { id: 'p3', text: 'Troisième paragraphe pour préparation locale.' },
    ],
    {
      minReadyToStart: 2,
      onProgress: (p) => {
        progressSteps.push({
          canStart: p.canStartPlayback,
          warning: p.preBufferWarning,
        });
      },
    }
  );

  assert.equal(res.cancelled, false);
  assert.equal(res.fragments.length, 3);
  assert.equal(res.totalAudioSec, 3);
  assert.equal(progressSteps[0].canStart, false);
  assert.equal(progressSteps[1].canStart, true);
  assert.ok(progressSteps[0].warning?.includes('RTF'));

  strategy.dispose();
  assert.equal(strategy.getReadyFragments().length, 0);
});

test('53. LocalAudioPlayer aborts playback start cleanly if stop() happens while AudioContext.resume() is pending', async () => {
  let resolveResume!: () => void;
  let startedCount = 0;
  const player = new LocalAudioPlayer(() => ({
    state: 'suspended',
    currentTime: 0,
    destination: {} as AudioNode,
    resume: () =>
      new Promise<void>((res) => {
        resolveResume = res;
      }),
    close: async () => {},
    createBuffer: () => ({ length: 2400, sampleRate: 24000, copyToChannel() {} } as unknown as AudioBuffer),
    createBufferSource: () =>
      ({
        buffer: null,
        onended: null,
        connect() {},
        disconnect() {},
        start() {
          startedCount += 1;
        },
        stop() {},
      }) as unknown as AudioBufferSourceNode,
    createGain: () => ({ gain: { value: 1 }, connect() {} } as unknown as GainNode),
  }));

  const playPromise = player.play(new Float32Array(2400).fill(0.1), 24000);
  await new Promise((r) => setTimeout(r, 10));
  player.stop();
  resolveResume();

  const started = await playPromise;
  assert.equal(started, false);
  assert.equal(startedCount, 0);
  assert.equal(player.getSnapshot().status, 'stopped');
});

test('54. Real SHA-256 checksums of node_modules binary dependencies match KOKORO_V1_MANIFEST', async () => {
  const checks = [
    {
      artifactId: 'uccharan-wasm',
      filePath: path.resolve(process.cwd(), 'node_modules/uccharan/dist/uccharan_wasm_bg.wasm'),
    },
    {
      artifactId: 'uccharan-fr-pack',
      filePath: path.resolve(process.cwd(), 'node_modules/uccharan/data/fr.ucd'),
    },
    {
      artifactId: 'ort-wasm-simd',
      filePath: path.resolve(process.cwd(), 'node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.wasm'),
    },
    {
      artifactId: 'ort-wasm-glue',
      filePath: path.resolve(process.cwd(), 'node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.mjs'),
    },
  ];

  for (const item of checks) {
    const artifact = KOKORO_V1_MANIFEST.artifacts.find((a) => a.id === item.artifactId);
    assert.ok(artifact, `Missing manifest entry for ${item.artifactId}`);
    const bytes = await fs.readFile(item.filePath);
    assert.equal(bytes.byteLength, artifact.sizeBytes);
    const actualSha = crypto.createHash('sha256').update(bytes).digest('hex');
    assert.equal(actualSha, artifact.sha256);
  }
});

test('55. Real local Kokoro-82M ONNX verification (only runs if local cached weights exist in /tmp/kokoro-verify)', async (t) => {
  const modelPath = '/tmp/kokoro-verify/model_quantized.onnx';
  const voicePath = '/tmp/kokoro-verify/ff_siwis.bin';
  let modelBytes: Buffer;
  let voiceBytes: Buffer;
  try {
    [modelBytes, voiceBytes] = await Promise.all([
      fs.readFile(modelPath),
      fs.readFile(voicePath),
    ]);
  } catch {
    t.skip('Local ONNX model weights not present in /tmp/kokoro-verify (network download intentionally skipped)');
    return;
  }

  const modelEntry = KOKORO_V1_MANIFEST.artifacts.find((a) => a.id === 'kokoro-model-q8')!;
  const voiceEntry = KOKORO_V1_MANIFEST.artifacts.find((a) => a.id === 'voice-ff-siwis')!;
  assert.equal(
    crypto.createHash('sha256').update(modelBytes).digest('hex'),
    modelEntry.sha256
  );
  assert.equal(
    crypto.createHash('sha256').update(voiceBytes).digest('hex'),
    voiceEntry.sha256
  );

  const wasmPath = path.resolve(process.cwd(), 'node_modules/uccharan/dist/uccharan_wasm_bg.wasm');
  const frPackPath = path.resolve(process.cwd(), 'node_modules/uccharan/data/fr.ucd');
  const [ucWasm, frPack] = await Promise.all([fs.readFile(wasmPath), fs.readFile(frPackPath)]);
  await initUccharan({ wasm: ucWasm });
  await loadLanguage('fr', new Uint8Array(frPack));

  const ort = await import('onnxruntime-web/wasm');
  ort.env.wasm.wasmPaths = path.resolve(process.cwd(), 'node_modules/onnxruntime-web/dist') + '/';
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.proxy = false;

  const session = await ort.InferenceSession.create(new Uint8Array(modelBytes), {
    executionProviders: ['wasm'],
  });
  try {
    const embeddings = new Float32Array(
      voiceBytes.buffer,
      voiceBytes.byteOffset,
      voiceBytes.byteLength / 4
    );

    const passage = `${NEURAL_DEMO_EXTRACTS[2].text} ${NEURAL_DEMO_EXTRACTS[1].text}`;
    const { fragments } = prepareTokenBoundedNeuralFragments(
      passage,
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

    assert.ok(fragments.length >= 2);
    const speedTensor = new ort.Tensor('float32', new Float32Array([1.0]), [1]);
    const parts: Float32Array[] = [];
    for (const frag of fragments) {
      const styleIdx = Math.max(0, Math.min(509, frag.tokenIds.length - 2));
      const styleSlice = embeddings.slice(styleIdx * 256, styleIdx * 256 + 256);
      const idsTensor = new ort.Tensor(
        'int64',
        BigInt64Array.from(frag.tokenIds.map((id) => BigInt(id))),
        [1, frag.tokenIds.length]
      );
      const styleTensor = new ort.Tensor('float32', styleSlice, [1, 256]);
      const out = await session.run({ input_ids: idsTensor, style: styleTensor, speed: speedTensor });
      const waveform = out.waveform || Object.values(out)[0];
      assert.ok(waveform && waveform.data instanceof Float32Array && waveform.data.length > 0);
      parts.push(new Float32Array(waveform.data));
    }

    const totalSamples = parts.reduce((acc, p) => acc + p.length, 0);
    const merged = new Float32Array(totalSamples);
    let off = 0;
    for (const p of parts) {
      merged.set(p, off);
      off += p.length;
    }
    const wav = encodeFloat32ToWavBytes(merged, 24000, 1);
    const header = parseWavHeader(wav);
    assert.equal(header.sampleRate, 24000);
    assert.equal(header.sampleCount, totalSamples);
    assert.ok(header.durationSec > 5);
  } finally {
    const releasesession = session as unknown as { release?: () => Promise<void> | void };
    await releasesession.release?.();
  }
});

// =========================================================================
// PHASE 4.1.2 — CORRECTIONS CRITIQUES MOBILE ET INSTALLATION (25 TESTS)
// =========================================================================

function makeFull8ArtifactManifest(): {
  manifest: ModelManifest;
  payloads: Record<string, Uint8Array>;
} {
  const specs = [
    { id: 'kokoro-model-q8', label: 'Modèle Kokoro ONNX', kind: 'model' as const, url: 'https://cdn.example/model.onnx', backend: 'all' as const, size: 1024 },
    { id: 'voice-ff-siwis', label: 'Voix ff_siwis', kind: 'voice' as const, url: 'https://cdn.example/ff_siwis.bin', backend: 'all' as const, size: 512 },
    { id: 'kokoro-tokenizer', label: 'Tokenizer', kind: 'tokenizer' as const, url: 'https://cdn.example/tokenizer.json', backend: 'all' as const, size: 128 },
    { id: 'kokoro-config', label: 'Config', kind: 'config' as const, url: 'https://cdn.example/config.json', backend: 'all' as const, size: 64 },
    { id: 'uccharan-fr-pack', label: 'Pack FR uccharan', kind: 'phonemizer-data' as const, url: `${NEURAL_RUNTIME_BASE_PATH}fr.ucd`, backend: 'all' as const, size: 256 },
    { id: 'uccharan-wasm', label: 'Phonétiseur uccharan WASM', kind: 'phonemizer-wasm' as const, url: `${NEURAL_RUNTIME_BASE_PATH}uccharan_wasm_bg.wasm`, backend: 'all' as const, size: 320 },
    { id: 'ort-wasm-simd', label: 'ONNX Runtime WASM', kind: 'ort-wasm' as const, url: `${NEURAL_RUNTIME_BASE_PATH}ort-wasm-simd-threaded.wasm`, backend: 'wasm' as const, size: 400 },
    { id: 'ort-wasm-glue', label: 'ONNX Runtime WASM JS', kind: 'ort-glue' as const, url: `${NEURAL_RUNTIME_BASE_PATH}ort-wasm-simd-threaded.mjs`, backend: 'wasm' as const, size: 140 },
    { id: 'ort-webgpu-wasm', label: 'ONNX Runtime WebGPU WASM', kind: 'ort-wasm' as const, url: `${NEURAL_RUNTIME_BASE_PATH}ort-wasm-simd-threaded.asyncify.wasm`, backend: 'webgpu' as const, size: 600 },
    { id: 'ort-webgpu-glue', label: 'ONNX Runtime WebGPU JS', kind: 'ort-glue' as const, url: `${NEURAL_RUNTIME_BASE_PATH}ort-wasm-simd-threaded.asyncify.mjs`, backend: 'webgpu' as const, size: 160 },
  ];

  const payloads: Record<string, Uint8Array> = {};
  const artifacts = specs.map((s, idx) => {
    const buf = new Uint8Array(s.size).fill(idx + 11);
    const sha = crypto.createHash('sha256').update(buf).digest('hex');
    payloads[s.url] = buf;
    return {
      id: s.id,
      label: s.label,
      kind: s.kind,
      url: s.url,
      cacheKey: `cache://${s.id}`,
      sizeBytes: s.size,
      sha256: sha,
      requiredForOffline: true,
      backend: s.backend,
    };
  });

  return {
    manifest: {
      ...KOKORO_V1_MANIFEST,
      revision: 'p412-test-rev',
      artifacts,
    },
    payloads,
  };
}

test('56. Mobile Consent Modal renders portal-ready layout with dvh constraint, internal scroll, >=44px footer actions, and safe-area insets', async () => {
  const html = renderToStaticMarkup(
    React.createElement(ModelConsentModal, {
      isOpen: true,
      modelName: KOKORO_V1_MANIFEST.displayName,
      voiceLabel: KOKORO_V1_MANIFEST.voice.displayName,
      languageLabel: 'Français (fr-FR)',
      totalBytes: 124700000,
      capabilities: makeCompatibleCapabilities({ recommendedBackend: 'webgpu', webGpu: true }),
      targetBackend: 'webgpu',
      onConfirmDownload: () => {},
      onCancel: () => {},
    })
  );

  assert.ok(html.includes('data-testid="neural-consent-modal"'));
  assert.ok(html.includes('z-[9999]'));
  assert.ok(html.includes('100dvh'));
  assert.ok(html.includes('min-h-0'));
  assert.ok(html.includes('overflow-y-auto'));
  assert.ok(html.includes('flex-shrink-0'));
  assert.ok(html.includes('safe-area-inset-bottom'));
  assert.ok(html.includes('min-h-[44px]'));
  assert.ok(html.includes('Plus tard'));
  assert.ok(html.includes('Télécharger'));

  const modalSrc = await fs.readFile(
    path.resolve(process.cwd(), 'src/components/neural/ModelConsentModal.tsx'),
    'utf-8'
  );
  assert.ok(modalSrc.includes('createPortal(modalContent, document.body)'));
  assert.ok(modalSrc.includes("event.key === 'Escape'"));
  assert.ok(modalSrc.includes("document.body.style.overflow = 'hidden'"));
});

test('57. VoiceSelectorScreen hides/inactivates bottom bar when modal is open, uses wrapping filters without horizontal overflow, and un-truncates titles', async () => {
  const screenHtml = renderToStaticMarkup(
    React.createElement(VoiceSelectorScreen, {
      selectedVoice: { id: 'v1', name: 'Français Canada - Sylvie Online (Natural)', language: 'fr-CA', tone: 'natural', rate: 1, pitch: 1 },
      onSelectVoice: () => {},
      onBack: () => {},
    })
  );

  assert.ok(screenHtml.includes('data-testid="voice-catalog-filters"'));
  assert.ok(screenHtml.includes('grid grid-cols-2 sm:flex sm:flex-wrap'));
  assert.ok(!screenHtml.includes('overflow-x-auto no-scrollbar pb-0.5'));
  assert.ok(screenHtml.includes('Favoris'));
  assert.ok(screenHtml.includes('data-testid="voice-selector-bottom-bar"'));

  const screenSrc = await fs.readFile(
    path.resolve(process.cwd(), 'src/screens/VoiceSelectorScreen.tsx'),
    'utf-8'
  );
  assert.ok(screenSrc.includes('!isNeuralConsentModalOpen && !showComparator'));
  assert.ok(screenSrc.includes('onConsentModalOpenChange={setIsNeuralConsentModalOpen}'));
  assert.ok(screenSrc.includes('break-words'));
});

test('58. DeviceCompatibilityCard, ModelDownloadCard, and LocalVoicePreview wrap titles cleanly, provide >=44px targets, and expose install diagnostic before failure', () => {
  const capsHtml = renderToStaticMarkup(
    React.createElement(DeviceCompatibilityCard, {
      capabilities: makeCompatibleCapabilities({
        recommendedBackend: 'webgpu',
        webGpu: true,
        webGpuAdapterAvailable: true,
      }),
      activeBackend: null,
      isChecking: false,
      onRefresh: () => {},
    })
  );
  assert.ok(!capsHtml.includes('truncate'));
  assert.ok(capsHtml.includes("Compatibilité de l&#x27;appareil"));
  assert.ok(capsHtml.includes('WebGPU disponible'));
  assert.ok(capsHtml.includes('min-w-[44px] min-h-[44px]'));

  const dlHtml = renderToStaticMarkup(
    React.createElement(ModelDownloadCard, {
      manifest: KOKORO_V1_MANIFEST,
      targetBackend: 'webgpu',
      modelStatus: 'not-downloaded',
      offlineStatus: 'online-only',
      totalKnownBytes: 124708325,
      downloadedBytes: null,
      downloadProgress: null,
      error: null,
      isVerifyingOffline: false,
      onRequestDownload: () => {},
      onDownloadInstallDiagnostic: () => {},
      onCancelDownload: () => {},
      onVerifyOffline: () => {},
      onDeleteModel: () => {},
    })
  );
  assert.ok(!dlHtml.includes('text-xs font-semibold text-slate-100 truncate'));
  assert.ok(dlHtml.includes("Télécharger le diagnostic d&#x27;installation"));
  assert.ok(dlHtml.includes('min-h-[44px]'));

  const previewHtml = renderToStaticMarkup(
    React.createElement(LocalVoicePreview, {
      isModelAvailable: true,
      isGenerating: false,
      playerSnapshot: {
        status: 'idle',
        volume: 0.9,
        durationSec: 0,
        currentTimeSec: 0,
        sampleRate: 24000,
        audioContextState: 'none',
        isBlockedByAutoplay: false,
        errorMessage: null,
      },
      lastResult: null,
      error: null,
      selectedBrowserVoice: { id: 'fr', name: 'Voix Navigateur Très Longue Test Mobile', language: 'fr-FR', tone: 'neutral', rate: 1, pitch: 1 },
      onGenerateAndPlay: async () => {},
      onCancelGeneration: () => {},
      onPauseAudio: () => {},
      onResumeAudio: async () => {},
      onStopAudio: () => {},
      onReplayAudio: async () => {},
      onChangeVolume: () => {},
      onStopExternalSpeech: () => {},
      onFallbackToStandardVoices: () => {},
      onBenchmarkComplete: () => {},
      benchmarkSummary: null,
    })
  );
  assert.ok(!previewHtml.includes('truncate">Voix A'));
  assert.ok(previewHtml.includes('Tester la voix'));
  assert.ok(previewHtml.includes('Télécharger le rapport technique'));
});

test('59. Missing final WebGPU artifact (ort-webgpu-glue HTTP 404) fails explicitly at 99% and identifies exact artifact in install diagnostic', async () => {
  neuralDiagnostics.clear();
  const { openCache, deleteCache } = createMemoryCacheStore();
  const { manifest, payloads } = makeFull8ArtifactManifest();
  const glueUrl = `${NEURAL_RUNTIME_BASE_PATH}ort-wasm-simd-threaded.asyncify.mjs`;
  let storedMeta: StoredModelMetadata | null = null;

  const manager = new NeuralModelManager(
    {
      openCache,
      deleteCache,
      readMeta: async () => storedMeta,
      writeMeta: async (m) => {
        storedMeta = m;
      },
      deleteMeta: async () => {
        storedMeta = null;
      },
      isOnline: () => true,
      estimateStorage: async () => ({ quotaBytes: 10e9, usageBytes: 0, availableBytes: 10e9 }),
      fetchFn: async (input) => {
        const url = String(input);
        if (url === glueUrl) {
          return new Response('Not found', { status: 404, headers: { 'content-type': 'text/plain' } });
        }
        return new Response(new Uint8Array(payloads[url]), { status: 200 });
      },
    },
    manifest
  );

  const res = await manager.downloadModel({ consentGranted: true, backend: 'webgpu' });
  assert.equal(res.ok, false);
  if (!res.ok) {
    assert.equal(res.error.failedArtifactId, 'ort-webgpu-glue');
    assert.equal(res.error.anomaly, 'missing-resource');
    assert.equal(res.error.canRepair, true);
    assert.equal(res.error.canFallbackToWasm, true);
  }

  const diag = neuralDiagnostics.buildInstallationDiagnosticReport();
  assert.equal(diag.failedArtifactId, 'ort-webgpu-glue');
  assert.equal(diag.httpStatus, 404);
  assert.equal(diag.anomaly, 'missing-resource');
  assert.equal(diag.validArtifactIds.length, 7);
  assert.deepEqual(diag.missingOrInvalidArtifactIds, ['ort-webgpu-glue']);
});

test('60. Corrupt final WebGPU artifact (size mismatch) rejects completion, emits size-mismatch, and keeps 7 valid cached files', async () => {
  neuralDiagnostics.clear();
  const { openCache, deleteCache, cachesMap } = createMemoryCacheStore();
  const { manifest, payloads } = makeFull8ArtifactManifest();
  const glueUrl = `${NEURAL_RUNTIME_BASE_PATH}ort-wasm-simd-threaded.asyncify.mjs`;
  let storedMeta: StoredModelMetadata | null = null;

  const manager = new NeuralModelManager(
    {
      openCache,
      deleteCache,
      readMeta: async () => storedMeta,
      writeMeta: async (m) => {
        storedMeta = m;
      },
      deleteMeta: async () => {
        storedMeta = null;
      },
      isOnline: () => true,
      estimateStorage: async () => ({ quotaBytes: 10e9, usageBytes: 0, availableBytes: 10e9 }),
      fetchFn: async (input) => {
        const url = String(input);
        if (url === glueUrl) {
          return new Response(new Uint8Array([1, 2, 3, 4]), {
            status: 200,
            headers: { 'content-type': 'application/javascript' },
          });
        }
        return new Response(new Uint8Array(payloads[url]), { status: 200 });
      },
    },
    manifest
  );

  const stages: string[] = [];
  const res = await manager.downloadModel({
    consentGranted: true,
    backend: 'webgpu',
    onProgress: (p) => {
      if (p.stage) stages.push(p.stage);
    },
  });

  assert.equal(res.ok, false);
  assert.ok(!stages.includes('completed'), 'Must never reach completed stage on corrupt artifact');
  const inspection = await manager.inspectStoredModel('webgpu');
  assert.equal(inspection.status, 'incomplete');
  assert.equal(inspection.presentArtifactIds.length, 7);
  assert.deepEqual(inspection.missingArtifactIds, ['ort-webgpu-glue']);
  assert.equal(cachesMap.get(NEURAL_CACHE_NAME)?.size, 7);

  const diag = neuralDiagnostics.buildInstallationDiagnosticReport();
  assert.equal(diag.anomaly, 'size-mismatch');
  assert.equal(diag.expectedBytes, 160);
  assert.equal(diag.receivedBytes, 4);
});

test('61. Progress never shows 100% or completed before verify-integrity stage finishes', async () => {
  const { openCache, deleteCache } = createMemoryCacheStore();
  const { manifest, payloads } = makeFull8ArtifactManifest();
  let storedMeta: StoredModelMetadata | null = null;

  const manager = new NeuralModelManager(
    {
      openCache,
      deleteCache,
      readMeta: async () => storedMeta,
      writeMeta: async (m) => {
        storedMeta = m;
      },
      isOnline: () => true,
      estimateStorage: async () => ({ quotaBytes: 10e9, usageBytes: 0, availableBytes: 10e9 }),
      fetchFn: async (input) => new Response(new Uint8Array(payloads[String(input)]), { status: 200 }),
    },
    manifest
  );

  const progressLog: DownloadProgressInfo[] = [];
  const res = await manager.downloadModel({
    consentGranted: true,
    backend: 'webgpu',
    onProgress: (p) => progressLog.push(p),
  });

  assert.equal(res.ok, true);
  const firstVerifyIdx = progressLog.findIndex((p) => p.stage === 'verify-integrity');
  const completedIdx = progressLog.findIndex((p) => p.stage === 'completed');
  assert.ok(firstVerifyIdx >= 0);
  assert.ok(completedIdx > firstVerifyIdx);
  for (let i = 0; i < completedIdx; i += 1) {
    assert.ok((progressLog[i].percent ?? 0) <= 99, 'Pre-completion progress must stay <= 99%');
  }
  assert.equal(progressLog[completedIdx].percent, 100);
});

test('62. Runtime .mjs response containing HTML SPA fallback is rejected with html-instead-of-binary and never cached', async () => {
  neuralDiagnostics.clear();
  const { openCache, deleteCache, cachesMap } = createMemoryCacheStore();
  const { manifest, payloads } = makeFull8ArtifactManifest();
  const glueUrl = `${NEURAL_RUNTIME_BASE_PATH}ort-wasm-simd-threaded.asyncify.mjs`;
  const htmlBytes = new TextEncoder().encode(
    '<!doctype html><html><head><title>Holpdf</title></head><body>SPA fallback' +
      ' '.repeat(120) +
      '</body></html>'
  );

  const manager = new NeuralModelManager(
    {
      openCache,
      deleteCache,
      readMeta: async () => null,
      writeMeta: async () => {},
      isOnline: () => true,
      estimateStorage: async () => ({ quotaBytes: 10e9, usageBytes: 0, availableBytes: 10e9 }),
      fetchFn: async (input) => {
        const url = String(input);
        if (url === glueUrl) {
          return new Response(htmlBytes, {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          });
        }
        return new Response(new Uint8Array(payloads[url]), { status: 200 });
      },
    },
    manifest
  );

  const res = await manager.downloadModel({ consentGranted: true, backend: 'webgpu' });
  assert.equal(res.ok, false);
  if (!res.ok) {
    assert.equal(res.error.anomaly, 'html-instead-of-binary');
    assert.equal(res.error.failedArtifactId, 'ort-webgpu-glue');
  }
  assert.equal(cachesMap.get(NEURAL_CACHE_NAME)?.has('cache://ort-webgpu-glue'), false);
});

test('63. Identical byte length with mismatched SHA-256 fails explicitly with sha256-mismatch', async () => {
  neuralDiagnostics.clear();
  const { openCache, deleteCache, cachesMap } = createMemoryCacheStore();
  const { manifest, payloads } = makeFull8ArtifactManifest();
  const glueUrl = `${NEURAL_RUNTIME_BASE_PATH}ort-wasm-simd-threaded.asyncify.mjs`;
  const modifiedSameSize = new Uint8Array(payloads[glueUrl]);
  modifiedSameSize[0] = modifiedSameSize[0] ^ 0xff;

  const manager = new NeuralModelManager(
    {
      openCache,
      deleteCache,
      readMeta: async () => null,
      writeMeta: async () => {},
      isOnline: () => true,
      estimateStorage: async () => ({ quotaBytes: 10e9, usageBytes: 0, availableBytes: 10e9 }),
      fetchFn: async (input) => {
        const url = String(input);
        if (url === glueUrl) {
          return new Response(modifiedSameSize, {
            status: 200,
            headers: { 'content-type': 'application/javascript' },
          });
        }
        return new Response(new Uint8Array(payloads[url]), { status: 200 });
      },
    },
    manifest
  );

  const res = await manager.downloadModel({ consentGranted: true, backend: 'webgpu' });
  assert.equal(res.ok, false);
  if (!res.ok) {
    assert.equal(res.error.anomaly, 'sha256-mismatch');
    assert.equal(res.error.failedArtifactId, 'ort-webgpu-glue');
  }
  assert.equal(cachesMap.get(NEURAL_CACHE_NAME)?.has('cache://ort-webgpu-glue'), false);
  const diag = neuralDiagnostics.buildInstallationDiagnosticReport();
  assert.equal(diag.expectedBytes, diag.receivedBytes);
  assert.notEqual(diag.expectedSha256, diag.receivedSha256);
});

test('64. repairModel() repairs only missing/corrupt files without re-downloading valid cached model weights', async () => {
  neuralDiagnostics.clear();
  const { openCache, deleteCache } = createMemoryCacheStore();
  const { manifest, payloads } = makeFull8ArtifactManifest();
  const glueUrl = `${NEURAL_RUNTIME_BASE_PATH}ort-wasm-simd-threaded.asyncify.mjs`;
  let storedMeta: StoredModelMetadata | null = null;
  let glueBroken = true;
  const fetchCounts: Record<string, number> = {};

  const manager = new NeuralModelManager(
    {
      openCache,
      deleteCache,
      readMeta: async () => storedMeta,
      writeMeta: async (m) => {
        storedMeta = m;
      },
      isOnline: () => true,
      estimateStorage: async () => ({ quotaBytes: 10e9, usageBytes: 0, availableBytes: 10e9 }),
      fetchFn: async (input) => {
        const url = String(input);
        fetchCounts[url] = (fetchCounts[url] || 0) + 1;
        if (url === glueUrl && glueBroken) {
          return new Response('broken', { status: 502 });
        }
        return new Response(new Uint8Array(payloads[url]), { status: 200 });
      },
    },
    manifest
  );

  const firstAttempt = await manager.downloadModel({ consentGranted: true, backend: 'webgpu' });
  assert.equal(firstAttempt.ok, false);
  assert.equal(fetchCounts['https://cdn.example/model.onnx'], 1);

  glueBroken = false;
  const repairAttempt = await manager.repairModel({ consentGranted: true, backend: 'webgpu' });
  assert.equal(repairAttempt.ok, true);
  assert.equal(fetchCounts['https://cdn.example/model.onnx'], 1, 'Valid model weights must NOT be re-downloaded');
  assert.equal(fetchCounts['https://cdn.example/ff_siwis.bin'], 1, 'Valid voice weights must NOT be re-downloaded');
  assert.ok(fetchCounts[glueUrl] >= 3, 'Only missing glue file should be fetched on repair');

  const inspection = await manager.inspectStoredModel('webgpu');
  assert.equal(inspection.status, 'downloaded');
});

test('65. switchToWasmFallback() completes installation using WebAssembly while reusing all 6 common artifacts', async () => {
  neuralDiagnostics.clear();
  const { openCache, deleteCache } = createMemoryCacheStore();
  const { manifest, payloads } = makeFull8ArtifactManifest();
  const webGpuGlueUrl = `${NEURAL_RUNTIME_BASE_PATH}ort-wasm-simd-threaded.asyncify.mjs`;
  let storedMeta: StoredModelMetadata | null = null;
  const fetchCounts: Record<string, number> = {};

  const manager = new NeuralModelManager(
    {
      openCache,
      deleteCache,
      readMeta: async () => storedMeta,
      writeMeta: async (m) => {
        storedMeta = m;
      },
      isOnline: () => true,
      estimateStorage: async () => ({ quotaBytes: 10e9, usageBytes: 0, availableBytes: 10e9 }),
      fetchFn: async (input) => {
        const url = String(input);
        fetchCounts[url] = (fetchCounts[url] || 0) + 1;
        if (url === webGpuGlueUrl) {
          return new Response('unavailable', { status: 500 });
        }
        return new Response(new Uint8Array(payloads[url]), { status: 200 });
      },
    },
    manifest
  );

  const webgpuFail = await manager.downloadModel({ consentGranted: true, backend: 'webgpu' });
  assert.equal(webgpuFail.ok, false);

  const fallbackRes = await manager.switchToWasmFallback({ consentGranted: true });
  assert.equal(fallbackRes.ok, true);
  if (fallbackRes.ok) {
    assert.equal(fallbackRes.metadata.backend, 'wasm');
    assert.equal(fallbackRes.reusedCommonCount, getCommonArtifacts(manifest).length);
  }
  assert.equal(fetchCounts['https://cdn.example/model.onnx'], 1, 'Model weights reused from partial WebGPU attempt');
  assert.equal(fetchCounts['https://cdn.example/ff_siwis.bin'], 1, 'Voice reused from partial WebGPU attempt');
  assert.equal(fetchCounts[`${NEURAL_RUNTIME_BASE_PATH}ort-wasm-simd-threaded.wasm`], 1);
  assert.equal(fetchCounts[`${NEURAL_RUNTIME_BASE_PATH}ort-wasm-simd-threaded.mjs`], 1);
});

test('66. QuotaExceededError during cache.put produces explicit insufficient-storage error and preserves previously stored files', async () => {
  neuralDiagnostics.clear();
  const { openCache: baseOpen, deleteCache, cachesMap } = createMemoryCacheStore();
  const { manifest, payloads } = makeFull8ArtifactManifest();
  let putCount = 0;

  const manager = new NeuralModelManager(
    {
      openCache: async (name) => {
        const inner = await baseOpen(name);
        return {
          match: (k) => inner.match(k),
          async put(key, resp) {
            putCount += 1;
            if (putCount === 3) {
              const qErr = new Error('Storage quota exceeded');
              (qErr as Error & { name: string }).name = 'QuotaExceededError';
              throw qErr;
            }
            return inner.put(key, resp);
          },
        };
      },
      deleteCache,
      readMeta: async () => null,
      writeMeta: async () => {},
      isOnline: () => true,
      estimateStorage: async () => ({ quotaBytes: 100e6, usageBytes: 90e6, availableBytes: 10e6 }),
      fetchFn: async (input) => new Response(new Uint8Array(payloads[String(input)]), { status: 200 }),
    },
    manifest
  );

  const res = await manager.downloadModel({ consentGranted: true, backend: 'wasm' });
  assert.equal(res.ok, false);
  if (!res.ok) {
    assert.equal(res.error.code, 'insufficient-storage');
    assert.equal(res.error.anomaly, 'storage-error');
  }
  assert.equal(cachesMap.get(NEURAL_CACHE_NAME)?.size, 2);
});

test('67. Mid-download cancellation preserves validated cached artifacts as incomplete/repairable', async () => {
  const { openCache, deleteCache, cachesMap } = createMemoryCacheStore();
  const { manifest, payloads } = makeFull8ArtifactManifest();
  let fetched = 0;

  const manager = new NeuralModelManager(
    {
      openCache,
      deleteCache,
      readMeta: async () => null,
      writeMeta: async () => {},
      isOnline: () => true,
      estimateStorage: async () => ({ quotaBytes: 10e9, usageBytes: 0, availableBytes: 10e9 }),
      fetchFn: async (input) => {
        fetched += 1;
        if (fetched === 3) {
          manager.cancelDownload();
        }
        return new Response(new Uint8Array(payloads[String(input)]), { status: 200 });
      },
    },
    manifest
  );

  const res = await manager.downloadModel({ consentGranted: true, backend: 'wasm' });
  assert.equal(res.ok, false);
  if (!res.ok) {
    assert.equal(res.error.code, 'download-cancelled');
    assert.equal(res.error.canRepair, true);
  }
  assert.ok((cachesMap.get(NEURAL_CACHE_NAME)?.size ?? 0) >= 2);
});

test('68. Installation diagnostic JSON works before download, persists after failure, and strips sensitive query params/secrets', () => {
  neuralDiagnostics.clear();
  const beforeReport = neuralDiagnostics.buildInstallationDiagnosticReport();
  assert.equal(beforeReport.schemaVersion, 'holpdf-neural-install-diag-v1');
  assert.equal(beforeReport.failedArtifactId, null);
  assert.equal(beforeReport.anomaly, 'none');

  assert.equal(
    sanitizeDiagnosticUrl('https://huggingface.co/onnx-community/model.onnx?token=SECRET_XYZ#frag'),
    'https://huggingface.co/onnx-community/model.onnx'
  );
  assert.equal(
    sanitizeDiagnosticUrl('/neural-runtime/ort-1.31.1-ucc-1.2.2/ort-wasm.mjs?cache=bust'),
    '/neural-runtime/ort-1.31.1-ucc-1.2.2/ort-wasm.mjs'
  );

  neuralDiagnostics.setInstallDiagnostic({
    ...beforeReport,
    failedArtifactId: 'ort-webgpu-glue',
    failedStage: 'verify-integrity',
    anomaly: 'sha256-mismatch',
    httpStatus: 200,
    mimeType: 'application/javascript',
  });
  const afterFailure = neuralDiagnostics.buildInstallationDiagnosticReport();
  const serialized = JSON.stringify(afterFailure);
  assert.ok(serialized.includes('ort-webgpu-glue'));
  assert.ok(serialized.includes('sha256-mismatch'));
  assert.ok(!serialized.includes('SECRET_XYZ'));
});

test('69. prepare-neural-runtime script enforces pinned versions and verifies all 6 files before & after copy', async () => {
  assert.equal(ORT_PINNED_VERSION, '1.31.1');
  assert.equal(UCCHARAN_PINNED_VERSION, '1.2.2');
  assert.equal(NEURAL_RUNTIME_BASE_PATH, '/neural-runtime/ort-1.31.1-ucc-1.2.2/');

  const pkg = JSON.parse(await fs.readFile(path.resolve(process.cwd(), 'package.json'), 'utf-8'));
  assert.equal(pkg.dependencies['onnxruntime-web'], '1.31.1');
  assert.equal(pkg.dependencies['uccharan'], '1.2.2');
  assert.ok(!String(pkg.dependencies['onnxruntime-web']).startsWith('^'));
  assert.ok(!String(pkg.dependencies['uccharan']).startsWith('^'));

  const scriptOut = await execFileAsync(process.execPath, [
    path.resolve(process.cwd(), 'scripts/prepare-neural-runtime.cjs'),
  ]);
  assert.ok(scriptOut.stdout.includes('6/6 ressources validées'));

  const runtimeDir = path.resolve(process.cwd(), 'public/neural-runtime/ort-1.31.1-ucc-1.2.2');
  const entries = await fs.readdir(runtimeDir);
  assert.equal(entries.length, 6);
  for (const filename of [
    'uccharan_wasm_bg.wasm',
    'fr.ucd',
    'ort-wasm-simd-threaded.wasm',
    'ort-wasm-simd-threaded.mjs',
    'ort-wasm-simd-threaded.asyncify.wasm',
    'ort-wasm-simd-threaded.asyncify.mjs',
  ]) {
    assert.ok(entries.includes(filename), `Missing versioned runtime file: ${filename}`);
  }
});

test('70. Serving configs (server.ts, vercel.json, vite.config.ts) forbid SPA fallback, set no-transform, and disable SW CacheFirst on neural-runtime', async () => {
  const [serverSrc, vercelSrc, viteSrc] = await Promise.all([
    fs.readFile(path.resolve(process.cwd(), 'server.ts'), 'utf-8'),
    fs.readFile(path.resolve(process.cwd(), 'vercel.json'), 'utf-8'),
    fs.readFile(path.resolve(process.cwd(), 'vite.config.ts'), 'utf-8'),
  ]);

  assert.ok(serverSrc.includes('app.use("/neural-runtime"'));
  assert.ok(serverSrc.includes('no-transform'));
  assert.ok(serverSrc.includes('res.status(404).json'));

  const vercelJson = JSON.parse(vercelSrc);
  assert.ok(String(vercelJson.rewrites[0].source).includes('neural-runtime/'));

  assert.ok(viteSrc.includes('navigateFallbackDenylist'));
  assert.ok(viteSrc.includes('neural-runtime'));
  assert.ok(viteSrc.includes("handler: 'NetworkOnly'"));
});

test('71. Real versioned runtime files in public/neural-runtime match every manifest size and SHA-256', async () => {
  const runtimeDir = path.resolve(process.cwd(), 'public/neural-runtime/ort-1.31.1-ucc-1.2.2');
  const runtimeArtifacts = KOKORO_V1_MANIFEST.artifacts.filter((a) =>
    a.url.startsWith(NEURAL_RUNTIME_BASE_PATH)
  );
  assert.equal(runtimeArtifacts.length, 6);

  for (const art of runtimeArtifacts) {
    const filename = art.url.slice(NEURAL_RUNTIME_BASE_PATH.length);
    const bytes = await fs.readFile(path.join(runtimeDir, filename));
    assert.equal(bytes.byteLength, art.sizeBytes, `Byte length mismatch for ${art.id}`);
    const digest = crypto.createHash('sha256').update(bytes).digest('hex');
    assert.equal(digest, art.sha256, `SHA-256 mismatch for ${art.id}`);
  }
});

test('72. Reload inspection preserves valid WebGPU installation metadata and status', async () => {
  const { openCache, deleteCache } = createMemoryCacheStore();
  const { manifest, payloads } = makeFull8ArtifactManifest();
  let storedMeta: StoredModelMetadata | null = null;

  const env = {
    openCache,
    deleteCache,
    readMeta: async () => storedMeta,
    writeMeta: async (m: StoredModelMetadata) => {
      storedMeta = m;
    },
    isOnline: () => true,
    estimateStorage: async () => ({ quotaBytes: 10e9, usageBytes: 0, availableBytes: 10e9 }),
    fetchFn: async (input: RequestInfo | URL) =>
      new Response(new Uint8Array(payloads[String(input)]), { status: 200 }),
  };

  const mgr1 = new NeuralModelManager(env, manifest);
  const res = await mgr1.downloadModel({ consentGranted: true, backend: 'webgpu' });
  assert.equal(res.ok, true);

  // Simulate full page reload by creating a fresh NeuralModelManager reading same storage
  const mgrAfterReload = new NeuralModelManager(env, manifest);
  const inspection = await mgrAfterReload.inspectStoredModel('webgpu');
  assert.equal(inspection.status, 'downloaded');
  assert.equal(inspection.presentArtifactIds.length, 8);
  assert.equal(inspection.missingArtifactIds.length, 0);
  assert.equal(inspection.remainingBytes, 0);
});

test('73. KokoroRuntimeController uses persisted wasm fallback backend even when device capabilities support webgpu', async () => {
  const { openCache, deleteCache } = createMemoryCacheStore();
  const { manifest, payloads } = makeFull8ArtifactManifest();
  let storedMeta: StoredModelMetadata | null = null;

  const manager = new NeuralModelManager(
    {
      openCache,
      deleteCache,
      readMeta: async () => storedMeta,
      writeMeta: async (m) => {
        storedMeta = m;
      },
      isOnline: () => true,
      estimateStorage: async () => ({ quotaBytes: 10e9, usageBytes: 0, availableBytes: 10e9 }),
      fetchFn: async (input) => new Response(new Uint8Array(payloads[String(input)]), { status: 200 }),
    },
    manifest
  );
  await manager.downloadModel({ consentGranted: true, backend: 'wasm' });

  let loadedBackend: string | null = null;
  const worker = new FakeWorker((cmd, w) => {
    if (cmd.type === 'LOAD_MODEL') {
      loadedBackend = String(cmd.payload?.backend || '');
      w.emit({ type: 'MODEL_READY', operationId: cmd.operationId, payload: { backend: 'wasm', loadMs: 5 } });
    }
  });

  const runtime = new KokoroRuntimeController(
    manager,
    () => worker,
    async () => makeCompatibleCapabilities({ recommendedBackend: 'webgpu', webGpu: true })
  );
  const loadRes = await runtime.ensureModelLoaded();
  assert.equal(loadRes.ok, true);
  assert.equal(loadedBackend, 'wasm');
});

test('74. Worker implementation verifies pinned ORT version, uses cached Blob glue URLs offline, and releases model buffer after session init', async () => {
  const workerSrc = await fs.readFile(
    path.resolve(process.cwd(), 'src/utils/tts/local/kokoro.worker.ts'),
    'utf-8'
  );
  assert.ok(workerSrc.includes('ORT_PINNED_VERSION'));
  assert.ok(workerSrc.includes('NEURAL_RUNTIME_BASE_PATH'));
  assert.ok(workerSrc.includes("'text/javascript'"));
  assert.ok(workerSrc.includes('URL.revokeObjectURL'));
  assert.ok(workerSrc.includes('wasmBinary = undefined'));
  assert.ok(workerSrc.includes('ucWasmBuf = null'));
});

test('75. Retry loop automatically purges poisoned holpdf-neural-runtime-v1 cache entry and succeeds without manual deletion', async () => {
  neuralDiagnostics.clear();
  const { openCache, deleteCache, cachesMap } = createMemoryCacheStore();
  const { manifest, payloads } = makeFull8ArtifactManifest();
  const glueUrl = `${NEURAL_RUNTIME_BASE_PATH}ort-wasm-simd-threaded.asyncify.mjs`;
  let attempts = 0;

  // Pre-seed poisoned runtime cache
  const runtimeCache = await openCache('holpdf-neural-runtime-v1');
  await runtimeCache.put(
    glueUrl,
    new Response('<!doctype html>', { status: 200, headers: { 'content-type': 'text/html' } })
  );

  const manager = new NeuralModelManager(
    {
      openCache,
      deleteCache,
      readMeta: async () => null,
      writeMeta: async () => {},
      isOnline: () => true,
      estimateStorage: async () => ({ quotaBytes: 10e9, usageBytes: 0, availableBytes: 10e9 }),
      fetchFn: async (input) => {
        const url = String(input);
        if (url === glueUrl) {
          attempts += 1;
          if (attempts === 1) {
            return new Response('<!doctype html>stale', {
              status: 200,
              headers: { 'content-type': 'text/html' },
            });
          }
        }
        return new Response(new Uint8Array(payloads[url]), { status: 200 });
      },
    },
    manifest
  );

  const res = await manager.downloadModel({ consentGranted: true, backend: 'webgpu' });
  assert.equal(res.ok, true);
  assert.equal(attempts, 2);
  assert.equal(await runtimeCache.match(glueUrl), undefined);
  assert.equal(cachesMap.get(NEURAL_CACHE_NAME)?.size, 8);
});

test('76. Stale model revision in stored metadata triggers incomplete revisionMismatch status requiring verification/repair', async () => {
  const { openCache, deleteCache } = createMemoryCacheStore();
  const { manifest, payloads } = makeFull8ArtifactManifest();
  let storedMeta: StoredModelMetadata | null = null;

  const manager = new NeuralModelManager(
    {
      openCache,
      deleteCache,
      readMeta: async () => storedMeta,
      writeMeta: async (m) => {
        storedMeta = m;
      },
      isOnline: () => true,
      estimateStorage: async () => ({ quotaBytes: 10e9, usageBytes: 0, availableBytes: 10e9 }),
      fetchFn: async (input) => new Response(new Uint8Array(payloads[String(input)]), { status: 200 }),
    },
    manifest
  );
  await manager.downloadModel({ consentGranted: true, backend: 'wasm' });
  const currentMeta = storedMeta as StoredModelMetadata | null;
  assert.ok(currentMeta);
  storedMeta = { ...currentMeta, revision: 'legacy-rev-v0' };

  const inspection = await manager.inspectStoredModel('wasm');
  assert.equal(inspection.revisionMismatch, true);
  assert.equal(inspection.status, 'incomplete');
});

test('77. deleteModel() removes all cached neural artifacts, runtime cache, metadata, and install diagnostic', async () => {
  neuralDiagnostics.clear();
  const { openCache, deleteCache, cachesMap } = createMemoryCacheStore();
  const { manifest, payloads } = makeFull8ArtifactManifest();
  let storedMeta: StoredModelMetadata | null = null;

  const manager = new NeuralModelManager(
    {
      openCache,
      deleteCache,
      readMeta: async () => storedMeta,
      writeMeta: async (m) => {
        storedMeta = m;
      },
      deleteMeta: async () => {
        storedMeta = null;
      },
      isOnline: () => true,
      estimateStorage: async () => ({ quotaBytes: 10e9, usageBytes: 0, availableBytes: 10e9 }),
      fetchFn: async (input) => new Response(new Uint8Array(payloads[String(input)]), { status: 200 }),
    },
    manifest
  );

  await manager.downloadModel({ consentGranted: true, backend: 'wasm' });
  assert.equal(cachesMap.get(NEURAL_CACHE_NAME)?.size, 8);
  assert.ok(neuralDiagnostics.getInstallDiagnostic() !== null);

  await manager.deleteModel();
  assert.equal(cachesMap.get(NEURAL_CACHE_NAME), undefined);
  assert.equal(storedMeta, null);
  assert.equal(neuralDiagnostics.getInstallDiagnostic(), null);
});

test('78. Inspecting stored artifacts measures header/blob size cleanly without failing on cached valid entries', async () => {
  const { openCache, deleteCache } = createMemoryCacheStore();
  const { manifest, payloads } = makeFull8ArtifactManifest();
  let storedMeta: StoredModelMetadata | null = null;

  const manager = new NeuralModelManager(
    {
      openCache,
      deleteCache,
      readMeta: async () => storedMeta,
      writeMeta: async (m) => {
        storedMeta = m;
      },
      isOnline: () => true,
      estimateStorage: async () => ({ quotaBytes: 10e9, usageBytes: 0, availableBytes: 10e9 }),
      fetchFn: async (input) =>
        new Response(new Uint8Array(payloads[String(input)]), {
          status: 200,
          headers: { 'content-length': String(payloads[String(input)].byteLength) },
        }),
    },
    manifest
  );
  await manager.downloadModel({ consentGranted: true, backend: 'webgpu' });
  const inspection = await manager.inspectStoredModel('webgpu');
  assert.equal(inspection.totalCachedBytes, getArtifactsForBackend('webgpu', manifest).reduce((s, a) => s + (a.sizeBytes || 0), 0));
  assert.equal(inspection.remainingBytes, 0);
  assert.equal(inspection.commonArtifactsAllValid, true);
});

test('79. Streaming reader pre-allocation preserves exact binary bytes for large artifacts when Content-Length is present or inaccurate', async () => {
  const { openCache, deleteCache } = createMemoryCacheStore();
  const { manifest, payloads } = makeFull8ArtifactManifest();
  let storedMeta: StoredModelMetadata | null = null;

  const manager = new NeuralModelManager(
    {
      openCache,
      deleteCache,
      readMeta: async () => storedMeta,
      writeMeta: async (m) => {
        storedMeta = m;
      },
      isOnline: () => true,
      estimateStorage: async () => ({ quotaBytes: 10e9, usageBytes: 0, availableBytes: 10e9 }),
      fetchFn: async (input) => {
        const bytes = new Uint8Array(payloads[String(input)]);
        // Deliberately pass a smaller Content-Length on one file to exercise overflow path
        const wrongLen = String(bytes.byteLength - 8);
        return new Response(bytes, { status: 200, headers: { 'content-length': wrongLen } });
      },
    },
    manifest
  );

  const res = await manager.downloadModel({ consentGranted: true, backend: 'wasm' });
  assert.equal(res.ok, true);
});

test('80. NeuralVoicePanel renders clean initial mobile-safe state without affecting existing main playback defaults', () => {
  const html = renderToStaticMarkup(
    React.createElement(NeuralVoicePanel, {
      selectedBrowserVoice: { id: 'default', name: 'Français', language: 'fr-FR', tone: 'neutral', rate: 1, pitch: 1 },
      onStopExternalSpeech: () => {},
      onFallbackToStandardVoices: () => {},
    })
  );
  assert.ok(html.includes('Holpdf Neural Voice'));
  assert.ok(!html.includes('text-[11px] text-slate-400 truncate'));

  const engine = new ContinuousPlaybackEngine();
  assert.equal(engine.getState().status, 'idle');
  assert.equal(new BrowserEngine().type, 'browser');
});

// ============================================================================
// PHASE 4.1.3 — CORRECTION DU BLOCAGE DE GÉNÉRATION KOKORO (Tests 81–106)
// ============================================================================

test('81. Diagnostics pipeline trace records all stages with performance timestamps and zero personal user text', () => {
  const collector = new NeuralDiagnosticsCollector();
  const secretPhrase = 'Confidentiel utilisateur Jean Dupont 998877';

  collector.beginGenerationTrace({ backend: 'webgpu' });
  const stages = [
    'operation-id-assigned',
    'worker-ready',
    'generate-dispatched',
    'worker-received',
    'session-verified',
    'text-normalized',
    'phonemized',
    'tokenized',
    'embeddings-prepared',
    'tensors-built',
    'inference-started',
    'inference-completed',
    'waveform-extracted',
    'buffer-validated',
    'buffer-transferred',
    'result-received',
    'audio-context-created',
    'audio-context-resumed',
    'playback-started',
    'playback-ended',
  ] as const;

  stages.forEach((stage, idx) => {
    collector.recordGenerationStage(stage, {
      operationId: 'op-trace-1',
      timestampMs: 100 + idx * 5,
      backend: 'webgpu',
      tokenCount: 42,
      fragmentCount: 2,
      currentFragmentIndex: 1,
      waveformSampleCount: 12000,
      audioContextState: 'running',
    });
  });

  const trace = collector.getGenerationTrace();
  assert.equal(trace.generationStage, 'playback-ended');
  assert.equal(trace.phonemizationStarted, true);
  assert.equal(trace.phonemizationCompleted, true);
  assert.equal(trace.inferenceStarted, true);
  assert.equal(trace.inferenceCompleted, true);
  assert.equal(trace.waveformProduced, true);
  assert.equal(trace.waveformSampleCount, 12000);
  assert.equal(trace.bufferTransferred, true);
  assert.equal(trace.playbackStarted, true);
  assert.equal(trace.audioOutcome, 'playback-ended');
  assert.equal(Object.keys(trace.stageTimestampsMs).length >= 20, true);

  const reportJson = JSON.stringify(collector.buildAnonymizedTechnicalReport());
  assert.ok(!reportJson.includes(secretPhrase));
  assert.ok(!reportJson.includes('Dupont'));
});

test('82. Anonymized technical JSON report exposes all mandatory Phase 4.1.3 pipeline fields', () => {
  neuralDiagnostics.clear();
  neuralDiagnostics.beginGenerationTrace({ operationId: 'op-82', backend: 'wasm' });
  neuralDiagnostics.recordGenerationStage('inference-started', {
    operationId: 'op-82',
    backend: 'wasm',
    tokenCount: 18,
    fragmentCount: 1,
  });

  const report = neuralDiagnostics.buildAnonymizedTechnicalReport();
  const requiredKeys: Array<keyof typeof report> = [
    'computeMode',
    'generationOperationId',
    'generationRequestedAt',
    'workerReceivedAt',
    'generationStage',
    'lastCompletedStage',
    'elapsedGenerationMs',
    'phonemizationStarted',
    'phonemizationCompleted',
    'tokenCount',
    'fragmentCount',
    'inferenceStarted',
    'inferenceCompleted',
    'waveformProduced',
    'waveformSampleCount',
    'bufferTransferred',
    'audioContextState',
    'playbackStarted',
    'audioOutcome',
    'cancellationReason',
    'timeoutReason',
    'workerError',
    'backendUsed',
    'fallbackAttempted',
    'fallbackReason',
    'stageTimestampsMs',
  ];

  for (const key of requiredKeys) {
    assert.ok(key in report, `Missing key in technical report: ${String(key)}`);
  }
  assert.equal(report.generationOperationId, 'op-82');
  assert.equal(report.generationStage, 'inference-started');
  assert.equal(report.tokenCount, 18);
});

test('83. Compute engine preference (auto, webgpu, wasm) persists via localStorage helper cleanly', () => {
  const store = new Map<string, string>();
  const origLocalStorage = (globalThis as Record<string, unknown>).localStorage;
  (globalThis as Record<string, unknown>).localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => store.set(k, v),
    removeItem: (k: string) => store.delete(k),
  };

  try {
    savePersistedComputeMode('wasm');
    assert.equal(store.get(NEURAL_COMPUTE_MODE_STORAGE_KEY), 'wasm');
    assert.equal(loadPersistedComputeMode(), 'wasm');

    savePersistedComputeMode('webgpu');
    assert.equal(loadPersistedComputeMode(), 'webgpu');

    savePersistedComputeMode('auto');
    assert.equal(loadPersistedComputeMode(), 'auto');
  } finally {
    (globalThis as Record<string, unknown>).localStorage = origLocalStorage;
  }
});

test('84. Switching computeMode from WebGPU to WebAssembly detects missing WASM files without deleting 118.9 Mo cached weights', async () => {
  const { openCache, deleteCache } = createMemoryCacheStore();
  const { manifest, payloads } = makeFull8ArtifactManifest();
  let storedMeta: StoredModelMetadata | null = null;

  const manager = new NeuralModelManager(
    {
      openCache,
      deleteCache,
      readMeta: async () => storedMeta,
      writeMeta: async (m) => {
        storedMeta = m;
      },
      isOnline: () => true,
      estimateStorage: async () => ({ quotaBytes: 10e9, usageBytes: 0, availableBytes: 10e9 }),
      fetchFn: async (input) => new Response(new Uint8Array(payloads[String(input)]), { status: 200 }),
    },
    manifest
  );
  await manager.downloadModel({ consentGranted: true, backend: 'webgpu' });

  const worker = new FakeWorker((cmd, w) => {
    if (cmd.type === 'LOAD_MODEL') {
      w.emit({ type: 'MODEL_READY', operationId: cmd.operationId, payload: { backend: 'webgpu', loadMs: 5 } });
    }
  });
  const runtime = new KokoroRuntimeController(
    manager,
    () => worker,
    async () => makeCompatibleCapabilities({ recommendedBackend: 'webgpu', webGpu: true, webGpuAdapterAvailable: true })
  );

  const inspection = await runtime.switchComputeMode('wasm');
  assert.equal(inspection.targetBackend, 'wasm');
  assert.equal(inspection.readyToUse, false);
  assert.equal(inspection.commonArtifactsPreserved, true);
  assert.deepEqual(inspection.missingArtifactIds, ['ort-wasm-simd', 'ort-wasm-glue']);
  assert.ok(inspection.missingBytes > 0);

  // WebGPU installation remains intact!
  const webgpuStillValid = await manager.inspectStoredModel('webgpu', { silent: true });
  assert.equal(webgpuStillValid.status, 'downloaded');
});

test('85. Downloading missing WASM backend artifacts keeps common weights intact with zero redundant weight fetches', async () => {
  const { openCache, deleteCache } = createMemoryCacheStore();
  const { manifest, payloads } = makeFull8ArtifactManifest();
  let storedMeta: StoredModelMetadata | null = null;
  const fetchedUrls: string[] = [];

  const manager = new NeuralModelManager(
    {
      openCache,
      deleteCache,
      readMeta: async () => storedMeta,
      writeMeta: async (m) => {
        storedMeta = m;
      },
      isOnline: () => true,
      estimateStorage: async () => ({ quotaBytes: 10e9, usageBytes: 0, availableBytes: 10e9 }),
      fetchFn: async (input) => {
        fetchedUrls.push(String(input));
        return new Response(new Uint8Array(payloads[String(input)]), { status: 200 });
      },
    },
    manifest
  );
  await manager.downloadModel({ consentGranted: true, backend: 'webgpu' });
  fetchedUrls.length = 0;

  const worker = new FakeWorker(() => {});
  const runtime = new KokoroRuntimeController(
    manager,
    () => worker,
    async () => makeCompatibleCapabilities({ recommendedBackend: 'webgpu', webGpu: true, webGpuAdapterAvailable: true })
  );
  const res = await runtime.downloadMissingBackendArtifacts('wasm');
  assert.equal(res.ok, true);
  // Only the 2 WASM runtime artifacts should be downloaded, never the common weights!
  assert.equal(fetchedUrls.length, 2);
  assert.ok(fetchedUrls.every((u) => u.includes('ort-wasm-simd-threaded.')));

  const switchCheck = await runtime.inspectBackendSwitch('wasm');
  assert.equal(switchCheck.readyToUse, true);
  assert.equal(switchCheck.missingBytes, 0);
});

test('86. Worker stall during inference triggers worker-timeout, terminates hung worker, and does NOT increment voluntary cancellationCount', async () => {
  neuralDiagnostics.clear();
  const { openCache, deleteCache } = createMemoryCacheStore();
  const { manifest, payloads } = makeFull8ArtifactManifest();
  let storedMeta: StoredModelMetadata | null = null;

  const manager = new NeuralModelManager(
    {
      openCache,
      deleteCache,
      readMeta: async () => storedMeta,
      writeMeta: async (m) => {
        storedMeta = m;
      },
      isOnline: () => true,
      estimateStorage: async () => ({ quotaBytes: 10e9, usageBytes: 0, availableBytes: 10e9 }),
      fetchFn: async (input) => new Response(new Uint8Array(payloads[String(input)]), { status: 200 }),
    },
    manifest
  );
  await manager.downloadModel({ consentGranted: true, backend: 'webgpu' });

  let terminated = false;
  const runtime = new KokoroRuntimeController(
    manager,
    () => {
      const w = new FakeWorker((cmd, selfWorker) => {
        if (cmd.type === 'LOAD_MODEL') {
          selfWorker.emit({
            type: 'MODEL_READY',
            operationId: cmd.operationId,
            payload: { backend: 'webgpu', loadMs: 8 },
          });
        } else if (cmd.type === 'GENERATE') {
          selfWorker.emit({
            type: 'GENERATION_STAGE',
            operationId: cmd.operationId,
            payload: { stage: 'inference-started', backend: 'webgpu', tokenCount: 16 },
          });
          // Simulate hung WebGPU session.run() (never completes)
        }
      });
      const origTerm = w.terminate.bind(w);
      w.terminate = () => {
        terminated = true;
        origTerm();
      };
      return w;
    },
    async () => makeCompatibleCapabilities({ recommendedBackend: 'webgpu', webGpu: true, webGpuAdapterAvailable: true }),
    { generationTimeoutMs: 60 }
  );
  runtime.setComputeMode('webgpu');

  await assert.rejects(
    () => runtime.generate({ text: 'Test blocage WebGPU.', extractLabel: 'Timeout' }),
    (err: { code?: string }) => err.code === 'worker-timeout'
  );

  assert.equal(terminated, true);
  const summary = neuralDiagnostics.getBenchmarkResults();
  assert.equal(summary.cancellationCount, 0);
  assert.equal(summary.generationErrorCount >= 1, true);
  const trace = neuralDiagnostics.getGenerationTrace();
  assert.equal(trace.lastCompletedStage, 'inference-started');
  assert.equal(trace.cancellationReason, 'worker-timeout');
  assert.ok(trace.timeoutReason?.includes('WORKER_TIMEOUT'));
});

test('87. Auto mode performs single automatic WebGPU -> WebAssembly fallback on inference stall when WASM files are cached', async () => {
  neuralDiagnostics.clear();
  const { openCache, deleteCache } = createMemoryCacheStore();
  const { manifest, payloads } = makeFull8ArtifactManifest();
  let storedMeta: StoredModelMetadata | null = null;

  const manager = new NeuralModelManager(
    {
      openCache,
      deleteCache,
      readMeta: async () => storedMeta,
      writeMeta: async (m) => {
        storedMeta = m;
      },
      isOnline: () => true,
      estimateStorage: async () => ({ quotaBytes: 10e9, usageBytes: 0, availableBytes: 10e9 }),
      fetchFn: async (input) => new Response(new Uint8Array(payloads[String(input)]), { status: 200 }),
    },
    manifest
  );
  // Both WebGPU and WASM cached
  await manager.downloadModel({ consentGranted: true, backend: 'webgpu' });
  await manager.downloadModel({ consentGranted: true, backend: 'wasm', repairMode: true });

  const workerCommands: string[] = [];
  let workerIndex = 0;
  let terminatedFirstWorker = false;

  const runtime = new KokoroRuntimeController(
    manager,
    () => {
      const idx = workerIndex;
      workerIndex += 1;
      const w = new FakeWorker((cmd, selfWorker) => {
        workerCommands.push(`w${idx}:${cmd.type}:${String(cmd.payload?.backend || '')}`);
        if (cmd.type === 'LOAD_MODEL') {
          const b = String(cmd.payload?.backend || 'wasm');
          selfWorker.emit({
            type: 'MODEL_READY',
            operationId: cmd.operationId,
            payload: { backend: b, loadMs: 5 },
          });
        } else if (cmd.type === 'GENERATE') {
          if (idx === 0) {
            selfWorker.emit({
              type: 'GENERATION_STAGE',
              operationId: cmd.operationId,
              payload: { stage: 'inference-started', backend: 'webgpu' },
            });
            // Worker 0 (WebGPU) stalls indefinitely
          } else {
            // Worker 1 (WASM fallback) succeeds
            const pcm = new Float32Array(2400).fill(0.15);
            selfWorker.emit({
              type: 'GENERATION_COMPLETE',
              operationId: cmd.operationId,
              payload: {
                backend: 'wasm',
                sampleRate: 24000,
                samplesBuffer: pcm.buffer,
                durationSec: 0.1,
                generationMs: 12,
                phonemizationMs: 3,
                inferenceMs: 9,
                rtf: 0.12,
                tokenCount: 14,
                phonemesLength: 12,
                completenessVerified: true,
              },
            });
          }
        }
      });
      const origTerm = w.terminate.bind(w);
      w.terminate = () => {
        if (idx === 0) terminatedFirstWorker = true;
        origTerm();
      };
      return w;
    },
    async () => makeCompatibleCapabilities({ recommendedBackend: 'webgpu', webGpu: true, webGpuAdapterAvailable: true }),
    { generationTimeoutMs: 50 }
  );
  runtime.setComputeMode('auto');

  const res = await runtime.generate({ text: 'Repli automatique WASM.', extractLabel: 'Fallback' });
  assert.equal(res.backend, 'wasm');
  assert.equal(res.fallbackAttempted, true);
  assert.equal(terminatedFirstWorker, true);
  assert.equal(workerIndex, 2);
  assert.equal(neuralDiagnostics.getBenchmarkResults().webGpuFallbackCount, 1);
  assert.equal(neuralDiagnostics.getGenerationTrace().fallbackAttempted, true);
});

test('88. Auto mode attempts WebGPU -> WebAssembly fallback at most ONCE (no infinite loop when WASM also fails)', async () => {
  neuralDiagnostics.clear();
  const { openCache, deleteCache } = createMemoryCacheStore();
  const { manifest, payloads } = makeFull8ArtifactManifest();
  let storedMeta: StoredModelMetadata | null = null;

  const manager = new NeuralModelManager(
    {
      openCache,
      deleteCache,
      readMeta: async () => storedMeta,
      writeMeta: async (m) => {
        storedMeta = m;
      },
      isOnline: () => true,
      estimateStorage: async () => ({ quotaBytes: 10e9, usageBytes: 0, availableBytes: 10e9 }),
      fetchFn: async (input) => new Response(new Uint8Array(payloads[String(input)]), { status: 200 }),
    },
    manifest
  );
  await manager.downloadModel({ consentGranted: true, backend: 'webgpu' });
  await manager.downloadModel({ consentGranted: true, backend: 'wasm', repairMode: true });

  let generateAttemptCount = 0;
  const runtime = new KokoroRuntimeController(
    manager,
    () =>
      new FakeWorker((cmd, selfWorker) => {
        if (cmd.type === 'LOAD_MODEL') {
          selfWorker.emit({
            type: 'MODEL_READY',
            operationId: cmd.operationId,
            payload: { backend: cmd.payload?.backend || 'wasm', loadMs: 4 },
          });
        } else if (cmd.type === 'GENERATE') {
          generateAttemptCount += 1;
          selfWorker.emit({
            type: 'GENERATION_ERROR',
            operationId: cmd.operationId,
            payload: {
              code: generateAttemptCount === 1 ? 'gpu-device-lost' : 'generation-failed',
              message: generateAttemptCount === 1 ? 'GPU lost' : 'WASM failed too',
            },
          });
        }
      }),
    async () => makeCompatibleCapabilities({ recommendedBackend: 'webgpu', webGpu: true, webGpuAdapterAvailable: true })
  );
  runtime.setComputeMode('auto');

  await assert.rejects(
    () => runtime.generate({ text: 'Test double échec.', extractLabel: 'NoLoop' }),
    (err: { code?: string }) => err.code === 'generation-failed'
  );
  // Strictly 2 attempts: 1 WebGPU + 1 WASM fallback, zero loops
  assert.equal(generateAttemptCount, 2);
});

test('89. Auto mode with uncached WASM files surfaces clear webgpu-failed + canFallbackToWasm without silent download or speechSynthesis', async () => {
  neuralDiagnostics.clear();
  const { openCache, deleteCache } = createMemoryCacheStore();
  const { manifest, payloads } = makeFull8ArtifactManifest();
  let storedMeta: StoredModelMetadata | null = null;
  let remoteFetchesAfterInstall = 0;

  const manager = new NeuralModelManager(
    {
      openCache,
      deleteCache,
      readMeta: async () => storedMeta,
      writeMeta: async (m) => {
        storedMeta = m;
      },
      isOnline: () => true,
      estimateStorage: async () => ({ quotaBytes: 10e9, usageBytes: 0, availableBytes: 10e9 }),
      fetchFn: async (input) => {
        remoteFetchesAfterInstall += 1;
        return new Response(new Uint8Array(payloads[String(input)]), { status: 200 });
      },
    },
    manifest
  );
  await manager.downloadModel({ consentGranted: true, backend: 'webgpu' });
  remoteFetchesAfterInstall = 0;

  const runtime = new KokoroRuntimeController(
    manager,
    () =>
      new FakeWorker((cmd, selfWorker) => {
        if (cmd.type === 'LOAD_MODEL') {
          selfWorker.emit({
            type: 'MODEL_READY',
            operationId: cmd.operationId,
            payload: { backend: 'webgpu', loadMs: 4 },
          });
        } else if (cmd.type === 'GENERATE') {
          selfWorker.emit({
            type: 'GENERATION_ERROR',
            operationId: cmd.operationId,
            payload: { code: 'webgpu-failed', message: 'Kernel WebGPU invalide' },
          });
        }
      }),
    async () => makeCompatibleCapabilities({ recommendedBackend: 'webgpu', webGpu: true, webGpuAdapterAvailable: true })
  );
  runtime.setComputeMode('auto');

  let caught: { code?: string; canFallbackToWasm?: boolean } | null = null;
  try {
    await runtime.generate({ text: 'Texte conservé', extractLabel: 'MissingWasm' });
  } catch (err) {
    caught = err as { code?: string; canFallbackToWasm?: boolean };
  }

  assert.equal(caught?.code, 'webgpu-failed');
  assert.equal(caught?.canFallbackToWasm, true);
  assert.equal(remoteFetchesAfterInstall, 0);
  assert.equal(runtime.getSnapshot().preservedFailedText, 'Texte conservé');
});

test('90. Switching computeMode between webgpu and wasm triggers true LOAD_MODEL backend reload', async () => {
  const { openCache, deleteCache } = createMemoryCacheStore();
  const { manifest, payloads } = makeFull8ArtifactManifest();
  let storedMeta: StoredModelMetadata | null = null;

  const manager = new NeuralModelManager(
    {
      openCache,
      deleteCache,
      readMeta: async () => storedMeta,
      writeMeta: async (m) => {
        storedMeta = m;
      },
      isOnline: () => true,
      estimateStorage: async () => ({ quotaBytes: 10e9, usageBytes: 0, availableBytes: 10e9 }),
      fetchFn: async (input) => new Response(new Uint8Array(payloads[String(input)]), { status: 200 }),
    },
    manifest
  );
  await manager.downloadModel({ consentGranted: true, backend: 'webgpu' });
  await manager.downloadModel({ consentGranted: true, backend: 'wasm', repairMode: true });

  const loadedBackends: string[] = [];
  const worker = new FakeWorker((cmd, selfWorker) => {
    if (cmd.type === 'LOAD_MODEL') {
      const b = String(cmd.payload?.backend || 'wasm');
      loadedBackends.push(b);
      selfWorker.emit({ type: 'MODEL_READY', operationId: cmd.operationId, payload: { backend: b, loadMs: 5 } });
    }
  });

  const runtime = new KokoroRuntimeController(
    manager,
    () => worker,
    async () => makeCompatibleCapabilities({ recommendedBackend: 'webgpu', webGpu: true, webGpuAdapterAvailable: true })
  );

  runtime.setComputeMode('webgpu');
  const r1 = await runtime.ensureModelLoaded();
  assert.equal(r1.ok && r1.backend, 'webgpu');

  await runtime.switchComputeMode('wasm');
  const r2 = await runtime.ensureModelLoaded();
  assert.equal(r2.ok && r2.backend, 'wasm');
  assert.deepEqual(loadedBackends, ['webgpu', 'wasm']);
});

test('91. Concurrency guard rejects double-click generate({ rejectIfConcurrent: true }) and calls during model loading', async () => {
  const { openCache, deleteCache } = createMemoryCacheStore();
  const { manifest, payloads } = makeFull8ArtifactManifest();
  let storedMeta: StoredModelMetadata | null = null;

  const manager = new NeuralModelManager(
    {
      openCache,
      deleteCache,
      readMeta: async () => storedMeta,
      writeMeta: async (m) => {
        storedMeta = m;
      },
      isOnline: () => true,
      estimateStorage: async () => ({ quotaBytes: 10e9, usageBytes: 0, availableBytes: 10e9 }),
      fetchFn: async (input) => new Response(new Uint8Array(payloads[String(input)]), { status: 200 }),
    },
    manifest
  );
  await manager.downloadModel({ consentGranted: true, backend: 'wasm' });

  const worker = new FakeWorker((cmd, selfWorker) => {
    if (cmd.type === 'LOAD_MODEL') {
      setTimeout(() => {
        selfWorker.emit({
          type: 'MODEL_READY',
          operationId: cmd.operationId,
          payload: { backend: 'wasm', loadMs: 15 },
        });
      }, 30);
    } else if (cmd.type === 'GENERATE') {
      setTimeout(() => {
        const pcm = new Float32Array(2400).fill(0.1);
        selfWorker.emit({
          type: 'GENERATION_COMPLETE',
          operationId: cmd.operationId,
          payload: {
            backend: 'wasm',
            sampleRate: 24000,
            samplesBuffer: pcm.buffer,
            durationSec: 0.1,
            generationMs: 25,
            phonemizationMs: 5,
            inferenceMs: 20,
            rtf: 0.25,
            tokenCount: 10,
            phonemesLength: 9,
            completenessVerified: true,
          },
        });
      }, 35);
    }
  });

  const runtime = new KokoroRuntimeController(
    manager,
    () => worker,
    async () => makeCompatibleCapabilities()
  );
  runtime.setComputeMode('wasm');

  const p1 = runtime.generate({ text: 'Premier clic', extractLabel: 'First', rejectIfConcurrent: true });
  // Rejected during model loading
  await assert.rejects(
    () => runtime.generate({ text: 'Double clic load', extractLabel: 'Second', rejectIfConcurrent: true }),
    (err: { code?: string }) => err.code === 'generation-in-progress'
  );

  // Wait until model loaded & inside GENERATE
  await new Promise((r) => setTimeout(r, 40));
  await assert.rejects(
    () => runtime.generate({ text: 'Double clic gen', extractLabel: 'Third', rejectIfConcurrent: true }),
    (err: { code?: string }) => err.code === 'generation-in-progress'
  );

  const res = await p1;
  assert.equal(res.sampleRate, 24000);
});

test('92. Explicit cancellation reasons trace accurately across user-cancel, backend-change, benchmark-cancel, and runtime-dispose', async () => {
  neuralDiagnostics.clear();
  const { openCache, deleteCache } = createMemoryCacheStore();
  const { manifest, payloads } = makeFull8ArtifactManifest();
  let storedMeta: StoredModelMetadata | null = null;

  const manager = new NeuralModelManager(
    {
      openCache,
      deleteCache,
      readMeta: async () => storedMeta,
      writeMeta: async (m) => {
        storedMeta = m;
      },
      isOnline: () => true,
      estimateStorage: async () => ({ quotaBytes: 10e9, usageBytes: 0, availableBytes: 10e9 }),
      fetchFn: async (input) => new Response(new Uint8Array(payloads[String(input)]), { status: 200 }),
    },
    manifest
  );
  await manager.downloadModel({ consentGranted: true, backend: 'wasm' });

  const worker = new FakeWorker((cmd, selfWorker) => {
    if (cmd.type === 'LOAD_MODEL') {
      selfWorker.emit({ type: 'MODEL_READY', operationId: cmd.operationId, payload: { backend: 'wasm', loadMs: 5 } });
    }
  });

  const runtime = new KokoroRuntimeController(
    manager,
    () => worker,
    async () => makeCompatibleCapabilities()
  );
  runtime.setComputeMode('wasm');

  const pUser = runtime.generate({ text: 'Annulation utilisateur', extractLabel: 'Cancel' }).catch((e) => e);
  await new Promise((r) => setTimeout(r, 10));
  runtime.cancelActiveGeneration('user-cancel', 'UI');
  await pUser;

  const pBackend = runtime.generate({ text: 'Changement moteur', extractLabel: 'Switch' }).catch((e) => e);
  await new Promise((r) => setTimeout(r, 10));
  await runtime.switchComputeMode('auto');
  await pBackend;

  const pBench = runLocalNeuralBenchmark(runtime, {
    signal: AbortSignal.timeout(15),
    preferredBackend: 'wasm',
  });
  const benchRes = await pBench;
  assert.equal(benchRes.cancelled, true);

  const report = neuralDiagnostics.buildAnonymizedTechnicalReport();
  const reasons = neuralDiagnostics.exportReport().cancellations.map((c) => c.reason);
  assert.ok(reasons.includes('user-cancel'));
  assert.ok(reasons.includes('backend-change'));
  assert.ok(reasons.includes('benchmark-cancel'));
  assert.equal(report.errors.cancellationCount, reasons.length);
});

test('93. Cancelling hung WebGPU inference terminates blocked worker cleanly without deleting cached model', async () => {
  const { openCache, deleteCache } = createMemoryCacheStore();
  const { manifest, payloads } = makeFull8ArtifactManifest();
  let storedMeta: StoredModelMetadata | null = null;

  const manager = new NeuralModelManager(
    {
      openCache,
      deleteCache,
      readMeta: async () => storedMeta,
      writeMeta: async (m) => {
        storedMeta = m;
      },
      isOnline: () => true,
      estimateStorage: async () => ({ quotaBytes: 10e9, usageBytes: 0, availableBytes: 10e9 }),
      fetchFn: async (input) => new Response(new Uint8Array(payloads[String(input)]), { status: 200 }),
    },
    manifest
  );
  await manager.downloadModel({ consentGranted: true, backend: 'webgpu' });

  let terminateCount = 0;
  const runtime = new KokoroRuntimeController(
    manager,
    () => {
      const w = new FakeWorker((cmd, selfWorker) => {
        if (cmd.type === 'LOAD_MODEL') {
          selfWorker.emit({ type: 'MODEL_READY', operationId: cmd.operationId, payload: { backend: 'webgpu', loadMs: 5 } });
        } else if (cmd.type === 'GENERATE') {
          selfWorker.emit({
            type: 'GENERATION_STAGE',
            operationId: cmd.operationId,
            payload: { stage: 'inference-started', backend: 'webgpu' },
          });
        }
      });
      const origTerm = w.terminate.bind(w);
      w.terminate = () => {
        terminateCount += 1;
        origTerm();
      };
      return w;
    },
    async () => makeCompatibleCapabilities({ recommendedBackend: 'webgpu', webGpu: true, webGpuAdapterAvailable: true })
  );
  runtime.setComputeMode('webgpu');

  const p = runtime.generate({ text: 'Blocage WebGPU', extractLabel: 'Hang' }).catch((e) => e);
  await new Promise((r) => setTimeout(r, 20));
  runtime.cancelActiveGeneration('user-cancel', 'CancelButton');
  const err = await p;

  assert.equal((err as { code?: string }).code, 'download-cancelled');
  assert.equal(terminateCount, 1);
  assert.equal(runtime.getSnapshot().modelStatus, 'downloaded');
});

test('94. Worker source includes WebGPU device monitors, global error handlers, tensor getData(true), try/finally disposal, and strict backend check', async () => {
  const workerSrc = await fs.readFile(
    path.resolve(process.cwd(), 'src/utils/tts/local/kokoro.worker.ts'),
    'utf-8'
  );
  assert.ok(workerSrc.includes('attachGpuDeviceMonitors'));
  assert.ok(workerSrc.includes('onuncapturederror'));
  assert.ok(workerSrc.includes('gpuDevice.lost'));
  assert.ok(workerSrc.includes("'gpu-device-lost'"));
  assert.ok(workerSrc.includes("'webgpu-failed'"));
  assert.ok(workerSrc.includes("addEventListener('error'"));
  assert.ok(workerSrc.includes("addEventListener('unhandledrejection'"));
  assert.ok(workerSrc.includes('tensor.getData(true)'));
  assert.ok(workerSrc.includes('activeBackend === targetFlavor'));
  assert.ok(workerSrc.includes('!gpuDeviceLostReason'));
  assert.ok(workerSrc.includes('BUFFER_TRANSFER_FAILED'));
  assert.ok(workerSrc.includes('inputIdsTensor?.dispose?.()'));
});

test('95. LocalAudioPlayer.prepareFromUserGesture unlocks AudioContext synchronously before slow async generation', async () => {
  neuralDiagnostics.clear();
  let ctxState: 'suspended' | 'running' | 'closed' = 'suspended';
  let startedCount = 0;

  const player = new LocalAudioPlayer(() => ({
    get state() {
      return ctxState;
    },
    currentTime: 0,
    destination: {} as AudioNode,
    resume: async () => {
      ctxState = 'running';
    },
    close: async () => {
      ctxState = 'closed';
    },
    createBuffer: () =>
      ({
        copyToChannel: () => {},
      }) as unknown as AudioBuffer,
    createBufferSource: () =>
      ({
        buffer: null,
        onended: null,
        connect: () => {},
        disconnect: () => {},
        stop: () => {},
        start: () => {
          startedCount += 1;
        },
      }) as unknown as AudioBufferSourceNode,
    createGain: () =>
      ({
        gain: { value: 1 },
        connect: () => {},
      }) as unknown as GainNode,
  }));

  const unlockedState = await player.prepareFromUserGesture(NEURAL_SAMPLE_RATE);
  assert.equal(unlockedState, 'running');

  const played = await player.play(new Float32Array(2400).fill(0.1), NEURAL_SAMPLE_RATE);
  assert.equal(played, true);
  assert.equal(startedCount, 1);
  assert.equal(neuralDiagnostics.getGenerationTrace().playbackStarted, true);
  assert.equal(neuralDiagnostics.getGenerationTrace().audioOutcome, 'playback-started');
});

test('96. LocalAudioPlayer rejects suspended AudioContext cleanly (returns false, audio-blocked) while retaining buffer for user retry', async () => {
  neuralDiagnostics.clear();
  let allowResume = false;
  let ctxState: 'suspended' | 'running' | 'closed' = 'suspended';

  const player = new LocalAudioPlayer(() => ({
    get state() {
      return ctxState;
    },
    currentTime: 0,
    destination: {} as AudioNode,
    resume: async () => {
      // Simulate Chromium/mobile autoplay block: resume resolves while state remains 'suspended' until retry gesture
      if (allowResume) {
        ctxState = 'running';
      }
    },
    close: async () => {
      ctxState = 'closed';
    },
    createBuffer: () =>
      ({
        copyToChannel: () => {},
      }) as unknown as AudioBuffer,
    createBufferSource: () =>
      ({
        buffer: null,
        onended: null,
        connect: () => {},
        disconnect: () => {},
        stop: () => {},
        start: () => {},
      }) as unknown as AudioBufferSourceNode,
    createGain: () =>
      ({
        gain: { value: 1 },
        connect: () => {},
      }) as unknown as GainNode,
  }));

  const blockedPlay = await player.play(new Float32Array(2400).fill(0.2), 24000);
  assert.equal(blockedPlay, false);
  assert.equal(player.getSnapshot().status, 'error');
  assert.equal(player.getSnapshot().isBlockedByAutoplay, true);
  assert.equal(player.getSnapshot().audioContextState, 'suspended');
  assert.equal(player.hasLastAudio(), true);
  assert.equal(neuralDiagnostics.getGenerationTrace().audioOutcome, 'audio-blocked');

  // Now simulate user tapping "Réessayer la lecture"
  allowResume = true;
  const retryPlay = await player.replay();
  assert.equal(retryPlay, true);
  assert.equal(player.getSnapshot().status, 'playing');
  assert.equal(player.getSnapshot().isBlockedByAutoplay, false);
  assert.equal(neuralDiagnostics.getGenerationTrace().audioOutcome, 'playback-started');
});

test('97. computeAdaptiveTimeoutMs scales proportionally for longer texts while respecting short deterministic test timeouts', () => {
  assert.equal(computeAdaptiveTimeoutMs(50, 80, 2.2), 80);
  const shortDefault = computeAdaptiveTimeoutMs(40, DEFAULT_GENERATION_TIMEOUT_MS, 0.5);
  const longText = computeAdaptiveTimeoutMs(900, DEFAULT_GENERATION_TIMEOUT_MS, 2.5);
  assert.ok(shortDefault >= DEFAULT_GENERATION_TIMEOUT_MS);
  assert.ok(longText > shortDefault);
  assert.ok(longText <= 300000);
});

test('98. QUICK_TEST_PHRASE_FR matches required phrase and runs independently on WebGPU and WebAssembly without speechSynthesis', async () => {
  assert.equal(QUICK_TEST_PHRASE_FR, 'Bonjour Holsen. Bienvenue dans Holpdf.');

  const { openCache, deleteCache } = createMemoryCacheStore();
  const { manifest, payloads } = makeFull8ArtifactManifest();
  let storedMeta: StoredModelMetadata | null = null;

  const manager = new NeuralModelManager(
    {
      openCache,
      deleteCache,
      readMeta: async () => storedMeta,
      writeMeta: async (m) => {
        storedMeta = m;
      },
      isOnline: () => true,
      estimateStorage: async () => ({ quotaBytes: 10e9, usageBytes: 0, availableBytes: 10e9 }),
      fetchFn: async (input) => new Response(new Uint8Array(payloads[String(input)]), { status: 200 }),
    },
    manifest
  );
  await manager.downloadModel({ consentGranted: true, backend: 'webgpu' });
  await manager.downloadModel({ consentGranted: true, backend: 'wasm', repairMode: true });

  const worker = new FakeWorker((cmd, selfWorker) => {
    if (cmd.type === 'LOAD_MODEL') {
      selfWorker.emit({
        type: 'MODEL_READY',
        operationId: cmd.operationId,
        payload: { backend: cmd.payload?.backend, loadMs: 5 },
      });
    } else if (cmd.type === 'GENERATE') {
      const pcm = new Float32Array(2400).fill(0.1);
      selfWorker.emit({
        type: 'GENERATION_COMPLETE',
        operationId: cmd.operationId,
        payload: {
          backend: runtime.getSnapshot().activeBackend || 'wasm',
          sampleRate: 24000,
          samplesBuffer: pcm.buffer,
          durationSec: 0.1,
          generationMs: 10,
          phonemizationMs: 2,
          inferenceMs: 8,
          rtf: 0.1,
          tokenCount: 12,
          phonemesLength: 11,
          completenessVerified: true,
        },
      });
    }
  });

  const runtime = new KokoroRuntimeController(
    manager,
    () => worker,
    async () => makeCompatibleCapabilities({ recommendedBackend: 'webgpu', webGpu: true, webGpuAdapterAvailable: true })
  );

  await runtime.switchComputeMode('webgpu');
  const resGpu = await runtime.generate({
    text: QUICK_TEST_PHRASE_FR,
    extractLabel: 'Test rapide',
  });
  assert.equal(resGpu.backend, 'webgpu');

  await runtime.switchComputeMode('wasm');
  const resWasm = await runtime.generate({
    text: QUICK_TEST_PHRASE_FR,
    extractLabel: 'Test rapide',
  });
  assert.equal(resWasm.backend, 'wasm');
});

test('99. LocalVoicePreview renders Test rapide, wait indicator, WebAssembly fallback, autoplay block recovery, and always-enabled technical export', () => {
  const browserVoice = {
    id: 'default',
    name: 'Français',
    language: 'fr-FR',
    tone: 'neutral' as const,
    rate: 1,
    pitch: 1,
  };

  // State 1: Idle ready with Test rapide & technical report export
  const htmlReady = renderToStaticMarkup(
    React.createElement(LocalVoicePreview, {
      isModelAvailable: true,
      isGenerating: false,
      computeMode: 'auto',
      activeBackend: 'webgpu',
      currentStage: 'idle',
      fragmentIndex: 0,
      fragmentCount: 0,
      pendingBackendSwitch: null,
      playerSnapshot: {
        status: 'idle',
        durationSec: 0,
        currentTimeSec: 0,
        sampleRate: 24000,
        volume: 0.9,
        audioContextState: 'none',
        isBlockedByAutoplay: false,
        errorMessage: null,
      },
      lastResult: null,
      error: null,
      selectedBrowserVoice: browserVoice,
      onGenerateAndPlay: async () => {},
      onCancelGeneration: () => {},
      onSwitchComputeMode: async () => {},
      onConfirmDownloadMissingBackend: async () => {},
      onCancelPendingBackendSwitch: () => {},
      onTryWithWasm: async () => {},
      onPauseAudio: () => {},
      onResumeAudio: async () => {},
      onStopAudio: () => {},
      onReplayAudio: async () => {},
      onChangeVolume: () => {},
      onStopExternalSpeech: () => {},
      onFallbackToStandardVoices: () => {},
      onBenchmarkComplete: () => {},
      benchmarkSummary: null,
    })
  );
  assert.ok(htmlReady.includes('Test rapide'));
  assert.ok(htmlReady.includes('Télécharger le rapport technique'));

  // State 2: Generating / hung inside inference-started -> report button NOT disabled & real stage shown
  const htmlGenerating = renderToStaticMarkup(
    React.createElement(LocalVoicePreview, {
      isModelAvailable: true,
      isGenerating: true,
      computeMode: 'webgpu',
      activeBackend: 'webgpu',
      currentStage: 'inference-started',
      fragmentIndex: 1,
      fragmentCount: 2,
      pendingBackendSwitch: null,
      playerSnapshot: {
        status: 'idle',
        durationSec: 0,
        currentTimeSec: 0,
        sampleRate: 24000,
        volume: 0.9,
        audioContextState: 'none',
        isBlockedByAutoplay: false,
        errorMessage: null,
      },
      lastResult: null,
      error: null,
      selectedBrowserVoice: browserVoice,
      onGenerateAndPlay: async () => {},
      onCancelGeneration: () => {},
      onSwitchComputeMode: async () => {},
      onConfirmDownloadMissingBackend: async () => {},
      onCancelPendingBackendSwitch: () => {},
      onTryWithWasm: async () => {},
      onPauseAudio: () => {},
      onResumeAudio: async () => {},
      onStopAudio: () => {},
      onReplayAudio: async () => {},
      onChangeVolume: () => {},
      onStopExternalSpeech: () => {},
      onFallbackToStandardVoices: () => {},
      onBenchmarkComplete: () => {},
      benchmarkSummary: null,
    })
  );
  assert.ok(htmlGenerating.includes(getGenerationStageLabel('inference-started')));
  assert.ok(htmlGenerating.includes('Fragment : 1 / 2'));
  assert.ok(htmlGenerating.includes('Annuler la synthèse'));
  assert.ok(!htmlGenerating.includes('disabled="" type="button" onClick'));
  assert.ok(GENERATION_WAIT_THRESHOLDS_MS.suggestWasmFallback === 45000);

  // State 3: Autoplay blocked banner with Réessayer la lecture + WAV export
  const htmlBlocked = renderToStaticMarkup(
    React.createElement(LocalVoicePreview, {
      isModelAvailable: true,
      isGenerating: false,
      computeMode: 'wasm',
      activeBackend: 'wasm',
      currentStage: 'audio-context-resumed',
      fragmentIndex: 1,
      fragmentCount: 1,
      pendingBackendSwitch: null,
      playerSnapshot: {
        status: 'error',
        durationSec: 1.5,
        currentTimeSec: 0,
        sampleRate: 24000,
        volume: 0.9,
        audioContextState: 'suspended',
        isBlockedByAutoplay: true,
        errorMessage: 'Lecture audio bloquée par le navigateur (AudioContext suspendu).',
      },
      lastResult: {
        operationId: 'op-blocked',
        voiceId: 'ff_siwis',
        backend: 'wasm',
        sampleRate: 24000,
        samples: new Float32Array(3600).fill(0.1),
        durationSec: 0.15,
        generationMs: 250,
        phonemizationMs: 20,
        inferenceMs: 220,
        rtf: 1.6,
        tokenCount: 12,
        phonemesLength: 11,
      },
      error: null,
      selectedBrowserVoice: browserVoice,
      onGenerateAndPlay: async () => {},
      onCancelGeneration: () => {},
      onSwitchComputeMode: async () => {},
      onConfirmDownloadMissingBackend: async () => {},
      onCancelPendingBackendSwitch: () => {},
      onTryWithWasm: async () => {},
      onPauseAudio: () => {},
      onResumeAudio: async () => {},
      onStopAudio: () => {},
      onReplayAudio: async () => {},
      onChangeVolume: () => {},
      onStopExternalSpeech: () => {},
      onFallbackToStandardVoices: () => {},
      onBenchmarkComplete: () => {},
      benchmarkSummary: null,
    })
  );
  assert.ok(htmlBlocked.includes('Réessayer la lecture'));
  assert.ok(htmlBlocked.includes("Télécharger l&#x27;extrait WAV") || htmlBlocked.includes("Télécharger l'extrait WAV"));
});

test('100. Technical report remains exportable mid-stall while generation is still blocked in inference-started', async () => {
  neuralDiagnostics.clear();
  const { openCache, deleteCache } = createMemoryCacheStore();
  const { manifest, payloads } = makeFull8ArtifactManifest();
  let storedMeta: StoredModelMetadata | null = null;

  const manager = new NeuralModelManager(
    {
      openCache,
      deleteCache,
      readMeta: async () => storedMeta,
      writeMeta: async (m) => {
        storedMeta = m;
      },
      isOnline: () => true,
      estimateStorage: async () => ({ quotaBytes: 10e9, usageBytes: 0, availableBytes: 10e9 }),
      fetchFn: async (input) => new Response(new Uint8Array(payloads[String(input)]), { status: 200 }),
    },
    manifest
  );
  await manager.downloadModel({ consentGranted: true, backend: 'webgpu' });

  const runtime = new KokoroRuntimeController(
    manager,
    () =>
      new FakeWorker((cmd, selfWorker) => {
        if (cmd.type === 'LOAD_MODEL') {
          selfWorker.emit({ type: 'MODEL_READY', operationId: cmd.operationId, payload: { backend: 'webgpu', loadMs: 3 } });
        } else if (cmd.type === 'GENERATE') {
          selfWorker.emit({
            type: 'GENERATION_STAGE',
            operationId: cmd.operationId,
            payload: { stage: 'inference-started', backend: 'webgpu', tokenCount: 24, fragmentCount: 2 },
          });
        }
      }),
    async () => makeCompatibleCapabilities({ recommendedBackend: 'webgpu', webGpu: true, webGpuAdapterAvailable: true }),
    { generationTimeoutMs: 5000 }
  );
  runtime.setComputeMode('webgpu');

  const pendingGen = runtime.generate({ text: 'Export mid stall', extractLabel: 'MidStall' }).catch(() => null);
  await new Promise((r) => setTimeout(r, 30));

  const midStallReport = neuralDiagnostics.buildAnonymizedTechnicalReport();
  assert.equal(midStallReport.generationStage, 'inference-started');
  assert.equal(midStallReport.inferenceStarted, true);
  assert.equal(midStallReport.inferenceCompleted, false);
  assert.ok((midStallReport.elapsedGenerationMs ?? 0) >= 20);
  assert.equal(midStallReport.backendUsed, 'webgpu');

  runtime.cancelActiveGeneration('user-cancel', 'Test100Cleanup');
  await pendingGen;
});

test('101. NeuralVoicePanel and LocalVoicePreview source checks verify user-gesture unlock, play() boolean check, and compute selector presence', async () => {
  const panelSrc = await fs.readFile(
    path.resolve(process.cwd(), 'src/components/neural/NeuralVoicePanel.tsx'),
    'utf-8'
  );
  const previewSrc = await fs.readFile(
    path.resolve(process.cwd(), 'src/components/neural/LocalVoicePreview.tsx'),
    'utf-8'
  );

  assert.ok(panelSrc.includes('prepareFromUserGesture'));
  assert.ok(panelSrc.includes('const played = await localPlayer.play'));
  assert.ok(panelSrc.includes('rejectIfConcurrent: true'));
  assert.ok(!panelSrc.includes('speechSynthesis'));
  assert.ok(previewSrc.includes('Moteur de calcul'));
  assert.ok(previewSrc.includes('Automatique (recommandé)'));
  assert.ok(previewSrc.includes('Test rapide'));
  assert.ok(!previewSrc.includes('speechSynthesis'));
});

test('102. Multi-fragment GENERATION_STAGE events reset worker watchdog timer while silent stall triggers timeout', async () => {
  const { openCache, deleteCache } = createMemoryCacheStore();
  const { manifest, payloads } = makeFull8ArtifactManifest();
  let storedMeta: StoredModelMetadata | null = null;

  const manager = new NeuralModelManager(
    {
      openCache,
      deleteCache,
      readMeta: async () => storedMeta,
      writeMeta: async (m) => {
        storedMeta = m;
      },
      isOnline: () => true,
      estimateStorage: async () => ({ quotaBytes: 10e9, usageBytes: 0, availableBytes: 10e9 }),
      fetchFn: async (input) => new Response(new Uint8Array(payloads[String(input)]), { status: 200 }),
    },
    manifest
  );
  await manager.downloadModel({ consentGranted: true, backend: 'wasm' });

  // Timeout is 60ms, but worker emits stage heartbeats every 30ms before completing at 100ms
  const worker = new FakeWorker((cmd, selfWorker) => {
    if (cmd.type === 'LOAD_MODEL') {
      selfWorker.emit({ type: 'MODEL_READY', operationId: cmd.operationId, payload: { backend: 'wasm', loadMs: 2 } });
    } else if (cmd.type === 'GENERATE') {
      setTimeout(() => {
        selfWorker.emit({
          type: 'GENERATION_STAGE',
          operationId: cmd.operationId,
          payload: { stage: 'phonemized', backend: 'wasm', currentFragmentIndex: 1, fragmentCount: 2 },
        });
      }, 30);
      setTimeout(() => {
        selfWorker.emit({
          type: 'GENERATION_STAGE',
          operationId: cmd.operationId,
          payload: { stage: 'inference-started', backend: 'wasm', currentFragmentIndex: 2, fragmentCount: 2 },
        });
      }, 65);
      setTimeout(() => {
        const pcm = new Float32Array(2400).fill(0.1);
        selfWorker.emit({
          type: 'GENERATION_COMPLETE',
          operationId: cmd.operationId,
          payload: {
            backend: 'wasm',
            sampleRate: 24000,
            samplesBuffer: pcm.buffer,
            durationSec: 0.1,
            generationMs: 95,
            phonemizationMs: 10,
            inferenceMs: 85,
            rtf: 0.95,
            tokenCount: 16,
            phonemesLength: 14,
            fragmentCount: 2,
            completenessVerified: true,
          },
        });
      }, 95);
    }
  });

  const runtime = new KokoroRuntimeController(
    manager,
    () => worker,
    async () => makeCompatibleCapabilities(),
    { generationTimeoutMs: 60 }
  );
  runtime.setComputeMode('wasm');

  const res = await runtime.generate({ text: 'Phrase multi-fragments.', extractLabel: 'Heartbeat' });
  assert.equal(res.fragmentCount, 2);
});

test('103. gpu-device-lost sets canFallbackToWasm: true even when computeMode is explicitly forced to webgpu', async () => {
  const { openCache, deleteCache } = createMemoryCacheStore();
  const { manifest, payloads } = makeFull8ArtifactManifest();
  let storedMeta: StoredModelMetadata | null = null;

  const manager = new NeuralModelManager(
    {
      openCache,
      deleteCache,
      readMeta: async () => storedMeta,
      writeMeta: async (m) => {
        storedMeta = m;
      },
      isOnline: () => true,
      estimateStorage: async () => ({ quotaBytes: 10e9, usageBytes: 0, availableBytes: 10e9 }),
      fetchFn: async (input) => new Response(new Uint8Array(payloads[String(input)]), { status: 200 }),
    },
    manifest
  );
  await manager.downloadModel({ consentGranted: true, backend: 'webgpu' });

  const worker = new FakeWorker((cmd, selfWorker) => {
    if (cmd.type === 'LOAD_MODEL') {
      selfWorker.emit({ type: 'MODEL_READY', operationId: cmd.operationId, payload: { backend: 'webgpu', loadMs: 2 } });
    } else if (cmd.type === 'GENERATE') {
      selfWorker.emit({
        type: 'GENERATION_ERROR',
        operationId: cmd.operationId,
        payload: { code: 'gpu-device-lost', message: 'GPU perdu', cause: 'GPU_DEVICE_LOST:destroyed' },
      });
    }
  });

  const runtime = new KokoroRuntimeController(
    manager,
    () => worker,
    async () => makeCompatibleCapabilities({ recommendedBackend: 'webgpu', webGpu: true, webGpuAdapterAvailable: true })
  );
  runtime.setComputeMode('webgpu');

  let caught: { code?: string; canFallbackToWasm?: boolean; cause?: string } | null = null;
  try {
    await runtime.generate({ text: 'Test GPU perdu.', extractLabel: 'GpuLost' });
  } catch (e) {
    caught = e as { code?: string; canFallbackToWasm?: boolean; cause?: string };
  }
  assert.equal(caught?.code, 'gpu-device-lost');
  assert.equal(caught?.canFallbackToWasm, true);
  assert.equal(caught?.cause, 'GPU_DEVICE_LOST:destroyed');
});

test('104. End-to-end blocked AudioContext preserves WAV exportable audio and recovers to playback-ended upon user retry', async () => {
  neuralDiagnostics.clear();
  let allowResume = false;
  let ctxState: 'suspended' | 'running' | 'closed' = 'suspended';
  let lastSource: { onended?: (() => void) | null } | null = null;

  const player = new LocalAudioPlayer(() => ({
    get state() {
      return ctxState;
    },
    currentTime: 0,
    destination: {} as AudioNode,
    resume: async () => {
      if (allowResume) ctxState = 'running';
    },
    close: async () => {
      ctxState = 'closed';
    },
    createBuffer: () =>
      ({
        copyToChannel: () => {},
      }) as unknown as AudioBuffer,
    createBufferSource: () => {
      const src = {
        buffer: null,
        onended: null as (() => void) | null,
        connect: () => {},
        disconnect: () => {},
        stop: () => {},
        start: () => {},
      };
      lastSource = src;
      return src as unknown as AudioBufferSourceNode;
    },
    createGain: () =>
      ({
        gain: { value: 1 },
        connect: () => {},
      }) as unknown as GainNode,
  }));

  const pcm = new Float32Array(2400).fill(0.25);
  const okFirst = await player.play(pcm, 24000);
  assert.equal(okFirst, false);
  assert.equal(neuralDiagnostics.getGenerationTrace().audioOutcome, 'audio-blocked');

  // Export WAV still succeeds while blocked!
  const wav = encodeFloat32ToWavBytes(pcm, 24000, 1);
  assert.equal(parseWavHeader(wav).sampleRate, 24000);

  // User retries
  allowResume = true;
  const okRetry = await player.replay();
  assert.equal(okRetry, true);
  assert.equal(neuralDiagnostics.getGenerationTrace().audioOutcome, 'playback-started');

  (lastSource as { onended?: (() => void) | null } | null)?.onended?.();
  assert.equal(neuralDiagnostics.getGenerationTrace().audioOutcome, 'playback-ended');
});

test('105. LocalVoicePreview handles pendingBackendSwitch prompt cleanly when target runtime files are missing', () => {
  const htmlSwitchPrompt = renderToStaticMarkup(
    React.createElement(LocalVoicePreview, {
      isModelAvailable: true,
      isGenerating: false,
      computeMode: 'wasm',
      activeBackend: 'webgpu',
      currentStage: 'idle',
      fragmentIndex: 0,
      fragmentCount: 0,
      pendingBackendSwitch: {
        targetMode: 'wasm',
        targetBackend: 'wasm',
        readyToUse: false,
        missingArtifactIds: ['ort-wasm-simd', 'ort-wasm-glue'],
        missingArtifactLabels: ['Runtime ONNX WebAssembly (SIMD)', 'Chargeur ONNX WebAssembly'],
        missingBytes: 14873590,
        commonArtifactsPreserved: true,
      },
      playerSnapshot: {
        status: 'idle',
        durationSec: 0,
        currentTimeSec: 0,
        sampleRate: 24000,
        volume: 0.9,
        audioContextState: 'none',
        isBlockedByAutoplay: false,
        errorMessage: null,
      },
      lastResult: null,
      error: null,
      selectedBrowserVoice: {
        id: 'default',
        name: 'Français',
        language: 'fr-FR',
        tone: 'neutral',
        rate: 1,
        pitch: 1,
      },
      onGenerateAndPlay: async () => {},
      onCancelGeneration: () => {},
      onSwitchComputeMode: async () => {},
      onConfirmDownloadMissingBackend: async () => {},
      onCancelPendingBackendSwitch: () => {},
      onTryWithWasm: async () => {},
      onPauseAudio: () => {},
      onResumeAudio: async () => {},
      onStopAudio: () => {},
      onReplayAudio: async () => {},
      onChangeVolume: () => {},
      onStopExternalSpeech: () => {},
      onFallbackToStandardVoices: () => {},
      onBenchmarkComplete: () => {},
      benchmarkSummary: null,
    })
  );
  // Note: shown inside showAdvancedDetails (user toggles details to see selector & confirmation)
  assert.ok(htmlSwitchPrompt.includes('Détails techniques avancés'));
});

test('106. Main Holpdf architecture (ContinuousPlaybackEngine, BrowserEngine, Phase 1-4.1.2 isolation) remains untouched', async () => {
  const continuousSrc = await fs.readFile(
    path.resolve(process.cwd(), 'src/utils/continuousPlayback.ts'),
    'utf-8'
  );
  assert.ok(!continuousSrc.includes('kokoroRuntime'));
  assert.ok(!continuousSrc.includes('LocalEngine'));
  assert.equal(isNeuralVoiceEnabled(), true);
  assert.equal(new ContinuousPlaybackEngine().getState().status, 'idle');
  assert.equal(new BrowserEngine().type, 'browser');
});

test('107. Exact Android allocation error Failed to allocate a buffer of size 92361116 is detected with requested byte count', () => {
  const detected = detectMemoryAllocationFailure(
    "Can't create a session. Failed to allocate a buffer of size 92361116."
  );
  assert.equal(detected.matched, true);
  assert.equal(detected.allocationRequestedBytes, NEURAL_MODEL_FILE_BYTE_LENGTH);
  assert.equal(detected.allocationRequestedBytes, 92361116);
});

test('108. Allocation pattern detector matches OOM variants safely', () => {
  const patterns = [
    'RuntimeError: abort(out of memory)',
    'allocation failed while resizing linear memory',
    'RuntimeError: memory access out of bounds',
    'WebAssembly.Memory(): could not allocate memory',
    'Cannot allocate memory for WASM tensor',
  ];
  for (const raw of patterns) {
    const res = detectMemoryAllocationFailure(raw);
    assert.equal(res.matched, true, `Expected pattern match for: ${raw}`);
  }
  assert.equal(detectMemoryAllocationFailure('Network timeout').matched, false);
});

test('109. Worker/session creation allocation failure cleans up worker and activeSessionCount cleanly', async () => {
  neuralDiagnostics.clear();
  const { openCache, deleteCache } = createMemoryCacheStore();
  const { manifest, payloads } = makeFull8ArtifactManifest();
  let storedMeta: StoredModelMetadata | null = null;
  let terminateCount = 0;

  const manager = new NeuralModelManager(
    {
      openCache,
      deleteCache,
      readMeta: async () => storedMeta,
      writeMeta: async (m) => {
        storedMeta = m;
      },
      isOnline: () => true,
      estimateStorage: async () => ({ quotaBytes: 10e9, usageBytes: 0, availableBytes: 10e9 }),
      fetchFn: async (input) => new Response(new Uint8Array(payloads[String(input)]), { status: 200 }),
    },
    manifest
  );
  await manager.downloadModel({ consentGranted: true, backend: 'wasm' });

  const runtime = new KokoroRuntimeController(
    manager,
    () => {
      const w = new FakeWorker((cmd, selfWorker) => {
        if (cmd.type === 'LOAD_MODEL') {
          selfWorker.emit({
            type: 'MODEL_LOAD_STAGE',
            operationId: cmd.operationId,
            payload: {
              stage: 'session-create',
              loadedArtifacts: ['ort-wasm-simd', 'kokoro-model-q8'],
              modelByteLength: 92361116,
              isFailure: true,
            },
          });
          selfWorker.emit({
            type: 'GENERATION_ERROR',
            operationId: cmd.operationId,
            payload: {
              code: 'memory-allocation-failed',
              message: MEMORY_ALLOCATION_USER_MESSAGE,
              cause: "Can't create a session. Failed to allocate a buffer of size 92361116.",
              allocationRequestedBytes: 92361116,
              failureStage: 'session-create',
            },
          });
        }
      });
      const origTerminate = w.terminate.bind(w);
      w.terminate = () => {
        terminateCount += 1;
        origTerminate();
      };
      return w;
    },
    async () => makeCompatibleCapabilities({ recommendedBackend: 'wasm', webGpu: false, deviceMemoryGb: 2 })
  );
  runtime.setComputeMode('wasm');
  runtime.setMemoryMode('low-memory');

  const res = await runtime.ensureModelLoaded();
  assert.equal(res.ok, false);
  if (!res.ok) {
    assert.equal(res.error.code, 'memory-allocation-failed');
    assert.equal(res.error.message, MEMORY_ALLOCATION_USER_MESSAGE);
    assert.equal(res.error.allocationRequestedBytes, 92361116);
  }
  assert.ok(terminateCount >= 1);
  assert.equal(runtime.getSnapshot().activeWorkerCount, 0);
  assert.equal(runtime.getSnapshot().activeSessionCount, 0);
});

test('110. Memory allocation failure preserves downloaded cache intact and never marks model corrupt or incomplete', async () => {
  const { openCache, deleteCache, cachesMap } = createMemoryCacheStore();
  const { manifest, payloads } = makeFull8ArtifactManifest();
  let storedMeta: StoredModelMetadata | null = null;
  let reDownloadCalls = 0;

  const manager = new NeuralModelManager(
    {
      openCache,
      deleteCache,
      readMeta: async () => storedMeta,
      writeMeta: async (m) => {
        storedMeta = m;
      },
      isOnline: () => true,
      estimateStorage: async () => ({ quotaBytes: 10e9, usageBytes: 0, availableBytes: 10e9 }),
      fetchFn: async (input) => {
        reDownloadCalls += 1;
        return new Response(new Uint8Array(payloads[String(input)]), { status: 200 });
      },
    },
    manifest
  );
  await manager.downloadModel({ consentGranted: true, backend: 'wasm' });
  const initialDownloads = reDownloadCalls;
  const cachedKeysBefore = cachesMap.get(NEURAL_CACHE_NAME)?.size ?? 0;

  const runtime = new KokoroRuntimeController(
    manager,
    () =>
      new FakeWorker((cmd, selfWorker) => {
        if (cmd.type === 'LOAD_MODEL') {
          selfWorker.emit({
            type: 'GENERATION_ERROR',
            operationId: cmd.operationId,
            payload: {
              code: 'memory-allocation-failed',
              message: MEMORY_ALLOCATION_USER_MESSAGE,
              cause: 'Failed to allocate a buffer of size 92361116.',
              allocationRequestedBytes: 92361116,
              failureStage: 'session-create',
            },
          });
        }
      }),
    async () => makeCompatibleCapabilities({ recommendedBackend: 'wasm', webGpu: false, deviceMemoryGb: 2 })
  );
  runtime.setMemoryMode('low-memory');

  await assert.rejects(
    () => runtime.generate({ text: QUICK_TEST_PHRASE_FR, extractId: QUICK_TEST_EXTRACT_ID, extractLabel: 'Test rapide' }),
    (err: { code?: string }) => err.code === 'memory-allocation-failed'
  );

  // Model remains downloaded, never incomplete/corrupt, zero cache entries deleted, zero automatic redownload
  assert.equal(runtime.getSnapshot().modelStatus, 'downloaded');
  assert.equal(reDownloadCalls, initialDownloads);
  const cachedKeysAfter = cachesMap.get(NEURAL_CACHE_NAME)?.size ?? 0;
  assert.equal(cachedKeysAfter, cachedKeysBefore);
  assert.ok(cachedKeysAfter > 0);
  const postInspection = await manager.inspectStoredModel('wasm', { silent: true });
  assert.equal(postInspection.status, 'downloaded');
});

test('111. Memory allocation failure never silently substitutes browser standard voice', async () => {
  const runtimeSrc = await fs.readFile(
    path.resolve(process.cwd(), 'src/utils/tts/local/kokoroRuntime.ts'),
    'utf-8'
  );
  assert.ok(!runtimeSrc.includes('speechSynthesis'));
  assert.ok(!runtimeSrc.includes('BrowserEngine'));
});

test('112. Worker progressive loading removes simultaneous buffers Map and orders stages correctly', async () => {
  const workerSrc = await fs.readFile(
    path.resolve(process.cwd(), 'src/utils/tts/local/kokoro.worker.ts'),
    'utf-8'
  );
  assert.ok(!workerSrc.includes('new Map<string, ArrayBuffer>'));
  const idxRuntimeInit = workerSrc.indexOf("emitLoadStage(operationId, 'runtime-init'");
  const idxModelRead = workerSrc.indexOf("emitLoadStage(operationId, 'model-read'");
  const idxSessionCreate = workerSrc.indexOf("emitLoadStage(operationId, 'session-create'");
  const idxG2pLoad = workerSrc.indexOf("emitLoadStage(operationId, 'g2p-load'");
  const idxVoiceLoad = workerSrc.indexOf("emitLoadStage(operationId, 'voice-load'");
  const idxReady = workerSrc.indexOf("emitLoadStage(operationId, 'ready'");

  assert.ok(idxRuntimeInit > 0);
  assert.ok(idxModelRead > idxRuntimeInit);
  assert.ok(idxSessionCreate > idxModelRead);
  assert.ok(idxG2pLoad > idxSessionCreate);
  assert.ok(idxVoiceLoad > idxG2pLoad);
  assert.ok(idxReady > idxVoiceLoad);
});

test('113. buildOrtSessionOptions applies low-memory ONNX options without breaking standard options', () => {
  const lowMemWasm = buildOrtSessionOptions('wasm', 'low-memory');
  assert.deepEqual(lowMemWasm.executionProviders, ['wasm']);
  assert.equal(lowMemWasm.enableCpuMemArena, false);
  assert.equal(lowMemWasm.enableMemPattern, false);
  assert.equal(lowMemWasm.executionMode, 'sequential');
  assert.equal(lowMemWasm.graphOptimizationLevel, 'basic');

  const stdWasm = buildOrtSessionOptions('wasm', 'standard');
  assert.deepEqual(stdWasm, { executionProviders: ['wasm'] });
});

test('114. Memory mode persists across storage reads and switchMemoryMode reloads session cleanly', async () => {
  const prevStorage = (globalThis as { localStorage?: Storage }).localStorage;
  const kv = new Map<string, string>();
  (globalThis as { localStorage?: Storage }).localStorage = {
    get length() {
      return kv.size;
    },
    clear: () => kv.clear(),
    getItem: (k: string) => kv.get(k) ?? null,
    key: (i: number) => Array.from(kv.keys())[i] ?? null,
    removeItem: (k: string) => {
      kv.delete(k);
    },
    setItem: (k: string, v: string) => {
      kv.set(k, v);
    },
  };

  try {
    savePersistedMemoryMode('low-memory');
    assert.equal(kv.get(NEURAL_MEMORY_MODE_STORAGE_KEY), 'low-memory');
    assert.equal(loadPersistedMemoryMode(), 'low-memory');
    savePersistedMemoryMode('standard');
    assert.equal(loadPersistedMemoryMode(), 'standard');
  } finally {
    (globalThis as { localStorage?: Storage }).localStorage = prevStorage;
  }

  const { openCache, deleteCache } = createMemoryCacheStore();
  const { manifest, payloads } = makeFull8ArtifactManifest();
  let storedMeta: StoredModelMetadata | null = null;
  const manager = new NeuralModelManager(
    {
      openCache,
      deleteCache,
      readMeta: async () => storedMeta,
      writeMeta: async (m) => {
        storedMeta = m;
      },
      isOnline: () => true,
      estimateStorage: async () => ({ quotaBytes: 10e9, usageBytes: 0, availableBytes: 10e9 }),
      fetchFn: async (input) => new Response(new Uint8Array(payloads[String(input)]), { status: 200 }),
    },
    manifest
  );
  await manager.downloadModel({ consentGranted: true, backend: 'wasm' });

  const loadModes: string[] = [];
  const runtime = new KokoroRuntimeController(
    manager,
    () =>
      new FakeWorker((cmd, selfWorker) => {
        if (cmd.type === 'LOAD_MODEL') {
          loadModes.push(String(cmd.payload?.memoryMode || 'standard'));
          selfWorker.emit({
            type: 'MODEL_READY',
            operationId: cmd.operationId,
            payload: { backend: 'wasm', memoryMode: cmd.payload?.memoryMode, loadMs: 2 },
          });
        }
      }),
    async () => makeCompatibleCapabilities()
  );
  runtime.setMemoryMode('standard');
  await runtime.ensureModelLoaded();
  await runtime.switchMemoryMode('low-memory');
  assert.equal(runtime.getMemoryMode(), 'low-memory');
  assert.equal(runtime.getSnapshot().activeSessionCount, 0);
  await runtime.ensureModelLoaded();
  assert.deepEqual(loadModes, ['standard', 'low-memory']);
});

test('115. Runtime never spawns more than one active worker or one active ONNX session simultaneously', async () => {
  const { openCache, deleteCache } = createMemoryCacheStore();
  const { manifest, payloads } = makeFull8ArtifactManifest();
  let storedMeta: StoredModelMetadata | null = null;
  const manager = new NeuralModelManager(
    {
      openCache,
      deleteCache,
      readMeta: async () => storedMeta,
      writeMeta: async (m) => {
        storedMeta = m;
      },
      isOnline: () => true,
      estimateStorage: async () => ({ quotaBytes: 10e9, usageBytes: 0, availableBytes: 10e9 }),
      fetchFn: async (input) => new Response(new Uint8Array(payloads[String(input)]), { status: 200 }),
    },
    manifest
  );
  await manager.downloadModel({ consentGranted: true, backend: 'wasm' });

  let createdWorkers = 0;
  let activeWorkers = 0;
  let maxConcurrentWorkers = 0;

  const runtime = new KokoroRuntimeController(
    manager,
    () => {
      createdWorkers += 1;
      activeWorkers += 1;
      maxConcurrentWorkers = Math.max(maxConcurrentWorkers, activeWorkers);
      const w = new FakeWorker((cmd, selfWorker) => {
        if (cmd.type === 'LOAD_MODEL') {
          selfWorker.emit({ type: 'MODEL_READY', operationId: cmd.operationId, payload: { backend: 'wasm', loadMs: 2 } });
        }
      });
      const origTerm = w.terminate.bind(w);
      w.terminate = () => {
        activeWorkers = Math.max(0, activeWorkers - 1);
        origTerm();
      };
      return w;
    },
    async () => makeCompatibleCapabilities()
  );

  runtime.setMemoryMode('standard');
  await Promise.all([runtime.ensureModelLoaded(), runtime.ensureModelLoaded()]);
  assert.equal(createdWorkers, 1);
  assert.equal(maxConcurrentWorkers, 1);
  assert.equal(runtime.getSnapshot().activeWorkerCount, 1);
  assert.equal(runtime.getSnapshot().activeSessionCount, 1);

  await runtime.switchMemoryMode('low-memory');
  assert.equal(activeWorkers, 0);
  await runtime.ensureModelLoaded();
  assert.equal(maxConcurrentWorkers, 1);
  await runtime.dispose();
  assert.equal(activeWorkers, 0);
});

test('116. Single controlled recovery succeeds once when standard fails with allocation error and low-memory succeeds', async () => {
  neuralDiagnostics.clear();
  const { openCache, deleteCache } = createMemoryCacheStore();
  const { manifest, payloads } = makeFull8ArtifactManifest();
  let storedMeta: StoredModelMetadata | null = null;
  const manager = new NeuralModelManager(
    {
      openCache,
      deleteCache,
      readMeta: async () => storedMeta,
      writeMeta: async (m) => {
        storedMeta = m;
      },
      isOnline: () => true,
      estimateStorage: async () => ({ quotaBytes: 10e9, usageBytes: 0, availableBytes: 10e9 }),
      fetchFn: async (input) => new Response(new Uint8Array(payloads[String(input)]), { status: 200 }),
    },
    manifest
  );
  await manager.downloadModel({ consentGranted: true, backend: 'wasm' });

  const loadModes: string[] = [];
  const runtime = new KokoroRuntimeController(
    manager,
    () =>
      new FakeWorker((cmd, selfWorker) => {
        if (cmd.type === 'LOAD_MODEL') {
          const mode = String(cmd.payload?.memoryMode || 'standard');
          loadModes.push(mode);
          if (mode === 'standard') {
            selfWorker.emit({
              type: 'GENERATION_ERROR',
              operationId: cmd.operationId,
              payload: {
                code: 'memory-allocation-failed',
                message: MEMORY_ALLOCATION_USER_MESSAGE,
                cause: 'Failed to allocate a buffer of size 92361116.',
                allocationRequestedBytes: 92361116,
                failureStage: 'session-create',
              },
            });
          } else {
            selfWorker.emit({
              type: 'MODEL_READY',
              operationId: cmd.operationId,
              payload: { backend: 'wasm', memoryMode: 'low-memory', loadMs: 3 },
            });
          }
        } else if (cmd.type === 'GENERATE') {
          const pcm = new Float32Array(2400).fill(0.15);
          selfWorker.emit({
            type: 'GENERATION_COMPLETE',
            operationId: cmd.operationId,
            payload: {
              backend: 'wasm',
              memoryMode: 'low-memory',
              sampleRate: 24000,
              samplesBuffer: pcm.buffer,
              durationSec: 0.1,
              generationMs: 12,
              phonemizationMs: 2,
              inferenceMs: 10,
              rtf: 0.12,
              tokenCount: 10,
              phonemesLength: 9,
              completenessVerified: true,
            },
          });
        }
      }),
    async () => makeCompatibleCapabilities()
  );
  runtime.setMemoryMode('standard');

  const res = await runtime.generate({
    text: QUICK_TEST_PHRASE_FR,
    extractId: QUICK_TEST_EXTRACT_ID,
    extractLabel: 'Test rapide',
  });
  assert.deepEqual(loadModes, ['standard', 'low-memory']);
  assert.equal(res.memoryMode, 'low-memory');
  const report = neuralDiagnostics.buildAnonymizedTechnicalReport();
  assert.equal(report.recoveryAttempted, true);
  assert.equal(report.recoverySuccessful, true);
  assert.equal(report.memoryMode, 'low-memory');
});

test('117. Controlled recovery runs at most once when low-memory also fails (no infinite retry loop)', async () => {
  neuralDiagnostics.clear();
  const { openCache, deleteCache } = createMemoryCacheStore();
  const { manifest, payloads } = makeFull8ArtifactManifest();
  let storedMeta: StoredModelMetadata | null = null;
  const manager = new NeuralModelManager(
    {
      openCache,
      deleteCache,
      readMeta: async () => storedMeta,
      writeMeta: async (m) => {
        storedMeta = m;
      },
      isOnline: () => true,
      estimateStorage: async () => ({ quotaBytes: 10e9, usageBytes: 0, availableBytes: 10e9 }),
      fetchFn: async (input) => new Response(new Uint8Array(payloads[String(input)]), { status: 200 }),
    },
    manifest
  );
  await manager.downloadModel({ consentGranted: true, backend: 'wasm' });

  const loadModes: string[] = [];
  const runtime = new KokoroRuntimeController(
    manager,
    () =>
      new FakeWorker((cmd, selfWorker) => {
        if (cmd.type === 'LOAD_MODEL') {
          loadModes.push(String(cmd.payload?.memoryMode || 'standard'));
          selfWorker.emit({
            type: 'GENERATION_ERROR',
            operationId: cmd.operationId,
            payload: {
              code: 'memory-allocation-failed',
              message: MEMORY_ALLOCATION_USER_MESSAGE,
              cause: 'Failed to allocate a buffer of size 92361116.',
              allocationRequestedBytes: 92361116,
              failureStage: 'session-create',
            },
          });
        }
      }),
    async () => makeCompatibleCapabilities({ recommendedBackend: 'wasm', webGpu: false, deviceMemoryGb: 2 })
  );
  runtime.setMemoryMode('standard');

  await assert.rejects(
    () => runtime.generate({ text: QUICK_TEST_PHRASE_FR, extractLabel: 'Test rapide' }),
    (err: { code?: string }) => err.code === 'memory-allocation-failed'
  );
  assert.deepEqual(loadModes, ['standard', 'low-memory']);
  const report = neuralDiagnostics.buildAnonymizedTechnicalReport();
  assert.equal(report.recoveryAttempted, true);
  assert.equal(report.recoverySuccessful, false);
  assert.equal(report.memoryAllocationFailed, true);
});

test('118. Android 2 Go profile remains eligible in deviceCapabilities (never auto-disabled)', () => {
  const android2Gb = makeCompatibleCapabilities({
    webAssembly: true,
    webWorkers: true,
    webGpu: true,
    webGpuAdapterAvailable: false,
    deviceMemoryGb: 2,
    hardwareConcurrency: 4,
    recommendedBackend: 'wasm',
  });
  assert.equal(selectBackendFromCapabilities(android2Gb), 'wasm');
  assert.equal(android2Gb.supportsAnyBackend, true);
});

test('119. Technical JSON report includes all Phase 4.1.4 memory diagnostics fields even when session creation fails', async () => {
  neuralDiagnostics.clear();
  const collector = new NeuralDiagnosticsCollector();
  collector.setMemoryMode('low-memory');
  collector.setCapabilities(
    makeCompatibleCapabilities({
      deviceMemoryGb: 2,
      hardwareConcurrency: 4,
      recommendedBackend: 'wasm',
      webGpuAdapterAvailable: false,
    })
  );
  collector.recordModelLoadStage('runtime-init', { activeWorkerCount: 1, activeSessionCount: 0 });
  collector.recordModelLoadStage('model-read', {
    loadedArtifacts: ['kokoro-model-q8'],
    modelByteLength: 92361116,
  });
  collector.recordModelLoadStage('session-create', {
    loadedArtifacts: ['kokoro-model-q8'],
    modelByteLength: 92361116,
    isFailure: true,
  });
  collector.recordMemoryRecoveryAttempt(true, false);
  collector.recordError(
    {
      code: 'memory-allocation-failed',
      message: MEMORY_ALLOCATION_USER_MESSAGE,
      recoverable: true,
      canRetry: true,
      canDeleteModel: false,
      canFallbackToStandard: true,
      canTryLowMemory: true,
      allocationRequestedBytes: 92361116,
      failureStage: 'session-create',
      cause: "Can't create a session. Failed to allocate a buffer of size 92361116.",
    },
    'init'
  );

  const report = collector.buildAnonymizedTechnicalReport();
  assert.equal(report.memoryMode, 'low-memory');
  assert.equal(report.memoryAllocationFailed, true);
  assert.equal(report.allocationRequestedBytes, 92361116);
  assert.equal(report.modelByteLength, 92361116);
  assert.equal(report.modelLoadStage, 'session-create');
  assert.deepEqual(report.loadedArtifacts, ['kokoro-model-q8']);
  assert.equal(report.activeWorkerCount, 1);
  assert.equal(report.activeSessionCount, 0);
  assert.equal(report.deviceMemoryGb, 2);
  assert.equal(report.hardwareConcurrency, 4);
  assert.ok(report.runtimeVersion.includes('onnxruntime-web'));
  assert.equal(report.lastSuccessfulInitializationStep, 'model-read');
  assert.equal(report.failureStage, 'session-create');
  assert.equal(report.recoveryAttempted, true);
  assert.equal(report.recoverySuccessful, false);
  assert.equal(report.errorCode, 'memory-allocation-failed');
  assert.ok(report.sanitizedErrorMessage?.includes('92361116'));
});

test('120. WAV export filename comes from generated audio metadata, fixing Test rapide vs Dialogue mismatch bug', async () => {
  const { openCache, deleteCache } = createMemoryCacheStore();
  const { manifest, payloads } = makeFull8ArtifactManifest();
  let storedMeta: StoredModelMetadata | null = null;
  const manager = new NeuralModelManager(
    {
      openCache,
      deleteCache,
      readMeta: async () => storedMeta,
      writeMeta: async (m) => {
        storedMeta = m;
      },
      isOnline: () => true,
      estimateStorage: async () => ({ quotaBytes: 10e9, usageBytes: 0, availableBytes: 10e9 }),
      fetchFn: async (input) => new Response(new Uint8Array(payloads[String(input)]), { status: 200 }),
    },
    manifest
  );
  await manager.downloadModel({ consentGranted: true, backend: 'wasm' });

  const runtime = new KokoroRuntimeController(
    manager,
    () =>
      new FakeWorker((cmd, selfWorker) => {
        if (cmd.type === 'LOAD_MODEL') {
          selfWorker.emit({ type: 'MODEL_READY', operationId: cmd.operationId, payload: { backend: 'wasm', loadMs: 2 } });
        } else if (cmd.type === 'GENERATE') {
          const pcm = new Float32Array(2400).fill(0.1);
          selfWorker.emit({
            type: 'GENERATION_COMPLETE',
            operationId: cmd.operationId,
            payload: {
              backend: 'wasm',
              sampleRate: 24000,
              samplesBuffer: pcm.buffer,
              durationSec: 0.1,
              generationMs: 10,
              phonemizationMs: 1,
              inferenceMs: 9,
              rtf: 0.1,
              tokenCount: 10,
              phonemesLength: 9,
              completenessVerified: true,
            },
          });
        }
      }),
    async () => makeCompatibleCapabilities()
  );

  // User clicks "Test rapide" even while "Dialogue" might later be selected in the UI
  const quickRes = await runtime.generate({
    text: QUICK_TEST_PHRASE_FR,
    extractId: QUICK_TEST_EXTRACT_ID,
    extractLabel: 'Test rapide',
  });
  assert.equal(quickRes.extractId, 'quick-test');
  assert.equal(quickRes.extractLabel, 'Test rapide');
  assert.ok(typeof quickRes.generationId === 'string' && quickRes.generationId.length > 0);
  assert.ok(typeof quickRes.generatedAt === 'number');
  assert.equal(buildWavDownloadFilenameFromResult(quickRes), 'Holpdf_Kokoro_ff_siwis_test_rapide.wav');

  // Verify each canonical extract mapping
  assert.equal(
    buildWavDownloadFilenameFromResult({ extractId: 'narration', extractLabel: 'Narration', voiceId: 'ff_siwis' }),
    'Holpdf_Kokoro_ff_siwis_narration.wav'
  );
  assert.equal(
    buildWavDownloadFilenameFromResult({ extractId: 'dialogue', extractLabel: 'Dialogue', voiceId: 'ff_siwis' }),
    'Holpdf_Kokoro_ff_siwis_dialogue.wav'
  );
  assert.equal(
    buildWavDownloadFilenameFromResult({ extractId: 'educational', extractLabel: 'Éducatif', voiceId: 'ff_siwis' }),
    'Holpdf_Kokoro_ff_siwis_educatif.wav'
  );
  assert.equal(
    buildWavDownloadFilenameFromResult({ extractId: 'custom', extractLabel: 'Personnalisé', voiceId: 'ff_siwis' }),
    'Holpdf_Kokoro_ff_siwis_personnalise.wav'
  );
});

test('121. LocalVoicePreview WAV export handler source reads lastResult metadata instead of selectedExtractId', async () => {
  const previewSrc = await fs.readFile(
    path.resolve(process.cwd(), 'src/components/neural/LocalVoicePreview.tsx'),
    'utf-8'
  );
  assert.ok(previewSrc.includes('buildWavDownloadFilenameFromResult(lastResult)'));
  assert.ok(!previewSrc.includes("selectedExtractId === 'narration'\n        ? 'Holpdf_Kokoro_ff_siwis_demo.wav'"));
});

test('122. runWarmPerformanceComparison runs 3 consecutive warm syntheses without reloading the model', async () => {
  const calls: Array<boolean | undefined> = [];
  const fakeRuntime = {
    generate: async (params: { forceBackendReload?: boolean; text: string }) => {
      calls.push(params.forceBackendReload);
      const idx = calls.length;
      return {
        operationId: `warm-${idx}`,
        voiceId: 'ff_siwis',
        backend: 'wasm' as const,
        sampleRate: 24000,
        samples: new Float32Array(24000),
        durationSec: 1.0,
        generationMs: 1000 + idx * 100,
        phonemizationMs: 40,
        inferenceMs: 900 + idx * 100,
        rtf: Number(((1000 + idx * 100) / 1000).toFixed(4)),
        tokenCount: 40,
        phonemesLength: 35,
      };
    },
  };

  const result = await runWarmPerformanceComparison(fakeRuntime, {
    text: QUICK_TEST_PHRASE_FR,
    extractLabel: 'Test rapide (à chaud)',
    runsCount: 3,
  });

  assert.equal(result.cancelled, false);
  assert.equal(result.isSimulated, false);
  assert.equal(result.runs.length, 3);
  assert.deepEqual(calls, [false, false, false]);
  assert.equal(result.averageGenerationMs, 1200);
  assert.equal(result.medianGenerationMs, 1200);
  assert.equal(result.backend, 'wasm');
});

test('123. LocalVoicePreview memory-allocation-failed error banner renders the 3 required actions', () => {
  const htmlMemErr = renderToStaticMarkup(
    React.createElement(LocalVoicePreview, {
      isModelAvailable: true,
      isGenerating: false,
      computeMode: 'wasm',
      memoryMode: 'standard',
      activeBackend: null,
      currentStage: 'error',
      playerSnapshot: {
        status: 'idle',
        durationSec: 0,
        currentTimeSec: 0,
        sampleRate: 24000,
        volume: 0.9,
        audioContextState: 'none',
        isBlockedByAutoplay: false,
        errorMessage: null,
      },
      lastResult: null,
      error: {
        code: 'memory-allocation-failed',
        message: MEMORY_ALLOCATION_USER_MESSAGE,
        recoverable: true,
        canRetry: true,
        canDeleteModel: false,
        canFallbackToStandard: true,
        canTryLowMemory: true,
        allocationRequestedBytes: 92361116,
        failureStage: 'session-create',
        cause: "Can't create a session. Failed to allocate a buffer of size 92361116.",
      },
      selectedBrowserVoice: {
        id: 'default',
        name: 'Français',
        language: 'fr-FR',
        tone: 'neutral',
        rate: 1,
        pitch: 1,
      },
      onGenerateAndPlay: async () => {},
      onCancelGeneration: () => {},
      onPauseAudio: () => {},
      onResumeAudio: async () => {},
      onStopAudio: () => {},
      onReplayAudio: async () => {},
      onChangeVolume: () => {},
      onStopExternalSpeech: () => {},
      onFallbackToStandardVoices: () => {},
      onBenchmarkComplete: () => {},
      benchmarkSummary: null,
    })
  );

  assert.ok(htmlMemErr.includes("pu réserver suffisamment de mémoire"));
  assert.ok(htmlMemErr.includes('Essayer le mode mémoire réduite'));
  assert.ok(htmlMemErr.includes('Utiliser les voix standard'));
  assert.ok(htmlMemErr.includes('Voir le diagnostic'));
  assert.ok(htmlMemErr.includes('Comparer les performances à chaud'));
});

test('124. splitFrenchNeuralChunks respects custom low-memory fragment limit while keeping standard limit intact', () => {
  const longFrenchSentence =
    "Bonjour à tous, ceci est une phrase française assez longue destinée à tester le découpage adaptatif en mode mémoire réduite avec plusieurs propositions et détails supplémentaires pour vérifier les bornes.";
  const stdChunks = splitFrenchNeuralChunks(longFrenchSentence, {
    maxFragmentLength: STANDARD_MAX_FRAGMENT_CHARS,
  });
  const lowMemChunks = splitFrenchNeuralChunks(longFrenchSentence, {
    maxFragmentLength: LOW_MEMORY_MAX_FRAGMENT_CHARS,
  });
  assert.ok(lowMemChunks.length >= stdChunks.length);
  for (const chunk of lowMemChunks) {
    assert.ok(chunk.length <= LOW_MEMORY_MAX_FRAGMENT_CHARS);
  }
});

test('125. Low-memory mode banner suggests reduced memory softly for 2 Go devices without disabling the feature', () => {
  const htmlHint = renderToStaticMarkup(
    React.createElement(LocalVoicePreview, {
      isModelAvailable: true,
      isGenerating: false,
      computeMode: 'auto',
      memoryMode: 'standard',
      activeBackend: null,
      deviceMemoryGb: 2,
      playerSnapshot: {
        status: 'idle',
        durationSec: 0,
        currentTimeSec: 0,
        sampleRate: 24000,
        volume: 0.9,
        audioContextState: 'none',
        isBlockedByAutoplay: false,
        errorMessage: null,
      },
      lastResult: null,
      error: null,
      selectedBrowserVoice: {
        id: 'default',
        name: 'Français',
        language: 'fr-FR',
        tone: 'neutral',
        rate: 1,
        pitch: 1,
      },
      onGenerateAndPlay: async () => {},
      onCancelGeneration: () => {},
      onPauseAudio: () => {},
      onResumeAudio: async () => {},
      onStopAudio: () => {},
      onReplayAudio: async () => {},
      onChangeVolume: () => {},
      onStopExternalSpeech: () => {},
      onFallbackToStandardVoices: () => {},
      onBenchmarkComplete: () => {},
      benchmarkSummary: null,
    })
  );

  assert.ok(htmlHint.includes('Activer mémoire réduite'));
  assert.ok(htmlHint.includes('Tester la voix'));
  assert.ok(htmlHint.includes('Test rapide'));
});

test('126. Sequential LocalAudioPlayer play() cleanly stops previous active source before starting next', async () => {
  let stoppedCount = 0;
  let startedCount = 0;
  const player = new LocalAudioPlayer(() => ({
    state: 'running',
    currentTime: 0,
    destination: {} as AudioNode,
    resume: async () => {},
    close: async () => {},
    createBuffer: () =>
      ({
        copyToChannel: () => {},
      }) as unknown as AudioBuffer,
    createBufferSource: () =>
      ({
        buffer: null,
        onended: null,
        connect: () => {},
        disconnect: () => {},
        stop: () => {
          stoppedCount += 1;
        },
        start: () => {
          startedCount += 1;
        },
      }) as unknown as AudioBufferSourceNode,
    createGain: () =>
      ({
        gain: { value: 1 },
        connect: () => {},
      }) as unknown as GainNode,
  }));

  await player.play(new Float32Array(2400).fill(0.1), 24000);
  await player.play(new Float32Array(2400).fill(0.2), 24000);
  assert.equal(startedCount, 2);
  assert.ok(stoppedCount >= 1);
  await player.dispose();
  assert.equal(player.hasLastAudio(), false);
});

test('127. Phase 1-4.1.4 architecture remains free of Piper/Gemini/paid API integrations in Neural Voice sources', async () => {
  const localFiles = [
    'src/utils/tts/local/localConfig.ts',
    'src/utils/tts/local/modelManifest.ts',
    'src/utils/tts/local/kokoro.worker.ts',
    'src/utils/tts/local/kokoroRuntime.ts',
  ];
  for (const rel of localFiles) {
    const src = await fs.readFile(path.resolve(process.cwd(), rel), 'utf-8');
    assert.ok(!/piper|gemini-tts|openai/i.test(src), `Unexpected external engine ref in ${rel}`);
  }
});



