import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { APP_VERSION } from '../src/config';
import {
  DEFAULT_REMOTE_BUFFER_CONFIG,
  RemoteAdaptiveController,
} from '../src/utils/tts/remote/RemoteAdaptiveBuffer';
import { RemoteAudioCache } from '../src/utils/tts/remote/RemoteAudioCache';
import {
  REMOTE_DIAGNOSTIC_FILENAME,
  RemoteDiagnosticsCollector,
} from '../src/utils/tts/remote/RemoteDiagnostics';
import { RemoteEngine } from '../src/utils/tts/remote/RemoteEngine';
import { RemotePerformanceStore } from '../src/utils/tts/remote/RemotePerformanceStore';
import { RemotePrefetchQueue } from '../src/utils/tts/remote/RemotePrefetchQueue';
import { RemoteProviderRegistry } from '../src/utils/tts/remote/RemoteProviderRegistry';
import { createRemoteError } from '../src/utils/tts/remote/RemoteErrorHandler';
import type {
  RemoteAudioPlaybackCallbacks,
  RemoteAudioPlayerLike,
} from '../src/utils/tts/remote/RemoteAudioPlayer';
import type { RemoteSynthesisResult } from '../src/utils/tts/remote/RemoteTypes';
import { inspectKokoroEndpoint } from '../src/utils/tts/remote/providers/huggingface/GradioResponseParser';

function makeWav(durationSec: number, byteSizeOverride?: number, sampleRate = 24000): ArrayBuffer {
  const numSamples = Math.max(16, Math.round(durationSec * sampleRate));
  const dataBytes =
    byteSizeOverride !== undefined ? Math.max(0, byteSizeOverride - 44) : numSamples * 2;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);
  const writeStr = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i += 1) view.setUint8(offset + i, s.charCodeAt(i));
  };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, dataBytes, true);
  return buffer;
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

class MockPlayer implements RemoteAudioPlayerLike {
  public playing = false;
  public paused = false;
  public activeCount = 0;
  public maxOverlap = 0;
  public played: RemoteSynthesisResult[] = [];
  public preparedNext: RemoteSynthesisResult[] = [];
  public remainingSec = 0;
  private cb?: RemoteAudioPlaybackCallbacks;

  public async play(
    result: RemoteSynthesisResult,
    _opts: { speed: number; volume: number },
    callbacks?: RemoteAudioPlaybackCallbacks
  ): Promise<void> {
    this.stop();
    this.activeCount += 1;
    if (this.activeCount > this.maxOverlap) this.maxOverlap = this.activeCount;
    this.playing = true;
    this.paused = false;
    this.cb = callbacks;
    this.played.push(result);
    this.remainingSec = result.durationSec ?? 0;
    callbacks?.onStart?.({ decodeMs: 2, durationSec: result.durationSec });
  }

  public endCurrent(): void {
    if (!this.playing) return;
    const cb = this.cb;
    this.playing = false;
    this.activeCount = Math.max(0, this.activeCount - 1);
    this.cb = undefined;
    cb?.onEnd?.();
  }

  public prepareNext(result: RemoteSynthesisResult): void {
    this.preparedNext.push(result);
  }
  public clearPreparedNext(): void {}
  public getRemainingDurationSec(): number {
    return this.playing ? this.remainingSec : 0;
  }
  public pause(): void {
    this.playing = false;
    this.paused = true;
  }
  public async resume(): Promise<boolean> {
    this.playing = true;
    this.paused = false;
    return true;
  }
  public stop(): void {
    this.playing = false;
    this.paused = false;
    this.activeCount = 0;
    this.cb = undefined;
  }
  public setPlaybackRate(): void {}
  public setVolume(): void {}
  public isPlaying(): boolean {
    return this.playing;
  }
  public isPaused(): boolean {
    return this.paused;
  }
  public dispose(): void {
    this.stop();
  }
}

function makeRegistry(
  handler: (req: {
    text: string;
    voiceId: string;
    signal?: AbortSignal;
  }) => Promise<RemoteSynthesisResult>
) {
  let concurrent = 0;
  let maxConcurrent = 0;
  const calls: Array<{ text: string; voiceId: string }> = [];

  const registry = new RemoteProviderRegistry({ registerDefaults: false });
  registry.replaceProvider({
    id: 'hf-public-kokoro',
    name: 'Test Provider',
    version: '1.0.0',
    getDescriptor: () => ({
      id: 'hf-public-kokoro',
      name: 'Test Provider',
      version: '1.0.0',
      kind: 'custom',
      isTemporary: true,
      targetLabel: 'test',
      privacyNotice: '',
      enabled: true,
    }),
    initialize: async () => {},
    getCapabilities: () => ({
      supportsStreaming: false,
      supportsSpeedControl: false,
      supportsPitchControl: false,
      supportsVoiceListing: false,
      supportsHealthCheck: true,
      supportsCancellation: true,
      requiresAuthentication: false,
      supportedLanguages: ['fr-FR', 'en-US'],
      supportedFormats: ['wav'],
      maxTextLength: null,
      maxConcurrentRequests: 1,
      modelName: 'Kokoro-82M',
    }),
    getVoices: async () => [],
    synthesize: async (req, signal) => {
      concurrent += 1;
      if (concurrent > maxConcurrent) maxConcurrent = concurrent;
      calls.push({ text: req.text, voiceId: req.voiceId });
      try {
        return await handler({ text: req.text, voiceId: req.voiceId, signal });
      } finally {
        concurrent = Math.max(0, concurrent - 1);
      }
    },
    checkHealth: async () => ({ ok: true, status: 'ready', latencyMs: 1, checkedAtMs: Date.now() }),
    dispose: () => {},
  });

  return { registry, calls, getMaxConcurrent: () => maxConcurrent };
}

function fakeAudio(voiceId: string, durationSec: number, generationMs: number, byteSize?: number): RemoteSynthesisResult {
  return {
    audioData: makeWav(durationSec, byteSize),
    format: 'wav',
    mimeType: 'audio/wav',
    durationSec,
    sampleRate: 24000,
    voiceId,
    providerId: 'hf-public-kokoro',
    providerVersion: '1.0.0',
    generationMs,
    totalRequestMs: generationMs,
    downloadMs: 25,
    synthesizedSpeed: 1.0,
    connectionReused: true,
    schemaReused: true,
    reconnectCount: 0,
  };
}

// 1. Version & Diagnostic filename
test('1. Version 1.3.3 et nom de fichier JSON HolPdf_Audio_Diagnostic_v1.3.3.json', () => {
  assert.equal(APP_VERSION, '1.3.3');
  assert.equal(REMOTE_DIAGNOSTIC_FILENAME, 'HolPdf_Audio_Diagnostic_v1.3.3.json');
});

// 2. Manual prep UI completely removed from AudioPlayerScreen.tsx
test('2. Suppression totale de « Préparer d’avance » et des champs manuels dans AudioPlayerScreen.tsx', () => {
  const src = fs.readFileSync(
    path.resolve(process.cwd(), 'src/screens/AudioPlayerScreen.tsx'),
    'utf8'
  );
  assert.equal(src.includes('Préparer d’avance'), false);
  assert.equal(src.includes("Préparer d'avance"), false);
  assert.equal(src.includes('startPrebuffering'), false);
  assert.equal(src.includes('remotePrebufferRecommended'), false);
  assert.equal(src.includes('remoteSlowNotice'), false);
  assert.equal(src.includes('remoteBufferingAhead'), false);
  assert.equal(src.includes('Préparation de votre lecture…'), true);
  assert.equal(src.includes('Préparation de la suite…'), true);
});

// 3. Queue release-order bug fixed
test('3. RemotePrefetchQueue libère activeTask, activeCount et inFlightByKey AVANT onPrefetchSuccess', async () => {
  const queue = new RemotePrefetchQueue({ maxPrefetchCount: 4, maxConcurrent: 1 });
  let activeDuring = true;
  let inFlightDuring = true;
  let anyActiveDuring = true;

  await queue.enqueue({
    cacheKey: 'k1',
    documentId: 'doc',
    userId: 'u',
    providerId: 'p',
    priority: 'prefetch',
    run: async () => fakeAudio('holpdf-en-us-kore', 5, 100),
    onPrefetchSuccess: () => {
      activeDuring = queue.hasActivePrefetch();
      inFlightDuring = queue.hasInFlightOrQueued('k1');
      anyActiveDuring = queue.hasAnyActiveTask();
    },
  });

  assert.equal(activeDuring, false);
  assert.equal(inFlightDuring, false);
  assert.equal(anyActiveDuring, false);
  assert.equal(queue.hasActivePrefetch(), false);
});

// 4. Autonomous chain refills multiple fragments sequentially without stalling at 1
test('4. Chaîne d’anticipation autonome remplit jusqu’à la cible (> 1 fragment) sans blocage', async () => {
  const { registry, calls, getMaxConcurrent } = makeRegistry(async ({ voiceId }) => {
    await wait(5);
    return fakeAudio(voiceId, 5, 1000, 120 * 1024);
  });
  const engine = new RemoteEngine({
    registry,
    cache: new RemoteAudioCache(),
    player: new MockPlayer(),
    diagnostics: new RemoteDiagnosticsCollector(),
    performanceStore: new RemotePerformanceStore({ persistToStorage: false }),
    prefetchCount: 4,
    bufferConfig: { targetBufferSec: 25, maxBufferSec: 30, maxPrefetchFragments: 4 },
    checkConsent: () => true,
  });

  engine.play({
    text: 'C0',
    chunks: ['C0', 'C1', 'C2', 'C3', 'C4', 'C5'],
    voiceId: 'holpdf-en-us-kore',
    language: 'en-US',
    speed: 1.0,
    volume: 1.0,
    sessionId: 1,
    fragmentId: 'f1',
    documentId: 'doc-chain',
  });

  await wait(120);
  const snap = engine.getBufferSnapshot();
  assert.ok(calls.length >= 3, `Attendu >= 3 synthèses (1 active + >=2 anticipées), reçu ${calls.length}`);
  assert.ok(snap.bufferedFragmentCount >= 2, `Attendu >= 2 fragments anticipés, reçu ${snap.bufferedFragmentCount}`);
  assert.equal(getMaxConcurrent(), 1);
  engine.dispose();
});

// 5. Long 30s active fragment MUST NOT block prefetching fragment 2 when futureReadyAudioSec === 0
test('5. Fragment actif de 30s ne bloque jamais l’anticipation du fragment suivant (futureReadyAudioSec === 0)', async () => {
  const ctrl = new RemoteAdaptiveController({
    minBufferSec: 8,
    targetBufferSec: 20,
    maxBufferSec: 30,
    maxPrefetchFragments: 4,
  });
  const dec = ctrl.shouldPrefetchMore({
    currentFragmentRemainingSec: 30,
    futureReadyAudioSec: 0,
    availableBufferSec: 30,
    bufferedFragmentCount: 0,
    memoryUsedBytes: 100_000,
    hasMoreCandidates: true,
    currentlyPausedByReserve: true,
    targetBufferSec: 20,
    resumeBufferThresholdSec: 14,
  });
  assert.equal(dec.shouldFetch, true);
  assert.equal(dec.reason, 'ok');

  // Verify end-to-end with RemoteEngine
  const { registry, calls } = makeRegistry(async ({ text, voiceId }) => {
    await wait(5);
    return fakeAudio(voiceId, text === 'LONG' ? 32 : 8, 2000);
  });
  const engine = new RemoteEngine({
    registry,
    cache: new RemoteAudioCache(),
    player: new MockPlayer(),
    diagnostics: new RemoteDiagnosticsCollector(),
    performanceStore: new RemotePerformanceStore({ persistToStorage: false }),
    prefetchCount: 4,
    checkConsent: () => true,
  });

  engine.play({
    text: 'LONG',
    chunks: ['LONG', 'NEXT'],
    voiceId: 'holpdf-fr-lucie',
    language: 'fr-FR',
    speed: 1.0,
    volume: 1.0,
    sessionId: 1,
    fragmentId: 'long',
    documentId: 'doc-long',
  });
  await wait(80);
  const snap = engine.getBufferSnapshot();
  assert.equal(calls.length, 2);
  assert.equal(snap.currentFragmentRemainingSec, 32);
  assert.equal(snap.futureReadyAudioSec, 8);
  assert.equal(snap.totalPlayableBufferSec, 40);
  engine.dispose();
});

// 6. RTF regime matrix: 0.4, 0.8, 1.0, 1.715, 2.249
test('6. Stratégies de démarrage autonomes pour RTF 0.4, 0.8, 1.0, 1.715 et 2.249', () => {
  const cases: Array<{ rtf: number; expectedMode: string; expectedStrategy: string }> = [
    { rtf: 0.4, expectedMode: 'fluid', expectedStrategy: 'fluid' },
    { rtf: 0.8, expectedMode: 'cautious', expectedStrategy: 'balanced' },
    { rtf: 1.0, expectedMode: 'cautious', expectedStrategy: 'balanced' },
    { rtf: 1.715, expectedMode: 'prepare', expectedStrategy: 'auto-prepare' },
    { rtf: 2.249, expectedMode: 'prepare', expectedStrategy: 'auto-prepare' },
  ];

  for (const c of cases) {
    const ctrl = new RemoteAdaptiveController();
    const res = ctrl.evaluate({
      validSampleCount: 5,
      medianEffectiveRtf: c.rtf,
      rtfStdDev: 0.05,
      recentErrorCount: 0,
      observationCount: 5,
    });
    assert.equal(res.mode, c.expectedMode, `RTF ${c.rtf} mode`);
    assert.equal(res.startupStrategy, c.expectedStrategy, `RTF ${c.rtf} startupStrategy`);
    assert.ok(res.startupAdditionalWaitMaxMs <= 5000, `RTF ${c.rtf} max extra wait <= 5s`);
    assert.ok(res.startupTargetSec <= 15, `RTF ${c.rtf} never waits for full 30s`);
  }
});

// 7. Single-fragment document NEVER waits extra at startup even in auto-prepare mode
test('7. Document à fragment unique démarre immédiatement sans attente supplémentaire même à RTF 1.715', async () => {
  const store = new RemotePerformanceStore({ persistToStorage: false });
  const bucket = {
    providerId: 'hf-public-kokoro',
    providerVersion: '1.0.0',
    modelName: 'Kokoro-82M',
    voiceId: 'holpdf-en-us-kore',
    environment: 'win-edge',
  };
  for (let i = 0; i < 4; i += 1) {
    store.record(bucket, { rtf: 1.715, effectiveRtf: 1.715, totalRequestMs: 12000, audioDurationMs: 7000 });
  }

  const { registry } = makeRegistry(async ({ voiceId }) => fakeAudio(voiceId, 6, 10));
  const diag = new RemoteDiagnosticsCollector();
  const engine = new RemoteEngine({
    registry,
    cache: new RemoteAudioCache(),
    player: new MockPlayer(),
    diagnostics: diag,
    performanceStore: store,
    environmentBucket: 'win-edge',
    bufferConfig: { startupAdditionalWaitMaxMs: 5000 },
    checkConsent: () => true,
  });

  engine.play({
    text: 'Seul fragment',
    chunks: ['Seul fragment'],
    voiceId: 'holpdf-en-us-kore',
    language: 'en-US',
    speed: 1.0,
    volume: 1.0,
    sessionId: 1,
    fragmentId: 'single',
    documentId: 'doc-single',
  });
  await wait(40);
  const summary = diag.getBufferSummary();
  assert.equal(summary.startupAdditionalWaitMs, 0);
  assert.equal(summary.logicalPlaybackFragments, 1);
  engine.dispose();
});

// 8. Auto-prepare startup waits up to max 5000ms (or finishes immediately when 2nd fragment is ready)
test('8. Auto-prepare attend la préparation du 2e fragment mais plafonne strictement à startupAdditionalWaitMaxMs', async () => {
  const store = new RemotePerformanceStore({ persistToStorage: false });
  const bucket = {
    providerId: 'hf-public-kokoro',
    providerVersion: '1.0.0',
    modelName: 'Kokoro-82M',
    voiceId: 'holpdf-en-us-kore',
    environment: 'win-edge',
  };
  for (let i = 0; i < 4; i += 1) {
    store.record(bucket, { rtf: 1.8, effectiveRtf: 1.8, totalRequestMs: 12600, audioDurationMs: 7000 });
  }

  const { registry } = makeRegistry(async ({ text, voiceId }) => {
    if (text === 'SLOW-2') {
      await wait(400); // Longer than our test cap of 120ms
    }
    return fakeAudio(voiceId, 6, 10800);
  });

  const diag = new RemoteDiagnosticsCollector();
  const player = new MockPlayer();
  const engine = new RemoteEngine({
    registry,
    cache: new RemoteAudioCache(),
    player,
    diagnostics: diag,
    performanceStore: store,
    environmentBucket: 'win-edge',
    bufferConfig: { startupAdditionalWaitMaxMs: 120 },
    checkConsent: () => true,
  });

  const start = Date.now();
  engine.play({
    text: 'F1',
    chunks: ['F1', 'SLOW-2'],
    voiceId: 'holpdf-en-us-kore',
    language: 'en-US',
    speed: 1.0,
    volume: 1.0,
    sessionId: 1,
    fragmentId: 'cap',
    documentId: 'doc-cap',
  });

  await wait(200);
  const elapsed = Date.now() - start;
  assert.equal(player.played.length, 1, 'La lecture doit avoir démarré après expiration du plafond');
  assert.ok(elapsed >= 100 && elapsed < 380, `Plafond non respecté: ${elapsed}ms`);
  assert.equal(diag.getBufferSummary().startupStrategy, 'auto-prepare');
  assert.ok((diag.getBufferSummary().startupAdditionalWaitMs ?? 0) >= 90);
  engine.dispose();
});

// 9. Auto-prepare starts immediately as soon as fragment 2 finishes before timeout
test('9. Auto-prepare démarre dès que le 2e fragment est prêt sans attendre le timeout complet', async () => {
  const store = new RemotePerformanceStore({ persistToStorage: false });
  const bucket = {
    providerId: 'hf-public-kokoro',
    providerVersion: '1.0.0',
    modelName: 'Kokoro-82M',
    voiceId: 'holpdf-en-us-kore',
    environment: 'win-edge',
  };
  for (let i = 0; i < 4; i += 1) {
    store.record(bucket, { rtf: 1.715, effectiveRtf: 1.715, totalRequestMs: 12000, audioDurationMs: 7000 });
  }

  const { registry } = makeRegistry(async ({ text, voiceId }) => {
    await wait(text === 'F2' ? 25 : 5);
    return fakeAudio(voiceId, 6, 10200);
  });

  const diag = new RemoteDiagnosticsCollector();
  const player = new MockPlayer();
  const engine = new RemoteEngine({
    registry,
    cache: new RemoteAudioCache(),
    player,
    diagnostics: diag,
    performanceStore: store,
    environmentBucket: 'win-edge',
    bufferConfig: { startupAdditionalWaitMaxMs: 4000 },
    checkConsent: () => true,
  });

  engine.play({
    text: 'F1',
    chunks: ['F1', 'F2', 'F3'],
    voiceId: 'holpdf-en-us-kore',
    language: 'en-US',
    speed: 1.0,
    volume: 1.0,
    sessionId: 1,
    fragmentId: 'early',
    documentId: 'doc-early',
  });

  await wait(120);
  assert.equal(player.played.length, 1);
  assert.ok((diag.getBufferSummary().startupAdditionalWaitMs ?? 9999) < 1500);
  assert.ok((diag.getBufferSummary().startupBufferReachedSec ?? 0) >= 12);
  engine.dispose();
});

// 10. Pause during startup wait cancels timer cleanly
test('10. Pause pendant l’attente initiale annule proprement le minuteur sans démarrer l’audio', async () => {
  const store = new RemotePerformanceStore({ persistToStorage: false });
  const bucket = {
    providerId: 'hf-public-kokoro',
    providerVersion: '1.0.0',
    modelName: 'Kokoro-82M',
    voiceId: 'holpdf-en-us-kore',
    environment: 'win-edge',
  };
  for (let i = 0; i < 4; i += 1) {
    store.record(bucket, { rtf: 1.9, effectiveRtf: 1.9, totalRequestMs: 13000, audioDurationMs: 7000 });
  }
  const { registry } = makeRegistry(async ({ text, voiceId }) => {
    if (text === 'F2') await wait(300);
    return fakeAudio(voiceId, 6, 11000);
  });
  const player = new MockPlayer();
  const engine = new RemoteEngine({
    registry,
    cache: new RemoteAudioCache(),
    player,
    diagnostics: new RemoteDiagnosticsCollector(),
    performanceStore: store,
    environmentBucket: 'win-edge',
    bufferConfig: { startupAdditionalWaitMaxMs: 2000 },
    checkConsent: () => true,
  });

  engine.play({
    text: 'F1',
    chunks: ['F1', 'F2'],
    voiceId: 'holpdf-en-us-kore',
    language: 'en-US',
    speed: 1.0,
    volume: 1.0,
    sessionId: 1,
    fragmentId: 'pause-init',
    documentId: 'doc-pause-init',
  });
  await wait(20);
  engine.pause();
  await wait(120);
  assert.equal(player.played.length, 0);
  assert.equal(engine.getStatus().stage, 'paused');
  engine.dispose();
});

// 11. Physical request deduplication in RemoteDiagnostics
test('11. Déduplication par physicalRequestId empêche tout double comptage (RTF, octets, synthèse)', () => {
  const diag = new RemoteDiagnosticsCollector();

  diag.recordAudioBytesDownloaded(310_000, 'phys-abc');
  diag.recordAudioBytesDownloaded(310_000, 'phys-abc'); // duplicate promotion call

  diag.record({
    providerId: 'hf-public-kokoro',
    providerVersion: '1.0.0',
    modelName: 'Kokoro-82M',
    voiceId: 'holpdf-en-us-kore',
    language: 'en-US',
    totalRequestMs: 22211.9,
    synthesisMs: 22211.9,
    downloadMs: 11924,
    audioDurationMs: 12950,
    audioBytes: 310_000,
    fragmentChars: 190,
    physicalRequestId: 'phys-abc',
    prefetched: true,
  });
  // Duplicate reference (promoted / played 7ms later)
  diag.record({
    providerId: 'hf-public-kokoro',
    providerVersion: '1.0.0',
    modelName: 'Kokoro-82M',
    voiceId: 'holpdf-en-us-kore',
    language: 'en-US',
    totalRequestMs: 22211.9,
    synthesisMs: 22211.9,
    downloadMs: 11924,
    audioDurationMs: 12950,
    audioBytes: 310_000,
    fragmentChars: 190,
    physicalRequestId: 'phys-abc',
    prefetched: false,
    promotedPrefetch: true,
  });
  diag.recordLogicalPlaybackFragment();
  diag.recordPromotedPrefetch(1);

  const summary = diag.getBufferSummary();
  const rolling = diag.getRollingWindowSummary();
  const report = diag.exportReport();

  assert.equal(summary.physicalSynthesisRequests, 1);
  assert.equal(summary.logicalPlaybackFragments, 1);
  assert.equal(summary.promotedPrefetchCount, 1);
  assert.equal(summary.totalUniqueAudioBytesDownloaded, 310_000);
  assert.equal(rolling.validSampleCount, 1);
  assert.equal(report.totals.totalRequests, 1);
  assert.equal(report.recentEntries.length, 2); // Both timeline records retained, metrics deduplicated
});

// 12. Prefetch promotion tracks promotedPrefetchCount without double synthesis
test('12. Promotion d’un prefetch en cours ne déclenche qu’une seule requête physique', async () => {
  let resolveSlow!: (r: RemoteSynthesisResult) => void;
  const { registry, calls } = makeRegistry(async ({ text, voiceId }) => {
    if (text === 'PROMO') {
      return new Promise((r) => {
        resolveSlow = r;
      });
    }
    return fakeAudio(voiceId, 6, 1000);
  });

  const diag = new RemoteDiagnosticsCollector();
  const player = new MockPlayer();
  const engine = new RemoteEngine({
    registry,
    cache: new RemoteAudioCache(),
    player,
    diagnostics: diag,
    performanceStore: new RemotePerformanceStore({ persistToStorage: false }),
    prefetchCount: 2,
    checkConsent: () => true,
  });

  engine.play({
    text: 'FIRST',
    chunks: ['FIRST', 'PROMO'],
    voiceId: 'holpdf-en-us-kore',
    language: 'en-US',
    speed: 1.0,
    volume: 1.0,
    sessionId: 1,
    fragmentId: 'fp1',
    documentId: 'doc-promo',
  });

  await wait(30);
  assert.equal(calls.filter((c) => c.text === 'PROMO').length, 1);

  // User finishes FIRST while PROMO is still downloading -> adopts in-flight task!
  player.endCurrent();
  await wait(20);
  resolveSlow(fakeAudio('holpdf-en-us-kore', 12.95, 11000, 310_000));
  await wait(30);

  assert.equal(calls.filter((c) => c.text === 'PROMO').length, 1, 'PROMO ne doit pas être synthétisé deux fois');
  assert.equal(diag.getBufferSummary().promotedPrefetchCount, 1);
  assert.equal(diag.getBufferSummary().physicalSynthesisRequests, 2);
  engine.dispose();
});

// 13. RemotePerformanceStore strictly isolates Kore and Lucie, expires obsolete stats, handles drift
test('13. RemotePerformanceStore isole Kore vs Lucie, expire les données obsolètes et détecte la dérive', () => {
  const store = new RemotePerformanceStore({ retentionMs: 120_000, persistToStorage: false });
  const now = Date.now();
  const kore = {
    providerId: 'hf-public-kokoro',
    providerVersion: '1.0.0',
    modelName: 'Kokoro-82M',
    voiceId: 'holpdf-en-us-kore',
    environment: 'windows-edge',
  };
  const lucie = {
    providerId: 'hf-public-kokoro',
    providerVersion: '1.0.0',
    modelName: 'Kokoro-82M',
    voiceId: 'holpdf-fr-lucie',
    environment: 'windows-edge',
  };

  store.record(kore, { rtf: 1.8, effectiveRtf: 1.8, totalRequestMs: 12000, audioDurationMs: 6600, recordedAtMs: now });
  store.record(lucie, { rtf: 0.65, effectiveRtf: 0.65, totalRequestMs: 4000, audioDurationMs: 6150, recordedAtMs: now });

  assert.equal(store.getSummary(kore, { nowMs: now }).medianRtf, 1.8);
  assert.equal(store.getSummary(lucie, { nowMs: now }).medianRtf, 0.65);

  // Obsolete data ignored past retentionMs
  assert.equal(store.getSummary(kore, { nowMs: now + 130_000 }).sampleCount, 0);

  // Drift override: live RTF shifted > 50% over >= 3 live samples overrides old history
  const drifted = store.getSummary(kore, {
    nowMs: now,
    liveSampleCount: 3,
    liveMedianEffectiveRtf: 0.5,
  });
  assert.equal(drifted.sampleCount, 0);
});

// 14. Environment & provider isolation
test('14. RemotePerformanceStore isole aussi par fournisseur, version, modèle et environnement', () => {
  const store = new RemotePerformanceStore({ persistToStorage: false });
  const base = {
    providerId: 'hf-public-kokoro',
    providerVersion: '1.0.0',
    modelName: 'Kokoro-82M',
    voiceId: 'holpdf-fr-lucie',
    environment: 'windows-edge',
  };
  store.record(base, { rtf: 1.2, effectiveRtf: 1.2, totalRequestMs: 6000, audioDurationMs: 5000 });
  assert.equal(store.getSummary({ ...base, providerId: 'holpdf-rest' }).sampleCount, 0);
  assert.equal(store.getSummary({ ...base, providerVersion: '2.0.0' }).sampleCount, 0);
  assert.equal(store.getSummary({ ...base, modelName: 'Kokoro-v2' }).sampleCount, 0);
  assert.equal(store.getSummary({ ...base, environment: 'android-chrome' }).sampleCount, 0);
});

// 15. RemotePerformanceStore never stores forbidden text or URLs
test('15. Anonymisation stricte du rapport HolPdf_Audio_Diagnostic_v1.3.3.json', () => {
  const diag = new RemoteDiagnosticsCollector();
  diag.record({
    providerId: 'hf-public-kokoro',
    providerVersion: '1.0.0',
    modelName: 'Kokoro-82M',
    voiceId: 'holpdf-fr-lucie',
    language: 'fr-FR',
    totalRequestMs: 5000,
    audioDurationMs: 7000,
    audioBytes: 150_000,
    fragmentChars: 120,
    physicalRequestId: 'p1',
  });
  const json = JSON.stringify(diag.exportReport());
  assert.equal(json.includes('https://'), false);
  assert.equal(json.includes('http://'), false);
  assert.equal(json.includes('.pdf'), false);
  assert.equal(json.includes('token'), false);
  assert.equal(json.includes('@'), false);
});

// 16. All 24 required Phase 4.4.3 bufferSummary fields are present
test('16. Présence des 24 champs requis dans bufferSummary v1.3.3', () => {
  const diag = new RemoteDiagnosticsCollector();
  diag.recordStartupMetrics({
    strategy: 'auto-prepare',
    targetSec: 12,
    reachedSec: 13.5,
    additionalWaitMs: 2400,
    firstAudioReadyMs: 6500,
    firstAudiblePlaybackMs: 8900,
  });
  diag.recordBufferBreakdown(7, 6.5, 'prepare');
  const s = diag.getBufferSummary();
  const requiredKeys = [
    'autoPreparationEnabled',
    'startupStrategy',
    'startupBufferTargetSec',
    'startupBufferReachedSec',
    'startupAdditionalWaitMs',
    'firstAudioReadyMs',
    'firstAudiblePlaybackMs',
    'currentFragmentRemainingSec',
    'futureReadyAudioSec',
    'totalPlayableBufferSec',
    'physicalSynthesisRequests',
    'logicalPlaybackFragments',
    'promotedPrefetchCount',
    'prefetchedFragmentsUsed',
    'prefetchRefillCount',
    'prefetchAbandonedCount',
    'bufferUnderrunCount',
    'seamlessTransitionsCount',
    'cumulativeInvoluntaryWaitMs',
    'medianInterruptionMs',
    'p95InterruptionMs',
    'effectiveRtf',
    'totalUniqueAudioBytesDownloaded',
    'cacheHitRatePercent',
  ] as const;
  for (const key of requiredKeys) {
    assert.ok(key in s, `Champ manquant dans bufferSummary: ${key}`);
  }
});

// 17. firstAudioReadyMs vs firstAudiblePlaybackMs properly separated
test('17. Séparation exacte firstAudioReadyMs et firstAudiblePlaybackMs', async () => {
  const store = new RemotePerformanceStore({ persistToStorage: false });
  const bucket = {
    providerId: 'hf-public-kokoro',
    providerVersion: '1.0.0',
    modelName: 'Kokoro-82M',
    voiceId: 'holpdf-en-us-kore',
    environment: 'win-edge',
  };
  for (let i = 0; i < 4; i += 1) {
    store.record(bucket, { rtf: 1.715, effectiveRtf: 1.715, totalRequestMs: 12000, audioDurationMs: 7000 });
  }
  const { registry } = makeRegistry(async ({ text, voiceId }) => {
    await wait(text === 'F2' ? 40 : 10);
    return fakeAudio(voiceId, 6, 10000);
  });
  const diag = new RemoteDiagnosticsCollector();
  const engine = new RemoteEngine({
    registry,
    cache: new RemoteAudioCache(),
    player: new MockPlayer(),
    diagnostics: diag,
    performanceStore: store,
    environmentBucket: 'win-edge',
    bufferConfig: { startupAdditionalWaitMaxMs: 500 },
    checkConsent: () => true,
  });

  engine.play({
    text: 'F1',
    chunks: ['F1', 'F2'],
    voiceId: 'holpdf-en-us-kore',
    language: 'en-US',
    speed: 1.0,
    volume: 1.0,
    sessionId: 1,
    fragmentId: 'sep',
    documentId: 'doc-sep',
  });
  await wait(120);
  const s = diag.getBufferSummary();
  assert.ok(s.firstAudioReadyMs !== null && s.firstAudiblePlaybackMs !== null);
  assert.ok(s.firstAudiblePlaybackMs! >= s.firstAudioReadyMs!);
  engine.dispose();
});

// 18. Discreet status messages (initial prep vs waiting mid-playback vs playing)
test('18. Messages discrets : Préparation de votre lecture… / Préparation de la suite… / Lecture en cours.', async () => {
  let resolveSecond!: (r: RemoteSynthesisResult) => void;
  const { registry } = makeRegistry(async ({ text, voiceId }) => {
    if (text === 'WAIT-2') {
      return new Promise((r) => {
        resolveSecond = r;
      });
    }
    await wait(10);
    return fakeAudio(voiceId, 4, 1000);
  });

  const messages: string[] = [];
  const player = new MockPlayer();
  const engine = new RemoteEngine({
    registry,
    cache: new RemoteAudioCache(),
    player,
    diagnostics: new RemoteDiagnosticsCollector(),
    performanceStore: new RemotePerformanceStore({ persistToStorage: false }),
    prefetchCount: 0, // force mid-playback wait on fragment 2
    checkConsent: () => true,
  });
  engine.onStatus((s) => {
    if (s.message) messages.push(s.message);
  });

  engine.play({
    text: 'F1',
    chunks: ['F1', 'WAIT-2'],
    voiceId: 'holpdf-fr-lucie',
    language: 'fr-FR',
    speed: 1.0,
    volume: 1.0,
    sessionId: 1,
    fragmentId: 'msg',
    documentId: 'doc-msg',
  });
  await wait(40);
  assert.ok(messages.includes('Préparation de votre lecture…'));
  assert.ok(messages.includes('Lecture en cours.'));

  player.endCurrent();
  await wait(20);
  assert.ok(messages.includes('Préparation de la suite…'));
  resolveSecond(fakeAudio('holpdf-fr-lucie', 4, 1000));
  await wait(20);
  assert.equal(engine.getStatus().stage, 'playing');
  engine.dispose();
});

// 19. No technical metrics exposed in status messages
test('19. Aucune métrique technique (RTF, ms, secondes, Ko) exposée dans les messages utilisateur', async () => {
  const { registry } = makeRegistry(async ({ voiceId }) => fakeAudio(voiceId, 5, 8000));
  const seen: string[] = [];
  const engine = new RemoteEngine({
    registry,
    cache: new RemoteAudioCache(),
    player: new MockPlayer(),
    diagnostics: new RemoteDiagnosticsCollector(),
    performanceStore: new RemotePerformanceStore({ persistToStorage: false }),
    checkConsent: () => true,
  });
  engine.onStatus((s) => seen.push(s.message));
  engine.play({
    text: 'A',
    chunks: ['A', 'B'],
    voiceId: 'holpdf-fr-lucie',
    language: 'fr-FR',
    speed: 1.0,
    volume: 1.0,
    sessionId: 1,
    fragmentId: 'clean',
    documentId: 'doc-clean',
  });
  await wait(40);
  for (const m of seen) {
    assert.equal(/\bRTF\b|\bms\b|\bKo\b|\bKB\b|\d+%/.test(m), false, `Message technique interdit: ${m}`);
  }
  engine.dispose();
});

// 20. French ff_siwis endpoint inspection compatibility preserved
test('20. Compatibilité v1.3.0 : inspectKokoroEndpoint conserve la validation de schéma pour /tts_kokoro', () => {
  const inspected = inspectKokoroEndpoint(
    {
      named_endpoints: {
        '/tts_kokoro': {
          parameters: [
            { parameter_name: 'text', type: 'string' },
            { parameter_name: 'voice', type: 'string', choices: ['af_heart', 'af_bella'] },
            { parameter_name: 'language', type: 'string', choices: ['English', 'French'] },
          ],
          returns: [{ type: 'object' }],
        },
      },
    },
    '/tts_kokoro',
    'hf-public-kokoro'
  );
  assert.equal(inspected.endpoint, '/tts_kokoro');
  assert.ok(inspected.availableLanguages.includes('French'));
  assert.ok(inspected.availableVoices.includes('af_heart'));
});

// 21. In-flight estimated duration NEVER inflates futureReadyAudioSec or totalPlayableBufferSec
test('21. Durée estimée en vol ne gonfle jamais futureReadyAudioSec ni totalPlayableBufferSec', async () => {
  let resolve2!: (r: RemoteSynthesisResult) => void;
  const { registry } = makeRegistry(async ({ text, voiceId }) => {
    if (text === 'F2') return new Promise((r) => { resolve2 = r; });
    return fakeAudio(voiceId, 6, 1000);
  });
  const engine = new RemoteEngine({
    registry,
    cache: new RemoteAudioCache(),
    player: new MockPlayer(),
    diagnostics: new RemoteDiagnosticsCollector(),
    performanceStore: new RemotePerformanceStore({ persistToStorage: false }),
    prefetchCount: 4,
    checkConsent: () => true,
  });

  engine.play({
    text: 'F1',
    chunks: ['F1', 'F2'],
    voiceId: 'holpdf-fr-lucie',
    language: 'fr-FR',
    speed: 1.0,
    volume: 1.0,
    sessionId: 1,
    fragmentId: 'inflight',
    documentId: 'doc-inflight',
  });
  await wait(30);
  const snap = engine.getBufferSnapshot();
  assert.equal(snap.currentFragmentRemainingSec, 6);
  assert.equal(snap.futureReadyAudioSec, 0);
  assert.equal(snap.totalPlayableBufferSec, 6);
  assert.ok((snap.inFlightEstimatedSec ?? 0) > 0);
  resolve2(fakeAudio('holpdf-fr-lucie', 7, 1500));
  await wait(25);
  assert.equal(engine.getBufferSnapshot().futureReadyAudioSec, 7);
  assert.equal(engine.getBufferSnapshot().totalPlayableBufferSec, 13);
  engine.dispose();
});

// 22. Consent revocation blocks initial synthesis AND autonomous prefetch
test('22. Révocation du consentement bloque la synthèse et toute anticipation autonome', async () => {
  let allowed = true;
  const { registry, calls } = makeRegistry(async ({ voiceId }) => fakeAudio(voiceId, 5, 500));
  const engine = new RemoteEngine({
    registry,
    cache: new RemoteAudioCache(),
    player: new MockPlayer(),
    diagnostics: new RemoteDiagnosticsCollector(),
    performanceStore: new RemotePerformanceStore({ persistToStorage: false }),
    checkConsent: () => allowed,
  });

  allowed = false;
  let errCode = '';
  engine.play(
    {
      text: 'Private',
      chunks: ['Private', 'Private2'],
      voiceId: 'holpdf-fr-lucie',
      language: 'fr-FR',
      speed: 1.0,
      volume: 1.0,
      sessionId: 1,
      fragmentId: 'priv',
      documentId: 'doc-priv',
    },
    { onError: (e) => { errCode = e.code; } }
  );
  await wait(30);
  assert.equal(errCode, 'consent-required');
  assert.equal(calls.length, 0);
  engine.dispose();
});

// 23. Reserve continues seamlessly on network offline / 429 / 503
test('23. Perte réseau, 429 et 503 préservent la lecture des fragments déjà en réserve', async () => {
  let fail = false;
  const { registry } = makeRegistry(async ({ voiceId }) => {
    if (fail) throw createRemoteError('provider-quota-exceeded');
    return fakeAudio(voiceId, 6, 500);
  });
  const player = new MockPlayer();
  const errs: string[] = [];
  const engine = new RemoteEngine({
    registry,
    cache: new RemoteAudioCache(),
    player,
    diagnostics: new RemoteDiagnosticsCollector(),
    performanceStore: new RemotePerformanceStore({ persistToStorage: false }),
    prefetchCount: 4,
    checkConsent: () => true,
  });

  engine.play(
    {
      text: 'P0',
      chunks: ['P0', 'P1', 'P2', 'P3'],
      voiceId: 'holpdf-fr-lucie',
      language: 'fr-FR',
      speed: 1.0,
      volume: 1.0,
      sessionId: 1,
      fragmentId: 'net',
      documentId: 'doc-net',
    },
    { onError: (e) => errs.push(e.code) }
  );
  await wait(60);
  fail = true;
  player.endCurrent();
  await wait(20);
  assert.equal(errs.length, 0);
  assert.equal(player.played.length, 2);
  engine.dispose();
});

// 24. Stop / dispose cleans up all timers and prevents late playback
test('24. stop() et dispose() annulent tout travail actif sans fuite de minuteurs', async () => {
  const { registry } = makeRegistry(async ({ voiceId }) => {
    await wait(80);
    return fakeAudio(voiceId, 6, 1000);
  });
  const player = new MockPlayer();
  const engine = new RemoteEngine({
    registry,
    cache: new RemoteAudioCache(),
    player,
    diagnostics: new RemoteDiagnosticsCollector(),
    performanceStore: new RemotePerformanceStore({ persistToStorage: false }),
    checkConsent: () => true,
  });

  engine.play({
    text: 'StopMe',
    chunks: ['StopMe', 'StopMe2'],
    voiceId: 'holpdf-fr-lucie',
    language: 'fr-FR',
    speed: 1.0,
    volume: 1.0,
    sessionId: 1,
    fragmentId: 'stop',
    documentId: 'doc-stop',
  });
  await wait(10);
  engine.stop('user-stop');
  await wait(120);
  assert.equal(player.played.length, 0);
  assert.equal(engine.getStatus().stage, 'stopped');
  engine.dispose();
});

// 25. Navigation rapid-fire rejects stale results
test('25. Navigation rapide ignore proprement les résultats obsolètes', async () => {
  const { registry } = makeRegistry(async ({ text, voiceId }) => {
    await wait(text === 'OLD' ? 60 : 10);
    return fakeAudio(voiceId, 5, 500);
  });
  const player = new MockPlayer();
  const engine = new RemoteEngine({
    registry,
    cache: new RemoteAudioCache(),
    player,
    diagnostics: new RemoteDiagnosticsCollector(),
    performanceStore: new RemotePerformanceStore({ persistToStorage: false }),
    checkConsent: () => true,
  });

  engine.play({
    text: 'OLD',
    voiceId: 'holpdf-fr-lucie',
    language: 'fr-FR',
    speed: 1.0,
    volume: 1.0,
    sessionId: 1,
    fragmentId: 'old',
    documentId: 'doc-nav',
  });
  await wait(10);
  engine.play({
    text: 'NEW',
    voiceId: 'holpdf-fr-lucie',
    language: 'fr-FR',
    speed: 1.0,
    volume: 1.0,
    sessionId: 2,
    fragmentId: 'new',
    documentId: 'doc-nav',
  });
  await wait(100);
  assert.equal(player.played.length, 1);
  assert.equal(player.maxOverlap, 1);
  engine.dispose();
});

// 26. Auto-preparation default config matches spec
test('26. Configuration par défaut conforme à la spécification Phase 4.4.3', () => {
  assert.equal(DEFAULT_REMOTE_BUFFER_CONFIG.autoPreparationEnabled, true);
  assert.equal(DEFAULT_REMOTE_BUFFER_CONFIG.minBufferSec, 8);
  assert.equal(DEFAULT_REMOTE_BUFFER_CONFIG.targetBufferSec, 20);
  assert.equal(DEFAULT_REMOTE_BUFFER_CONFIG.maxBufferSec, 30);
  assert.equal(DEFAULT_REMOTE_BUFFER_CONFIG.maxPrefetchFragments, 4);
  assert.equal(DEFAULT_REMOTE_BUFFER_CONFIG.startupAdditionalWaitMaxMs, 5000);
  assert.equal(DEFAULT_REMOTE_BUFFER_CONFIG.autoPrepareTargetFragments, 2);
  assert.ok(
    DEFAULT_REMOTE_BUFFER_CONFIG.autoPrepareTargetSec >= 10 &&
      DEFAULT_REMOTE_BUFFER_CONFIG.autoPrepareTargetSec <= 15
  );
});

// 27. Memory limit strictly bounds autonomous prefetch
test('27. Limite mémoire stoppe proprement la file d’anticipation autonome', async () => {
  const { registry, calls } = makeRegistry(async ({ voiceId }) => {
    await wait(5);
    return fakeAudio(voiceId, 8, 1000, 300 * 1024);
  });
  const engine = new RemoteEngine({
    registry,
    cache: new RemoteAudioCache(),
    player: new MockPlayer(),
    diagnostics: new RemoteDiagnosticsCollector(),
    performanceStore: new RemotePerformanceStore({ persistToStorage: false }),
    bufferConfig: { maxMemoryBytes: 550 * 1024, maxPrefetchFragments: 4, targetBufferSec: 30 },
    checkConsent: () => true,
  });

  engine.play({
    text: 'M0',
    chunks: ['M0', 'M1', 'M2', 'M3', 'M4'],
    voiceId: 'holpdf-fr-lucie',
    language: 'fr-FR',
    speed: 1.0,
    volume: 1.0,
    sessionId: 1,
    fragmentId: 'mem',
    documentId: 'doc-mem2',
  });
  await wait(80);
  assert.ok(calls.length <= 3, `Trop de synthèses malgré la limite mémoire: ${calls.length}`);
  engine.dispose();
});

// 28. Playback speed adjustment recalculates futureReadyAudioSec & totalPlayableBufferSec
test('28. Vitesse de lecture ajuste futureReadyAudioSec et totalPlayableBufferSec', async () => {
  const { registry } = makeRegistry(async ({ voiceId }) => fakeAudio(voiceId, 10, 1000));
  const player = new MockPlayer();
  const engine = new RemoteEngine({
    registry,
    cache: new RemoteAudioCache(),
    player,
    diagnostics: new RemoteDiagnosticsCollector(),
    performanceStore: new RemotePerformanceStore({ persistToStorage: false }),
    prefetchCount: 2,
    checkConsent: () => true,
  });
  engine.play({
    text: 'S0',
    chunks: ['S0', 'S1'],
    voiceId: 'holpdf-fr-lucie',
    language: 'fr-FR',
    speed: 1.0,
    volume: 1.0,
    sessionId: 1,
    fragmentId: 'spd',
    documentId: 'doc-spd2',
  });
  await wait(50);
  assert.equal(engine.getBufferSnapshot().futureReadyAudioSec, 10);
  engine.setSpeed(2.0);
  assert.equal(engine.getBufferSnapshot().futureReadyAudioSec, 5);
  engine.dispose();
});

// 29. Prefetch refill count and abandoned count tracked accurately
test('29. Compteurs prefetchRefillCount et prefetchAbandonedCount exacts', async () => {
  const { registry } = makeRegistry(async ({ voiceId }) => {
    await wait(5);
    return fakeAudio(voiceId, 5, 1000);
  });
  const diag = new RemoteDiagnosticsCollector();
  const engine = new RemoteEngine({
    registry,
    cache: new RemoteAudioCache(),
    player: new MockPlayer(),
    diagnostics: diag,
    performanceStore: new RemotePerformanceStore({ persistToStorage: false }),
    prefetchCount: 2,
    checkConsent: () => true,
  });
  engine.play({
    text: 'A0',
    chunks: ['A0', 'A1', 'A2'],
    voiceId: 'holpdf-fr-lucie',
    language: 'fr-FR',
    speed: 1.0,
    volume: 1.0,
    sessionId: 1,
    fragmentId: 'cnt',
    documentId: 'doc-cnt',
  });
  await wait(60);
  assert.ok(diag.getBufferSummary().prefetchRefillCount >= 1);
  engine.stop('navigation');
  assert.ok(diag.getBufferSummary().prefetchAbandonedCount >= 1);
  engine.dispose();
});

// 30. 30-minute simulated continuous session (180 × 10s fragments) under autonomous management
test('30. Simulation continue 30 minutes (180 × 10s) : zéro doublon, zéro saut, déduplication intacte', async () => {
  const total = 180;
  const chunks = Array.from({ length: total }, (_, i) => `AutoFrag-${i}`);
  const counts = new Map<string, number>();

  const { registry, getMaxConcurrent } = makeRegistry(async ({ text, voiceId }) => {
    counts.set(text, (counts.get(text) ?? 0) + 1);
    return fakeAudio(voiceId, 10, 4000, 128 * 1024);
  });

  const diag = new RemoteDiagnosticsCollector();
  const player = new MockPlayer();
  const played: number[] = [];
  let finished = false;

  const engine = new RemoteEngine({
    registry,
    cache: new RemoteAudioCache(),
    player,
    diagnostics: diag,
    performanceStore: new RemotePerformanceStore({ persistToStorage: false }),
    prefetchCount: 4,
    bufferConfig: { maxPrefetchFragments: 4, maxMemoryBytes: 8 * 1024 * 1024 },
    checkConsent: () => true,
  });

  engine.play(
    {
      text: chunks[0],
      chunks,
      voiceId: 'holpdf-fr-lucie',
      language: 'fr-FR',
      speed: 1.0,
      volume: 1.0,
      sessionId: 1,
      fragmentId: 'sim30',
      documentId: 'doc-sim30',
    },
    {
      onProgress: (info) => played.push(info.chunkIndex),
      onEnd: () => {
        finished = true;
      },
    }
  );

  for (let i = 0; i < total; i += 1) {
    await wait(2);
    assert.ok(engine.getBufferSnapshot().bufferedFragmentCount <= 4);
    player.endCurrent();
  }
  await wait(25);

  assert.equal(finished, true);
  assert.equal(played.length, total);
  for (let i = 0; i < total; i += 1) assert.equal(played[i], i);
  for (const [k, c] of counts.entries()) assert.equal(c, 1, `Doublon synthèse ${k}`);
  assert.equal(getMaxConcurrent(), 1);
  assert.equal(player.maxOverlap, 1);

  const summary = diag.getBufferSummary();
  assert.equal(summary.logicalPlaybackFragments, total);
  assert.equal(summary.physicalSynthesisRequests, total);
  assert.ok(summary.seamlessTransitionsCount > 0);
  assert.ok(summary.prefetchedFragmentsUsed > 0);
  assert.ok(summary.totalUniqueAudioBytesDownloaded === total * 128 * 1024);
  engine.dispose();
});

// 31. Voice switch isolates cache and abandons stale prefetches
test('31. Changement de voix abandonne les anciennes anticipations sans mélanger Kore et Lucie', async () => {
  const { registry, calls } = makeRegistry(async ({ voiceId }) => fakeAudio(voiceId, 6, 800));
  const diag = new RemoteDiagnosticsCollector();
  const engine = new RemoteEngine({
    registry,
    cache: new RemoteAudioCache(),
    player: new MockPlayer(),
    diagnostics: diag,
    performanceStore: new RemotePerformanceStore({ persistToStorage: false }),
    prefetchCount: 2,
    checkConsent: () => true,
  });

  engine.play({
    text: 'Bonjour',
    chunks: ['Bonjour', 'Suite'],
    voiceId: 'holpdf-fr-lucie',
    language: 'fr-FR',
    speed: 1.0,
    volume: 1.0,
    sessionId: 1,
    fragmentId: 'v1',
    documentId: 'doc-v',
  });
  await wait(40);
  const lucieCalls = calls.length;

  engine.play({
    text: 'Bonjour',
    chunks: ['Bonjour', 'Suite'],
    voiceId: 'holpdf-en-us-kore',
    language: 'en-US',
    speed: 1.0,
    volume: 1.0,
    sessionId: 2,
    fragmentId: 'v2',
    documentId: 'doc-v',
  });
  await wait(40);
  assert.ok(calls.length > lucieCalls);
  assert.equal(calls[calls.length - 1].voiceId, 'holpdf-en-us-kore');
  assert.ok(diag.getBufferSummary().prefetchAbandonedCount >= 1);
  engine.dispose();
});

// 32. Persistent 429 on prefetch does not loop; ready audio stays playable; stale rejection never affects active session
test('32. Erreur 429 persistante en anticipation : zéro boucle, audio prêt lisible et réponse obsolète ignorée', async () => {
  let staleReject!: (err: unknown) => void;
  let quotaCalls = 0;

  const { registry, calls } = makeRegistry(async ({ text, voiceId }) => {
    await wait(5);
    if (text === 'P1-429') {
      quotaCalls += 1;
      throw createRemoteError('provider-quota-exceeded');
    }
    if (text === 'STALE-429') {
      return new Promise<RemoteSynthesisResult>((_resolve, reject) => {
        staleReject = reject;
      });
    }
    return fakeAudio(voiceId, 6, 9000);
  });

  const diag = new RemoteDiagnosticsCollector();
  const player = new MockPlayer();
  const errors: string[] = [];
  const engine = new RemoteEngine({
    registry,
    cache: new RemoteAudioCache(),
    player,
    diagnostics: diag,
    performanceStore: new RemotePerformanceStore({ persistToStorage: false }),
    prefetchCount: 4,
    bufferConfig: { maxPrefetchFragments: 4, targetBufferSec: 25 },
    checkConsent: () => true,
  });

  try {
    // Part A: P0 ready & playing, P1 fails persistently with HTTP 429 -> must NOT loop on P1 or hammer P2
    engine.play(
      {
        text: 'P0',
        chunks: ['P0', 'P1-429', 'P2'],
        voiceId: 'holpdf-fr-lucie',
        language: 'fr-FR',
        speed: 1.0,
        volume: 1.0,
        sessionId: 1,
        fragmentId: 'f429',
        documentId: 'doc-429',
      },
      { onError: (e) => errors.push(e.code) }
    );

    await wait(120);
    assert.equal(quotaCalls, 1, `P1-429 ne doit être tenté qu'une seule fois en anticipation (reçu ${quotaCalls})`);
    assert.equal(
      calls.filter((c) => c.text === 'P2').length,
      0,
      'Après un 429, l’anticipation ne doit pas enchaîner sur P2'
    );
    assert.equal(player.played.length, 1, 'L’audio déjà prêt (P0) doit rester en lecture');
    assert.equal(player.isPlaying(), true);
    assert.equal(errors.length, 0, 'Une erreur 429 en anticipation ne doit pas interrompre P0');
    assert.equal(engine.getLastPrefetchError()?.code, 'provider-quota-exceeded');

    // Part B: Stale 429 rejection from an earlier generation must NEVER taint a newly started session
    engine.play({
      text: 'S0',
      chunks: ['S0', 'STALE-429'],
      voiceId: 'holpdf-fr-lucie',
      language: 'fr-FR',
      speed: 1.0,
      volume: 1.0,
      sessionId: 2,
      fragmentId: 'old-sess',
      documentId: 'doc-429',
    });
    await wait(40);
    assert.equal(typeof staleReject, 'function', 'STALE-429 doit être en vol');

    // Switch to a brand new active session (sessionId: 3)
    const activeErrors: string[] = [];
    engine.play(
      {
        text: 'N0',
        chunks: ['N0', 'N1'],
        voiceId: 'holpdf-fr-lucie',
        language: 'fr-FR',
        speed: 1.0,
        volume: 1.0,
        sessionId: 3,
        fragmentId: 'new-sess',
        documentId: 'doc-429',
      },
      { onError: (e) => activeErrors.push(e.code) }
    );
    await wait(40);

    // Late stale 429 rejection arrives from sessionId 2
    staleReject(createRemoteError('provider-quota-exceeded'));
    await wait(30);

    assert.equal(activeErrors.length, 0);
    assert.equal(engine.getLastPrefetchError(), null, 'Une erreur 429 obsolète ne doit jamais affecter la session active');
    assert.equal(player.isPlaying(), true);
    assert.equal(engine.getBufferSnapshot().futureReadyAudioSec, 6, 'La réserve active N1 doit rester intacte');
  } finally {
    engine.dispose();
  }
});

// 33. Launch playback immediately once target reserve is reached even while fragment 3 is still generating
test('33. Démarrage immédiat dès réserve atteinte même avec un 3e extrait encore en vol (limite, Pause et Arrêt respectés)', async () => {
  const store = new RemotePerformanceStore({ persistToStorage: false });
  const bucket = {
    providerId: 'hf-public-kokoro',
    providerVersion: '1.0.0',
    modelName: 'Kokoro-82M',
    voiceId: 'holpdf-en-us-kore',
    environment: 'win-edge',
  };
  for (let i = 0; i < 4; i += 1) {
    store.record(bucket, { rtf: 1.8, effectiveRtf: 1.8, totalRequestMs: 12600, audioDurationMs: 7000 });
  }

  let resolveThird!: (r: RemoteSynthesisResult) => void;
  let thirdStarted = false;
  const { registry } = makeRegistry(async ({ text, voiceId }) => {
    if (text === 'F3-SLOW') {
      thirdStarted = true;
      return new Promise<RemoteSynthesisResult>((resolve) => {
        resolveThird = resolve;
      });
    }
    await wait(text === 'F2' ? 25 : 5);
    return fakeAudio(voiceId, 6, 10800);
  });

  const diag = new RemoteDiagnosticsCollector();
  const player = new MockPlayer();
  const engine = new RemoteEngine({
    registry,
    cache: new RemoteAudioCache(),
    player,
    diagnostics: diag,
    performanceStore: store,
    environmentBucket: 'win-edge',
    prefetchCount: 4,
    bufferConfig: {
      startupAdditionalWaitMaxMs: 3000,
      autoPrepareTargetFragments: 2,
      autoPrepareTargetSec: 12,
      targetBufferSec: 25,
    },
    checkConsent: () => true,
  });

  try {
    const startMs = Date.now();
    engine.play({
      text: 'F1',
      chunks: ['F1', 'F2', 'F3-SLOW', 'F4'],
      voiceId: 'holpdf-en-us-kore',
      language: 'en-US',
      speed: 1.0,
      volume: 1.0,
      sessionId: 1,
      fragmentId: 'f3flight',
      documentId: 'doc-f3flight',
    });

    await wait(120);
    const elapsedMs = Date.now() - startMs;

    assert.equal(player.played.length, 1, 'La lecture doit démarrer dès que F2 est prêt');
    assert.equal(thirdStarted, true, 'F3-SLOW doit avoir été lancé en arrière-plan');
    assert.ok(elapsedMs < 1500, `Ne doit pas attendre F3-SLOW ni les 3000ms (écoulé: ${elapsedMs}ms)`);
    assert.ok(
      (diag.getBufferSummary().startupAdditionalWaitMs ?? 9999) < 1500,
      'startupAdditionalWaitMs doit refléter la libération immédiate dès F2'
    );

    // Finish F3-SLOW cleanly and verify Pause & Stop are respected during a new startup wait
    resolveThird(fakeAudio('holpdf-en-us-kore', 6, 10800));
    await wait(25);

    // Stop resets cleanly and a stopped startup wait never starts playback
    engine.play({
      text: 'G1',
      chunks: ['G1', 'F3-SLOW'],
      voiceId: 'holpdf-en-us-kore',
      language: 'en-US',
      speed: 1.0,
      volume: 1.0,
      sessionId: 2,
      fragmentId: 'stop-during-wait',
      documentId: 'doc-f3flight',
    });
    await wait(25);
    const playedBeforeStop = player.played.length;
    engine.stop('user-stop');
    await wait(80);
    assert.equal(player.played.length, playedBeforeStop, 'stop() doit bloquer tout démarrage différé');
    assert.equal(engine.getStatus().stage, 'stopped');
    resolveThird(fakeAudio('holpdf-en-us-kore', 6, 10800));
    await wait(20);
    assert.equal(player.played.length, playedBeforeStop);
  } finally {
    engine.dispose();
  }
});

// 34. Chaining paragraphs in the same session does NOT repeat startup delay; a real new session restores it
test('34. Enchaînement de paragraphes de la même session sans répéter le délai de démarrage ; nouvelle session rétablit la logique initiale', async () => {
  const store = new RemotePerformanceStore({ persistToStorage: false });
  const bucket = {
    providerId: 'hf-public-kokoro',
    providerVersion: '1.0.0',
    modelName: 'Kokoro-82M',
    voiceId: 'holpdf-en-us-kore',
    environment: 'win-edge',
  };
  for (let i = 0; i < 4; i += 1) {
    store.record(bucket, { rtf: 1.85, effectiveRtf: 1.85, totalRequestMs: 12950, audioDurationMs: 7000 });
  }

  const { registry } = makeRegistry(async ({ text, voiceId, signal }) => {
    const delayMs = text === 'P2-B' || text === 'NEW-B' ? 120 : 10;
    await new Promise<void>((resolve, reject) => {
      if (signal?.aborted) {
        const abortErr = new Error('Aborted');
        abortErr.name = 'AbortError';
        reject(abortErr);
        return;
      }
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, delayMs);
      const onAbort = () => {
        clearTimeout(timer);
        const abortErr = new Error('Aborted');
        abortErr.name = 'AbortError';
        reject(abortErr);
      };
      signal?.addEventListener('abort', onAbort, { once: true });
    });
    return fakeAudio(voiceId, 6, 11100);
  });

  const diag = new RemoteDiagnosticsCollector();
  const player = new MockPlayer();
  const seenMessages: string[] = [];
  const engine = new RemoteEngine({
    registry,
    cache: new RemoteAudioCache(),
    player,
    diagnostics: diag,
    performanceStore: store,
    environmentBucket: 'win-edge',
    prefetchCount: 2,
    bufferConfig: {
      startupAdditionalWaitMaxMs: 250,
      autoPrepareTargetFragments: 2,
      autoPrepareTargetSec: 12,
    },
    checkConsent: () => true,
  });
  engine.onStatus((s) => seenMessages.push(s.message));

  try {
    // 1. Real initial session (sessionId: 1, paragraph 1) -> MUST wait for startup cushion
    engine.play({
      text: 'P1-A',
      chunks: ['P1-A', 'P1-B'],
      voiceId: 'holpdf-en-us-kore',
      language: 'en-US',
      speed: 1.0,
      volume: 1.0,
      sessionId: 1,
      fragmentId: 'para-1',
      documentId: 'doc-chain-sess',
    });
    await wait(60);
    assert.equal(player.played.length, 1);
    const firstSessionWaitMs = diag.getBufferSummary().startupAdditionalWaitMs ?? 0;
    assert.ok(firstSessionWaitMs >= 5, 'La première session doit exécuter la préparation initiale');

    // 2. Paragraph 2 chained inside the SAME session (same sessionId: 1, no stop())
    seenMessages.length = 0;
    const para2Start = Date.now();
    engine.play({
      text: 'P2-A',
      chunks: ['P2-A', 'P2-B'],
      voiceId: 'holpdf-en-us-kore',
      language: 'en-US',
      speed: 1.0,
      volume: 1.0,
      sessionId: 1,
      fragmentId: 'para-2',
      documentId: 'doc-chain-sess',
    });
    await wait(45);
    const para2Elapsed = Date.now() - para2Start;
    assert.equal(player.played.length, 2, 'Paragraphe 2 doit démarrer immédiatement sans attendre P2-B (120ms)');
    assert.ok(para2Elapsed < 110, `Délai de démarrage répété à tort sur la même session: ${para2Elapsed}ms`);
    assert.equal(
      seenMessages.includes('Préparation de votre lecture…'),
      false,
      'Un enchaînement de la même session ne doit pas réafficher « Préparation de votre lecture… »'
    );

    // 3. Real new session (after stop() or new sessionId: 2) -> MUST restore initial startup wait logic
    engine.stop('navigation');
    seenMessages.length = 0;
    const newSessStart = Date.now();
    engine.play({
      text: 'NEW-A',
      chunks: ['NEW-A', 'NEW-B'],
      voiceId: 'holpdf-en-us-kore',
      language: 'en-US',
      speed: 1.0,
      volume: 1.0,
      sessionId: 2,
      fragmentId: 'para-new',
      documentId: 'doc-chain-sess',
    });
    await wait(40);
    // Because NEW-B takes 120ms and startup wait is active, playback must NOT have started at 40ms
    assert.equal(player.played.length, 2, 'Une vraie nouvelle session doit attendre la réserve initiale');
    assert.equal(
      seenMessages.includes('Préparation de votre lecture…'),
      true,
      'Une vraie nouvelle session doit réafficher « Préparation de votre lecture… »'
    );
    await wait(130);
    const newSessElapsed = Date.now() - newSessStart;
    assert.equal(player.played.length, 3, 'La nouvelle session doit démarrer dès que NEW-B est prêt');
    assert.ok(newSessElapsed >= 110);
  } finally {
    engine.dispose();
  }
});
