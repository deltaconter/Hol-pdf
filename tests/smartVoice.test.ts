import test from 'node:test';
import assert from 'node:assert/strict';

import type { DocumentItem, VoiceOption } from '../src/types.ts';
import {
  PlaybackDiagnosticsCollector,
  playbackDiagnostics,
} from '../src/utils/tts/playbackDiagnostics.ts';
import { BrowserEngine } from '../src/utils/tts/BrowserEngine.ts';
import { ContinuousPlaybackEngine } from '../src/utils/continuousPlayback.ts';
import { speakChunked } from '../src/utils/speechText.ts';
import {
  createUtterance,
  findSpeechVoice,
  resolveSpeechVoice,
} from '../src/utils/browserVoices.ts';
import {
  removeStoredProfile,
  saveStoredProfile,
  setProfileStorageUser,
} from '../src/utils/profileStorage.ts';
import {
  buildComparisonExcerpt,
  buildVoiceCatalogFromRaw,
  buildVoicePerformanceMap,
  classifyVoice,
  computeComparisonSelectionSignature,
  createEmptyVoicePreferences,
  dismissAdaptiveSuggestion,
  ensureSmartVoiceCatalogLoaded,
  evaluateAdaptiveVoiceSuggestion,
  filterVoiceCatalog,
  getAllVoicePerformance,
  getSmartVoiceCatalog,
  hasRemoteOrUnknownVoiceInSelection,
  hasRemoteVoiceInSelection,
  LANGUAGE_UNAVAILABLE_MESSAGE,
  loadVoicePreferences,
  markAdaptiveSuggestionShown,
  markVoiceOfflineVerified,
  normalizeBcp47Tag,
  rankVoices,
  registerSmartVoiceDiagnosticsHooks,
  REMOTE_CONSENT_REQUIRED_MESSAGE,
  removeStoredVoicePreferences,
  resetVoicePreferencesForTests,
  resolveVoiceForPlayback,
  setPreferredVoice,
  setVoicePreferencesUser,
  setVoiceRating,
  subscribeSmartVoiceCatalog,
  toggleFavoriteVoice,
  toVoiceOption,
  VOICE_UNAVAILABLE_MESSAGE,
  VoiceComparatorController,
  voiceRequiresPrivacyConsent,
  type NormalizedVoice,
} from '../src/utils/voices/index.ts';

function setupMockSpeechEnv(
  initialVoices: Array<{
    name: string;
    lang: string;
    voiceURI: string;
    localService?: boolean;
    default?: boolean;
  }> = []
) {
  const prevWindow = (globalThis as any).window;
  const prevUtterance = (globalThis as any).SpeechSynthesisUtterance;
  let voices = initialVoices;
  const listeners = new Map<string, Array<() => void>>();
  const spoken: any[] = [];
  const synthState = { speaking: false, pending: false, paused: false };
  let cancelCount = 0;

  (globalThis as any).SpeechSynthesisUtterance = class {
    text: string;
    lang = '';
    rate = 1;
    pitch = 1;
    volume = 1;
    voice: any = null;
    onstart: (() => void) | null = null;
    onend: (() => void) | null = null;
    onerror: ((e: any) => void) | null = null;
    constructor(text: string) {
      this.text = text;
    }
  };

  (globalThis as any).window = {
    speechSynthesis: {
      get speaking() {
        return synthState.speaking;
      },
      get pending() {
        return synthState.pending;
      },
      get paused() {
        return synthState.paused;
      },
      getVoices: () => voices,
      addEventListener: (evt: string, cb: () => void) => {
        const arr = listeners.get(evt) || [];
        arr.push(cb);
        listeners.set(evt, arr);
      },
      cancel: () => {
        cancelCount += 1;
        synthState.speaking = false;
        synthState.pending = false;
        synthState.paused = false;
      },
      pause: () => {
        synthState.paused = true;
      },
      resume: () => {
        synthState.paused = false;
      },
      speak: (u: any) => {
        synthState.speaking = true;
        spoken.push(u);
      },
    },
  };

  return {
    spoken,
    synthState,
    getCancelCount: () => cancelCount,
    setVoices: (next: typeof voices) => {
      voices = next;
    },
    emitVoicesChanged: () => {
      (listeners.get('voiceschanged') || []).forEach((cb) => cb());
    },
    restore: () => {
      (globalThis as any).window = prevWindow;
      (globalThis as any).SpeechSynthesisUtterance = prevUtterance;
    },
  };
}

function makeMainEntrySeq(
  collector: PlaybackDiagnosticsCollector,
  voiceId: string,
  voiceName: string,
  language: string,
  locality: 'local' | 'remote',
  startupsMs: number[],
  options?: { failLast?: boolean; baseTime?: number }
) {
  let t = options?.baseTime ?? 1000;
  startupsMs.forEach((startup, idx) => {
    const fragId = `f-${voiceId}-${idx}`;
    collector.recordSpeakSubmitted({
      sessionId: 1,
      fragmentId: fragId,
      fragmentIndex: idx,
      source: 'main',
      voiceId,
      voiceName,
      language,
      voiceLocality: locality,
      characters: 120,
      words: 20,
      prepDurationMs: 1,
      plannedPauseMs: 0,
      submittedAtMs: t,
    });
    collector.recordOnStart(1, fragId, idx, t + startup);
    if (options?.failLast && idx === startupsMs.length - 1) {
      collector.recordOnError(1, fragId, idx, 'network');
    } else {
      collector.recordOnEnd(1, fragId, idx, t + startup + 800);
    }
    t += startup + 900;
  });
}

function makeTestDoc(id = 'doc-smart'): DocumentItem {
  return {
    id,
    title: 'Document Test Smart Voice',
    fileSize: '1.1 Mo',
    pagesCount: 2,
    lastRead: 'Maintenant',
    color: 'red',
    coverGradient: '',
    isFavorite: false,
    category: 'pdf',
    progressPage: 1,
    content: {
      chapter: 'Chapitre 1',
      chapterTitle: 'Introduction',
      chapterSubtitle: '',
      page: 1,
      paragraphs: [
        { id: 'p1', text: 'Premier paragraphe de démonstration pour HolPDF.' },
        { id: 'p2', text: 'Deuxième paragraphe pour tester la suspension.' },
      ],
    },
    pages: [
      {
        chapter: 'Chapitre 1',
        chapterTitle: 'Introduction',
        chapterSubtitle: '',
        page: 1,
        paragraphs: [
          { id: 'p1', text: 'Premier paragraphe de démonstration pour HolPDF.' },
          { id: 'p2', text: 'Deuxième paragraphe pour tester la suspension.' },
        ],
      },
      {
        chapter: 'Chapitre 2',
        chapterTitle: 'Suite',
        chapterSubtitle: '',
        page: 2,
        paragraphs: [{ id: 'p3', text: 'Troisième paragraphe.' }],
      },
    ],
  };
}

test.beforeEach(() => {
  playbackDiagnostics.clear();
  resetVoicePreferencesForTests();
  registerSmartVoiceDiagnosticsHooks();
});

test('1. Fix duplicate recordOnEnd bug: submit 1ms, onEnd 100ms, duplicate onEnd 400ms, next submit 520ms -> dispatchDelayMs = 420ms', () => {
  const collector = new PlaybackDiagnosticsCollector();
  collector.setDevLogging(false);

  collector.recordSpeakSubmitted({
    sessionId: 10,
    fragmentId: 'frag-a',
    fragmentIndex: 0,
    source: 'main',
    voiceId: 'sylvie',
    voiceName: 'Sylvie Online',
    language: 'fr-CA',
    voiceLocality: 'remote',
    characters: 50,
    words: 9,
    prepDurationMs: 0,
    plannedPauseMs: 180,
    submittedAtMs: 1,
  });
  collector.recordOnStart(10, 'frag-a', 0, 50);

  assert.ok(collector.recordOnEnd(10, 'frag-a', 0, 100));
  assert.equal(collector.recordOnEnd(10, 'frag-a', 0, 400), null);

  const nextEntry = collector.recordSpeakSubmitted({
    sessionId: 10,
    fragmentId: 'frag-b',
    fragmentIndex: 0,
    source: 'main',
    voiceId: 'sylvie',
    voiceName: 'Sylvie Online',
    language: 'fr-CA',
    voiceLocality: 'remote',
    characters: 50,
    words: 9,
    prepDurationMs: 0,
    plannedPauseMs: 0,
    submittedAtMs: 520,
  });

  assert.equal(nextEntry.dispatchDelayMs, 420);
  assert.equal(nextEntry.plannedPauseBeforeMs, 180);
  assert.equal(nextEntry.boundaryDeviationMs, 240);
});

test('2. recordOnEnd on cancelled or obsolete session is ignored cleanly', () => {
  const collector = new PlaybackDiagnosticsCollector();
  collector.setDevLogging(false);

  collector.recordSpeakSubmitted({
    sessionId: 1,
    fragmentId: 'f1',
    fragmentIndex: 0,
    voiceName: 'Julie',
    language: 'fr-FR',
    voiceLocality: 'local',
    characters: 20,
    words: 4,
    prepDurationMs: 0,
    plannedPauseMs: 100,
    submittedAtMs: 100,
  });
  collector.markCancelled(1, 'f1', 0, 'user-stop');
  assert.equal(collector.recordOnStart(1, 'f1', 0, 150), null);
  assert.equal(collector.recordOnEnd(1, 'f1', 0, 500), null);

  collector.recordSpeakSubmitted({
    sessionId: 2,
    fragmentId: 'f2',
    fragmentIndex: 0,
    voiceName: 'Julie',
    language: 'fr-FR',
    voiceLocality: 'local',
    characters: 20,
    words: 4,
    prepDurationMs: 0,
    plannedPauseMs: 100,
    submittedAtMs: 600,
  });
  collector.markSessionObsolete(2, 'superseded');
  assert.equal(collector.recordOnEnd(2, 'f2', 0, 900), null);

  // Obsolete lower sessionId submitted later is ignored
  collector.recordSpeakSubmitted({
    sessionId: 1,
    fragmentId: 'f-old',
    fragmentIndex: 0,
    voiceName: 'Julie',
    language: 'fr-FR',
    voiceLocality: 'local',
    characters: 10,
    words: 2,
    prepDurationMs: 0,
    plannedPauseMs: 0,
    submittedAtMs: 950,
  });
  assert.equal(collector.recordOnEnd(1, 'f-old', 0, 980), null);
});

test('3. Exact plannedPauseBeforeMs and boundaryDeviationMs computation', () => {
  const collector = new PlaybackDiagnosticsCollector();
  collector.setDevLogging(false);

  collector.recordSpeakSubmitted({
    sessionId: 5,
    fragmentId: 'p1',
    fragmentIndex: 0,
    source: 'main',
    voiceId: 'v1',
    voiceName: 'Denise',
    language: 'fr-FR',
    voiceLocality: 'remote',
    characters: 60,
    words: 10,
    prepDurationMs: 1,
    plannedPauseMs: 240,
    submittedAtMs: 1000,
  });
  collector.recordOnStart(5, 'p1', 0, 1200);
  collector.recordOnEnd(5, 'p1', 0, 2000);

  const p2 = collector.recordSpeakSubmitted({
    sessionId: 5,
    fragmentId: 'p2',
    fragmentIndex: 0,
    source: 'main',
    voiceId: 'v1',
    voiceName: 'Denise',
    language: 'fr-FR',
    voiceLocality: 'remote',
    characters: 60,
    words: 10,
    prepDurationMs: 0,
    plannedPauseMs: 0,
    plannedPauseBeforeMs: 240,
    submittedAtMs: 2265,
  });

  assert.equal(p2.dispatchDelayMs, 265);
  assert.equal(p2.plannedPauseBeforeMs, 240);
  assert.equal(p2.boundaryDeviationMs, 25);
});

test('4. Previews and comparisons never pollute main performance metrics or timeline', () => {
  const collector = new PlaybackDiagnosticsCollector();
  collector.setDevLogging(false);

  makeMainEntrySeq(collector, 'v-fast', 'Fast Local', 'fr-FR', 'local', [150, 180, 160, 170, 190]);

  collector.recordSpeakSubmitted({
    sessionId: 'preview-1',
    fragmentId: 'prev-1',
    fragmentIndex: 0,
    source: 'preview',
    voiceId: 'v-fast',
    voiceName: 'Fast Local',
    language: 'fr-FR',
    voiceLocality: 'local',
    characters: 40,
    words: 7,
    prepDurationMs: 0,
    plannedPauseMs: 0,
    submittedAtMs: 20000,
  });
  collector.recordOnStart('preview-1', 'prev-1', 0, 24500);
  collector.recordOnEnd('preview-1', 'prev-1', 0, 26000);

  collector.recordSpeakSubmitted({
    sessionId: 'cmp-1',
    fragmentId: 'cmp-1',
    fragmentIndex: 0,
    source: 'comparison',
    voiceId: 'v-fast',
    voiceName: 'Fast Local',
    language: 'fr-FR',
    voiceLocality: 'local',
    characters: 80,
    words: 15,
    prepDurationMs: 0,
    plannedPauseMs: 0,
    submittedAtMs: 30000,
  });
  collector.recordOnStart('cmp-1', 'cmp-1', 0, 35200);
  collector.recordOnEnd('cmp-1', 'cmp-1', 0, 38000);

  const perf = buildVoicePerformanceMap(collector.getEntries());
  assert.equal(perf['v-fast'].startedCount, 5);
  assert.equal(perf['v-fast'].previewCount, 2);
  assert.equal(perf['v-fast'].medianStartupMs, 170);
  assert.equal(perf['v-fast'].category, 'Rapide');

  const summary = collector.getSummary('main');
  assert.equal(summary.totalRecorded, 5);
  assert.equal(summary.previewCount, 2);
});

test('5. Synchronous browser voices catalog loading', () => {
  const env = setupMockSpeechEnv([
    { name: 'Google français', lang: 'fr-FR', voiceURI: 'google-fr', localService: false, default: true },
    { name: 'Hortense', lang: 'fr-FR', voiceURI: 'hortense', localService: true },
  ]);
  try {
    const catalog = getSmartVoiceCatalog();
    assert.equal(catalog.length, 2);
    assert.equal(catalog[0].id, 'google-fr');
    assert.equal(catalog[1].id, 'hortense');
  } finally {
    env.restore();
  }
});

test('6. Asynchronous voices loading via voiceschanged', async () => {
  const env = setupMockSpeechEnv([]);
  try {
    let observed = 0;
    const unsub = subscribeSmartVoiceCatalog((cat) => {
      observed = cat.length;
    });

    const loadPromise = ensureSmartVoiceCatalogLoaded();
    setTimeout(() => {
      env.setVoices([
        { name: 'Denise Online', lang: 'fr-FR', voiceURI: 'denise', localService: false },
      ]);
      env.emitVoicesChanged();
    }, 15);

    const loaded = await loadPromise;
    assert.equal(loaded.length, 1);
    assert.equal(observed, 1);
    unsub();
  } finally {
    env.restore();
  }
});

test('7. Handles initially empty voices list safely then populates dynamically', () => {
  const env = setupMockSpeechEnv([]);
  try {
    assert.deepEqual(getSmartVoiceCatalog(), []);
    env.setVoices([{ name: 'Julie', lang: 'fr-CA', voiceURI: 'julie', localService: true }]);
    env.emitVoicesChanged();
    const after = getSmartVoiceCatalog();
    assert.equal(after.length, 1);
    assert.equal(after[0].id, 'julie');
  } finally {
    env.restore();
  }
});

test('8. Deduplicates identical voices while preserving richest metadata', () => {
  const catalog = buildVoiceCatalogFromRaw([
    { name: 'Julie', lang: 'fr', voiceURI: 'julie-uri' },
    { name: 'Julie', lang: 'fr-CA', voiceURI: 'julie-uri', localService: true, default: true },
  ]);
  assert.equal(catalog.length, 1);
  assert.equal(catalog[0].lang, 'fr-CA');
  assert.equal(catalog[0].localService, true);
});

test('9. Handles unavailable/removed saved voice ID safely', () => {
  const catalog = buildVoiceCatalogFromRaw([
    { name: 'Denise', lang: 'fr-FR', voiceURI: 'denise', localService: false },
  ]);
  const res = resolveVoiceForPlayback({
    catalog,
    targetLanguage: 'fr-FR',
    explicitVoiceId: 'deleted-voice-xyz',
  });
  assert.equal(res.unavailableSavedId, 'deleted-voice-xyz');
  assert.equal(res.voice?.id, 'denise');
});

test('10. Preserves historical id = voiceURI || name and currentVoiceId mapping', () => {
  const catalog = buildVoiceCatalogFromRaw([
    { name: 'Legacy Voice Name', lang: 'fr-FR', voiceURI: '', localService: true },
    { name: 'Microsoft Sylvie Online', lang: 'fr-CA', voiceURI: 'uri-sylvie', localService: false },
  ]);
  assert.equal(catalog[0].id, 'Legacy Voice Name');
  assert.equal(catalog[1].id, 'uri-sylvie');
  assert.equal(toVoiceOption(catalog[1]).id, 'uri-sylvie');
});

test('11. Supports multiple languages and regional accents including fr-FR, fr-CA, fr-BE, fr-CH, fr-CD, en-US, es-ES', () => {
  const catalog = buildVoiceCatalogFromRaw([
    { name: 'Aline', lang: 'fr_fr', voiceURI: 'v-fr', localService: true },
    { name: 'Sylvie', lang: 'fr-CA', voiceURI: 'v-ca', localService: false },
    { name: 'Charline', lang: 'fr-BE', voiceURI: 'v-be', localService: false },
    { name: 'Ariane', lang: 'fr-CH', voiceURI: 'v-ch', localService: false },
    { name: 'Kongo', lang: 'fr-CD', voiceURI: 'v-cd', localService: true },
    { name: 'Aria', lang: 'en-US', voiceURI: 'v-en', localService: false },
    { name: 'Elvira', lang: 'es-ES', voiceURI: 'v-es', localService: false },
  ]);

  assert.equal(catalog.find((v) => v.id === 'v-fr')?.regionLabel, 'France');
  assert.equal(catalog.find((v) => v.id === 'v-ca')?.regionLabel, 'Canada');
  assert.equal(catalog.find((v) => v.id === 'v-be')?.regionLabel, 'Belgique');
  assert.equal(catalog.find((v) => v.id === 'v-ch')?.regionLabel, 'Suisse');
  assert.equal(catalog.find((v) => v.id === 'v-cd')?.regionLabel, 'RD Congo');
  assert.equal(catalog.find((v) => v.id === 'v-en')?.languageLabel, 'Anglais');
  assert.equal(catalog.find((v) => v.id === 'v-es')?.languageLabel, 'Espagnol');

  const rd = filterVoiceCatalog(
    catalog.map((v) => ({ voice: v })),
    { language: 'fr', region: 'CD' }
  );
  assert.equal(rd.length, 1);
});

test('12. Separates declared hints from real measured performance and origin', () => {
  const cls = classifyVoice({
    name: 'Microsoft Denise Online (Natural) Neural Premium Enhanced',
    localService: false,
    offlineVerified: false,
  });
  assert.equal(cls.hints.isNaturalDeclared, true);
  assert.equal(cls.hints.isNeuralDeclared, true);
  assert.equal(cls.hints.isPremiumDeclared, true);
  assert.equal(cls.hints.isEnhancedDeclared, true);
  assert.equal(cls.hints.isOnlineDeclared, true);
  assert.equal(cls.hints.provider, 'Microsoft');
  assert.equal(cls.originLabel, 'Voix en ligne');
});

test('13. Never conflates acoustic naturalness hints with technical speed or invented quality', () => {
  const catalog = buildVoiceCatalogFromRaw([
    { name: 'Microsoft Ultra Natural Neural', lang: 'fr-FR', voiceURI: 'nat-1', localService: false },
  ]);
  const ranked = rankVoices({ catalog, performanceByVoiceId: {} });
  assert.equal(ranked[0].performance.category, 'À évaluer');
  assert.equal(ranked[0].technicalScore, null);
  assert.equal(ranked[0].compositeScore, null);
});

test('14. Never assigns "Hors connexion vérifié" solely from localService', () => {
  const unverified = classifyVoice({ name: 'Hortense', localService: true });
  assert.equal(unverified.originLabel, 'Voix locale');
  assert.equal(unverified.offlineVerified, false);

  const verified = classifyVoice({
    name: 'Hortense',
    localService: true,
    offlineVerified: true,
  });
  assert.equal(verified.originLabel, 'Hors connexion vérifié');
  assert.equal(verified.offlineVerified, true);
});

test('15. Excludes voluntary stops, pause-before-start, voice/speed/doc/nav cancellations from voice metrics', () => {
  const collector = new PlaybackDiagnosticsCollector();
  collector.setDevLogging(false);

  const reasons = [
    'user-stop',
    'user-pause',
    'voice-change',
    'speed-change',
    'document-change',
    'navigation',
  ] as const;

  reasons.forEach((r, idx) => {
    collector.recordSpeakSubmitted({
      sessionId: 20 + idx,
      fragmentId: `c-${idx}`,
      fragmentIndex: 0,
      source: 'main',
      voiceId: 'v-excl',
      voiceName: 'Voice',
      language: 'fr-FR',
      voiceLocality: 'remote',
      characters: 80,
      words: 12,
      prepDurationMs: 0,
      plannedPauseMs: 0,
      submittedAtMs: idx * 3000,
    });
    collector.markCancelled(20 + idx, `c-${idx}`, 0, r);
    collector.recordOnStart(20 + idx, `c-${idx}`, 0, idx * 3000 + 4000);
  });

  const perf = buildVoicePerformanceMap(collector.getEntries());
  assert.equal(perf['v-excl']?.validSampleCount ?? 0, 0);

  // Check speakChunked user-pause before onstart
  const env = setupMockSpeechEnv([{ name: 'Denise', lang: 'fr-FR', voiceURI: 'denise', localService: false }]);
  try {
    playbackDiagnostics.clear();
    const h = speakChunked({
      text: 'Texte de test pause précoce.',
      voiceId: 'denise',
      playbackSource: 'main',
      sessionId: 90,
      fragmentId: 'early-pause',
      onEnd: () => {},
    });
    h.pause();
    env.spoken[0].onstart?.();
    env.spoken[0].onend?.();
    assert.equal(getAllVoicePerformance()['denise']?.validSampleCount ?? 0, 0);
  } finally {
    env.restore();
  }
});

test('16. Rolling window caps valid samples at 30 per voice', () => {
  const collector = new PlaybackDiagnosticsCollector();
  collector.setDevLogging(false);
  const samples = [
    ...Array.from({ length: 12 }, () => 4200),
    ...Array.from({ length: 30 }, () => 220),
  ];
  makeMainEntrySeq(collector, 'v-roll', 'Rolling', 'fr-FR', 'local', samples);
  const map = buildVoicePerformanceMap(collector.getEntries());
  assert.equal(map['v-roll'].validSampleCount, 30);
  assert.equal(map['v-roll'].medianStartupMs, 220);
  assert.equal(map['v-roll'].category, 'Rapide');
});

test('17. Exact calculation of mean, median, P95, successRate and delay variability', () => {
  const collector = new PlaybackDiagnosticsCollector();
  collector.setDevLogging(false);
  // 5 values: [100, 200, 300, 400, 1000] -> mean=400, median=300, p95=1000, failLast => successRate=0.8
  makeMainEntrySeq(collector, 'v-stats', 'Stats', 'fr-FR', 'local', [100, 200, 300, 400, 1000], {
    failLast: true,
  });
  const s = buildVoicePerformanceMap(collector.getEntries())['v-stats'];
  assert.equal(s.avgStartupMs, 400);
  assert.equal(s.medianStartupMs, 300);
  assert.equal(s.p95StartupMs, 1000);
  assert.equal(s.successRate, 0.8);
  assert.equal(s.failureCount, 1);
  assert.ok(s.delayVariabilityMs !== null && s.delayVariabilityMs > 300);
});

test('18. Classifies voice with fewer than 5 valid samples as "À évaluer"', () => {
  const collector = new PlaybackDiagnosticsCollector();
  collector.setDevLogging(false);
  makeMainEntrySeq(collector, 'v-4', 'Four', 'fr-FR', 'local', [150, 160, 170, 180]);
  const s = buildVoicePerformanceMap(collector.getEntries())['v-4'];
  assert.equal(s.validSampleCount, 4);
  assert.equal(s.hasEnoughData, false);
  assert.equal(s.category, 'À évaluer');
  assert.equal(s.p95StartupMs, null);
});

test('19. Performance categories "Rapide", "Correct", "Lent", "Latence élevée" follow thresholds accurately', () => {
  const collector = new PlaybackDiagnosticsCollector();
  collector.setDevLogging(false);
  makeMainEntrySeq(collector, 'fast', 'Fast', 'fr-FR', 'local', [200, 250, 300, 280, 260]);
  makeMainEntrySeq(collector, 'ok', 'Ok', 'fr-FR', 'local', [600, 750, 800, 900, 700], { baseTime: 20000 });
  makeMainEntrySeq(collector, 'slow', 'Slow', 'fr-FR', 'remote', [1700, 1800, 1900, 2100, 1850], { baseTime: 40000 });
  makeMainEntrySeq(collector, 'crit', 'Crit', 'fr-FR', 'remote', [3200, 3500, 3600, 3800, 3400], { baseTime: 80000 });

  const map = buildVoicePerformanceMap(collector.getEntries());
  assert.equal(map['fast'].category, 'Rapide');
  assert.equal(map['ok'].category, 'Correct');
  assert.equal(map['slow'].category, 'Lent');
  assert.equal(map['crit'].category, 'Latence élevée');
});

test('20. Language relevance always precedes raw technical score across languages', () => {
  const catalog = buildVoiceCatalogFromRaw([
    { name: 'English UltraFast', lang: 'en-US', voiceURI: 'en-ultra', localService: true },
    { name: 'French Moderate', lang: 'fr-FR', voiceURI: 'fr-mod', localService: false },
  ]);
  const collector = new PlaybackDiagnosticsCollector();
  makeMainEntrySeq(collector, 'en-ultra', 'English UltraFast', 'en-US', 'local', [40, 45, 50, 42, 48]);
  makeMainEntrySeq(collector, 'fr-mod', 'French Moderate', 'fr-FR', 'remote', [900, 950, 920, 910, 930], { baseTime: 10000 });

  const ranked = rankVoices({
    catalog,
    performanceByVoiceId: buildVoicePerformanceMap(collector.getEntries()),
    targetLanguage: 'fr-FR',
  });
  assert.equal(ranked[0].voice.id, 'fr-mod');
  assert.equal(ranked[1].voice.id, 'en-ultra');
});

test('21. Configurable weights deterministically alter ranking order', () => {
  const catalog = buildVoiceCatalogFromRaw([
    { name: 'Fast Neutral', lang: 'fr-FR', voiceURI: 'fast-n', localService: true },
    { name: 'Medium Favorite', lang: 'fr-FR', voiceURI: 'med-fav', localService: false },
  ]);
  const collector = new PlaybackDiagnosticsCollector();
  makeMainEntrySeq(collector, 'fast-n', 'Fast Neutral', 'fr-FR', 'local', [180, 190, 200, 185, 195]);
  makeMainEntrySeq(collector, 'med-fav', 'Medium Favorite', 'fr-FR', 'remote', [1200, 1250, 1220, 1230, 1210], { baseTime: 10000 });
  const perf = buildVoicePerformanceMap(collector.getEntries());

  const prefs = createEmptyVoicePreferences();
  prefs.favorites = ['med-fav'];
  prefs.ratings = { 'med-fav': { rating: 5, label: 'Très agréable', updatedAt: 1 } };

  const defaultOrder = rankVoices({ catalog, performanceByVoiceId: perf, preferences: prefs, targetLanguage: 'fr-FR' });
  assert.equal(defaultOrder[0].voice.id, 'fast-n');

  const prefHeavyOrder = rankVoices({
    catalog,
    performanceByVoiceId: perf,
    preferences: prefs,
    targetLanguage: 'fr-FR',
    config: {
      weights: { startupSpeedWeight: 5, reliabilityWeight: 10, delayStabilityWeight: 5, userPreferenceWeight: 80 },
    },
  });
  assert.equal(prefHeavyOrder[0].voice.id, 'med-fav');
});

test('22. Unevaluated voice receives null technicalScore and null compositeScore', () => {
  const catalog = buildVoiceCatalogFromRaw([
    { name: 'Fresh Voice', lang: 'fr-FR', voiceURI: 'fresh', localService: true },
  ]);
  const ranked = rankVoices({ catalog, performanceByVoiceId: {} });
  assert.equal(ranked[0].technicalScore, null);
  assert.equal(ranked[0].compositeScore, null);
});

test('23. Strict 6-level voice resolution priority chain', () => {
  const catalog = buildVoiceCatalogFromRaw([
    { name: 'Fr France', lang: 'fr-FR', voiceURI: 'fr-fr', localService: true },
    { name: 'Fr Canada', lang: 'fr-CA', voiceURI: 'fr-ca', localService: false },
    { name: 'En Default', lang: 'en-US', voiceURI: 'en-us', localService: true, default: true },
  ]);

  const prefs = createEmptyVoicePreferences();
  prefs.preferredByLanguage = { fr: 'fr-fr' };

  assert.equal(
    resolveVoiceForPlayback({ catalog, targetLanguage: 'fr-FR', preferences: prefs, explicitVoiceId: 'fr-ca' }).source,
    'explicit-selected'
  );
  assert.equal(
    resolveVoiceForPlayback({ catalog, targetLanguage: 'fr-CA', preferences: prefs }).source,
    'language-preferred'
  );
  assert.equal(
    resolveVoiceForPlayback({ catalog, targetLanguage: 'fr-CA', preferences: createEmptyVoicePreferences() }).source,
    'exact-locale'
  );
  assert.equal(
    resolveVoiceForPlayback({ catalog, targetLanguage: 'fr-BE', preferences: createEmptyVoicePreferences() }).source,
    'compatible-language'
  );
  assert.equal(
    resolveVoiceForPlayback({ catalog, targetLanguage: 'de-DE', preferences: createEmptyVoicePreferences() }).source,
    'system-default'
  );
  assert.equal(
    resolveVoiceForPlayback({
      catalog: catalog.map((c) => ({ ...c, isDefault: false })),
      targetLanguage: 'de-DE',
      preferences: createEmptyVoicePreferences(),
    }).source,
    'manual-fallback'
  );
});

test('24. Never silently overrides an explicit user preference', () => {
  const catalog = buildVoiceCatalogFromRaw([
    { name: 'Fr Canada', lang: 'fr-CA', voiceURI: 'fr-ca', localService: false },
    { name: 'Fr France', lang: 'fr-FR', voiceURI: 'fr-fr', localService: true },
  ]);
  const res = resolveVoiceForPlayback({
    catalog,
    targetLanguage: 'fr-FR',
    explicitVoiceId: 'fr-ca',
  });
  assert.equal(res.voice?.id, 'fr-ca');
  assert.equal(res.source, 'explicit-selected');
});

test('25. Does not guess document language silently when language is unknown', () => {
  const catalog = buildVoiceCatalogFromRaw([
    { name: 'Fr France', lang: 'fr-FR', voiceURI: 'fr-fr', localService: true },
    { name: 'System Default', lang: 'en-US', voiceURI: 'en-default', localService: true, default: true },
  ]);
  const res = resolveVoiceForPlayback({
    catalog,
    targetLanguage: '',
    preferences: createEmptyVoicePreferences(),
  });
  assert.equal(res.source, 'system-default');
  assert.equal(res.voice?.id, 'en-default');
});

test('26. Adaptive suggestion triggers on >=5 samples with repeated >2000ms startups and better alternative', () => {
  const catalog = buildVoiceCatalogFromRaw([
    { name: 'Sylvie Online', lang: 'fr-CA', voiceURI: 'sylvie', localService: false },
    { name: 'Hortense Local', lang: 'fr-FR', voiceURI: 'hortense', localService: true },
  ]);
  const collector = new PlaybackDiagnosticsCollector();
  makeMainEntrySeq(collector, 'sylvie', 'Sylvie Online', 'fr-CA', 'remote', [2600, 3100, 2900, 2500, 2800]);
  makeMainEntrySeq(collector, 'hortense', 'Hortense Local', 'fr-FR', 'local', [210, 220, 200, 215, 225], { baseTime: 40000 });

  const rec = evaluateAdaptiveVoiceSuggestion({
    currentVoiceId: 'sylvie',
    catalog,
    performanceByVoiceId: buildVoicePerformanceMap(collector.getEntries()),
    nowMs: 1_000_000,
  });
  assert.equal(rec.shouldSuggest, true);
  assert.equal(rec.suggestedAlternatives[0].voice.id, 'hortense');
});

test('27. Adaptive suggestion does NOT trigger if insufficient samples, paused, error active, or no better alternative', () => {
  const catalog = buildVoiceCatalogFromRaw([
    { name: 'Sylvie Online', lang: 'fr-CA', voiceURI: 'sylvie', localService: false },
    { name: 'Hortense Local', lang: 'fr-FR', voiceURI: 'hortense', localService: true },
  ]);
  const collector = new PlaybackDiagnosticsCollector();
  makeMainEntrySeq(collector, 'sylvie', 'Sylvie Online', 'fr-CA', 'remote', [2600, 3100, 2900, 2500, 2800]);
  const perf = buildVoicePerformanceMap(collector.getEntries());

  assert.equal(
    evaluateAdaptiveVoiceSuggestion({ currentVoiceId: 'sylvie', catalog, performanceByVoiceId: perf, isPaused: true, nowMs: 1_000_000 }).blockedBy,
    'paused'
  );
  assert.equal(
    evaluateAdaptiveVoiceSuggestion({ currentVoiceId: 'sylvie', catalog, performanceByVoiceId: perf, hasActiveError: true, nowMs: 1_000_000 }).blockedBy,
    'active-error'
  );
  // Single voice catalog -> no better alternative
  assert.equal(
    evaluateAdaptiveVoiceSuggestion({ currentVoiceId: 'sylvie', catalog: [catalog[0]], performanceByVoiceId: perf, nowMs: 1_000_000 }).blockedBy,
    'no-better-alternative'
  );
});

test('28. Adaptive suggestion honors cooldown and user dismissal', () => {
  const catalog = buildVoiceCatalogFromRaw([
    { name: 'Sylvie Online', lang: 'fr-CA', voiceURI: 'sylvie', localService: false },
    { name: 'Hortense Local', lang: 'fr-FR', voiceURI: 'hortense', localService: true },
  ]);
  const collector = new PlaybackDiagnosticsCollector();
  makeMainEntrySeq(collector, 'sylvie', 'Sylvie Online', 'fr-CA', 'remote', [2600, 3100, 2900, 2500, 2800]);
  const perf = buildVoicePerformanceMap(collector.getEntries());

  const now = 2_000_000;
  markAdaptiveSuggestionShown(now);
  assert.equal(
    evaluateAdaptiveVoiceSuggestion({ currentVoiceId: 'sylvie', catalog, performanceByVoiceId: perf, nowMs: now + 30_000 }).blockedBy,
    'cooldown'
  );

  dismissAdaptiveSuggestion('sylvie', 3_600_000, now);
  assert.equal(
    evaluateAdaptiveVoiceSuggestion({ currentVoiceId: 'sylvie', catalog, performanceByVoiceId: perf, nowMs: now + 600_000 }).blockedBy,
    'dismissed'
  );
});

test('29. Never silently switches active voice mid-playback even on slow voice', async () => {
  const doc = makeTestDoc('doc-no-switch');
  const slowVoice: VoiceOption = {
    id: 'sylvie',
    name: 'Sylvie',
    tone: 'Naturelle',
    language: 'fr-CA',
    rate: 1,
    pitch: 1,
    engine: 'browser',
  };
  const usedVoices: string[] = [];
  const engine = {
    type: 'browser' as const,
    play: (p: any, ev: any) => {
      usedVoices.push(p.voiceId);
      ev?.onStart?.({ sessionId: p.sessionId, fragmentId: p.fragmentId, chunkIndex: 0, totalChunks: 1 });
    },
    pause: () => {},
    resume: () => {},
    stop: () => {},
    dispose: () => {},
  };
  const ctrl = new ContinuousPlaybackEngine(engine);
  ctrl.start(doc, slowVoice, 1, 0, 1, 1);
  await new Promise((r) => setTimeout(r, 80));
  assert.deepEqual(usedVoices, ['sylvie']);
  ctrl.dispose();
});

test('30. Persists local favorites, preferred voice, and personal satisfaction ratings', () => {
  setVoicePreferencesUser('u1');
  assert.equal(toggleFavoriteVoice('denise'), true);
  setPreferredVoice('denise', 'fr-FR');
  setVoiceRating('denise', 5);

  const loaded = loadVoicePreferences();
  assert.deepEqual(loaded.favorites, ['denise']);
  assert.equal(loaded.preferredVoiceId, 'denise');
  assert.equal(loaded.preferredByLanguage['fr'], 'denise');
  assert.equal(loaded.ratings['denise'].label, 'Très agréable');
});

test('31. Isolates voice preferences between users and cleans up on account deletion', () => {
  setVoicePreferencesUser('alice');
  toggleFavoriteVoice('sylvie');
  markVoiceOfflineVerified('hortense', true);

  setVoicePreferencesUser('bob');
  assert.deepEqual(loadVoicePreferences().favorites, []);

  setVoicePreferencesUser('alice');
  assert.deepEqual(loadVoicePreferences().favorites, ['sylvie']);

  removeStoredVoicePreferences('alice');
  setVoicePreferencesUser('alice');
  assert.deepEqual(loadVoicePreferences().favorites, []);
});

test('32. VoiceComparator plays 2-3 voices sequentially with identical speed and volume', () => {
  const env = setupMockSpeechEnv([
    { name: 'Voice 1', lang: 'fr-FR', voiceURI: 'v1', localService: true },
    { name: 'Voice 2', lang: 'fr-CA', voiceURI: 'v2', localService: false },
    { name: 'Voice 3', lang: 'fr-BE', voiceURI: 'v3', localService: false },
  ]);
  try {
    const voices: NormalizedVoice[] = getSmartVoiceCatalog();
    const cmp = new VoiceComparatorController();
    assert.equal(hasRemoteVoiceInSelection(voices), true);

    const started = cmp.startComparison({ voices, speed: 1.35, volume: 0.7 });
    assert.equal(started, true);
    assert.equal(cmp.getSnapshot().activeVoiceId, 'v1');

    // Drain all chunks spoken for voice 1
    let cursor = 0;
    while (cursor < env.spoken.length && cmp.getSnapshot().activeVoiceId === 'v1') {
      env.spoken[cursor].onstart?.();
      env.spoken[cursor].onend?.();
      cursor += 1;
    }

    assert.equal(cmp.getSnapshot().activeVoiceId, 'v2');
    assert.equal(env.spoken[cursor].rate, 1.35);
    assert.equal(env.spoken[cursor].volume, 0.7);

    // Drain voice 2 -> voice 3
    while (cursor < env.spoken.length && cmp.getSnapshot().activeVoiceId === 'v2') {
      env.spoken[cursor].onstart?.();
      env.spoken[cursor].onend?.();
      cursor += 1;
    }
    assert.equal(cmp.getSnapshot().activeVoiceId, 'v3');

    // Drain voice 3 -> completed
    while (cursor < env.spoken.length && cmp.getSnapshot().status === 'playing') {
      env.spoken[cursor].onstart?.();
      env.spoken[cursor].onend?.();
      cursor += 1;
    }
    assert.equal(cmp.getSnapshot().status, 'completed');
    assert.deepEqual(cmp.getSnapshot().completedVoiceIds, ['v1', 'v2', 'v3']);
    cmp.reset();
  } finally {
    env.restore();
  }
});

test('33. VoiceComparator suspends main ContinuousPlaybackEngine without altering book progress', async () => {
  const env = setupMockSpeechEnv([
    { name: 'Voice 1', lang: 'fr-FR', voiceURI: 'v1', localService: true },
    { name: 'Voice 2', lang: 'fr-CA', voiceURI: 'v2', localService: false },
  ]);
  const doc = makeTestDoc('doc-cmp-suspend');
  const v1Opt = toVoiceOption(getSmartVoiceCatalog()[0]);
  const mockMainEngine = {
    type: 'browser' as const,
    play: (p: any, ev: any) => {
      ev?.onStart?.({ sessionId: p.sessionId, fragmentId: p.fragmentId, chunkIndex: 0, totalChunks: 1 });
    },
    pause: () => {},
    resume: () => {},
    stop: () => {},
    dispose: () => {},
  };

  // Note: VoiceComparator pauses singleton continuousPlayback when playing, so test via continuousPlayback directly
  const { continuousPlayback } = await import('../src/utils/continuousPlayback.ts');
  continuousPlayback.setEngine(mockMainEngine);
  try {
    continuousPlayback.start(doc, v1Opt, 1, 1, 1.0, 0.9);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(continuousPlayback.getState().status, 'playing');
    assert.equal(continuousPlayback.getState().page, 1);
    assert.equal(continuousPlayback.getState().paragraphIndex, 1);

    const cmp = new VoiceComparatorController();
    cmp.startComparison({ voices: getSmartVoiceCatalog(), speed: 1, volume: 0.9 });
    assert.equal(continuousPlayback.getState().status, 'paused');
    assert.equal(continuousPlayback.getState().page, 1);
    assert.equal(continuousPlayback.getState().paragraphIndex, 1);

    cmp.close({ restoreMainPlayback: true });
    assert.equal(continuousPlayback.getState().page, 1);
    assert.equal(continuousPlayback.getState().paragraphIndex, 1);
    assert.equal(continuousPlayback.getState().status, 'playing');
  } finally {
    continuousPlayback.stop();
    env.restore();
  }
});

test('34. VoiceComparator stops immediately without audio overlap and isolates comparison stats', () => {
  const env = setupMockSpeechEnv([
    { name: 'Voice 1', lang: 'fr-FR', voiceURI: 'v1', localService: true },
    { name: 'Voice 2', lang: 'fr-CA', voiceURI: 'v2', localService: false },
  ]);
  try {
    const voices = getSmartVoiceCatalog();
    const cmp = new VoiceComparatorController();
    cmp.startComparison({ voices, speed: 1, volume: 0.9 });
    const countBeforeStop = env.spoken.length;
    assert.equal(countBeforeStop, 1);

    cmp.stop();
    assert.equal(cmp.getSnapshot().status, 'stopped');
    env.spoken[0].onend?.();
    assert.equal(env.spoken.length, countBeforeStop);

    const perf = getAllVoicePerformance();
    assert.equal(perf['v1']?.startedCount ?? 0, 0);
    assert.equal(perf['v1']?.previewCount, 1);

    // Excerpt builder checks document vs standard fallback
    assert.equal(buildComparisonExcerpt('document', '   Extrait   test.  ').usedType, 'document');
    assert.equal(buildComparisonExcerpt('document', '').usedType, 'default');
  } finally {
    env.restore();
  }
});

test('35. Global console hooks and strict anti-leak guarantee (no PDF text, Ask the Book, or tokens)', () => {
  const api = (globalThis as any).__HOLPDF_AUDIO_DIAGNOSTICS__;
  assert.ok(api);
  assert.equal(typeof api.getVoicePerformance, 'function');
  assert.equal(typeof api.getVoiceRecommendations, 'function');
  assert.equal(typeof api.getVoiceComparison, 'function');
  assert.equal(typeof api.resetVoicePerformance, 'function');

  const secretBookText = 'SECRET_ASK_BOOK_TOKEN_SUPABASE_DO_NOT_LOG';
  const env = setupMockSpeechEnv([
    { name: 'Hortense', lang: 'fr-FR', voiceURI: 'hortense', localService: true },
  ]);
  try {
    const h = speakChunked({
      text: secretBookText,
      voiceId: 'hortense',
      playbackSource: 'main',
      sessionId: 777,
      fragmentId: 'sec-test',
      onEnd: () => {},
    });
    env.spoken[0].onstart?.();
    env.spoken[0].onend?.();
    h.cancel();

    const perf = api.getVoicePerformance();
    assert.equal(perf['hortense'].startedCount, 1);

    const dump = JSON.stringify({
      perf,
      rec: api.getVoiceRecommendations(),
      cmp: api.getVoiceComparison(),
      report: api.exportReport(),
    });
    assert.equal(dump.includes(secretBookText), false);

    api.resetVoicePerformance();
    assert.deepEqual(api.getVoicePerformance(), {});
  } finally {
    env.restore();
  }
});

test('36. Phase 3.1: Unavailable explicit voice (removedLocal, en-US) NEVER falls back silently to remote other-language voice and blocks speechSynthesis.speak()', async () => {
  const env = setupMockSpeechEnv([
    {
      name: 'Microsoft Sylvie Online',
      lang: 'fr-FR',
      voiceURI: 'sylvie-online',
      localService: false,
      default: true,
    },
  ]);
  try {
    const catalog = getSmartVoiceCatalog();
    const res = resolveVoiceForPlayback({
      catalog,
      targetLanguage: 'en-US',
      explicitVoiceId: 'removedLocal',
    });

    assert.equal(res.status, 'voice-unavailable');
    assert.equal(res.canSpeak, false);
    assert.equal(res.resolvedVoice, null);
    assert.equal(res.requiresUserChoice, true);
    assert.equal(res.errorCode, 'voice-unavailable');
    assert.equal(res.errorMessage, VOICE_UNAVAILABLE_MESSAGE);
    assert.equal(res.unavailableSavedId, 'removedLocal');
    assert.equal(res.suggestedAlternatives.length, 1);
    assert.equal(res.suggestedAlternatives[0].id, 'sylvie-online');

    let capturedError: any = null;
    speakChunked({
      text: 'Hello world from HolPDF.',
      voiceId: 'removedLocal',
      targetLanguage: 'en-US',
      onEnd: () => assert.fail('Must not complete silently'),
      onError: (err) => {
        capturedError = err;
      },
    });

    await new Promise((r) => setTimeout(r, 20));
    assert.equal(env.spoken.length, 0);
    assert.ok(capturedError);
    assert.equal(capturedError.code, 'voice-unavailable');
    assert.equal(capturedError.message, VOICE_UNAVAILABLE_MESSAGE);
    assert.equal(capturedError.unavailableVoiceId, 'removedLocal');
    assert.equal(capturedError.suggestedAlternatives?.[0]?.id, 'sylvie-online');
  } finally {
    env.restore();
  }
});

test('37. Phase 3.1: Unavailable saved preferred voice is never silently erased or replaced', async () => {
  setVoicePreferencesUser('u-pref-preserve');
  setPreferredVoice('removed-pref', 'en-US');

  const env = setupMockSpeechEnv([
    { name: 'Sylvie Online', lang: 'fr-FR', voiceURI: 'sylvie', localService: false },
  ]);
  try {
    const res = resolveSpeechVoice(null, { targetLanguage: 'en-US' });
    assert.equal(res.ok, false);
    assert.equal(res.status, 'voice-unavailable');
    assert.equal(res.speechVoice, null);
    assert.equal(res.errorMessage, VOICE_UNAVAILABLE_MESSAGE);
    assert.equal(res.unavailableVoiceId, 'removed-pref');

    const storedAfter = loadVoicePreferences();
    assert.equal(storedAfter.preferredVoiceId, 'removed-pref');
    assert.equal(storedAfter.preferredByLanguage['en'], 'removed-pref');

    let errCode = '';
    speakChunked({
      text: 'Texte test préférence absente.',
      targetLanguage: 'en-US',
      onEnd: () => assert.fail('Must not speak when saved preference is unavailable'),
      onError: (e) => {
        errCode = e.code;
      },
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(env.spoken.length, 0);
    assert.equal(errCode, 'voice-unavailable');
  } finally {
    removeStoredVoicePreferences('u-pref-preserve');
    env.restore();
  }
});

test('38. Phase 3.1: findSpeechVoice and createUtterance never silently substitute frenchVoices[0] when explicit ID is missing', () => {
  const env = setupMockSpeechEnv([
    { name: 'Sylvie Online', lang: 'fr-FR', voiceURI: 'sylvie', localService: false, default: true },
  ]);
  try {
    const missingOption: VoiceOption = {
      id: 'removedLocal',
      name: 'Removed Local',
      tone: 'Standard',
      engine: 'browser',
      isPremiumOnly: false,
      isGeminiHd: false,
      language: 'en-US',
      rate: 1,
      pitch: 1,
    };

    assert.equal(findSpeechVoice(missingOption), null);
    const utt = createUtterance('Sample utterance', missingOption, 1, 1);
    assert.equal(utt.voice, null);
    assert.equal(utt.lang, 'en-US');
  } finally {
    env.restore();
  }
});

test('39. Phase 3.1: Automatic selection honors requireLocal and allowRemote origin policies', async () => {
  const env = setupMockSpeechEnv([
    { name: 'Sylvie Online', lang: 'fr-CA', voiceURI: 'sylvie', localService: false, default: true },
    { name: 'Hortense', lang: 'fr-FR', voiceURI: 'hortense', localService: true },
  ]);
  try {
    const localOnly = resolveSpeechVoice(null, {
      targetLanguage: 'fr-FR',
      selectionMode: 'automatic',
      requireLocal: true,
    });
    assert.equal(localOnly.ok, true);
    assert.equal(localOnly.resolvedOption?.id, 'hortense');

    // Only remote exists for en-US -> requireLocal must block speak
    env.setVoices([
      { name: 'Aria Online', lang: 'en-US', voiceURI: 'aria', localService: false, default: true },
    ]);
    let err: any = null;
    speakChunked({
      text: 'English text local required.',
      targetLanguage: 'en-US',
      requireLocalVoice: true,
      selectionMode: 'automatic',
      onEnd: () => assert.fail('Must not use remote voice when requireLocalVoice is true'),
      onError: (e) => {
        err = e;
      },
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(env.spoken.length, 0);
    assert.equal(err?.code, 'voice-unavailable');
  } finally {
    env.restore();
  }
});

test('40. Phase 3.1: strictLanguageMatch rejects incompatible language fallback and reports language-unavailable', async () => {
  const env = setupMockSpeechEnv([
    { name: 'Hortense', lang: 'fr-FR', voiceURI: 'hortense', localService: true, default: true },
  ]);
  try {
    const res = resolveSpeechVoice(null, {
      targetLanguage: 'ja-JP',
      selectionMode: 'automatic',
      strictLanguageMatch: true,
    });
    assert.equal(res.ok, false);
    assert.equal(res.status, 'language-unavailable');
    assert.equal(res.errorCode, 'language-unavailable');
    assert.equal(res.errorMessage, LANGUAGE_UNAVAILABLE_MESSAGE);

    let err: any = null;
    speakChunked({
      text: 'Japanese text without Japanese voice.',
      targetLanguage: 'ja-JP',
      strictLanguageMatch: true,
      onEnd: () => assert.fail('Must not fall back to fr-FR for ja-JP'),
      onError: (e) => {
        err = e;
      },
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(env.spoken.length, 0);
    assert.equal(err?.code, 'language-unavailable');
  } finally {
    env.restore();
  }
});

test('41. Phase 3.1: Remote and unknown-origin voices require consent when remoteConsentGranted === false', async () => {
  const env = setupMockSpeechEnv([
    { name: 'Unknown Origin Voice', lang: 'fr-FR', voiceURI: 'unknown-v' },
    { name: 'Remote Voice', lang: 'fr-FR', voiceURI: 'remote-v', localService: false },
  ]);
  try {
    const unknownRes = resolveVoiceForPlayback({
      explicitVoiceId: 'unknown-v',
      remoteConsentGranted: false,
    });
    assert.equal(unknownRes.status, 'remote-consent-required');
    assert.equal(unknownRes.canSpeak, false);
    assert.equal(unknownRes.errorMessage, REMOTE_CONSENT_REQUIRED_MESSAGE);

    let remoteErr: any = null;
    speakChunked({
      text: 'Texte personnel confidentiel.',
      voiceId: 'remote-v',
      remoteConsentGranted: false,
      onEnd: () => assert.fail('Must not speak without consent'),
      onError: (e) => {
        remoteErr = e;
      },
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(env.spoken.length, 0);
    assert.equal(remoteErr?.message, REMOTE_CONSENT_REQUIRED_MESSAGE);
  } finally {
    env.restore();
  }
});

test('42. Phase 3.1: Unknown-origin voice triggers comparator privacy consent just like remote voices', () => {
  const catalog = buildVoiceCatalogFromRaw([
    { name: 'Local Voice', lang: 'fr-FR', voiceURI: 'v-loc', localService: true },
    { name: 'Ambiguous Voice', lang: 'fr-FR', voiceURI: 'v-unk' },
  ]);
  assert.equal(catalog[1].classification.locality, 'unknown');
  assert.equal(voiceRequiresPrivacyConsent(catalog[1]), true);
  assert.equal(hasRemoteOrUnknownVoiceInSelection(catalog), true);

  const env = setupMockSpeechEnv([
    { name: 'Local Voice', lang: 'fr-FR', voiceURI: 'v-loc', localService: true },
    { name: 'Ambiguous Voice', lang: 'fr-FR', voiceURI: 'v-unk' },
  ]);
  try {
    const cmp = new VoiceComparatorController();
    const startedWithoutConsent = cmp.startComparison({
      voices: getSmartVoiceCatalog(),
      excerptType: 'document',
      documentExcerpt: 'Extrait confidentiel de mon contrat PDF.',
      privacyConsentGranted: false,
    });
    assert.equal(startedWithoutConsent, false);
    assert.equal(cmp.getSnapshot().status, 'error');
    assert.equal(cmp.getSnapshot().requiresPrivacyConsent, true);
    assert.equal(env.spoken.length, 0);

    const startedWithConsent = cmp.startComparison({
      voices: getSmartVoiceCatalog(),
      excerptType: 'document',
      documentExcerpt: 'Extrait confidentiel de mon contrat PDF.',
      privacyConsentGranted: true,
    });
    assert.equal(startedWithConsent, true);
    assert.equal(env.spoken.length, 1);
    cmp.reset();
  } finally {
    env.restore();
  }
});

test('43. Phase 3.1: VoiceComparator re-validates voice availability before starting and before each subsequent voice', () => {
  const env = setupMockSpeechEnv([
    { name: 'Voice 1', lang: 'fr-FR', voiceURI: 'v1', localService: true },
    { name: 'Voice 2', lang: 'fr-CA', voiceURI: 'v2', localService: true },
  ]);
  try {
    const selected = getSmartVoiceCatalog();
    const cmp = new VoiceComparatorController();

    assert.equal(cmp.startComparison({ voices: selected, speed: 1, volume: 0.9 }), true);
    assert.equal(env.spoken.length, 1);

    // Voice 2 disappears before voice 1 finishes
    env.setVoices([{ name: 'Voice 1', lang: 'fr-FR', voiceURI: 'v1', localService: true }]);
    let cursor = 0;
    while (cursor < env.spoken.length && cmp.getSnapshot().status === 'playing') {
      env.spoken[cursor].onstart?.();
      env.spoken[cursor].onend?.();
      cursor += 1;
    }

    const snap = cmp.getSnapshot();
    assert.equal(snap.status, 'error');
    assert.ok(snap.error && snap.error.includes('Voice 2'));
    assert.equal(env.spoken.length, cursor);
    cmp.reset();
  } finally {
    env.restore();
  }
});

test('44. Phase 3.1: VoiceComparator suspends immediately via voiceschanged if active voice disappears or changes origin mid-comparison', () => {
  const env = setupMockSpeechEnv([
    { name: 'Voice 1', lang: 'fr-FR', voiceURI: 'v1', localService: true },
    { name: 'Voice 2', lang: 'fr-FR', voiceURI: 'v2', localService: true },
  ]);
  try {
    const selected = getSmartVoiceCatalog();
    const cmp = new VoiceComparatorController();

    // Started as all-local document comparison without remote consent
    assert.equal(
      cmp.startComparison({
        voices: selected,
        excerptType: 'document',
        documentExcerpt: 'Document privé.',
        privacyConsentGranted: false,
      }),
      true
    );
    assert.equal(cmp.getSnapshot().status, 'playing');

    // Origin of active Voice 1 unexpectedly switches to remote -> voiceschanged triggers immediate suspension
    env.setVoices([
      { name: 'Voice 1', lang: 'fr-FR', voiceURI: 'v1', localService: false },
      { name: 'Voice 2', lang: 'fr-FR', voiceURI: 'v2', localService: true },
    ]);
    env.emitVoicesChanged();

    assert.equal(cmp.getSnapshot().status, 'error');
    assert.equal(cmp.getSnapshot().requiresPrivacyConsent, true);
    cmp.reset();
  } finally {
    env.restore();
  }
});

test('45. Phase 3.1: Comparison selection signature changes when voice list or live origin changes, invalidating consent', () => {
  const localPair = buildVoiceCatalogFromRaw([
    { name: 'V1', lang: 'fr-FR', voiceURI: 'v1', localService: true },
    { name: 'V2', lang: 'fr-FR', voiceURI: 'v2', localService: true },
  ]);
  const mutatedPair = buildVoiceCatalogFromRaw([
    { name: 'V1', lang: 'fr-FR', voiceURI: 'v1', localService: true },
    { name: 'V2', lang: 'fr-FR', voiceURI: 'v2', localService: false },
  ]);
  const sig1 = computeComparisonSelectionSignature(localPair);
  const sig2 = computeComparisonSelectionSignature(mutatedPair);
  assert.notEqual(sig1, sig2);
});

test('46. Phase 3.1: Unavailable/blocked voice never records metrics and stats only attribute to the bound utt.voice', async () => {
  const env = setupMockSpeechEnv([
    { name: 'Hortense', lang: 'fr-FR', voiceURI: 'hortense', localService: true },
  ]);
  try {
    playbackDiagnostics.clear();

    speakChunked({
      text: 'Texte test bloqué.',
      voiceId: 'removedVoiceId',
      playbackSource: 'main',
      sessionId: 501,
      fragmentId: 'f-blocked',
      onEnd: () => {},
      onError: () => {},
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(playbackDiagnostics.getEntries().length, 0);
    assert.deepEqual(getAllVoicePerformance(), {});

    // Now speak with real available voice
    speakChunked({
      text: 'Texte valide.',
      voiceId: 'hortense',
      playbackSource: 'main',
      sessionId: 502,
      fragmentId: 'f-ok',
      onEnd: () => {},
    });
    assert.equal(env.spoken.length, 1);
    assert.equal(env.spoken[0].voice.voiceURI, 'hortense');
    env.spoken[0].onstart?.();
    env.spoken[0].onend?.();

    const perf = getAllVoicePerformance();
    assert.equal(perf['hortense']?.startedCount, 1);
    assert.equal(perf['removedVoiceId'], undefined);
  } finally {
    env.restore();
  }
});

test('47. Phase 3.1: Mid-playback voice disappearance between chunk 0 and chunk 1 halts cleanly at chunk 1 without silent fallback', () => {
  const env = setupMockSpeechEnv([
    { name: 'Hortense', lang: 'fr-FR', voiceURI: 'hortense', localService: true },
    { name: 'Sylvie Online', lang: 'fr-FR', voiceURI: 'sylvie', localService: false },
  ]);
  try {
    const errors: any[] = [];
    speakChunked({
      text: 'Premier fragment. Deuxième fragment.',
      chunks: ['Premier fragment.', 'Deuxième fragment.'],
      voiceId: 'hortense',
      onEnd: () => assert.fail('Must not complete after voice disappears'),
      onError: (e) => errors.push(e),
    });

    assert.equal(env.spoken.length, 1);
    assert.equal(env.spoken[0].voice.voiceURI, 'hortense');
    env.spoken[0].onstart?.();

    // Remove hortense mid-playback, keeping only sylvie
    env.setVoices([
      { name: 'Sylvie Online', lang: 'fr-FR', voiceURI: 'sylvie', localService: false },
    ]);
    env.spoken[0].onend?.();

    // Must NOT call speechSynthesis.speak for chunk 1 with sylvie
    assert.equal(env.spoken.length, 1);
    assert.equal(errors.length, 1);
    assert.equal(errors[0].code, 'voice-unavailable');
    assert.equal(errors[0].chunkIndex, 1);
    assert.equal(errors[0].suggestedAlternatives?.[0]?.id, 'sylvie');
  } finally {
    env.restore();
  }
});

test('48. Phase 3.1 E2E: ContinuousPlaybackEngine -> BrowserEngine -> speakChunked blocks missing voice, preserves position, and recovers on alternative selection', async () => {
  const env = setupMockSpeechEnv([
    { name: 'Sylvie Online', lang: 'fr-FR', voiceURI: 'sylvie-online', localService: false },
  ]);
  const doc = makeTestDoc('doc-e2e-recover');
  const removedVoice: VoiceOption = {
    id: 'removedLocal',
    name: 'Local Removed',
    tone: 'Standard',
    engine: 'browser',
    isPremiumOnly: false,
    isGeminiHd: false,
    language: 'en-US',
    rate: 1,
    pitch: 1,
  };

  const controller = new ContinuousPlaybackEngine(new BrowserEngine());
  try {
    controller.start(doc, removedVoice, 1, 1, 1.0, 0.9);
    await new Promise((r) => setTimeout(r, 100));

    const errState = controller.getState();
    assert.equal(errState.status, 'error');
    assert.equal(errState.page, 1);
    assert.equal(errState.paragraphIndex, 1);
    assert.equal(errState.error?.code, 'voice-unavailable');
    assert.equal(errState.error?.message, VOICE_UNAVAILABLE_MESSAGE);
    assert.equal(errState.error?.suggestedAlternatives?.[0]?.id, 'sylvie-online');
    assert.equal(env.spoken.length, 0);

    // User selects suggested alternative -> resumes directly at preserved page 1, paragraph 1
    const altVoice = errState.error!.suggestedAlternatives![0];
    controller.setVoice(altVoice);
    await new Promise((r) => setTimeout(r, 100));

    assert.equal(env.spoken.length, 1);
    assert.equal(env.spoken[0].voice.voiceURI, 'sylvie-online');
    env.spoken[0].onstart?.();
    assert.equal(controller.getState().status, 'playing');
    assert.equal(controller.getState().page, 1);
    assert.equal(controller.getState().paragraphIndex, 1);
  } finally {
    controller.dispose();
    env.restore();
  }
});

test('49. Phase 3.1 E2E: ContinuousPlaybackEngine preserves profile saved voice when temporarily unavailable and recovers on voiceschanged + retry', async () => {
  const env = setupMockSpeechEnv([
    { name: 'Sylvie Online', lang: 'fr-FR', voiceURI: 'sylvie', localService: false },
  ]);
  const storageMap = new Map<string, string>();
  (globalThis as any).window.localStorage = {
    getItem: (k: string) => storageMap.get(k) ?? null,
    setItem: (k: string, v: string) => storageMap.set(k, v),
    removeItem: (k: string) => storageMap.delete(k),
  };

  setProfileStorageUser('u-e2e-profile');
  saveStoredProfile({
    name: 'Test',
    email: 'test@example.com',
    isPremium: false,
    storageUsedMb: 0,
    storageTotalMb: 100,
    studioHdMinutesUsed: 0,
    studioHdMinutesTotal: 30,
    darkMode: true,
    currentVoiceId: 'hortense-local',
    language: 'fr-FR',
    stats: {
      totalReadingMinutes: 0,
      totalBooks: 0,
      highlightsCount: 0,
      weeklyStreak: 0,
    },
  });

  const doc = makeTestDoc('doc-e2e-restore');
  const placeholderDefault: VoiceOption = {
    id: 'default',
    name: 'Voix du navigateur',
    tone: 'Standard',
    engine: 'browser',
    isPremiumOnly: false,
    isGeminiHd: false,
    language: 'fr-FR',
    rate: 1,
    pitch: 1,
  };

  const controller = new ContinuousPlaybackEngine(new BrowserEngine());
  try {
    controller.start(doc, placeholderDefault, 1, 0, 1.0, 0.9);
    await new Promise((r) => setTimeout(r, 100));

    assert.equal(controller.getState().status, 'error');
    assert.equal(controller.getState().error?.code, 'voice-unavailable');
    assert.equal(controller.getState().error?.unavailableVoiceId, 'hortense-local');
    assert.equal(env.spoken.length, 0);

    // Browser loads hortense-local asynchronously and user clicks Réessayer
    env.setVoices([
      { name: 'Sylvie Online', lang: 'fr-FR', voiceURI: 'sylvie', localService: false },
      { name: 'Hortense Local', lang: 'fr-FR', voiceURI: 'hortense-local', localService: true },
    ]);
    env.emitVoicesChanged();
    controller.retry();
    await new Promise((r) => setTimeout(r, 100));

    assert.equal(env.spoken.length, 1);
    assert.equal(env.spoken[0].voice.voiceURI, 'hortense-local');
    env.spoken[0].onstart?.();
    assert.equal(controller.getState().status, 'playing');
  } finally {
    controller.dispose();
    removeStoredProfile('u-e2e-profile');
    setProfileStorageUser(null);
    env.restore();
  }
});

test('50. Phase 3.1: normalizeBcp47Tag normalizes display language labels cleanly', () => {
  assert.deepEqual(normalizeBcp47Tag('Français'), { lang: 'fr', baseLang: 'fr', region: null });
  assert.deepEqual(normalizeBcp47Tag('English'), { lang: 'en', baseLang: 'en', region: null });
  assert.deepEqual(normalizeBcp47Tag('fr_CA'), { lang: 'fr-CA', baseLang: 'fr', region: 'CA' });
});

test('51. Phase 3.1: Zero personal PDF text leaks in voice-unavailable errors and comparator snapshots', async () => {
  const secretExcerpt = 'CONTENU_CONFIDENTIEL_PDF_HOLPDF_NE_PAS_FUITER';
  const env = setupMockSpeechEnv([
    { name: 'Sylvie Online', lang: 'fr-FR', voiceURI: 'sylvie', localService: false },
    { name: 'Hortense', lang: 'fr-FR', voiceURI: 'hortense', localService: true },
  ]);
  try {
    playbackDiagnostics.clear();
    const cmp = new VoiceComparatorController();
    cmp.startComparison({
      voices: getSmartVoiceCatalog(),
      excerptType: 'document',
      documentExcerpt: secretExcerpt,
      privacyConsentGranted: false,
    });
    const dump = JSON.stringify({
      cmp: cmp.getSnapshot(),
      perf: getAllVoicePerformance(),
      diag: playbackDiagnostics.exportReport(),
    });
    assert.equal(dump.includes(secretExcerpt), false);
    cmp.reset();
  } finally {
    env.restore();
  }
});

