import test from 'node:test';
import assert from 'node:assert/strict';

import type { DocumentItem, VoiceOption } from '../src/types.ts';
import {
  buildSpeechUtterances,
  clearReadingPlanCache,
  computeSegmentExtraPauseMs,
  getNaturalReadingConfig,
  getReadingPlanCacheStats,
  isFrenchLanguage,
  normalizeForReading,
  planParagraphForReading,
  resetNaturalReadingConfig,
} from '../src/utils/reading/index.ts';
import {
  classifyStartupLatency,
  PlaybackDiagnosticsCollector,
  playbackDiagnostics,
} from '../src/utils/tts/playbackDiagnostics.ts';
import { ContinuousPlaybackEngine } from '../src/utils/continuousPlayback.ts';
import { BrowserEngine } from '../src/utils/tts/BrowserEngine.ts';
import { speakChunked } from '../src/utils/speechText.ts';
import { getFrenchVoices, getVoiceOptions } from '../src/utils/browserVoices.ts';
import type {
  TTSEngine,
  TTSEngineEvents,
  TTSErrorCode,
  TTSPlayParams,
} from '../src/utils/tts/engine.ts';

function wait(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeDoc(id: string, pages: string[][]): DocumentItem {
  const mappedPages = pages.map((paras, pageIdx) => ({
    page: pageIdx + 1,
    chapter: `Chapitre ${pageIdx + 1}`,
    chapterTitle: 'Titre test',
    chapterSubtitle: 'Sous-titre',
    paragraphs: paras.map((text, idx) => ({
      id: `${id}-p${pageIdx + 1}-i${idx}`,
      text,
    })),
  }));

  return {
    id,
    title: 'Document Test Continuité',
    lastRead: '2026-04-08',
    color: 'red',
    coverGradient: 'from-red-600 to-rose-700',
    pagesCount: mappedPages.length,
    progressPage: 1,
    fileSize: '1 Mo',
    isFavorite: false,
    category: 'pdf',
    content: mappedPages[0],
    pages: mappedPages,
  };
}

class ContinuityMockTTSEngine implements TTSEngine {
  public readonly type = 'browser' as const;
  public calls: Array<{ action: 'play' | 'pause' | 'resume' | 'stop' | 'dispose'; params?: TTSPlayParams }> = [];
  public lastParams: TTSPlayParams | null = null;
  public lastEvents: TTSEngineEvents | undefined = undefined;
  public autoStart = true;

  play(params: TTSPlayParams, events?: TTSEngineEvents): void {
    this.lastParams = params;
    this.lastEvents = events;
    this.calls.push({ action: 'play', params });
    if (this.autoStart) {
      events?.onStart?.({
        sessionId: params.sessionId,
        fragmentId: params.fragmentId,
        chunkIndex: params.startChunkIndex ?? 0,
        totalChunks: params.chunks?.length ?? 1,
      });
    }
  }

  pause(): void {
    this.calls.push({ action: 'pause' });
  }

  resume(): void {
    this.calls.push({ action: 'resume' });
  }

  stop(): void {
    this.calls.push({ action: 'stop' });
  }

  dispose(): void {
    this.calls.push({ action: 'dispose' });
  }

  emitStart(chunkIndex = 0, params = this.lastParams, events = this.lastEvents) {
    if (!params || !events) return;
    events.onStart?.({
      sessionId: params.sessionId,
      fragmentId: params.fragmentId,
      chunkIndex,
      totalChunks: params.chunks?.length ?? 1,
    });
  }

  emitEnd(params = this.lastParams, events = this.lastEvents) {
    if (!params || !events) return;
    events.onEnd?.({
      sessionId: params.sessionId,
      fragmentId: params.fragmentId,
    });
  }

  emitError(code: TTSErrorCode, chunkIndex = 0, params = this.lastParams, events = this.lastEvents) {
    if (!params || !events) return;
    events.onError?.(
      { code, message: `err:${code}`, recoverable: code !== 'unavailable' },
      { sessionId: params.sessionId, fragmentId: params.fragmentId, chunkIndex }
    );
  }
}

const sylvieMockVoice: VoiceOption = {
  id: 'Microsoft Sylvie Online (Natural) - French (Canada)',
  name: 'Sylvie Online (Natural)',
  tone: 'Naturelle',
  engine: 'browser',
  language: 'Français',
  rate: 1,
  pitch: 1,
};

const REAL_RECORDING_P1 =
  'Il ouvrit lentement le vieux cahier posé sur la table. Les pages jaunies sentaient encore la pluie et l’encre ancienne. Personne n’avait lu ces lignes depuis des années.';
const REAL_RECORDING_P2 =
  'Dehors, le vent soufflait doucement contre les vitres. Il s’assit près de la fenêtre et commença à lire.';

test.beforeEach(() => {
  resetNaturalReadingConfig();
  clearReadingPlanCache();
  playbackDiagnostics.clear();
});

test('1. Groups short compatible sentences inside the same paragraph under balanced profile', () => {
  const doc = makeDoc('doc-group-1', [[REAL_RECORDING_P1]]);
  const plan = planParagraphForReading(doc, 1, 0, { speed: 1.0 });

  assert.equal(plan.segments.length, 3);
  assert.equal(plan.utterances.length, 1);
  assert.equal(plan.utterances[0].sourceSegmentIndices.length, 3);
  assert.deepEqual(plan.utterances[0].sourceSegmentIndices, [0, 1, 2]);
  assert.equal(plan.utterances[0].characters, plan.utterances[0].spokenText.length);
  assert.ok(plan.utterances[0].characters <= 350);
});

test('2. Never groups utterances across different paragraphs', () => {
  const doc = makeDoc('doc-group-2', [[REAL_RECORDING_P1, REAL_RECORDING_P2]]);
  const plan1 = planParagraphForReading(doc, 1, 0, { speed: 1.0 });
  const plan2 = planParagraphForReading(doc, 1, 1, { speed: 1.0 });

  assert.equal(plan1.utterances.length, 1);
  assert.equal(plan2.utterances.length, 1);
  assert.equal(plan1.utterances[0].paragraphIndex, 0);
  assert.equal(plan2.utterances[0].paragraphIndex, 1);
  assert.ok(!plan1.utterances[0].spokenText.includes('Dehors'));
  assert.ok(!plan2.utterances[0].spokenText.includes('cahier'));
});

test('3. Preserves expressive punctuation (?, !, ..., :, ;) when grouping sentences', () => {
  const text =
    'Vraiment ? dit-il surpris ! Voici la suite : deux idées simples ; puis la conclusion... Enfin.';
  const doc = makeDoc('doc-punct', [[text]]);
  const plan = planParagraphForReading(doc, 1, 0, { speed: 1.0 });

  const combined = plan.utterances.map((u) => u.spokenText).join(' ');
  assert.ok(combined.includes('?'));
  assert.ok(combined.includes('!'));
  assert.ok(combined.includes(':'));
  assert.ok(combined.includes(';'));
  assert.ok(combined.includes('...'));
});

test('4. Does not merge headings or subtitles into multi-sentence batches', () => {
  const doc = makeDoc('doc-title', [['Chapitre 1. L’aube']]);
  const plan = planParagraphForReading(doc, 1, 0, { speed: 1.0 });
  assert.equal(plan.structureType, 'title');

  const syntheticSegments = [
    {
      id: 't0',
      originalText: 'Chapitre 1.',
      spokenText: 'Chapitre 1.',
      page: 1,
      paragraphIndex: 0,
      sourceStart: 0,
      sourceEnd: 11,
      segmentType: 'title' as const,
      endingPunctuation: 'period' as const,
      recommendedExtraPauseMs: 0,
      sourceSpans: [{ page: 1, paragraphIndex: 0, start: 0, end: 11 }],
    },
    {
      id: 't1',
      originalText: 'Le départ.',
      spokenText: 'Le départ.',
      page: 1,
      paragraphIndex: 0,
      sourceStart: 12,
      sourceEnd: 22,
      segmentType: 'title' as const,
      endingPunctuation: 'period' as const,
      recommendedExtraPauseMs: 0,
      sourceSpans: [{ page: 1, paragraphIndex: 0, start: 12, end: 22 }],
    },
  ];
  const units = buildSpeechUtterances(syntheticSegments, {
    config: getNaturalReadingConfig(),
    structureType: 'title',
  });
  assert.equal(units.length, 2);
});

test('5. Respects conservative (<= 220), balanced (<= 350), and extended (<= 500) utterance profiles', () => {
  const longPara =
    'Première phrase assez claire pour mesurer le découpage. ' +
    'Deuxième phrase qui prolonge le propos avec calme et précision. ' +
    'Troisième phrase destinée à dépasser deux cent vingt caractères facilement. ' +
    'Quatrième phrase qui continue encore un peu le récit du matin. ' +
    'Cinquième phrase pour atteindre une taille proche de quatre cents caractères environ.';
  const doc = makeDoc('doc-profiles', [[longPara]]);

  const cons = planParagraphForReading(doc, 1, 0, {
    config: { utteranceProfile: 'conservative' },
  });
  const bal = planParagraphForReading(doc, 1, 0, {
    config: { utteranceProfile: 'balanced' },
  });
  const ext = planParagraphForReading(doc, 1, 0, {
    config: { utteranceProfile: 'extended' },
  });

  assert.ok(cons.utterances.every((u) => u.characters <= 220));
  assert.ok(bal.utterances.every((u) => u.characters <= 350));
  assert.ok(ext.utterances.every((u) => u.characters <= 500));
  assert.ok(cons.utterances.length >= bal.utterances.length);
  assert.ok(bal.utterances.length >= ext.utterances.length);
});

test('6. Preserves 1:1 inverse mapping from SpeechUtteranceUnit back to source SpeechSegments', () => {
  const doc = makeDoc('doc-mapping', [[REAL_RECORDING_P1]]);
  const plan = planParagraphForReading(doc, 1, 0, { speed: 1.0 });

  const reconstructedIndices = plan.utterances.flatMap((u) => u.sourceSegmentIndices);
  assert.deepEqual(
    reconstructedIndices,
    plan.segments.map((_, idx) => idx)
  );
  assert.equal(plan.utterances[0].sourceSegments.length, plan.segments.length);
  assert.equal(plan.utterances[0].sourceStart, plan.segments[0].sourceStart);
  assert.equal(plan.utterances[0].sourceEnd, plan.segments[plan.segments.length - 1].sourceEnd);
});

test('7. Eliminates double-stacked intra-paragraph pauses on regular periods, commas, colons, semicolons', () => {
  const cfg = getNaturalReadingConfig();
  assert.equal(
    computeSegmentExtraPauseMs({
      endingPunctuation: 'period',
      isParagraphEnd: false,
      structureType: 'paragraph',
      speed: 1.0,
      config: cfg,
    }),
    0
  );
  assert.equal(
    computeSegmentExtraPauseMs({
      endingPunctuation: 'comma',
      isParagraphEnd: false,
      structureType: 'paragraph',
      speed: 1.0,
      config: cfg,
    }),
    0
  );
  assert.equal(
    computeSegmentExtraPauseMs({
      endingPunctuation: 'semicolon',
      isParagraphEnd: false,
      structureType: 'paragraph',
      speed: 1.0,
      config: cfg,
    }),
    0
  );
  assert.equal(
    computeSegmentExtraPauseMs({
      endingPunctuation: 'colon',
      isParagraphEnd: false,
      structureType: 'paragraph',
      speed: 1.0,
      config: cfg,
    }),
    0
  );
  // Expressive question mark retains modest non-zero extra pause scaled cleanly
  const qPause = computeSegmentExtraPauseMs({
    endingPunctuation: 'question',
    isParagraphEnd: false,
    structureType: 'paragraph',
    speed: 1.0,
    config: cfg,
  });
  assert.ok(qPause > 0 && qPause <= 180);
});

test('8. Real-recording passage: reduces speak() calls from 5 to 2 and eliminates intra-paragraph planned pauses', () => {
  const doc = makeDoc('doc-sylvie-real', [[REAL_RECORDING_P1, REAL_RECORDING_P2]]);
  const p1 = planParagraphForReading(doc, 1, 0, { language: 'Français', speed: 1.0 });
  const p2 = planParagraphForReading(doc, 1, 1, { language: 'Français', speed: 1.0 });

  const totalLinguisticSegments = p1.segments.length + p2.segments.length;
  const totalUtterancesAfter = p1.utterances.length + p2.utterances.length;
  const totalIntraPlannedPauseMs =
    p1.utterances.slice(0, -1).reduce((s, u) => s + u.recommendedExtraPauseMs, 0) +
    p2.utterances.slice(0, -1).reduce((s, u) => s + u.recommendedExtraPauseMs, 0);

  assert.equal(totalLinguisticSegments, 5);
  assert.equal(totalUtterancesAfter, 2);
  assert.equal(totalIntraPlannedPauseMs, 0);
  // Note: paragraph transition delay reduced vs old 420 ms baseline (360 ms - 120 ms native credit = 240 ms)
  assert.ok(p1.transitionToNextMs < 420);
  assert.ok(p1.transitionToNextMs > 0);
});

test('9. Configurable pause flags (enableIntraParagraphExtraPauses / extraPauseScale) support A/B zero-extra-pause mode', () => {
  const doc = makeDoc('doc-ab-pause', [
    [
      'Est-ce que cette première phrase est suffisamment longue ? Oui, cette deuxième phrase exclamative est bien longue ! Et la troisième termine.',
    ],
  ]);
  const defaultPlan = planParagraphForReading(doc, 1, 0, {
    speed: 1.0,
    config: { utteranceGroupingEnabled: false },
  });
  const zeroIntraPlan = planParagraphForReading(doc, 1, 0, {
    speed: 1.0,
    config: {
      utteranceGroupingEnabled: false,
      enableIntraParagraphExtraPauses: false,
    },
  });
  const zeroAllPlan = planParagraphForReading(doc, 1, 0, {
    speed: 1.0,
    config: {
      utteranceGroupingEnabled: false,
      extraPauseScale: 0,
    },
  });
  const halfScalePlan = planParagraphForReading(doc, 1, 0, {
    speed: 1.0,
    config: {
      utteranceGroupingEnabled: false,
      extraPauseScale: 0.5,
    },
  });

  assert.ok(defaultPlan.segments[0].recommendedExtraPauseMs > 0);
  assert.equal(zeroIntraPlan.segments[0].recommendedExtraPauseMs, 0);
  assert.ok(zeroIntraPlan.transitionToNextMs > 0);
  assert.equal(zeroAllPlan.segments[0].recommendedExtraPauseMs, 0);
  assert.equal(zeroAllPlan.transitionToNextMs, 0);
  assert.ok(halfScalePlan.segments[0].recommendedExtraPauseMs < defaultPlan.segments[0].recommendedExtraPauseMs);
});

test('10. Recognizes "Français" language label so French pronunciation normalization runs even with browserVoices label', () => {
  assert.equal(isFrenchLanguage('Français'), true);
  assert.equal(isFrenchLanguage('francais'), true);
  assert.equal(isFrenchLanguage('fr-CA'), true);
  assert.equal(isFrenchLanguage('en-US'), false);

  const normalized = normalizeForReading('M. Dupont arrive à 14 h 30 pour le 2e tour.', {
    language: 'Français',
    enableNormalization: true,
    enableFrenchPronunciation: true,
  });
  assert.ok(normalized.includes('Monsieur Dupont'));
  assert.ok(normalized.includes('quatorze heures trente'));
  assert.ok(normalized.includes('deuxième tour'));
});

test('11. Caches sorted French voices in browserVoices.ts and invalidates cache on voiceschanged', () => {
  const prevWindow = (globalThis as any).window;
  let getVoicesCalls = 0;
  const voicesChangedListeners: Array<() => void> = [];
  let voiceSet = [
    { name: 'Google français', lang: 'fr-FR', voiceURI: 'google-fr', localService: false },
    { name: 'Sylvie Online (Natural) - French (Canada)', lang: 'fr-CA', voiceURI: 'sylvie', localService: false },
    { name: 'English US', lang: 'en-US', voiceURI: 'en', localService: true },
  ];

  (globalThis as any).window = {
    speechSynthesis: {
      getVoices: () => {
        getVoicesCalls += 1;
        return voiceSet;
      },
      addEventListener: (evt: string, cb: () => void) => {
        if (evt === 'voiceschanged') voicesChangedListeners.push(cb);
      },
    },
  };

  try {
    const first = getFrenchVoices();
    const second = getFrenchVoices();
    const opts = getVoiceOptions();

    assert.equal(first.length, 2);
    assert.equal(first[0].voiceURI, 'sylvie');
    assert.strictEqual(first, second);
    assert.equal(opts.length, 2);
    assert.equal(getVoicesCalls, 1);

    // Simulate browser updating voices list via voiceschanged
    voiceSet = [
      ...voiceSet,
      { name: 'Denise Online (Natural)', lang: 'fr-FR', voiceURI: 'denise', localService: false },
    ];
    voicesChangedListeners.forEach((cb) => cb());
    const refreshed = getFrenchVoices();
    assert.equal(refreshed.length, 3);
    assert.equal(getVoicesCalls, 2);
  } finally {
    (globalThis as any).window = prevWindow;
  }
});

test('12. Skips redundant speechSynthesis.cancel() when idle', () => {
  const prevWindow = (globalThis as any).window;
  const prevUtt = (globalThis as any).SpeechSynthesisUtterance;
  let cancelCount = 0;
  const synthState = { speaking: false, pending: false, paused: false };
  const spoken: any[] = [];

  (globalThis as any).SpeechSynthesisUtterance = class {
    text: string;
    lang = '';
    rate = 1;
    pitch = 1;
    volume = 1;
    voice: any = null;
    constructor(t: string) {
      this.text = t;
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
      getVoices: () => [],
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

  try {
    const h1 = speakChunked({
      text: 'Première unité vocale.',
      chunks: ['Première unité vocale.'],
      onEnd: () => {},
    });
    assert.equal(cancelCount, 0);
    assert.equal(spoken.length, 1);
    spoken[0].onstart?.();
    spoken[0].onend?.();
    synthState.speaking = false;
    h1.cancel();
  } finally {
    (globalThis as any).window = prevWindow;
    (globalThis as any).SpeechSynthesisUtterance = prevUtt;
  }
});

test('13. Calls speechSynthesis.cancel() when speechSynthesis is actively speaking or paused', () => {
  const prevWindow = (globalThis as any).window;
  const prevUtt = (globalThis as any).SpeechSynthesisUtterance;
  let cancelCount = 0;
  const synthState = { speaking: true, pending: false, paused: false };

  (globalThis as any).SpeechSynthesisUtterance = class {
    text: string;
    lang = '';
    rate = 1;
    pitch = 1;
    volume = 1;
    voice: any = null;
    constructor(t: string) {
      this.text = t;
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
      getVoices: () => [],
      cancel: () => {
        cancelCount += 1;
        synthState.speaking = false;
        synthState.pending = false;
        synthState.paused = false;
      },
      pause: () => {},
      resume: () => {},
      speak: () => {
        synthState.speaking = true;
      },
    },
  };

  try {
    const h2 = speakChunked({
      text: 'Deuxième unité vocale.',
      chunks: ['Deuxième unité vocale.'],
      onEnd: () => {},
    });
    assert.equal(cancelCount, 1);
    h2.cancel();
    assert.equal(cancelCount, 2);
  } finally {
    (globalThis as any).window = prevWindow;
    (globalThis as any).SpeechSynthesisUtterance = prevUtt;
  }
});

test('14. Text lookahead pre-populates readingPlanner cache for next paragraph when enabled', async () => {
  const doc = makeDoc('doc-lookahead-on', [[REAL_RECORDING_P1, REAL_RECORDING_P2]]);
  const engine = new ContinuityMockTTSEngine();
  const controller = new ContinuousPlaybackEngine(engine, {
    readingConfig: { enableTextLookahead: true },
  });
  try {
    controller.start(doc, sylvieMockVoice, 1, 0, 1.0, 0.9);
    await wait(80);
    await wait(10);

    const statsOn = getReadingPlanCacheStats();
    assert.ok(statsOn.keys.some((k) => k.includes('p1::i0')));
    assert.ok(statsOn.keys.some((k) => k.includes('p1::i1')));
  } finally {
    controller.dispose();
  }
});

test('15. Text lookahead does not pre-prepare next paragraph when disabled', async () => {
  const doc = makeDoc('doc-lookahead-off', [[REAL_RECORDING_P1, REAL_RECORDING_P2]]);
  const engine2 = new ContinuityMockTTSEngine();
  const controller2 = new ContinuousPlaybackEngine(engine2, {
    readingConfig: { enableTextLookahead: false },
  });
  try {
    controller2.start(doc, sylvieMockVoice, 1, 0, 1.0, 0.9);
    await wait(80);
    await wait(10);

    const statsOff = getReadingPlanCacheStats();
    assert.ok(statsOff.keys.some((k) => k.includes('p1::i0')));
    assert.equal(statsOff.keys.some((k) => k.includes('p1::i1')), false);
  } finally {
    controller2.dispose();
  }
});

test('16. One-shot conservative fallback splits oversized utterance on synthesis-failed without infinite loop', () => {
  const prevWindow = (globalThis as any).window;
  const prevUtt = (globalThis as any).SpeechSynthesisUtterance;
  const spoken: any[] = [];
  const errors: any[] = [];
  let ended = false;

  (globalThis as any).SpeechSynthesisUtterance = class {
    text: string;
    lang = '';
    rate = 1;
    pitch = 1;
    volume = 1;
    voice: any = null;
    constructor(t: string) {
      this.text = t;
    }
  };
  (globalThis as any).window = {
    speechSynthesis: {
      speaking: false,
      pending: false,
      paused: false,
      getVoices: () => [],
      cancel: () => {},
      pause: () => {},
      resume: () => {},
      speak: (u: any) => spoken.push(u),
    },
  };

  try {
    const oversizedChunk =
      'Première grande phrase suffisamment longue pour contribuer à un bloc groupé important. ' +
      'Deuxième grande phrase qui pousse la longueur totale bien au-delà de deux cent vingt caractères. ' +
      'Troisième grande phrase pour atteindre environ trois cents caractères dans le même bloc.';
    assert.ok(oversizedChunk.length > 220);

    speakChunked({
      text: oversizedChunk,
      chunks: [oversizedChunk],
      onEnd: () => {
        ended = true;
      },
      onError: (e) => errors.push(e),
    });

    assert.equal(spoken.length, 1);
    // Simulate engine rejecting oversized utterance
    spoken[0].onerror?.({ error: 'synthesis-failed' });

    // Should have fallen back to <= 220 char conservative sub-fragments and spoken sub-fragment 0
    assert.equal(errors.length, 0);
    assert.equal(spoken.length, 2);
    assert.ok(spoken[1].text.length <= 220);

    spoken[1].onstart?.();
    spoken[1].onend?.();
    // Sub-fragment 1 should follow and complete cleanly
    assert.ok(spoken.length >= 3);
    for (let i = 2; i < spoken.length; i++) {
      spoken[i].onstart?.();
      spoken[i].onend?.();
    }
    assert.equal(ended, true);
    assert.equal(errors.length, 0);

    // Verify no infinite loop if conservative sub-fragment ALSO errors
    spoken.length = 0;
    const errors2: any[] = [];
    speakChunked({
      text: oversizedChunk,
      chunks: [oversizedChunk],
      onEnd: () => {},
      onError: (e) => errors2.push(e),
    });
    spoken[0].onerror?.({ error: 'synthesis-failed' }); // triggers 1 conservative split -> spoken[1]
    assert.equal(spoken.length, 2);
    spoken[1].onerror?.({ error: 'synthesis-failed' }); // must NOT loop, reports error immediately
    assert.equal(spoken.length, 2);
    assert.equal(errors2.length, 1);
    assert.equal(errors2[0].code, 'synthesis-failed');
  } finally {
    (globalThis as any).window = prevWindow;
    (globalThis as any).SpeechSynthesisUtterance = prevUtt;
  }
});

test('17. Classifies startup latency thresholds (fast, moderate, slow, critical) accurately', () => {
  assert.equal(classifyStartupLatency(120), 'fast');
  assert.equal(classifyStartupLatency(500), 'moderate');
  assert.equal(classifyStartupLatency(1499), 'moderate');
  assert.equal(classifyStartupLatency(1500), 'slow');
  assert.equal(classifyStartupLatency(3000), 'critical');
  assert.equal(classifyStartupLatency(6296), 'critical');
});

test('18. PlaybackDiagnosticsCollector records timings cleanly and guarantees zero document text leakage', () => {
  const collector = new PlaybackDiagnosticsCollector();
  collector.setDevLogging(false);

  const secretPhrase = 'TEXTE_CONFIDENTIEL_NE_DOIT_PAS_FUITER';
  collector.recordSpeakSubmitted({
    sessionId: 42,
    fragmentId: 's42-p1-i0-f1',
    fragmentIndex: 0,
    voiceName: 'Sylvie Online (Natural)',
    language: 'fr-CA',
    voiceLocality: 'remote',
    characters: secretPhrase.length,
    words: 1,
    prepDurationMs: 1.4,
    plannedPauseMs: 0,
    submittedAtMs: 1000,
  });
  const e1 = collector.recordOnStart(42, 's42-p1-i0-f1', 0, 1250);
  assert.ok(e1);
  assert.equal(e1.engineStartupMs, 250);
  assert.equal(e1.latencyClass, 'fast');
  assert.equal(e1.voiceLocality, 'remote');
  collector.recordOnEnd(42, 's42-p1-i0-f1', 0, 3250);

  collector.recordSpeakSubmitted({
    sessionId: 42,
    fragmentId: 's42-p1-i1-f2',
    fragmentIndex: 0,
    voiceName: 'Sylvie Online (Natural)',
    language: 'fr-CA',
    voiceLocality: 'remote',
    characters: 110,
    words: 19,
    prepDurationMs: 0.2,
    plannedPauseMs: 240,
    submittedAtMs: 3500,
  });
  const e2 = collector.recordOnStart(42, 's42-p1-i1-f2', 0, 7700);
  assert.ok(e2);
  assert.equal(e2.dispatchDelayMs, 250);
  assert.equal(e2.engineStartupMs, 4200);
  assert.equal(e2.totalEventGapMs, 4450);
  assert.equal(e2.latencyClass, 'critical');

  const formatted = collector.formatEntryLog(e2);
  assert.ok(formatted.includes('[Holpdf Audio Diagnostics]'));
  assert.ok(!formatted.includes(secretPhrase));
  assert.ok(!JSON.stringify(collector.exportReport()).includes(secretPhrase));

  const summary = collector.getSummary();
  assert.equal(summary.totalRecorded, 2);
  assert.equal(summary.remoteVoiceCount, 2);
  assert.equal(summary.criticalStartupsCount, 1);
  assert.ok(summary.disclaimer.includes('Web Speech'));
});

test('19. Detects slow voice startup (> moderateMs) non-blockingly, clears on onStart, and keeps pause/stop responsive', async () => {
  const engine = new ContinuityMockTTSEngine();
  engine.autoStart = false;
  const controller = new ContinuousPlaybackEngine(engine, {
    readingConfig: {
      latencyThresholdsMs: { fastMs: 50, moderateMs: 120, slowMs: 250 },
    },
  });
  const doc = makeDoc('doc-slow-startup', [[REAL_RECORDING_P1]]);

  try {
    controller.start(doc, sylvieMockVoice, 1, 0, 1.0, 0.9);
    await wait(70);
    assert.equal(controller.getState().status, 'loading');
    assert.equal(controller.getState().isSlowVoiceStartup, false);

    // Wait beyond 50ms startTimer + 120ms moderateMs without onStart
    await wait(160);
    const slowState = controller.getState();
    assert.equal(slowState.status, 'loading');
    assert.equal(slowState.isSlowVoiceStartup, true);
    assert.ok(slowState.startupLatencyClass === 'moderate' || slowState.startupLatencyClass === 'slow');
    // Must NOT auto-cancel or auto-skip
    assert.equal(engine.calls.filter((c) => c.action === 'stop').length, 1); // only initial invalidate call

    // When onStart finally arrives, indicator clears and transitions to playing
    engine.emitStart(0);
    const playingState = controller.getState();
    assert.equal(playingState.status, 'playing');
    assert.equal(playingState.isSlowVoiceStartup, false);

    // Pause remains immediately responsive during slow loading too
    controller.stop();
    controller.start(doc, sylvieMockVoice, 1, 0, 1.0, 0.9);
    await wait(230);
    assert.equal(controller.getState().isSlowVoiceStartup, true);
    controller.pause();
    assert.equal(controller.getState().status, 'paused');
    assert.equal(controller.getState().isSlowVoiceStartup, false);
  } finally {
    controller.dispose();
  }
});

test('20. Experimental native queue is disabled by default and cleanly pre-queues/cancels at most 1 next utterance when opted-in', () => {
  assert.equal(getNaturalReadingConfig().experimentalNativeQueue, false);

  const prevWindow = (globalThis as any).window;
  const prevUtt = (globalThis as any).SpeechSynthesisUtterance;
  const spoken: any[] = [];
  let cancelCalls = 0;

  (globalThis as any).SpeechSynthesisUtterance = class {
    text: string;
    lang = '';
    rate = 1;
    pitch = 1;
    volume = 1;
    voice: any = null;
    constructor(t: string) {
      this.text = t;
    }
  };
  (globalThis as any).window = {
    speechSynthesis: {
      speaking: false,
      pending: false,
      paused: false,
      getVoices: () => [],
      cancel: () => {
        cancelCalls += 1;
      },
      pause: () => {},
      resume: () => {},
      speak: (u: any) => spoken.push(u),
    },
  };

  try {
    const startedIndices: number[] = [];
    let ended = false;
    const handle = speakChunked({
      text: 'Première unité. Deuxième unité. Troisième unité.',
      chunks: ['Première unité.', 'Deuxième unité.', 'Troisième unité.'],
      chunkPausesMs: [0, 0],
      experimentalQueueNext: true,
      onChunkStart: (idx) => startedIndices.push(idx),
      onEnd: () => {
        ended = true;
      },
    });

    assert.equal(spoken.length, 1);
    spoken[0].onstart?.();
    // At most 1 lookahead utterance submitted
    assert.equal(spoken.length, 2);
    assert.equal(spoken[1].text, 'Deuxième unité.');
    assert.deepEqual(startedIndices, [0]);

    // Finish unit 0 -> promotes unit 1 and queues unit 2 on start
    spoken[0].onend?.();
    spoken[1].onstart?.();
    assert.equal(spoken.length, 3);
    assert.equal(spoken[2].text, 'Troisième unité.');

    // Cancel mid-flight cleanly cancels both active and queued utterances
    handle.cancel();
    assert.equal(cancelCalls, 1);
    assert.equal(ended, false);
    // Late events on detached utterances must be ignored
    spoken[1].onend?.();
    spoken[2].onstart?.();
    spoken[2].onend?.();
    assert.equal(ended, false);
  } finally {
    (globalThis as any).window = prevWindow;
    (globalThis as any).SpeechSynthesisUtterance = prevUtt;
  }
});

test('21. ContinuousPlaybackEngine sends grouped SpeechUtteranceUnits to TTSEngine and preserves pause during paragraph transition', async () => {
  const engine = new ContinuityMockTTSEngine();
  const controller = new ContinuousPlaybackEngine(engine, {
    readingConfig: {
      utteranceGroupingEnabled: true,
      utteranceProfile: 'balanced',
    },
  });
  const doc = makeDoc('doc-e2e-continuity', [[REAL_RECORDING_P1, REAL_RECORDING_P2]]);

  controller.start(doc, sylvieMockVoice, 1, 0, 1.0, 0.9);
  await wait(80);

  // Paragraph 1 has 3 sentences grouped into 1 utterance unit
  assert.equal(engine.calls.filter((c) => c.action === 'play').length, 1);
  assert.equal(engine.lastParams?.chunks?.length, 1);
  assert.equal(engine.lastParams?.experimentalNativeQueue, false);

  // Finish paragraph 1 -> transition delay starts (paused mid-transition holds pendingAdvance)
  engine.emitEnd();
  controller.pause();
  await wait(450);
  assert.equal(controller.getState().status, 'paused');
  assert.equal(controller.getState().paragraphIndex, 0);

  // Resume advances cleanly to paragraph 2 without repeating paragraph 1
  controller.resume();
  await wait(20);
  assert.equal(controller.getState().paragraphIndex, 1);
  assert.equal(engine.calls.filter((c) => c.action === 'play').length, 2);
  assert.equal(engine.lastParams?.chunks?.length, 1);

  engine.emitEnd();
  assert.equal(controller.getState().status, 'completed');
  controller.dispose();
});

test('22. BrowserEngine passes diagnostics metadata cleanly through to playbackDiagnostics', () => {
  const prevWindow = (globalThis as any).window;
  const prevUtt = (globalThis as any).SpeechSynthesisUtterance;
  const spoken: any[] = [];

  (globalThis as any).SpeechSynthesisUtterance = class {
    text: string;
    lang = '';
    rate = 1;
    pitch = 1;
    volume = 1;
    voice: any = null;
    constructor(t: string) {
      this.text = t;
    }
  };
  (globalThis as any).window = {
    speechSynthesis: {
      speaking: false,
      pending: false,
      paused: false,
      getVoices: () => [
        {
          name: 'Microsoft Sylvie Online (Natural) - French (Canada)',
          lang: 'fr-CA',
          voiceURI: sylvieMockVoice.id,
          localService: false,
        },
      ],
      cancel: () => {},
      pause: () => {},
      resume: () => {},
      speak: (u: any) => spoken.push(u),
    },
  };

  try {
    playbackDiagnostics.clear();
    const browserEngine = new BrowserEngine();
    browserEngine.play({
      text: REAL_RECORDING_P1,
      voiceId: sylvieMockVoice.id,
      voice: sylvieMockVoice,
      language: 'Français',
      speed: 1.0,
      volume: 0.9,
      sessionId: 77,
      fragmentId: 'f77',
      chunks: [REAL_RECORDING_P1],
      chunkPausesMs: [],
      prepDurationMs: 2.5,
      experimentalNativeQueue: false,
    });

    assert.equal(spoken.length, 1);
    spoken[0].onstart?.();
    spoken[0].onend?.();

    const entries = playbackDiagnostics.getEntries();
    assert.equal(entries.length, 1);
    assert.equal(entries[0].sessionId, 77);
    assert.equal(entries[0].prepDurationMs, 2.5);
    assert.equal(entries[0].voiceLocality, 'remote');
    assert.ok(entries[0].engineStartupMs !== null);
    browserEngine.dispose();
  } finally {
    (globalThis as any).window = prevWindow;
    (globalThis as any).SpeechSynthesisUtterance = prevUtt;
  }
});
