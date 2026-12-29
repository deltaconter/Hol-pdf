import test from 'node:test';
import assert from 'node:assert/strict';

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
import { RemotePrefetchQueue } from '../src/utils/tts/remote/RemotePrefetchQueue';
import { RemoteProviderRegistry } from '../src/utils/tts/remote/RemoteProviderRegistry';
import { createRemoteError } from '../src/utils/tts/remote/RemoteErrorHandler';
import type {
  RemoteAudioPlaybackCallbacks,
  RemoteAudioPlayerLike,
} from '../src/utils/tts/remote/RemoteAudioPlayer';
import type { RemoteSynthesisResult } from '../src/utils/tts/remote/RemoteTypes';
import { APP_VERSION } from '../src/config';

function makeWav(durationSec: number, byteSizeOverride?: number, sampleRate = 24000): ArrayBuffer {
  const numSamples = Math.max(16, Math.round(durationSec * sampleRate));
  const dataBytes = byteSizeOverride !== undefined ? Math.max(0, byteSizeOverride - 44) : numSamples * 2;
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

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

class MockAdaptivePlayer implements RemoteAudioPlayerLike {
  public playing = false;
  public paused = false;
  public activeCount = 0;
  public maxOverlap = 0;
  public playedResults: RemoteSynthesisResult[] = [];
  public preparedNextResults: RemoteSynthesisResult[] = [];
  public remainingDurationSec = 4;
  private cb?: RemoteAudioPlaybackCallbacks;

  public async play(
    result: RemoteSynthesisResult,
    _options: { speed: number; volume: number },
    callbacks?: RemoteAudioPlaybackCallbacks
  ): Promise<void> {
    this.stop();
    this.activeCount += 1;
    if (this.activeCount > this.maxOverlap) this.maxOverlap = this.activeCount;
    this.playing = true;
    this.paused = false;
    this.cb = callbacks;
    this.playedResults.push(result);
    this.remainingDurationSec = result.durationSec ?? 0;
    callbacks?.onStart?.({ decodeMs: 1, durationSec: result.durationSec });
  }

  public triggerEnd(): void {
    if (!this.playing) return;
    const cb = this.cb;
    this.playing = false;
    this.activeCount = Math.max(0, this.activeCount - 1);
    this.cb = undefined;
    cb?.onEnd?.();
  }

  public prepareNext(result: RemoteSynthesisResult): void {
    this.preparedNextResults.push(result);
  }

  public clearPreparedNext(): void {
    // noop
  }

  public getRemainingDurationSec(): number {
    return this.playing ? this.remainingDurationSec : 0;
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

function makeRegistryWithHandler(
  synthesize: (
    text: string,
    voiceId: string,
    signal?: AbortSignal
  ) => Promise<RemoteSynthesisResult>
): {
  registry: RemoteProviderRegistry;
  getConcurrent: () => number;
  getMaxConcurrent: () => number;
  getCalls: () => Array<{ text: string; voiceId: string }>;
} {
  let concurrent = 0;
  let maxConcurrent = 0;
  const calls: Array<{ text: string; voiceId: string }> = [];

  const registry = new RemoteProviderRegistry({ registerDefaults: false });
  registry.replaceProvider({
    id: 'adaptive-fake',
    name: 'Adaptive Fake',
    version: '1.0.0',
    getDescriptor: () => ({
      id: 'adaptive-fake',
      name: 'Adaptive Fake',
      version: '1.0.0',
      kind: 'custom',
      isTemporary: false,
      targetLabel: 'local-test',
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
      supportedLanguages: ['fr-FR'],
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
        return await synthesize(req.text, req.voiceId, signal);
      } finally {
        concurrent = Math.max(0, concurrent - 1);
      }
    },
    checkHealth: async () => ({ ok: true, status: 'ready', latencyMs: 1, checkedAtMs: Date.now() }),
    dispose: () => {},
  });

  return {
    registry,
    getConcurrent: () => concurrent,
    getMaxConcurrent: () => maxConcurrent,
    getCalls: () => calls,
  };
}

function makeFakeResult(
  text: string,
  voiceId: string,
  durationSec = 8,
  generationMs = 2000,
  byteSizeOverride?: number
): RemoteSynthesisResult {
  const audioData = makeWav(durationSec, byteSizeOverride);
  // Tag length uniquely via sampleRate field isn't ideal; callers can track by duration/text via map if needed
  void text;
  return {
    audioData,
    format: 'wav',
    mimeType: 'audio/wav',
    durationSec,
    sampleRate: 24000,
    voiceId,
    providerId: 'adaptive-fake',
    providerVersion: '1.0.0',
    generationMs,
    totalRequestMs: generationMs,
    downloadMs: 10,
    synthesizedSpeed: 1.0,
    connectionReused: true,
    schemaReused: true,
    reconnectCount: 0,
  };
}

test('1. Modes adaptatifs selon le RTF (0.3, 0.7, 0.95, 1.2, 2.0) avec hystérésis et échantillons minimaux', () => {
  assert.equal(DEFAULT_REMOTE_BUFFER_CONFIG.minBufferSec, 8);
  assert.equal(DEFAULT_REMOTE_BUFFER_CONFIG.targetBufferSec, 20);
  assert.equal(DEFAULT_REMOTE_BUFFER_CONFIG.maxBufferSec, 30);
  assert.equal(DEFAULT_REMOTE_BUFFER_CONFIG.maxPrefetchFragments, 4);

  const ctrl = new RemoteAdaptiveController();

  // Single spike before minReliableSamples (3) must NOT prematurely jump to 'prepare'
  const earlySpike = ctrl.evaluate({
    validSampleCount: 1,
    medianEffectiveRtf: 2.0,
    rtfStdDev: null,
    recentErrorCount: 0,
    observationCount: 1,
  });
  assert.equal(earlySpike.mode, 'fluid');

  // RTF 0.3 → fluid, moderate reserve
  const r03 = ctrl.evaluate({
    validSampleCount: 4,
    medianEffectiveRtf: 0.3,
    rtfStdDev: 0.04,
    recentErrorCount: 0,
    observationCount: 4,
  });
  assert.equal(r03.mode, 'fluid');
  assert.ok(r03.targetBufferSec <= 14);
  assert.equal(r03.startupStrategy, 'fluid');

  // RTF 0.7 → fluid, normal reserve up to targetBufferSec (20s)
  const r07 = ctrl.evaluate({
    validSampleCount: 6,
    medianEffectiveRtf: 0.7,
    rtfStdDev: 0.05,
    recentErrorCount: 0,
    observationCount: 6,
  });
  assert.equal(r07.mode, 'fluid');
  assert.equal(r07.targetBufferSec, 20);
  assert.equal(r07.startupStrategy, 'fluid');

  // RTF 0.95 → cautious / balanced, enlarged reserve & longer natural fragment preference
  const r095 = ctrl.evaluate({
    validSampleCount: 8,
    medianEffectiveRtf: 0.95,
    rtfStdDev: 0.08,
    recentErrorCount: 0,
    observationCount: 8,
  });
  assert.equal(r095.mode, 'cautious');
  assert.ok(r095.targetBufferSec >= 22 && r095.targetBufferSec <= 30);
  assert.equal(r095.preferredFragmentScale, 'longer');
  assert.equal(r095.startupStrategy, 'balanced');

  // RTF 1.2 → prepare / auto-prepare, autonomous bounded startup wait (never 30s)
  const r12 = ctrl.evaluate({
    validSampleCount: 11,
    medianEffectiveRtf: 1.2,
    rtfStdDev: 0.09,
    recentErrorCount: 0,
    observationCount: 11,
  });
  assert.equal(r12.mode, 'prepare');
  assert.equal(r12.targetBufferSec, 30);
  assert.equal(r12.startupStrategy, 'auto-prepare');
  assert.ok(r12.startupTargetFragments >= 2);
  assert.ok(r12.startupTargetSec >= 10 && r12.startupTargetSec <= 15);
  assert.ok(r12.startupAdditionalWaitMaxMs <= 5000);

  // RTF 2.0 → remains prepare / auto-prepare, capped at maxBufferSec (30s)
  const r20 = ctrl.evaluate({
    validSampleCount: 14,
    medianEffectiveRtf: 2.0,
    rtfStdDev: 0.12,
    recentErrorCount: 0,
    observationCount: 14,
  });
  assert.equal(r20.mode, 'prepare');
  assert.equal(r20.targetBufferSec, 30);
  assert.equal(r20.startupStrategy, 'auto-prepare');

  // Unstable network (high stdDev / errors) pushes fresh controller into cautious / balanced mode
  const ctrlUnstable = new RemoteAdaptiveController();
  const unstable = ctrlUnstable.evaluate({
    validSampleCount: 5,
    medianEffectiveRtf: 0.6,
    rtfStdDev: 0.35,
    recentErrorCount: 1,
    observationCount: 6,
  });
  assert.equal(unstable.mode, 'cautious');
  assert.equal(unstable.startupStrategy, 'balanced');
  assert.equal(unstable.unstableNetwork, true);
});

test('2. Les durées estimées en cours de génération ne sont JAMAIS comptées dans availableBufferSec', async () => {
  let resolveSecond!: (r: RemoteSynthesisResult) => void;
  const { registry } = makeRegistryWithHandler(async (text, voiceId) => {
    if (text === 'Fragment 1') {
      return makeFakeResult(text, voiceId, 6, 1000);
    }
    return new Promise((resolve) => {
      resolveSecond = resolve;
    });
  });

  const player = new MockAdaptivePlayer();
  const diag = new RemoteDiagnosticsCollector();
  const engine = new RemoteEngine({
    registry,
    cache: new RemoteAudioCache(),
    player,
    diagnostics: diag,
    prefetchCount: 4,
    checkConsent: () => true,
  });

  engine.play({
    text: 'Fragment 1',
    chunks: ['Fragment 1', 'Fragment 2 en cours'],
    voiceId: 'holpdf-fr-lucie',
    language: 'fr-FR',
    speed: 1.0,
    volume: 0.9,
    sessionId: 1,
    fragmentId: 'f1',
    documentId: 'doc-est',
  });

  await wait(25);
  const snap = engine.getBufferSnapshot();
  assert.equal(snap.availableBufferSec, 6);
  assert.equal(snap.bufferedFragmentCount, 0);
  assert.ok(snap.inFlightEstimatedSec !== null && snap.inFlightEstimatedSec > 0);
  // Estimated duration must never inflate real availableBufferSec
  assert.equal(snap.availableBufferSec, 6);

  resolveSecond(makeFakeResult('Fragment 2 en cours', 'holpdf-fr-lucie', 7, 1500));
  await wait(25);
  const snapAfter = engine.getBufferSnapshot();
  assert.equal(snapAfter.availableBufferSec, 13);
  assert.equal(snapAfter.bufferedFragmentCount, 1);
  assert.equal(snapAfter.inFlightEstimatedSec, null);
  engine.dispose();
});

test('3. Concurrence strictement 1, limite 4 fragments, limite mémoire et pré-décodage du suivant', async () => {
  const { registry, getMaxConcurrent, getCalls } = makeRegistryWithHandler(
    async (text, voiceId) => {
      await wait(10);
      // 8s real audio each, 200 KB each
      return makeFakeResult(text, voiceId, 8, 1200, 200 * 1024);
    }
  );

  const player = new MockAdaptivePlayer();
  const diag = new RemoteDiagnosticsCollector();
  const engine = new RemoteEngine({
    registry,
    cache: new RemoteAudioCache(),
    player,
    diagnostics: diag,
    prefetchCount: 4,
    bufferConfig: {
      minBufferSec: 8,
      targetBufferSec: 30,
      maxBufferSec: 30,
      maxPrefetchFragments: 4,
      maxMemoryBytes: 500 * 1024, // Allows ~2–3 fragments (400–600 KB) before stopping!
    },
    checkConsent: () => true,
  });

  engine.play({
    text: 'A',
    chunks: ['A', 'B', 'C', 'D', 'E', 'F'],
    voiceId: 'holpdf-fr-lucie',
    language: 'fr-FR',
    speed: 1.0,
    volume: 0.9,
    sessionId: 1,
    fragmentId: 'f1',
    documentId: 'doc-mem',
  });

  await wait(120);
  assert.equal(getMaxConcurrent(), 1);
  assert.ok(player.preparedNextResults.length >= 1, 'Le fragment suivant doit être pré-décodé');
  const snap = engine.getBufferSnapshot();
  assert.ok(snap.bufferedFragmentCount <= 4);
  // Memory cap (500 KB) halted prefetch before all 6 fragments were fetched
  assert.ok(getCalls().length < 6, `Attendu < 6 appels, reçu ${getCalls().length}`);
  assert.equal(player.maxOverlap, 1);
  engine.dispose();
});

test('4. Vitesse de lecture ajuste la réserve réelle et le RTF effectif', async () => {
  const { registry } = makeRegistryWithHandler(async (text, voiceId) =>
    makeFakeResult(text, voiceId, 10, 1000)
  );
  const player = new MockAdaptivePlayer();
  const diag = new RemoteDiagnosticsCollector();
  const engine = new RemoteEngine({
    registry,
    cache: new RemoteAudioCache(),
    player,
    diagnostics: diag,
    prefetchCount: 0,
    checkConsent: () => true,
  });

  engine.play({
    text: 'Test vitesse',
    voiceId: 'holpdf-fr-lucie',
    language: 'fr-FR',
    speed: 1.0,
    volume: 0.9,
    sessionId: 1,
    fragmentId: 'f1',
    documentId: 'doc-spd',
  });
  await wait(20);
  assert.equal(engine.getBufferSnapshot().availableBufferSec, 10);

  engine.setSpeed(2.0);
  player.remainingDurationSec = 5;
  assert.equal(engine.getBufferSnapshot().availableBufferSec, 5);
  engine.dispose();
});

test('5. Perte réseau, HTTP 429 et HTTP 503 : poursuit sur la réserve puis stoppe proprement sans sauter de fragment', async () => {
  let failMode: 'none' | 'offline' | '429' | '503' = 'none';
  const { registry } = makeRegistryWithHandler(async (text, voiceId) => {
    await wait(5);
    if (failMode === 'offline') {
      throw createRemoteError('network-offline');
    }
    if (failMode === '429') {
      throw createRemoteError('provider-quota-exceeded');
    }
    if (failMode === '503') {
      throw createRemoteError('provider-unavailable');
    }
    return makeFakeResult(text, voiceId, 6, 800);
  });

  const player = new MockAdaptivePlayer();
  const diag = new RemoteDiagnosticsCollector();
  const errors: Array<{ code: string; chunkIndex: number }> = [];
  const engine = new RemoteEngine({
    registry,
    cache: new RemoteAudioCache(),
    player,
    diagnostics: diag,
    prefetchCount: 1,
    checkConsent: () => true,
  });

  try {
    // Fetch chunk 0 & prefetch chunk 1 while online, then go offline before chunk 2!
    failMode = 'none';
    engine.play(
      {
        text: 'P0',
        chunks: ['P0', 'P1', 'P2', 'P3'],
        voiceId: 'holpdf-fr-lucie',
        language: 'fr-FR',
        speed: 1.0,
        volume: 0.9,
        sessionId: 1,
        fragmentId: 'f1',
        documentId: 'doc-net',
      },
      {
        onError: (err, info) => errors.push({ code: err.code, chunkIndex: info.chunkIndex }),
      }
    );
    await wait(25);
    // Chunk 0 playing, Chunk 1 already prefetched. Now cut network.
    failMode = 'offline';
    player.triggerEnd(); // Advance seamlessly to cached Chunk 1!
    await wait(25);
    assert.equal(player.playedResults.length, 2, 'Chunk 1 doit continuer depuis la réserve');
    assert.equal(errors.length, 0, 'Aucune erreur tant que la réserve est disponible');

    // Exhaust reserve → hits offline error strictly at chunk 2 (no skipped fragment!)
    player.triggerEnd();
    await wait(25);
    assert.equal(errors.length, 1);
    assert.equal(errors[0].code, 'network-offline');
    assert.equal(errors[0].chunkIndex, 2);

  // Verify HTTP 429 & 503 surface exact error codes without skipping
  failMode = '429';
  engine.play(
    {
      text: 'Q0',
      voiceId: 'holpdf-fr-lucie',
      language: 'fr-FR',
      speed: 1.0,
      volume: 0.9,
      sessionId: 2,
      fragmentId: 'f2',
      documentId: 'doc-net',
    },
    {
      onError: (err, info) => errors.push({ code: err.code, chunkIndex: info.chunkIndex }),
    }
  );
  await wait(25);
  assert.equal(errors[1].code, 'provider-quota-exceeded');

  failMode = '503';
  engine.play(
    {
      text: 'S0',
      voiceId: 'holpdf-fr-lucie',
      language: 'fr-FR',
      speed: 1.0,
      volume: 0.9,
      sessionId: 3,
      fragmentId: 'f3',
      documentId: 'doc-net',
    },
    {
      onError: (err, info) => errors.push({ code: err.code, chunkIndex: info.chunkIndex }),
    }
  );
    await wait(25);
    assert.equal(errors[2].code, 'provider-unavailable');
  } finally {
    engine.dispose();
  }
});

test('6. Pause/reprise répétées, navigation rapide, changement de document, changement de voix et révocation de consentement', async () => {
  let consentGranted = true;
  const { registry, getCalls } = makeRegistryWithHandler(async (text, voiceId) => {
    await wait(8);
    return makeFakeResult(text, voiceId, 5, 600);
  });

  const player = new MockAdaptivePlayer();
  const diag = new RemoteDiagnosticsCollector();
  const engine = new RemoteEngine({
    registry,
    cache: new RemoteAudioCache(),
    player,
    diagnostics: diag,
    prefetchCount: 2,
    checkConsent: () => consentGranted,
  });

  // Start doc A
  engine.play({
    text: 'DocA-0',
    chunks: ['DocA-0', 'DocA-1'],
    voiceId: 'holpdf-fr-lucie',
    language: 'fr-FR',
    speed: 1.0,
    volume: 0.9,
    sessionId: 1,
    fragmentId: 'fa',
    documentId: 'doc-A',
  });
  await wait(40);
  const callsAfterStart = getCalls().length;
  assert.ok(callsAfterStart >= 2);

  // Repeated pause / resume should NOT regenerate DocA-0
  engine.pause();
  engine.resume();
  engine.pause();
  engine.resume();
  await wait(30);
  assert.equal(getCalls().length, callsAfterStart, 'Pause/reprise ne doit pas régénérer');

  // Cross-page lookahead candidates via setUpcomingPrefetchTexts
  engine.setUpcomingPrefetchTexts(['DocA-Page2-0'], 1);
  await wait(30);
  assert.ok(getCalls().some((c) => c.text === 'DocA-Page2-0'));

  // Rapid navigation cancels stale task cleanly
  engine.play({
    text: 'Nav1',
    voiceId: 'holpdf-fr-lucie',
    language: 'fr-FR',
    speed: 1.0,
    volume: 0.9,
    sessionId: 2,
    fragmentId: 'fn1',
    documentId: 'doc-A',
  });
  engine.play({
    text: 'Nav2',
    voiceId: 'holpdf-fr-lucie',
    language: 'fr-FR',
    speed: 1.0,
    volume: 0.9,
    sessionId: 3,
    fragmentId: 'fn2',
    documentId: 'doc-A',
  });
  await wait(40);

  // Document change clears old document context cleanly
  engine.clearDocumentData('doc-A');
  engine.play({
    text: 'DocB-0',
    voiceId: 'holpdf-fr-lucie',
    language: 'fr-FR',
    speed: 1.0,
    volume: 0.9,
    sessionId: 4,
    fragmentId: 'fb',
    documentId: 'doc-B',
  });
  await wait(30);

  // Voice change synthesizes new voice without reusing incompatible cache
  const beforeVoiceCalls = getCalls().length;
  engine.play({
    text: 'DocB-0',
    voiceId: 'holpdf-en-sarah',
    language: 'en-US',
    speed: 1.0,
    volume: 0.9,
    sessionId: 5,
    fragmentId: 'fb-v2',
    documentId: 'doc-B',
  });
  await wait(30);
  assert.equal(getCalls().length, beforeVoiceCalls + 1);
  assert.equal(getCalls()[getCalls().length - 1].voiceId, 'holpdf-en-sarah');

  // Consent revocation blocks any further synthesis / prefetch
  consentGranted = false;
  const beforeRevokedCalls = getCalls().length;
  let consentErrSeen = false;
  engine.play(
    {
      text: 'SecretDoc',
      voiceId: 'holpdf-fr-lucie',
      language: 'fr-FR',
      speed: 1.0,
      volume: 0.9,
      sessionId: 6,
      fragmentId: 'fsec',
      documentId: 'doc-C',
    },
    {
      onError: (err) => {
        if (err.code === 'consent-required') consentErrSeen = true;
      },
    }
  );
  await wait(20);
  assert.equal(consentErrSeen, true);
  assert.equal(getCalls().length, beforeRevokedCalls);

  engine.dispose();
});

test('7. Lecture simulée de 30 minutes (180 fragments × 10s) : zéro répétition, zéro double lecture, limites respectées', async () => {
  const totalFragments = 180; // 180 * 10s = 1800s = 30 minutes
  const chunks = Array.from({ length: totalFragments }, (_, i) => `Frag-${i}`);
  const synthCounts = new Map<string, number>();

  const { registry, getMaxConcurrent } = makeRegistryWithHandler(async (text, voiceId) => {
    synthCounts.set(text, (synthCounts.get(text) ?? 0) + 1);
    return makeFakeResult(text, voiceId, 10, 4000, 128 * 1024);
  });

  const player = new MockAdaptivePlayer();
  const diag = new RemoteDiagnosticsCollector();
  const playedIndices: number[] = [];

  const engine = new RemoteEngine({
    registry,
    cache: new RemoteAudioCache(),
    player,
    diagnostics: diag,
    prefetchCount: 4,
    bufferConfig: {
      minBufferSec: 8,
      targetBufferSec: 20,
      maxBufferSec: 30,
      maxPrefetchFragments: 4,
      maxMemoryBytes: 8 * 1024 * 1024,
    },
    checkConsent: () => true,
  });

  let completed = false;
  engine.play(
    {
      text: chunks[0],
      chunks,
      voiceId: 'holpdf-fr-lucie',
      language: 'fr-FR',
      speed: 1.0,
      volume: 0.9,
      sessionId: 1,
      fragmentId: 'sim-30m',
      documentId: 'doc-30m',
    },
    {
      onProgress: (info) => playedIndices.push(info.chunkIndex),
      onEnd: () => {
        completed = true;
      },
    }
  );

  for (let i = 0; i < totalFragments; i += 1) {
    // Allow microtasks/prefetch to settle cleanly
    await wait(2);
    const snap = engine.getBufferSnapshot();
    assert.ok(snap.bufferedFragmentCount <= 4, `Dépassement maxPrefetchFragments : ${snap.bufferedFragmentCount}`);
    assert.ok(snap.memoryUsedBytes <= 8 * 1024 * 1024, 'Dépassement mémoire');
    player.triggerEnd();
  }

  await wait(20);
  assert.equal(completed, true);
  assert.equal(playedIndices.length, totalFragments);
  assert.equal(playedIndices[0], 0);
  assert.equal(playedIndices[totalFragments - 1], totalFragments - 1);
  // Strictly ordered, zero skips, zero repeats
  for (let i = 0; i < totalFragments; i += 1) {
    assert.equal(playedIndices[i], i);
  }
  // Every fragment synthesized at most once
  for (const [k, count] of synthCounts.entries()) {
    assert.equal(count, 1, `Fragment ${k} régénéré ${count} fois`);
  }
  assert.equal(getMaxConcurrent(), 1);
  assert.equal(player.maxOverlap, 1);

  // Verify JSON report v1.3.3 contains all required bufferSummary fields
  assert.equal(REMOTE_DIAGNOSTIC_FILENAME, `HolPdf_Audio_Diagnostic_v${APP_VERSION}.json`);
  const report = diag.exportReport();
  assert.equal(report.holpdfVersion, APP_VERSION);
  assert.ok(report.bufferSummary);
  assert.equal(typeof report.bufferSummary.currentAvailableBufferSec, 'number');
  assert.ok(report.bufferSummary.minObservedBufferSec !== null);
  assert.ok(report.bufferSummary.maxObservedBufferSec !== null);
  assert.equal(typeof report.bufferSummary.bufferUnderrunCount, 'number');
  assert.equal(typeof report.bufferSummary.seamlessTransitionsCount, 'number');
  assert.ok(report.bufferSummary.seamlessTransitionsCount > 0);
  assert.equal(typeof report.bufferSummary.cumulativeInvoluntaryWaitMs, 'number');
  assert.ok(report.bufferSummary.prefetchedFragmentsUsed > 0);
  assert.equal(typeof report.bufferSummary.prefetchedFragmentsAbandoned, 'number');
  assert.ok(report.bufferSummary.requestsAvoidedByCache > 0);
  assert.ok(report.bufferSummary.totalAudioBytesDownloaded > 0);
  assert.ok(report.bufferSummary.effectiveRtf !== null);
  assert.equal(report.bufferSummary.activeAdaptiveMode, 'fluid');

  // Ensure queue strictly caps maxPrefetchCount to 4
  const q = new RemotePrefetchQueue({ maxPrefetchCount: 99, maxConcurrent: 4 });
  assert.equal(q.getMaxPrefetchCount(), 4);

  engine.dispose();
});
