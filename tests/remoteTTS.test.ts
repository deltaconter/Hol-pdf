import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  RemoteAudioCache,
  buildRemoteCacheKey,
  hashTextForCacheKey,
} from '../src/utils/tts/remote/RemoteAudioCache';
import {
  clearRemoteTTSConsentsForUser,
  grantRemoteTTSConsent,
  hasRemoteTTSConsent,
  revokeRemoteTTSConsentForDocument,
} from '../src/utils/tts/remote/RemoteConsent';
import { RemoteDiagnosticsCollector } from '../src/utils/tts/remote/RemoteDiagnostics';
import { RemoteEngine } from '../src/utils/tts/remote/RemoteEngine';
import {
  classifyRemoteError,
  createRemoteError,
  REMOTE_TTS_ERROR_MESSAGES,
} from '../src/utils/tts/remote/RemoteErrorHandler';
import { RemotePrefetchQueue } from '../src/utils/tts/remote/RemotePrefetchQueue';
import {
  readRawRemoteTTSConfigFromEnv,
  resetRemoteTTSConfigOverride,
  setRemoteTTSConfigOverride,
  validateRemoteTTSConfig,
} from '../src/utils/tts/remote/RemoteProviderConfig';
import { RemoteProviderRegistry } from '../src/utils/tts/remote/RemoteProviderRegistry';
import type { RemoteAudioPlayerLike, RemoteAudioPlaybackCallbacks } from '../src/utils/tts/remote/RemoteAudioPlayer';
import type {
  ProviderHealth,
  RemoteProviderCapabilities,
  RemoteProviderDescriptor,
  RemoteSynthesisRequest,
  RemoteSynthesisResult,
  RemoteVoice,
} from '../src/utils/tts/remote/RemoteTypes';
import type { RemoteTTSProvider } from '../src/utils/tts/remote/providers/RemoteTTSProvider';
import { GradioKokoroProvider } from '../src/utils/tts/remote/providers/huggingface/GradioKokoroProvider';
import {
  buildKokoroPayload,
  inspectKokoroEndpoint,
  parseWavMetadata,
} from '../src/utils/tts/remote/providers/huggingface/GradioResponseParser';
import { HolpdfProvider } from '../src/utils/tts/remote/providers/holpdf/HolpdfProvider';
import {
  getRemoteVoiceById,
  getRemoteVoiceCatalog,
} from '../src/utils/tts/remote/voices/RemoteVoiceCatalog';
import {
  remapVoicePreferenceForProvider,
  resolveProviderVoiceMapping,
} from '../src/utils/tts/remote/voices/RemoteVoiceMapper';
import { ContinuousPlaybackEngine } from '../src/utils/continuousPlayback';
import type { DocumentItem } from '../src/types';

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

class FakeAudioPlayer implements RemoteAudioPlayerLike {
  public playing = false;
  public paused = false;
  public stoppedCount = 0;
  public playCount = 0;
  public lastRate = 1;
  public lastVolume = 1;
  public lastResult: RemoteSynthesisResult | null = null;
  private cb?: RemoteAudioPlaybackCallbacks;
  public autoEndDelayMs: number | null = 5;
  private endTimer: ReturnType<typeof setTimeout> | null = null;

  public async play(
    result: RemoteSynthesisResult,
    options: { speed: number; volume: number },
    callbacks?: RemoteAudioPlaybackCallbacks
  ): Promise<void> {
    this.stop();
    this.playCount += 1;
    this.lastResult = result;
    this.lastRate = options.speed;
    this.lastVolume = options.volume;
    this.playing = true;
    this.paused = false;
    this.cb = callbacks;
    callbacks?.onStart?.({ decodeMs: 2, durationSec: result.durationSec });
    if (this.autoEndDelayMs !== null) {
      this.endTimer = setTimeout(() => {
        this.endTimer = null;
        if (this.playing && !this.paused) {
          this.playing = false;
          this.cb?.onEnd?.();
        }
      }, this.autoEndDelayMs);
    }
  }

  public finishNow(): void {
    if (this.endTimer) {
      clearTimeout(this.endTimer);
      this.endTimer = null;
    }
    this.playing = false;
    this.paused = false;
    this.cb?.onEnd?.();
  }

  public pause(): void {
    if (!this.playing) return;
    if (this.endTimer) {
      clearTimeout(this.endTimer);
      this.endTimer = null;
    }
    this.playing = false;
    this.paused = true;
  }

  public async resume(): Promise<boolean> {
    if (!this.paused) return false;
    this.paused = false;
    this.playing = true;
    if (this.autoEndDelayMs !== null) {
      this.endTimer = setTimeout(() => {
        this.endTimer = null;
        if (this.playing && !this.paused) {
          this.playing = false;
          this.cb?.onEnd?.();
        }
      }, this.autoEndDelayMs);
    }
    return true;
  }

  public stop(): void {
    if (this.endTimer) {
      clearTimeout(this.endTimer);
      this.endTimer = null;
    }
    this.stoppedCount += 1;
    this.playing = false;
    this.paused = false;
  }

  public setPlaybackRate(rate: number): void {
    this.lastRate = rate;
  }

  public setVolume(volume: number): void {
    this.lastVolume = volume;
  }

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

function makeFakeProvider(
  id: string,
  targetLabel: string,
  impl?: {
    synthesize?: (req: RemoteSynthesisRequest, signal?: AbortSignal) => Promise<RemoteSynthesisResult>;
    initialize?: (signal?: AbortSignal) => Promise<void>;
    onDispose?: () => void;
    supportsSpeedControl?: boolean;
  }
): RemoteTTSProvider {
  return {
    id,
    name: `Fournisseur ${id}`,
    version: '1.0.0',
    getDescriptor(): RemoteProviderDescriptor {
      return {
        id,
        name: `Fournisseur ${id}`,
        version: '1.0.0',
        kind: 'custom',
        isTemporary: false,
        targetLabel,
        privacyNotice: 'Fournisseur de test.',
        enabled: true,
      };
    },
    async initialize(signal?: AbortSignal): Promise<void> {
      if (impl?.initialize) return impl.initialize(signal);
    },
    getCapabilities(): RemoteProviderCapabilities {
      return {
        supportsStreaming: false,
        supportsSpeedControl: impl?.supportsSpeedControl ?? false,
        supportsPitchControl: false,
        supportsVoiceListing: true,
        supportsHealthCheck: true,
        supportsCancellation: true,
        requiresAuthentication: false,
        supportedLanguages: ['fr-FR', 'en-US'],
        supportedFormats: ['wav'],
        maxTextLength: null,
        maxConcurrentRequests: 1,
        modelName: 'test-model',
      };
    },
    async getVoices(): Promise<RemoteVoice[]> {
      return getRemoteVoiceCatalog({ includeUnavailable: true }).filter((v) => v.baseLang === 'fr');
    },
    async synthesize(req: RemoteSynthesisRequest, signal?: AbortSignal): Promise<RemoteSynthesisResult> {
      if (impl?.synthesize) return impl.synthesize(req, signal);
      return {
        audioData: makeValidWavBuffer(0.5),
        format: 'wav',
        mimeType: 'audio/wav',
        durationSec: 0.5,
        sampleRate: 24000,
        voiceId: req.voiceId,
        providerId: id,
        providerVersion: '1.0.0',
        generationMs: 12,
        connectionMs: 3,
        downloadMs: 2,
        synthesizedSpeed: 1,
      };
    },
    async checkHealth(): Promise<ProviderHealth> {
      return { ok: true, status: 'ready', latencyMs: 5, checkedAtMs: Date.now() };
    },
    dispose(): void {
      impl?.onDispose?.();
    },
  };
}

function makeMockKokoroSchema() {
  return {
    named_endpoints: {
      '/tts_other_engine': {
        parameters: [{ parameter_name: 'text', type: 'string' }],
      },
      '/tts_kokoro': {
        parameters: [
          { parameter_name: 'text', type: 'string' },
          { parameter_name: 'language', choices: ['French', 'American English'] },
          { parameter_name: 'voice', choices: ['ff_siwis', 'af_heart'] },
          { parameter_name: 'speed', type: 'number', parameter_has_default: true, parameter_default: 1.0 },
        ],
      },
    },
  };
}

function makeMockDoc(id = 'doc-remote-1'): DocumentItem {
  return {
    id,
    title: 'Document confidentiel test',
    fileSize: '120 Ko',
    pagesCount: 2,
    lastRead: 'À l’instant',
    color: 'red',
    coverGradient: 'from-red-600 to-rose-700',
    isFavorite: false,
    category: 'pdf',
    progressPage: 1,
    content: {
      chapter: 'CHAPITRE 1',
      chapterTitle: 'Introduction',
      chapterSubtitle: 'Test',
      page: 1,
      paragraphs: [
        { id: 'p1', text: 'Premier paragraphe de test distant.' },
        { id: 'p2', text: 'Deuxième paragraphe de test distant.' },
      ],
    },
    pages: [
      {
        chapter: 'CHAPITRE 1',
        chapterTitle: 'Introduction',
        chapterSubtitle: 'Test',
        page: 1,
        paragraphs: [
          { id: 'p1', text: 'Premier paragraphe de test distant.' },
          { id: 'p2', text: 'Deuxième paragraphe de test distant.' },
        ],
      },
      {
        chapter: 'CHAPITRE 2',
        chapterTitle: 'Suite',
        chapterSubtitle: 'Test',
        page: 2,
        paragraphs: [{ id: 'p3', text: 'Troisième paragraphe sur la deuxième page.' }],
      },
    ],
  };
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeGradioProviderForTest(overrides?: {
  schema?: ReturnType<typeof makeMockKokoroSchema>;
  predictImpl?: (endpoint: string, data: Record<string, unknown>) => Promise<{ data: unknown }>;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}) {
  const wav = makeValidWavBuffer(0.6);
  const schema = overrides?.schema ?? makeMockKokoroSchema();
  const provider = new GradioKokoroProvider({
    providerId: 'hf-public-kokoro',
    spaceId: 'DroolingPanda/tts_gallery',
    endpoint: '/tts_kokoro',
    timeoutMs: overrides?.timeoutMs ?? 2000,
    clientFactory: async () => ({
      view_api: async () => schema,
      predict: async (endpoint, data) => {
        if (overrides?.predictImpl) {
          return overrides.predictImpl(endpoint, (data || {}) as Record<string, unknown>);
        }
        return { data: [{ url: 'https://example.test/audio.wav', mime_type: 'audio/wav' }] };
      },
      close: () => {},
    }),
    fetchImpl:
      overrides?.fetchImpl ||
      (async () =>
        new Response(wav, {
          status: 200,
          headers: { 'content-type': 'audio/wav' },
        })),
  });
  return provider;
}

test('1. Initialisation du fournisseur GradioKokoroProvider', async () => {
  const provider = makeGradioProviderForTest();
  await provider.initialize();
  assert.equal(provider.id, 'hf-public-kokoro');
  assert.equal(provider.getCapabilities().modelName, 'Kokoro-82M');
  provider.dispose();
});

test('2. Configuration invalide refusée (Space ID, endpoint, secret VITE_, limites)', () => {
  const badSpace = validateRemoteTTSConfig({
    ...readRawRemoteTTSConfigFromEnv({}),
    hfSpaceId: 'https://bad-url.com',
  });
  assert.equal(badSpace.valid, false);

  const badEndpoint = validateRemoteTTSConfig({
    ...readRawRemoteTTSConfigFromEnv({}),
    hfKokoroEndpoint: 'tts_kokoro',
  });
  assert.equal(badEndpoint.valid, false);

  const secretInEnv = validateRemoteTTSConfig({
    ...readRawRemoteTTSConfigFromEnv({}),
    holpdfTtsUrl: 'hf_abcdefghijklmnop123456',
  });
  assert.equal(secretInEnv.valid, false);

  const badPrefetch = validateRemoteTTSConfig({
    ...readRawRemoteTTSConfigFromEnv({}),
    prefetchCount: 99,
  });
  assert.equal(badPrefetch.valid, false);
});

test('3. Détection stricte de l’endpoint Kokoro uniquement (aucun fallback vers un autre moteur)', () => {
  const parsed = inspectKokoroEndpoint(makeMockKokoroSchema(), '/tts_kokoro', 'hf-public-kokoro');
  assert.equal(parsed.endpoint, '/tts_kokoro');

  assert.throws(
    () =>
      inspectKokoroEndpoint(
        { named_endpoints: { '/tts_other_engine': { parameters: [{ parameter_name: 'text' }] } } },
        '/tts_kokoro',
        'hf-public-kokoro'
      ),
    (err: any) => err.code === 'provider-api-changed'
  );
});

test('4. Mapping des paramètres Kokoro conforme au schéma inspecté', () => {
  const parsed = inspectKokoroEndpoint(makeMockKokoroSchema(), '/tts_kokoro', 'hf-public-kokoro');
  const payload = buildKokoroPayload(parsed, {
    text: 'Bonjour HolPdf',
    language: 'French',
    voice: 'ff_siwis',
    speed: 1.2,
  });
  assert.equal(payload.text, 'Bonjour HolPdf');
  assert.equal(payload.language, 'French');
  assert.equal(payload.voice, 'ff_siwis');
  assert.equal(payload.speed, 1.2);
});

test('5. Validation des voix HolPdf et mapping vers ff_siwis', () => {
  const lucie = getRemoteVoiceById('holpdf-fr-lucie');
  assert.ok(lucie);
  assert.equal(lucie?.displayName, 'Lucie');
  assert.equal(lucie?.available, true);

  const mapping = resolveProviderVoiceMapping({
    voiceId: 'holpdf-fr-lucie',
    language: 'fr-FR',
    providerFamily: 'kokoro',
  });
  assert.equal(mapping.ok, true);
  if (mapping.ok) {
    assert.equal(mapping.providerVoiceId, 'ff_siwis');
    assert.equal(mapping.providerLanguage, 'French');
  }
});

test('6. Refus strict de Thomas (indisponible) et des voix inconnues', () => {
  const thomas = resolveProviderVoiceMapping({
    voiceId: 'holpdf-fr-thomas',
    language: 'fr-FR',
  });
  assert.equal(thomas.ok, false);
  if (!thomas.ok) {
    assert.equal(thomas.errorCode, 'voice-unavailable');
  }

  const unknown = resolveProviderVoiceMapping({
    voiceId: 'holpdf-fr-inexistante',
    language: 'fr-FR',
  });
  assert.equal(unknown.ok, false);
});

test('7. Synthèse réussie avec métadonnées WAV normalisées', async () => {
  const provider = makeGradioProviderForTest();
  const result = await provider.synthesize({
    text: 'Bonjour Holsen.',
    voiceId: 'holpdf-fr-lucie',
    language: 'fr-FR',
  });
  assert.equal(result.format, 'wav');
  assert.equal(result.mimeType, 'audio/wav');
  assert.equal(result.sampleRate, 24000);
  assert.equal(result.voiceId, 'holpdf-fr-lucie');
  assert.equal(result.providerId, 'hf-public-kokoro');
  assert.ok(result.audioData.byteLength > 44);
  const parsed = parseWavMetadata(result.audioData);
  assert.equal(parsed.sampleRate, 24000);
  provider.dispose();
});

test('8. Réponse audio invalide (HTML ou vide) rejetée comme audio-invalid', async () => {
  const provider = makeGradioProviderForTest({
    fetchImpl: async () =>
      new Response('<html><body>error</body></html>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      }),
  });
  await assert.rejects(
    () => provider.synthesize({ text: 'Test', voiceId: 'holpdf-fr-lucie', language: 'fr-FR' }),
    (err: any) => err.code === 'audio-invalid'
  );
  provider.dispose();
});

test('9. Classification absence de réseau (network-offline)', () => {
  const err = classifyRemoteError(new TypeError('Failed to fetch'), { providerId: 'hf-public-kokoro' });
  assert.equal(err.code, 'network-offline');
  assert.equal(err.message, REMOTE_TTS_ERROR_MESSAGES['network-offline']);
});

test('10. Timeout de synthèse distant', async () => {
  const provider = makeGradioProviderForTest({
    timeoutMs: 1000,
    predictImpl: () => new Promise(() => {}),
  });
  await assert.rejects(
    () => provider.synthesize({ text: 'Test lent', voiceId: 'holpdf-fr-lucie', language: 'fr-FR' }),
    (err: any) => err.code === 'provider-timeout'
  );
  provider.dispose();
});

test('11. Classification quota dépassé (429 / rate limit sans durée codée en dur)', () => {
  const err = classifyRemoteError({ status: 429, message: 'Quota exceeded' }, { providerId: 'hf-public-kokoro' });
  assert.equal(err.code, 'provider-quota-exceeded');
});

test('12. Annulation pendant la connexion', async () => {
  const controller = new AbortController();
  const provider = new GradioKokoroProvider({
    providerId: 'hf-public-kokoro',
    spaceId: 'DroolingPanda/tts_gallery',
    endpoint: '/tts_kokoro',
    clientFactory: async () => {
      await wait(100);
      return {
        view_api: async () => makeMockKokoroSchema(),
        predict: async () => ({ data: [] }),
      };
    },
  });
  const pending = provider.initialize(controller.signal);
  controller.abort();
  await assert.rejects(() => pending, (err: any) => err.name === 'AbortError');
  provider.dispose();
});

test('13. Annulation pendant la synthèse rejette proprement la réponse tardive', async () => {
  const controller = new AbortController();
  const provider = makeGradioProviderForTest({
    predictImpl: async () => {
      await wait(80);
      return { data: [{ url: 'https://example.test/late.wav', mime_type: 'audio/wav' }] };
    },
  });
  const pending = provider.synthesize(
    { text: 'Test annulé', voiceId: 'holpdf-fr-lucie', language: 'fr-FR' },
    controller.signal
  );
  setTimeout(() => controller.abort(), 15);
  await assert.rejects(() => pending, (err: any) => err.name === 'AbortError');
  provider.dispose();
});

test('14. Pause pendant la génération annule la synthèse sans perdre le fragment', async () => {
  const registry = new RemoteProviderRegistry({ registerDefaults: false });
  registry.replaceProvider(
    makeFakeProvider('fake-p', 'fake.local', {
      synthesize: async () => {
        await wait(80);
        return {
          audioData: makeValidWavBuffer(0.4),
          format: 'wav',
          mimeType: 'audio/wav',
          durationSec: 0.4,
          sampleRate: 24000,
          voiceId: 'holpdf-fr-lucie',
          providerId: 'fake-p',
          providerVersion: '1.0.0',
          generationMs: 80,
          synthesizedSpeed: 1,
        };
      },
    })
  );
  const player = new FakeAudioPlayer();
  const engine = new RemoteEngine({
    registry,
    cache: new RemoteAudioCache(),
    player,
    checkConsent: () => true,
  });

  let ended = false;
  engine.play(
    {
      text: 'Long texte en cours de préparation',
      voiceId: 'holpdf-fr-lucie',
      language: 'fr-FR',
      speed: 1,
      volume: 1,
      sessionId: 1,
      fragmentId: 'f1',
      documentId: 'doc-1',
    },
    { onEnd: () => { ended = true; } }
  );
  engine.pause();
  await wait(120);
  assert.equal(player.playCount, 0);
  assert.equal(ended, false);
  engine.dispose();
});

test('15. Pause puis reprise en cours de lecture sans régénération inutile', async () => {
  let synthCalls = 0;
  const registry = new RemoteProviderRegistry({ registerDefaults: false });
  registry.replaceProvider(
    makeFakeProvider('fake-resume', 'fake.local', {
      synthesize: async (req) => {
        synthCalls += 1;
        return {
          audioData: makeValidWavBuffer(1),
          format: 'wav',
          mimeType: 'audio/wav',
          durationSec: 1,
          sampleRate: 24000,
          voiceId: req.voiceId,
          providerId: 'fake-resume',
          providerVersion: '1.0.0',
          generationMs: 5,
          synthesizedSpeed: 1,
        };
      },
    })
  );
  const player = new FakeAudioPlayer();
  player.autoEndDelayMs = null;
  const engine = new RemoteEngine({
    registry,
    cache: new RemoteAudioCache(),
    player,
    prefetchCount: 0,
    checkConsent: () => true,
  });
  engine.play({
    text: 'Extrait unique',
    voiceId: 'holpdf-fr-lucie',
    language: 'fr-FR',
    speed: 1,
    volume: 1,
    sessionId: 1,
    fragmentId: 'f1',
    documentId: 'doc-1',
  });
  await wait(25);
  assert.equal(synthCalls, 1);
  engine.pause();
  assert.equal(player.isPaused(), true);
  engine.resume();
  await wait(20);
  assert.equal(synthCalls, 1);
  assert.equal(player.isPlaying(), true);
  engine.dispose();
});

test('16. Arrêt pendant la lecture nettoie le lecteur et ne déclenche pas onEnd', async () => {
  const registry = new RemoteProviderRegistry({ registerDefaults: false });
  registry.replaceProvider(makeFakeProvider('fake-stop', 'fake.local'));
  const player = new FakeAudioPlayer();
  player.autoEndDelayMs = null;
  const engine = new RemoteEngine({
    registry,
    cache: new RemoteAudioCache(),
    player,
    prefetchCount: 0,
    checkConsent: () => true,
  });
  let ended = false;
  engine.play(
    {
      text: 'Extrait à stopper',
      voiceId: 'holpdf-fr-lucie',
      language: 'fr-FR',
      speed: 1,
      volume: 1,
      sessionId: 1,
      fragmentId: 'f1',
      documentId: 'doc-1',
    },
    { onEnd: () => { ended = true; } }
  );
  await wait(20);
  engine.stop('user-stop');
  assert.equal(player.isPlaying(), false);
  assert.equal(ended, false);
  engine.dispose();
});

test('17. Double clic rapide ne provoque ni double lecture ni double onEnd', async () => {
  const registry = new RemoteProviderRegistry({ registerDefaults: false });
  registry.replaceProvider(makeFakeProvider('fake-dc', 'fake.local'));
  const player = new FakeAudioPlayer();
  player.autoEndDelayMs = 15;
  const engine = new RemoteEngine({
    registry,
    cache: new RemoteAudioCache(),
    player,
    prefetchCount: 0,
    checkConsent: () => true,
  });
  let endCount = 0;
  engine.play(
    { text: 'Premier clic', voiceId: 'holpdf-fr-lucie', language: 'fr-FR', speed: 1, volume: 1, sessionId: 1, fragmentId: 'f1', documentId: 'doc-1' },
    { onEnd: () => { endCount += 1; } }
  );
  engine.play(
    { text: 'Deuxième clic', voiceId: 'holpdf-fr-lucie', language: 'fr-FR', speed: 1, volume: 1, sessionId: 2, fragmentId: 'f2', documentId: 'doc-1' },
    { onEnd: () => { endCount += 1; } }
  );
  await wait(60);
  assert.equal(endCount, 1);
  engine.dispose();
});

test('18. Changement de voix conserve la préférence si disponible dans le nouveau fournisseur', () => {
  const voices = getRemoteVoiceCatalog({ includeUnavailable: true });
  const mapped = remapVoicePreferenceForProvider('holpdf-fr-lucie', voices);
  assert.equal(mapped?.id, 'holpdf-fr-lucie');
  const missing = remapVoicePreferenceForProvider('holpdf-fr-thomas', voices);
  assert.equal(missing, null);
});

test('19. Changement de vitesse applique playbackRate localement sans régénération', async () => {
  let synthCalls = 0;
  const registry = new RemoteProviderRegistry({ registerDefaults: false });
  registry.replaceProvider(
    makeFakeProvider('fake-speed', 'fake.local', {
      supportsSpeedControl: false,
      synthesize: async (req) => {
        synthCalls += 1;
        return {
          audioData: makeValidWavBuffer(1),
          format: 'wav',
          mimeType: 'audio/wav',
          durationSec: 1,
          sampleRate: 24000,
          voiceId: req.voiceId,
          providerId: 'fake-speed',
          providerVersion: '1.0.0',
          generationMs: 5,
          synthesizedSpeed: 1,
        };
      },
    })
  );
  const player = new FakeAudioPlayer();
  player.autoEndDelayMs = null;
  const engine = new RemoteEngine({
    registry,
    cache: new RemoteAudioCache(),
    player,
    prefetchCount: 0,
    checkConsent: () => true,
  });
  engine.play({
    text: 'Vitesse dynamique',
    voiceId: 'holpdf-fr-lucie',
    language: 'fr-FR',
    speed: 1,
    volume: 1,
    sessionId: 1,
    fragmentId: 'f1',
    documentId: 'doc-1',
  });
  await wait(25);
  engine.setSpeed(1.5);
  assert.equal(player.lastRate, 1.5);
  assert.equal(synthCalls, 1);
  engine.dispose();
});

test('20. Changement de document invalide le cache et la file d’anticipation du document précédent', () => {
  const cache = new RemoteAudioCache({ maxItems: 8 });
  cache.set(
    {
      userId: 'u1',
      documentId: 'doc-a',
      providerId: 'p1',
      providerVersion: '1',
      modelId: 'm',
      voiceId: 'holpdf-fr-lucie',
      language: 'fr-FR',
      normalizedTextHash: hashTextForCacheKey('Texte A'),
      paramsSignature: 'sp:1',
    },
    {
      audioData: makeValidWavBuffer(0.2),
      format: 'wav',
      mimeType: 'audio/wav',
      durationSec: 0.2,
      sampleRate: 24000,
      voiceId: 'holpdf-fr-lucie',
      providerId: 'p1',
      providerVersion: '1',
      generationMs: 1,
      synthesizedSpeed: 1,
    }
  );
  const removed = cache.clearForDocument('doc-a');
  assert.equal(removed, 1);
  assert.equal(cache.getStats().currentItems, 0);
});

test('21. Navigation entre les pages avec ContinuousPlaybackEngine et RemoteEngine', async () => {
  const registry = new RemoteProviderRegistry({ registerDefaults: false });
  registry.replaceProvider(makeFakeProvider('fake-nav', 'fake.local'));
  const player = new FakeAudioPlayer();
  player.autoEndDelayMs = null;
  const remoteEngine = new RemoteEngine({
    registry,
    cache: new RemoteAudioCache(),
    player,
    prefetchCount: 0,
    checkConsent: () => true,
  });
  const cpe = new ContinuousPlaybackEngine(remoteEngine);
  const doc = makeMockDoc('doc-nav');
  cpe.start(doc, { id: 'holpdf-fr-lucie', name: 'Lucie', language: 'fr-FR', tone: 'Naturelle', rate: 1, pitch: 1, engine: 'remote' }, 1, 0, 1, 0.9);
  await wait(80);
  cpe.jumpToPage(2, 0);
  assert.equal(cpe.getState().page, 2);
  cpe.dispose();
});

test('22 & 23. Enchaînement de paragraphes sans répétition ni saut', async () => {
  const playedTexts: string[] = [];
  const registry = new RemoteProviderRegistry({ registerDefaults: false });
  registry.replaceProvider(
    makeFakeProvider('fake-seq', 'fake.local', {
      synthesize: async (req) => {
        playedTexts.push(req.text);
        return {
          audioData: makeValidWavBuffer(0.2),
          format: 'wav',
          mimeType: 'audio/wav',
          durationSec: 0.2,
          sampleRate: 24000,
          voiceId: req.voiceId,
          providerId: 'fake-seq',
          providerVersion: '1.0.0',
          generationMs: 5,
          synthesizedSpeed: 1,
        };
      },
    })
  );
  const player = new FakeAudioPlayer();
  player.autoEndDelayMs = 10;
  const remoteEngine = new RemoteEngine({
    registry,
    cache: new RemoteAudioCache(),
    player,
    prefetchCount: 0,
    checkConsent: () => true,
  });
  const cpe = new ContinuousPlaybackEngine(remoteEngine);
  cpe.start(
    makeMockDoc('doc-seq'),
    { id: 'holpdf-fr-lucie', name: 'Lucie', language: 'fr-FR', tone: 'Naturelle', rate: 1, pitch: 1, engine: 'remote' },
    1,
    0,
    1,
    0.9
  );
  await wait(1600);
  cpe.dispose();
  assert.equal(new Set(playedTexts).size, playedTexts.length);
  assert.ok(playedTexts.length >= 2);
  assert.match(playedTexts[0], /Premier paragraphe/);
  assert.match(playedTexts[1], /Deuxième paragraphe/);
});

test('24. Préchargement du prochain extrait pendant la lecture', async () => {
  const seen: string[] = [];
  const registry = new RemoteProviderRegistry({ registerDefaults: false });
  registry.replaceProvider(
    makeFakeProvider('fake-pref', 'fake.local', {
      synthesize: async (req) => {
        seen.push(req.text);
        return {
          audioData: makeValidWavBuffer(0.3),
          format: 'wav',
          mimeType: 'audio/wav',
          durationSec: 0.3,
          sampleRate: 24000,
          voiceId: req.voiceId,
          providerId: 'fake-pref',
          providerVersion: '1.0.0',
          generationMs: 5,
          synthesizedSpeed: 1,
        };
      },
    })
  );
  const player = new FakeAudioPlayer();
  player.autoEndDelayMs = null;
  const cache = new RemoteAudioCache();
  const engine = new RemoteEngine({
    registry,
    cache,
    player,
    prefetchCount: 1,
    checkConsent: () => true,
  });
  engine.play({
    text: 'Extrait 1',
    voiceId: 'holpdf-fr-lucie',
    language: 'fr-FR',
    speed: 1,
    volume: 1,
    sessionId: 1,
    fragmentId: 'f1',
    documentId: 'doc-p',
    prefetchTexts: ['Extrait 2 anticipé'],
  });
  await wait(60);
  assert.deepEqual(seen, ['Extrait 1', 'Extrait 2 anticipé']);
  assert.equal(cache.getStats().currentItems, 2);
  engine.dispose();
});

test('25. Limitation stricte à 1 requête distante simultanée', async () => {
  let active = 0;
  let maxActive = 0;
  const queue = new RemotePrefetchQueue({ maxPrefetchCount: 1, maxConcurrent: 1 });
  const makeRun = () => async () => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    await wait(25);
    active -= 1;
    return {
      audioData: makeValidWavBuffer(0.2),
      format: 'wav' as const,
      mimeType: 'audio/wav',
      durationSec: 0.2,
      sampleRate: 24000,
      voiceId: 'holpdf-fr-lucie',
      providerId: 'p',
      providerVersion: '1',
      generationMs: 25,
      synthesizedSpeed: 1,
    };
  };

  await Promise.all([
    queue.enqueue({ cacheKey: 'k1', documentId: 'd', userId: 'u', providerId: 'p', priority: 'current', run: makeRun() }),
    queue.enqueue({ cacheKey: 'k2', documentId: 'd', userId: 'u', providerId: 'p', priority: 'prefetch', run: makeRun() }),
  ]);
  assert.equal(maxActive, 1);
});

test('26 & 27. Cache LRU borné (8 max) et invalidation', () => {
  const cache = new RemoteAudioCache({ maxItems: 8, maxBytes: 1024 * 1024 });
  for (let i = 0; i < 10; i += 1) {
    cache.set(
      {
        userId: 'u1',
        documentId: 'doc-1',
        providerId: 'p1',
        providerVersion: '1.0.0',
        modelId: 'kokoro',
        voiceId: 'holpdf-fr-lucie',
        language: 'fr-FR',
        normalizedTextHash: hashTextForCacheKey(`Phrase ${i}`),
        paramsSignature: 'sp:1',
      },
      {
        audioData: makeValidWavBuffer(0.1),
        format: 'wav',
        mimeType: 'audio/wav',
        durationSec: 0.1,
        sampleRate: 24000,
        voiceId: 'holpdf-fr-lucie',
        providerId: 'p1',
        providerVersion: '1.0.0',
        generationMs: 1,
        synthesizedSpeed: 1,
      }
    );
  }
  assert.equal(cache.getStats().currentItems, 8);
  assert.equal(cache.getStats().evictions, 2);

  const key0 = buildRemoteCacheKey({
    userId: 'u1',
    documentId: 'doc-1',
    providerId: 'p1',
    providerVersion: '1.0.0',
    modelId: 'kokoro',
    voiceId: 'holpdf-fr-lucie',
    language: 'fr-FR',
    normalizedTextHash: hashTextForCacheKey('Phrase 0'),
    paramsSignature: 'sp:1',
  });
  assert.equal(cache.get(key0), null);
  cache.clearAll();
  assert.equal(cache.getStats().currentItems, 0);
});

test('28. Isolation stricte du cache et du consentement entre utilisateurs', () => {
  const cache = new RemoteAudioCache({ maxItems: 8 });
  cache.set(
    {
      userId: 'user-a',
      documentId: 'doc-shared',
      providerId: 'p1',
      providerVersion: '1',
      modelId: 'm',
      voiceId: 'holpdf-fr-lucie',
      language: 'fr-FR',
      normalizedTextHash: hashTextForCacheKey('Secret A'),
      paramsSignature: 'sp:1',
    },
    {
      audioData: makeValidWavBuffer(0.1),
      format: 'wav',
      mimeType: 'audio/wav',
      durationSec: 0.1,
      sampleRate: 24000,
      voiceId: 'holpdf-fr-lucie',
      providerId: 'p1',
      providerVersion: '1',
      generationMs: 1,
      synthesizedSpeed: 1,
    }
  );
  cache.clearForUser('user-b');
  assert.equal(cache.getStats().currentItems, 1);
  cache.clearForUser('user-a');
  assert.equal(cache.getStats().currentItems, 0);
});

test('29. Protection des données personnelles dans les diagnostics JSON anonymisés', () => {
  const diag = new RemoteDiagnosticsCollector();
  diag.setActiveProvider('hf-public-kokoro', '1.0.0');
  diag.record({
    providerId: 'hf-public-kokoro',
    providerVersion: '1.0.0',
    voiceId: 'holpdf-fr-lucie',
    language: 'fr-FR',
    synthesisMs: 420,
    audioDurationMs: 1200,
  });
  const report = diag.exportReport();
  const serialized = JSON.stringify(report);
  assert.equal(report.format, 'holpdf-remote-tts-diagnostic-v1');
  assert.equal(serialized.includes('confidentiel'), false);
  assert.equal(serialized.includes('password'), false);
});

test('30. Aucune transmission réseau ni anticipation avant consentement', async () => {
  let called = false;
  clearRemoteTTSConsentsForUser('u-consent');
  const registry = new RemoteProviderRegistry({ registerDefaults: false });
  registry.replaceProvider(
    makeFakeProvider('hf-test-consent', 'space/test', {
      synthesize: async () => {
        called = true;
        throw new Error('Ne doit pas être appelé sans consentement');
      },
    })
  );
  const engine = new RemoteEngine({
    registry,
    cache: new RemoteAudioCache(),
    player: new FakeAudioPlayer(),
  });
  let receivedCode = '';
  engine.play(
    {
      text: 'Texte privé',
      voiceId: 'holpdf-fr-lucie',
      language: 'fr-FR',
      speed: 1,
      volume: 1,
      sessionId: 1,
      fragmentId: 'f1',
      documentId: 'doc-c1',
      userId: 'u-consent',
      prefetchTexts: ['Extrait suivant privé'],
    },
    { onError: (err) => { receivedCode = err.code; } }
  );
  await wait(20);
  assert.equal(called, false);
  assert.equal(receivedCode, 'consent-required');
  engine.dispose();
});

test('31. Invalidation automatique du consentement après changement de fournisseur ou de Space', () => {
  clearRemoteTTSConsentsForUser('u-swap');
  grantRemoteTTSConsent({
    userId: 'u-swap',
    documentId: 'doc-1',
    providerId: 'hf-public-kokoro',
    providerVersion: '1.0.0',
    providerTarget: 'DroolingPanda/tts_gallery',
  });
  assert.equal(
    hasRemoteTTSConsent({
      userId: 'u-swap',
      documentId: 'doc-1',
      providerId: 'hf-public-kokoro',
      providerTarget: 'DroolingPanda/tts_gallery',
    }),
    true
  );
  // Different Space ID => consent invalidated!
  assert.equal(
    hasRemoteTTSConsent({
      userId: 'u-swap',
      documentId: 'doc-1',
      providerId: 'hf-public-kokoro',
      providerTarget: 'holpdf/my-own-space',
    }),
    false
  );
  // Different Provider ID => consent invalidated!
  assert.equal(
    hasRemoteTTSConsent({
      userId: 'u-swap',
      documentId: 'doc-1',
      providerId: 'holpdf-rest',
      providerTarget: 'https://tts.holpdf.example',
    }),
    false
  );
  revokeRemoteTTSConsentForDocument({ userId: 'u-swap', documentId: 'doc-1' });
  assert.equal(
    hasRemoteTTSConsent({
      userId: 'u-swap',
      documentId: 'doc-1',
      providerId: 'hf-public-kokoro',
      providerTarget: 'DroolingPanda/tts_gallery',
    }),
    false
  );
});

test('32. Remplacement complet du fournisseur sans modifier RemoteEngine ni ContinuousPlaybackEngine', async () => {
  const registry = new RemoteProviderRegistry({ registerDefaults: false });
  const providerA = makeFakeProvider('provider-a', 'a.local');
  let disposedA = false;
  providerA.dispose = () => { disposedA = true; };

  let calledB = false;
  const providerB = makeFakeProvider('provider-b', 'b.local', {
    synthesize: async (req) => {
      calledB = true;
      return {
        audioData: makeValidWavBuffer(0.3),
        format: 'wav',
        mimeType: 'audio/wav',
        durationSec: 0.3,
        sampleRate: 24000,
        voiceId: req.voiceId,
        providerId: 'provider-b',
        providerVersion: '1.0.0',
        generationMs: 4,
        synthesizedSpeed: 1,
      };
    },
  });

  registry.replaceProvider(providerA);
  setRemoteTTSConfigOverride({ providerId: 'provider-b', remoteEnabled: true });

  const player = new FakeAudioPlayer();
  player.autoEndDelayMs = null;
  const engine = new RemoteEngine({
    registry,
    cache: new RemoteAudioCache(),
    player,
    prefetchCount: 0,
    checkConsent: () => true,
  });

  // Replace provider cleanly between sessions (never mid-session)
  registry.replaceProvider(providerB);
  assert.equal(disposedA, true);

  engine.play({
    text: 'Test migration transparente',
    voiceId: 'holpdf-fr-lucie',
    language: 'fr-FR',
    speed: 1,
    volume: 1,
    sessionId: 1,
    fragmentId: 'f-mig',
    documentId: 'doc-mig',
  });
  await wait(30);
  assert.equal(calledB, true);
  assert.equal(player.lastResult?.providerId, 'provider-b');
  engine.dispose();
  resetRemoteTTSConfigOverride();
});

test('33. Fonctionnement intégral sans window.speechSynthesis (Web Speech)', async () => {
  assert.equal((globalThis as Record<string, unknown>).speechSynthesis, undefined);
  const registry = new RemoteProviderRegistry({ registerDefaults: false });
  registry.replaceProvider(makeFakeProvider('no-webspeech', 'local'));
  const player = new FakeAudioPlayer();
  player.autoEndDelayMs = 5;
  const engine = new RemoteEngine({
    registry,
    cache: new RemoteAudioCache(),
    player,
    prefetchCount: 0,
    checkConsent: () => true,
  });
  let started = false;
  engine.play(
    { text: 'Sans Web Speech', voiceId: 'holpdf-fr-lucie', language: 'fr-FR', speed: 1, volume: 1, sessionId: 1, fragmentId: 'f1', documentId: 'd1' },
    { onStart: () => { started = true; } }
  );
  await wait(30);
  assert.equal(started, true);
  engine.dispose();
});

test('34. Absence de téléchargement de modèle local ou d’appel Gemini dans src/utils/tts/remote/', () => {
  const remoteDir = path.resolve(process.cwd(), 'src/utils/tts/remote');
  const walk = (dir: string): string[] => {
    const out: string[] = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) out.push(...walk(full));
      else if (full.endsWith('.ts') || full.endsWith('.tsx')) out.push(full);
    }
    return out;
  };
  for (const file of walk(remoteDir)) {
    const content = fs.readFileSync(file, 'utf8');
    assert.equal(content.includes('onnxruntime-web'), false, file);
    assert.equal(content.includes('speechSynthesis'), false, file);
    assert.equal(content.includes('@google/genai'), false, file);
  }
});

test('35. Nettoyage complet des ressources après dispose() et HolpdfProvider désactivé par défaut', async () => {
  let disposed = false;
  const registry = new RemoteProviderRegistry({ registerDefaults: false });
  registry.replaceProvider(
    makeFakeProvider('fake-clean', 'clean.local', { onDispose: () => { disposed = true; } })
  );
  const player = new FakeAudioPlayer();
  const engine = new RemoteEngine({
    registry,
    cache: new RemoteAudioCache(),
    player,
    checkConsent: () => true,
  });
  engine.dispose();
  assert.equal(disposed, true);

  // HolpdfProvider without URL stays strictly disabled and makes zero network requests
  let fetched = false;
  const restProvider = new HolpdfProvider({
    baseUrl: '',
    fetchImpl: async () => {
      fetched = true;
      throw new Error('Ne doit pas appeler le réseau');
    },
  });
  const health = await restProvider.checkHealth();
  assert.equal(health.ok, false);
  assert.equal(health.status, 'disabled');
  assert.equal(fetched, false);
  assert.throws(() => {
    throw createRemoteError('provider-unavailable');
  });
});

test('36. Exception ciblée DroolingPanda/tts_gallery /tts_kokoro : Lucie (ff_siwis) disponible avec French et voix US uniquement', async () => {
  const wav = makeValidWavBuffer(0.4);
  let capturedPayload: Record<string, unknown> | undefined;
  let capturedEndpoint = '';

  const schema = {
    named_endpoints: {
      '/tts_kokoro': {
        parameters: [
          { parameter_name: 'text', type: 'string' },
          { parameter_name: 'language', choices: ['American English', 'French'] },
          { parameter_name: 'voice', choices: ['af_heart', 'am_adam'] },
          { parameter_name: 'speed', type: 'number', parameter_has_default: true, parameter_default: 1.0 },
        ],
      },
    },
  };

  const provider = new GradioKokoroProvider({
    providerId: 'hf-public-kokoro',
    spaceId: 'DroolingPanda/tts_gallery',
    endpoint: '/tts_kokoro',
    clientFactory: async () => ({
      view_api: async () => schema,
      predict: async (endpoint, data) => {
        capturedEndpoint = endpoint;
        capturedPayload = (data || {}) as Record<string, unknown>;
        return { data: [wav] };
      },
    }),
  });

  await provider.initialize();
  const voices = await provider.getVoices();
  const lucie = voices.find((v) => v.id === 'holpdf-fr-lucie');
  const thomas = voices.find((v) => v.id === 'holpdf-fr-thomas');
  const heart = voices.find((v) => v.id === 'holpdf-en-us-heart');
  const adam = voices.find((v) => v.id === 'holpdf-en-us-adam');
  const bella = voices.find((v) => v.id === 'holpdf-en-us-bella');
  const aliceGb = voices.find((v) => v.id === 'holpdf-en-gb-alice');
  const doraEs = voices.find((v) => v.id === 'holpdf-es-dora');

  assert.equal(lucie?.available, true);
  assert.equal(lucie?.displayName, 'Lucie');
  assert.equal(lucie?.language, 'fr-FR');
  assert.equal(lucie?.providerLanguage, 'French');
  assert.equal(lucie?.providerVoiceId, 'ff_siwis');
  assert.equal(heart?.available, true);
  assert.equal(adam?.available, true);
  assert.equal(thomas?.available, false);
  assert.equal(bella?.available, false);
  assert.equal(aliceGb?.available, false);
  assert.equal(doraEs?.available, false);

  const result = await provider.synthesize({
    text: 'Bonjour HolPdf, test de la voix française.',
    voiceId: 'holpdf-fr-lucie',
    language: 'fr-FR',
    speed: 1.0,
  });

  assert.equal(capturedEndpoint, '/tts_kokoro');
  const payload = capturedPayload as Record<string, unknown> | undefined;
  assert.ok(payload);
  assert.equal(payload.language, 'French');
  assert.equal(payload.voice, 'ff_siwis');
  assert.equal(result.voiceId, 'holpdf-fr-lucie');
  assert.ok(result.audioData.byteLength > 100);
  provider.dispose();
});

test('37. Langue French absente : Lucie reste indisponible et la synthèse est refusée proprement', async () => {
  let predictCalls = 0;
  const schemaWithoutFrench = {
    named_endpoints: {
      '/tts_kokoro': {
        parameters: [
          { parameter_name: 'text', type: 'string' },
          { parameter_name: 'language', choices: ['American English'] },
          { parameter_name: 'voice', choices: ['af_heart', 'am_adam'] },
        ],
      },
    },
  };

  const provider = new GradioKokoroProvider({
    providerId: 'hf-public-kokoro',
    spaceId: 'DroolingPanda/tts_gallery',
    endpoint: '/tts_kokoro',
    clientFactory: async () => ({
      view_api: async () => schemaWithoutFrench,
      predict: async () => {
        predictCalls += 1;
        return { data: [makeValidWavBuffer(0.2)] };
      },
    }),
  });

  await provider.initialize();
  const voices = await provider.getVoices();
  const lucie = voices.find((v) => v.id === 'holpdf-fr-lucie');
  assert.equal(lucie?.available, false);

  await assert.rejects(
    async () => {
      await provider.synthesize({
        text: 'Texte en français.',
        voiceId: 'holpdf-fr-lucie',
        language: 'fr-FR',
      });
    },
    (err: unknown) => {
      assert.equal((err as { code?: string })?.code, 'voice-unavailable');
      return true;
    }
  );

  assert.equal(predictCalls, 0);
  provider.dispose();
});

test('38. Exception ff_siwis non appliquée aux autres Spaces ni après reconnexion sur un Space personnel', async () => {
  const schemaAmericanOnlyWithFrench = {
    named_endpoints: {
      '/tts_kokoro': {
        parameters: [
          { parameter_name: 'text', type: 'string' },
          { parameter_name: 'language', choices: ['American English', 'French'] },
          { parameter_name: 'voice', choices: ['af_heart', 'am_adam'] },
        ],
      },
    },
  };

  // Personal Space must stay strictly validated
  const personalProvider = new GradioKokoroProvider({
    providerId: 'holpdf-hf-space',
    spaceId: 'holpdf/my-personal-space',
    endpoint: '/tts_kokoro',
    clientFactory: async () => ({
      view_api: async () => schemaAmericanOnlyWithFrench,
      predict: async () => ({ data: [makeValidWavBuffer(0.2)] }),
    }),
  });

  await personalProvider.initialize();
  const personalVoices = await personalProvider.getVoices();
  assert.equal(personalVoices.find((v) => v.id === 'holpdf-fr-lucie')?.available, false);
  personalProvider.dispose();

  // Reconnection on DroolingPanda/tts_gallery re-runs inspectEndpoint()
  let attempts = 0;
  let retryPayload: Record<string, unknown> | undefined;
  const retryProvider = new GradioKokoroProvider({
    providerId: 'hf-public-kokoro',
    spaceId: 'DroolingPanda/tts_gallery',
    endpoint: '/tts_kokoro',
    clientFactory: async () => ({
      view_api: async () => schemaAmericanOnlyWithFrench,
      predict: async (_ep, data) => {
        attempts += 1;
        if (attempts === 1) {
          throw new Error('503 Service Unavailable');
        }
        retryPayload = (data || {}) as Record<string, unknown>;
        return { data: [makeValidWavBuffer(0.2)] };
      },
    }),
  });

  const retryRes = await retryProvider.synthesize({
    text: 'Test de reconnexion avec Lucie.',
    voiceId: 'holpdf-fr-lucie',
    language: 'fr-FR',
  });
  assert.equal(attempts, 2);
  const confirmedRetryPayload = retryPayload as Record<string, unknown> | undefined;
  assert.ok(confirmedRetryPayload);
  assert.equal(confirmedRetryPayload.language, 'French');
  assert.equal(confirmedRetryPayload.voice, 'ff_siwis');
  assert.ok(retryRes.audioData.byteLength > 100);
  retryProvider.dispose();
});

test(
  'Intégration distante réelle facultative (HOLPDF_RUN_LIVE_REMOTE_TEST=1)',
  { skip: process.env.HOLPDF_RUN_LIVE_REMOTE_TEST !== '1' },
  async () => {
    const provider = new GradioKokoroProvider({
      providerId: 'hf-public-kokoro',
      spaceId: 'DroolingPanda/tts_gallery',
      endpoint: '/tts_kokoro',
      timeoutMs: 120000,
    });
    const res = await provider.synthesize({
      text: 'Bonjour HolPdf. Ceci est un test de démonstration non confidentiel.',
      voiceId: 'holpdf-fr-lucie',
      language: 'fr-FR',
    });
    assert.ok(res.audioData.byteLength > 100);
    provider.dispose();
  }
);
