import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_REMOTE_SEGMENTATION_CONFIG,
  segmentParagraphForRemoteTTS,
} from '../src/utils/tts/remote/RemoteTextSegmenter';
import {
  classifyRtf,
  REMOTE_DIAGNOSTIC_FILENAME,
  RemoteDiagnosticsCollector,
  RTF_ROLLING_WINDOW_SIZE,
} from '../src/utils/tts/remote/RemoteDiagnostics';
import { RemoteAudioCache } from '../src/utils/tts/remote/RemoteAudioCache';
import { RemoteEngine } from '../src/utils/tts/remote/RemoteEngine';
import { RemotePrefetchQueue } from '../src/utils/tts/remote/RemotePrefetchQueue';
import { RemoteProviderRegistry } from '../src/utils/tts/remote/RemoteProviderRegistry';
import { GradioKokoroProvider } from '../src/utils/tts/remote/providers/huggingface/GradioKokoroProvider';
import type {
  RemoteAudioPlaybackCallbacks,
  RemoteAudioPlayerLike,
} from '../src/utils/tts/remote/RemoteAudioPlayer';
import type { RemoteSynthesisResult } from '../src/utils/tts/remote/RemoteTypes';
import { APP_VERSION } from '../src/config';
import { normalizeForReading } from '../src/utils/reading';

function makeValidWavBuffer(durationSec = 1, sampleRate = 24000): ArrayBuffer {
  const numSamples = Math.max(16, Math.round(durationSec * sampleRate));
  const dataBytes = numSamples * 2;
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

function tokenizeWords(text: string): string[] {
  return text
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

function assertExactConservation(normalizedInput: string, joinedOutput: string): void {
  const expected = tokenizeWords(normalizedInput);
  const actual = tokenizeWords(joinedOutput);
  assert.deepEqual(actual, expected);
}

class FakeAudioPlayer implements RemoteAudioPlayerLike {
  public playing = false;
  public paused = false;
  public playCount = 0;
  public preparedCount = 0;
  public autoEndDelayMs: number | null = null;
  private cb?: RemoteAudioPlaybackCallbacks;
  private timer: ReturnType<typeof setTimeout> | null = null;

  public prepareFromUserGesture(): void {
    this.preparedCount += 1;
  }

  public async play(
    result: RemoteSynthesisResult,
    _options: { speed: number; volume: number },
    callbacks?: RemoteAudioPlaybackCallbacks
  ): Promise<void> {
    this.stop();
    this.playCount += 1;
    this.playing = true;
    this.paused = false;
    this.cb = callbacks;
    callbacks?.onStart?.({ decodeMs: 1.5, durationSec: result.durationSec });
    if (this.autoEndDelayMs !== null) {
      this.timer = setTimeout(() => {
        this.timer = null;
        if (this.playing) {
          this.playing = false;
          this.cb?.onEnd?.();
        }
      }, this.autoEndDelayMs);
    }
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
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.playing = false;
    this.paused = false;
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

test('1. Segmentation d’un paragraphe de ~100 caractères sans découpage inutile', () => {
  const text =
    'Bonjour HolPdf, ceci est un court paragraphe de démonstration pour vérifier la lecture rapide.';
  assert.ok(text.length >= 90 && text.length <= 115);

  const frags = segmentParagraphForRemoteTTS(text, {
    documentId: 'doc-100',
    pageIndex: 0,
    paragraphIndex: 0,
    useFastStartFirstFragment: true,
  });

  assert.equal(frags.length, 1);
  assert.equal(frags[0].isFastStartFragment, true);
  assert.equal(frags[0].documentId, 'doc-100');
  assert.equal(frags[0].pageIndex, 0);
  assert.equal(frags[0].paragraphIndex, 0);
  assert.equal(frags[0].fragmentIndex, 0);
  assert.ok(frags[0].estimatedDurationMs > 0);
  assertExactConservation(normalizeForReading(text), frags.map((f) => f.spokenText).join(' '));
});

test('2. Segmentation d’un paragraphe de ~500 caractères : premier fragment court puis fragments équilibrés', () => {
  const text =
    'Le démarrage rapide améliore nettement le confort de lecture vocale sur téléphone mobile. ' +
    'Lorsque le premier extrait envoyé au serveur reste bref, la voix commence à parler beaucoup plus tôt. ' +
    'Pendant cette première écoute, les fragments suivants sont préparés progressivement sans jamais envoyer le livre entier. ' +
    'Chaque phrase conserve sa ponctuation naturelle, son intonation et sa place exacte dans le document PDF original. ' +
    'Cette approche garantit une expérience fluide et respectueuse des ressources réseau.';
  assert.ok(text.length >= 470 && text.length <= 560);

  const frags = segmentParagraphForRemoteTTS(text, {
    documentId: 'doc-500',
    pageIndex: 1,
    paragraphIndex: 2,
    useFastStartFirstFragment: true,
  });

  assert.ok(frags.length >= 3);
  assert.equal(frags[0].isFastStartFragment, true);
  assert.ok(frags[0].characters <= DEFAULT_REMOTE_SEGMENTATION_CONFIG.firstFragmentSoftMax);
  for (let i = 1; i < frags.length; i += 1) {
    assert.equal(frags[i].isFastStartFragment, false);
    assert.ok(frags[i].characters <= DEFAULT_REMOTE_SEGMENTATION_CONFIG.subsequentSoftMax + 35);
  }
  assertExactConservation(normalizeForReading(text), frags.map((f) => f.spokenText).join(' '));
});

test('3. Segmentation d’un paragraphe de ~2 000 caractères avec conservation intégrale et offsets croissants', () => {
  const sentence =
    'La synthèse vocale distante doit rester équilibrée entre réactivité initiale et qualité de la prosodie française. ';
  const text = sentence.repeat(18).trim();
  assert.ok(text.length >= 1950 && text.length <= 2200);

  const frags = segmentParagraphForRemoteTTS(text, {
    documentId: 'doc-2000',
    pageIndex: 3,
    paragraphIndex: 1,
    useFastStartFirstFragment: false,
  });

  assert.ok(frags.length >= 8);
  assert.equal(frags[0].isFastStartFragment, false);
  let prevEnd = 0;
  for (let i = 0; i < frags.length; i += 1) {
    assert.equal(frags[i].fragmentIndex, i);
    assert.ok(frags[i].sourceStartOffset >= prevEnd - 1);
    assert.ok(frags[i].sourceEndOffset > frags[i].sourceStartOffset);
    assert.ok(frags[i].sourceEndOffset <= text.length);
    prevEnd = frags[i].sourceEndOffset;
  }
  assertExactConservation(normalizeForReading(text), frags.map((f) => f.spokenText).join(' '));
});

test('4. Segmentation d’un paragraphe de ~10 000 caractères sans perte ni répétition de mots', () => {
  const block =
    'Dans un long chapitre académique, les explications s’enchaînent avec des nuances importantes ; ' +
    'chaque argument s’appuie sur un exemple précis, mesuré le 15/03/2026 à 14 h 30, avec un taux de 12,5 %. ';
  const text = block.repeat(52).trim();
  assert.ok(text.length >= 9800 && text.length <= 10600);

  const t0 = performance.now();
  const frags = segmentParagraphForRemoteTTS(text, {
    documentId: 'doc-10000',
    pageIndex: 10,
    paragraphIndex: 0,
    useFastStartFirstFragment: true,
  });
  const elapsedMs = performance.now() - t0;

  assert.ok(elapsedMs < 500, `Segmentation trop lente : ${elapsedMs} ms`);
  assert.ok(frags.length >= 35);
  assert.ok(frags[0].characters <= DEFAULT_REMOTE_SEGMENTATION_CONFIG.firstFragmentSoftMax);
  assertExactConservation(normalizeForReading(text), frags.map((f) => f.spokenText).join(' '));
});

test('5. Préservation des dialogues, ponctuation française, abréviations, nombres et dates', () => {
  const text =
    '— Bonjour M. Dupont ! dit Mme Martin. Avez-vous lu le rapport n° 4 du Dr Bernard ? ' +
    'Il indique 12,5 % de progression entre le 15/03/2026 et le 20/04/2026, à 14 h 30 précises, soit 25 € économisés (voir fig. 2, etc.) ; ' +
    'c’est remarquable : « la qualité reste excellente », conclut-il.';

  const frags = segmentParagraphForRemoteTTS(text, {
    documentId: 'doc-fr',
    pageIndex: 0,
    paragraphIndex: 0,
    useFastStartFirstFragment: true,
  });

  // Never split right after abbreviation title tokens
  for (const frag of frags) {
    assert.equal(/(?:^|\s)(?:M|Mme|Dr|fig|etc)\.$/i.test(frag.spokenText), false, frag.spokenText);
  }
  assertExactConservation(normalizeForReading(text), frags.map((f) => f.spokenText).join(' '));
});

test('6. Texte sans ponctuation découpé proprement sur des espaces sans couper les mots', () => {
  const words = Array.from({ length: 120 }, (_, i) => `mot${i + 1}`);
  const text = words.join(' ');

  const frags = segmentParagraphForRemoteTTS(text, {
    documentId: 'doc-nopunct',
    pageIndex: 0,
    paragraphIndex: 0,
    useFastStartFirstFragment: true,
  });

  assert.ok(frags.length >= 3);
  assertExactConservation(text, frags.map((f) => f.spokenText).join(' '));
});

test('7. Premier fragment court non réappliqué systématiquement aux paragraphes suivants', () => {
  const text =
    'Première phrase suffisamment longue pour tester le comportement par défaut du segmenteur sur un paragraphe classique. ' +
    'Deuxième phrase complémentaire qui prolonge naturellement le propos sans forcer un court démarrage. ' +
    'Troisième phrase finale de contrôle.';

  const firstPara = segmentParagraphForRemoteTTS(text, {
    documentId: 'doc-sess',
    pageIndex: 0,
    paragraphIndex: 0,
    useFastStartFirstFragment: true,
  });
  const secondPara = segmentParagraphForRemoteTTS(text, {
    documentId: 'doc-sess',
    pageIndex: 0,
    paragraphIndex: 1,
    useFastStartFirstFragment: false,
  });

  assert.equal(firstPara[0].isFastStartFragment, true);
  assert.ok(firstPara[0].characters <= 140);
  assert.equal(secondPara[0].isFastStartFragment, false);
  assert.ok(secondPara[0].characters > firstPara[0].characters);
});

test('8. Réutilisation effective de la connexion Gradio et du schéma inspecté', async () => {
  let connectCount = 0;
  let viewApiCount = 0;
  const schema = {
    named_endpoints: {
      '/tts_kokoro': {
        parameters: [
          { parameter_name: 'text', type: 'string' },
          { parameter_name: 'language', choices: ['French', 'American English'] },
          { parameter_name: 'voice', choices: ['af_heart', 'am_adam'] },
        ],
      },
    },
  };

  const provider = new GradioKokoroProvider({
    providerId: 'hf-public-kokoro',
    spaceId: 'DroolingPanda/tts_gallery',
    endpoint: '/tts_kokoro',
    clientFactory: async () => {
      connectCount += 1;
      return {
        view_api: async () => {
          viewApiCount += 1;
          return schema;
        },
        predict: async () => ({ data: [makeValidWavBuffer(0.6)] }),
      };
    },
  });

  const first = await provider.synthesize({
    text: 'Premier fragment.',
    voiceId: 'holpdf-fr-lucie',
    language: 'fr-FR',
  });
  const second = await provider.synthesize({
    text: 'Deuxième fragment.',
    voiceId: 'holpdf-fr-lucie',
    language: 'fr-FR',
  });

  assert.equal(connectCount, 1);
  assert.equal(viewApiCount, 1);
  assert.equal(first.connectionReused, false);
  assert.equal(first.schemaReused, false);
  assert.equal(first.queueWaitMs, null);
  assert.equal(first.serverSynthesisMs, null);
  assert.equal(second.connectionReused, true);
  assert.equal(second.schemaReused, true);
  assert.equal(second.providerInitMs, 0);
  provider.dispose();
});

test('9. cancelExcept conserve un préchargement correspondant lors d’une transition de paragraphe', async () => {
  const queue = new RemotePrefetchQueue({ maxPrefetchCount: 1, maxConcurrent: 1 });
  let abortedMatching = false;
  let abortedOther = false;

  const pMatching = queue.enqueue({
    cacheKey: 'next-para-key',
    documentId: 'd1',
    userId: 'u1',
    providerId: 'p1',
    priority: 'prefetch',
    run: async (signal) => {
      signal.addEventListener('abort', () => {
        abortedMatching = true;
      });
      await wait(40);
      return {
        audioData: makeValidWavBuffer(0.3),
        format: 'wav',
        mimeType: 'audio/wav',
        durationSec: 0.3,
        sampleRate: 24000,
        voiceId: 'holpdf-fr-lucie',
        providerId: 'p1',
        providerVersion: '1.0.0',
        generationMs: 40,
        synthesizedSpeed: 1,
      };
    },
  });

  const pOther = queue.enqueue({
    cacheKey: 'other-key',
    documentId: 'd1',
    userId: 'u1',
    providerId: 'p1',
    priority: 'prefetch',
    run: async (signal) => {
      signal.addEventListener('abort', () => {
        abortedOther = true;
      });
      return {
        audioData: makeValidWavBuffer(0.2),
        format: 'wav',
        mimeType: 'audio/wav',
        durationSec: 0.2,
        sampleRate: 24000,
        voiceId: 'holpdf-fr-lucie',
        providerId: 'p1',
        providerVersion: '1.0.0',
        generationMs: 10,
        synthesizedSpeed: 1,
      };
    },
  });

  await assert.rejects(() => pOther, /Remplacée|remplacée|Limite|limite|annulée/i);
  queue.cancelExcept('next-para-key', 'superseded');
  const res = await pMatching;
  assert.equal(abortedMatching, false);
  assert.equal(res.voiceId, 'holpdf-fr-lucie');
  assert.equal(abortedOther, false);
});

test('10. Pause et navigation pendant la génération annulent proprement sans lecture tardive', async () => {
  const registry = new RemoteProviderRegistry({ registerDefaults: false });
  registry.replaceProvider({
    id: 'perf-fake',
    name: 'Perf Fake',
    version: '1.0.0',
    getDescriptor: () => ({
      id: 'perf-fake',
      name: 'Perf Fake',
      version: '1.0.0',
      kind: 'custom',
      isTemporary: false,
      targetLabel: 'local',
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
    synthesize: async (_req, signal) => {
      if (signal?.aborted) {
        const err = new Error('Annulé');
        err.name = 'AbortError';
        throw err;
      }
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        }, 60);
        const onAbort = () => {
          clearTimeout(timer);
          const err = new Error('Annulé');
          err.name = 'AbortError';
          reject(err);
        };
        signal?.addEventListener('abort', onAbort, { once: true });
      });
      return {
        audioData: makeValidWavBuffer(0.5),
        format: 'wav',
        mimeType: 'audio/wav',
        durationSec: 0.5,
        sampleRate: 24000,
        voiceId: 'holpdf-fr-lucie',
        providerId: 'perf-fake',
        providerVersion: '1.0.0',
        generationMs: 60,
        synthesizedSpeed: 1,
      };
    },
    checkHealth: async () => ({ ok: true, status: 'ready', latencyMs: 1, checkedAtMs: Date.now() }),
    dispose: () => {},
  });

  const player = new FakeAudioPlayer();
  const diag = new RemoteDiagnosticsCollector();
  const engine = new RemoteEngine({
    registry,
    cache: new RemoteAudioCache(),
    player,
    diagnostics: diag,
    prefetchCount: 0,
    checkConsent: () => true,
  });

  engine.prepareAudioFromUserGesture();
  assert.equal(player.preparedCount, 1);

  engine.play({
    text: 'Fragment à mettre en pause.',
    voiceId: 'holpdf-fr-lucie',
    language: 'fr-FR',
    speed: 1.0,
    volume: 0.9,
    sessionId: 1,
    fragmentId: 'f1',
    documentId: 'doc-p',
  });
  engine.pause();
  await wait(90);
  assert.equal(player.playCount, 0);

  // Navigation cancels stale synthesis and plays only new target
  engine.play({
    text: 'Ancien fragment.',
    voiceId: 'holpdf-fr-lucie',
    language: 'fr-FR',
    speed: 1.0,
    volume: 0.9,
    sessionId: 2,
    fragmentId: 'f2',
    documentId: 'doc-p',
  });
  engine.play({
    text: 'Nouveau fragment.',
    voiceId: 'holpdf-fr-lucie',
    language: 'fr-FR',
    speed: 1.0,
    volume: 0.9,
    sessionId: 3,
    fragmentId: 'f3',
    documentId: 'doc-p',
  });
  await wait(90);
  assert.equal(player.playCount, 1);
  assert.ok(diag.getEntries().some((e) => e.cancelled));
  engine.dispose();
});

test('11. Calcul exact du RTF, classification, fenêtre glissante de 30 et anonymisation JSON v1.3.1', () => {
  assert.equal(classifyRtf(0.4), 'excellent');
  assert.equal(classifyRtf(0.65), 'favorable');
  assert.equal(classifyRtf(0.9), 'fragile');
  assert.equal(classifyRtf(1.2), 'slower-than-realtime');
  assert.equal(classifyRtf(null), null);

  assert.equal(REMOTE_DIAGNOSTIC_FILENAME, `HolPdf_Audio_Diagnostic_v${APP_VERSION}.json`);

  const diag = new RemoteDiagnosticsCollector();
  diag.setActiveProvider('hf-public-kokoro', 'gradio-kokoro-1.0.0', 'Kokoro-82M');

  // Add 35 valid generation samples (only last 30 kept in rolling window)
  for (let i = 0; i < 35; i += 1) {
    const isOld = i < 5;
    diag.record({
      providerId: 'hf-public-kokoro',
      providerVersion: 'gradio-kokoro-1.0.0',
      modelName: 'Kokoro-82M',
      voiceId: 'holpdf-fr-lucie',
      language: 'fr-FR',
      totalRequestMs: isOld ? 20000 : 4000,
      audioDurationMs: 10000,
      playbackSpeed: 1.25,
      timeToFirstAudioMs: isOld ? 20000 : 4200,
      fragmentChars: 180,
      interFragmentSilenceMs: 650,
      plannedPauseMs: 300,
      queueWaitMs: null,
      serverSynthesisMs: null,
    });
  }

  // Add excluded records (cancelled, stale, cache hit)
  diag.record({
    providerId: 'hf-public-kokoro',
    providerVersion: 'gradio-kokoro-1.0.0',
    voiceId: 'holpdf-fr-lucie',
    language: 'fr-FR',
    totalRequestMs: 99999,
    audioDurationMs: 1000,
    cancelled: true,
  });
  diag.record({
    providerId: 'hf-public-kokoro',
    providerVersion: 'gradio-kokoro-1.0.0',
    voiceId: 'holpdf-fr-lucie',
    language: 'fr-FR',
    totalRequestMs: 88888,
    audioDurationMs: 1000,
    stale: true,
  });
  diag.record({
    providerId: 'hf-public-kokoro',
    providerVersion: 'gradio-kokoro-1.0.0',
    voiceId: 'holpdf-fr-lucie',
    language: 'fr-FR',
    totalRequestMs: 0,
    audioDurationMs: 10000,
    cacheHit: true,
  });

  const report = diag.exportReport();
  assert.equal(report.holpdfVersion, APP_VERSION);
  assert.equal(report.rollingWindow.windowSize, RTF_ROLLING_WINDOW_SIZE);
  assert.equal(report.rollingWindow.validSampleCount, 30);
  // 4000 / 10000 = 0.4 => excellent; effective at 1.25x = 0.5 => favorable
  assert.equal(report.rollingWindow.avgRtf, 0.4);
  assert.equal(report.rollingWindow.medianRtf, 0.4);
  assert.equal(report.rollingWindow.p95Rtf, 0.4);
  assert.equal(report.rollingWindow.rtfClassification, 'excellent');
  assert.equal(report.rollingWindow.avgEffectiveRtf, 0.5);
  assert.equal(report.rollingWindow.effectiveRtfClassification, 'favorable');
  assert.equal(report.rollingWindow.avgInvoluntarySilenceMs, 350);
  assert.equal(report.rollingWindow.avgPlannedPauseMs, 300);
  assert.equal(report.totals.voluntaryCancellations, 1);
  assert.equal(report.totals.staleResultsIgnored, 1);
  assert.equal(report.totals.cacheHits, 1);
  assert.ok(report.rollingWindow.cacheHitRatePercent !== null);

  const json = JSON.stringify(report);
  assert.equal(json.includes('https://'), false);
  assert.equal(json.includes('@'), false);
  assert.equal(json.includes('.pdf'), false);
});
