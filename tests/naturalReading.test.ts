import test from 'node:test';
import assert from 'node:assert/strict';

import type { DocumentItem, VoiceOption } from '../src/types.ts';
import {
  clearReadingPlanCache,
  computeParagraphTransitionDelayMs,
  computeSegmentExtraPauseMs,
  getNaturalReadingConfig,
  normalizeForReading,
  planParagraphForReading,
  resetNaturalReadingConfig,
  segmentTextNaturally,
  updateNaturalReadingConfig,
  classifyParagraphStructure,
} from '../src/utils/reading/index.ts';
import { ContinuousPlaybackEngine } from '../src/utils/continuousPlayback.ts';
import { BrowserEngine } from '../src/utils/tts/BrowserEngine.ts';
import type {
  TTSEngine,
  TTSEngineEvents,
  TTSPlayParams,
} from '../src/utils/tts/engine.ts';

class MockNaturalTTSEngine implements TTSEngine {
  public readonly type = 'browser' as const;
  public playCalls: TTSPlayParams[] = [];
  public lastParams: TTSPlayParams | null = null;
  public lastEvents: TTSEngineEvents | undefined = undefined;
  public autoStart = true;

  play(params: TTSPlayParams, events?: TTSEngineEvents): void {
    this.lastParams = params;
    this.lastEvents = events;
    this.playCalls.push(params);
    if (this.autoStart) {
      events?.onStart?.({
        sessionId: params.sessionId,
        fragmentId: params.fragmentId,
        chunkIndex: params.startChunkIndex ?? 0,
        totalChunks: params.chunks?.length || 1,
      });
    }
  }
  pause(): void {}
  resume(): void {}
  stop(): void {}
  dispose(): void {}

  emitEnd(params = this.lastParams, events = this.lastEvents) {
    if (!params || !events) return;
    events.onEnd?.({
      sessionId: params.sessionId,
      fragmentId: params.fragmentId,
    });
  }
}

const voiceFr: VoiceOption = {
  id: 'fr-nat',
  name: 'Voix Française',
  language: 'fr-FR',
  tone: 'Naturelle',
  rate: 1,
  pitch: 1,
  engine: 'browser',
};

const voiceFrAlt: VoiceOption = {
  id: 'fr-alt',
  name: 'Voix Française 2',
  language: 'fr-FR',
  tone: 'Claire',
  rate: 1,
  pitch: 1,
  engine: 'browser',
};

const voiceEn: VoiceOption = {
  id: 'en-nat',
  name: 'English Voice',
  language: 'en-US',
  tone: 'Natural',
  rate: 1,
  pitch: 1,
  engine: 'browser',
};

function makeDoc(id: string, pages: DocumentItem['pages']): DocumentItem {
  return {
    id,
    title: `Livre ${id}`,
    fileSize: '1.5 Mo',
    pagesCount: pages?.length || 1,
    lastRead: 'Maintenant',
    color: 'red',
    coverGradient: '',
    isFavorite: false,
    category: 'pdf',
    progressPage: 1,
    content: pages![0],
    pages,
  };
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

test.beforeEach(() => {
  resetNaturalReadingConfig();
  clearReadingPlanCache();
});

test('1. Conservation des virgules sans ajout de point ni remplacement par un point', () => {
  const input =
    "Dans ce jardin paisible, les arbres anciens, les fleurs colorées, et les oiseaux chanteurs composent une harmonie douce, apaisante et vivante tout au long de la journée d'été.";
  const segments = segmentTextNaturally(input, {
    language: 'fr-FR',
    maxFragmentLength: 100,
    softTargetLength: 90,
    minFragmentLength: 20,
  });

  assert.ok(segments.length >= 2);
  assert.ok(segments[0].text.endsWith(','));
  assert.ok(!segments[0].text.endsWith('.'));
  assert.equal(segments[0].endingPunctuation, 'comma');
});

test('2. Conservation des points-virgules', () => {
  const input =
    "Le matin était clair et calme sur la vallée entière ; les habitants ouvraient doucement leurs volets de bois ; le village s'éveillait sans hâte ni bruit superflu.";
  const segments = segmentTextNaturally(input, {
    language: 'fr-FR',
    maxFragmentLength: 95,
    softTargetLength: 85,
    minFragmentLength: 20,
  });

  assert.ok(segments.length >= 2);
  assert.ok(segments.some((s) => s.endingPunctuation === 'semicolon' && s.text.endsWith(';')));
});

test('3. Conservation des deux-points', () => {
  const input =
    "Voici les trois principes essentiels pour réussir durablement une lecture vocale confortable : maintenir un débit régulier, respecter la ponctuation naturelle et préserver la structure du texte.";
  const segments = segmentTextNaturally(input, {
    language: 'fr-FR',
    maxFragmentLength: 115,
    softTargetLength: 105,
    minFragmentLength: 20,
  });

  assert.ok(segments.length >= 2);
  assert.ok(segments[0].text.endsWith(':'));
  assert.equal(segments[0].endingPunctuation, 'colon');
});

test('4. Absence de point artificiel en fin de titre ou fragment technique', () => {
  const title = 'Chapitre 1 : Les fondations';
  const segments = segmentTextNaturally(title, { language: 'fr-FR' });
  assert.equal(segments.length, 1);
  assert.equal(segments[0].text, 'Chapitre 1 : Les fondations');
  assert.ok(!segments[0].text.endsWith('.'));
  assert.equal(segments[0].endingPunctuation, 'none');

  const cutWords = segmentTextNaturally(
    'Une longue phrase continue sans ponctuation interne mais composée uniquement de mots simples qui dépassent volontairement la limite configurée pour tester la coupure',
    { language: 'fr-FR', maxFragmentLength: 75, softTargetLength: 70, minFragmentLength: 20 }
  );
  assert.ok(cutWords.length >= 2);
  assert.ok(!cutWords[0].text.endsWith('.'));
});

test("5. Segmentation d'une phrase longue selon l'ordre de priorité linguistique", () => {
  const longText =
    "Première proposition très claire sur le contexte général, suivie d'une précision utile ; deuxième proposition structurée avec soin : troisième élément explicatif très détaillé pour vérifier la hiérarchie complète.";
  const segments = segmentTextNaturally(longText, {
    language: 'fr-FR',
    maxFragmentLength: 105,
    softTargetLength: 95,
    minFragmentLength: 25,
  });

  assert.ok(segments.length >= 2);
  // Prioritizes ';' over ',' when both exist inside the window
  assert.equal(segments[0].endingPunctuation, 'semicolon');
  assert.ok(segments.every((s) => s.text.length <= 105));
});

test('6. Protection des nombres décimaux (ne jamais découper 12,5 ou 3.14)', () => {
  const frText = normalizeForReading('La mesure vaut 12,5 dans ce relevé.', { language: 'fr-FR' });
  assert.equal(frText, 'La mesure vaut douze virgule cinq dans ce relevé.');

  // Even when segmentation runs on raw decimal text (e.g. English or pronunciation disabled)
  const rawDecimal =
    'According to the laboratory measurement report the exact calibrated coefficient equals 3.14159 under standard conditions.';
  const segments = segmentTextNaturally(rawDecimal, {
    language: 'en-US',
    maxFragmentLength: 95,
    softTargetLength: 90,
    minFragmentLength: 20,
  });
  const joined = segments.map((s) => s.text).join(' ');
  assert.ok(joined.includes('3.14159'));
  assert.ok(!segments.some((s) => s.text.endsWith('3.')));
});

test('7. Protection des abréviations et des acronymes', () => {
  const input =
    "M. Dupont, Mme Martin, Mlle Leroy, Dr Bernard et Pr Curie travaillent à l'UNESCO et à la NASA, etc. Ils lisent le n° 4.";
  const normalized = normalizeForReading(input, { language: 'fr-FR' });

  assert.ok(normalized.includes('Monsieur Dupont'));
  assert.ok(normalized.includes('Madame Martin'));
  assert.ok(normalized.includes('Mademoiselle Leroy'));
  assert.ok(normalized.includes('Docteur Bernard'));
  assert.ok(normalized.includes('Professeur Curie'));
  assert.ok(normalized.includes('et cetera'));
  assert.ok(normalized.includes('numéro 4'));
  // Acronyms preserved intact
  assert.ok(normalized.includes('UNESCO'));
  assert.ok(normalized.includes('NASA'));

  // Raw abbreviation must not split a sentence prematurely
  const rawSegs = segmentTextNaturally('Bonjour M. Dupont. Comment allez-vous ?', {
    language: 'fr-FR',
  });
  assert.equal(rawSegs.length, 1); // merged or kept together cleanly without splitting after M.
  assert.ok(!rawSegs.some((s) => s.text === 'Bonjour M.'));
});

test('8. Gestion des dates non ambiguës et ordinaux de date', () => {
  const out = normalizeForReading('Rendez-vous le 15/03/2026 ou le 1er avril 2026.', {
    language: 'fr-FR',
  });
  assert.ok(out.includes('quinze mars deux mille vingt-six'));
  assert.ok(out.includes('premier avril 2026'));

  // Ambiguous fraction 3/4 must NOT be turned into a date
  const fractionOut = normalizeForReading('Environ 3/4 des lecteurs préfèrent ce mode.', {
    language: 'fr-FR',
  });
  assert.ok(fractionOut.includes('3/4'));
});

test('9. Gestion des heures', () => {
  const out = normalizeForReading('Le train part à 14 h 30 et arrive à 8 h 05 ou 16 h.', {
    language: 'fr-FR',
  });
  assert.ok(out.includes('quatorze heures trente'));
  assert.ok(out.includes('huit heures cinq'));
  assert.ok(out.includes('seize heures'));
});

test('10. Gestion des pourcentages', () => {
  const out = normalizeForReading('Une hausse de 12,5 % et un objectif de 50%.', {
    language: 'fr-FR',
  });
  assert.ok(out.includes('douze virgule cinq pour cent'));
  assert.ok(out.includes('cinquante pour cent'));
});

test('11. Gestion des unités de mesure et monnaies', () => {
  const out = normalizeForReading(
    'Il fait 25 °C sur 10 km, le colis pèse 2,5 kg pour 15 cm et coûte 12,50 €.',
    { language: 'fr-FR' }
  );
  assert.ok(out.includes('vingt-cinq degrés Celsius'));
  assert.ok(out.includes('dix kilomètres'));
  assert.ok(out.includes('deux virgule cinq kilogrammes'));
  assert.ok(out.includes('quinze centimètres'));
  assert.ok(out.includes('douze euros cinquante'));

  const ordinals = normalizeForReading('Le 1er, la 1re, le 2e, le 3e et le 4e chapitres.', {
    language: 'fr-FR',
  });
  assert.ok(ordinals.includes('premier'));
  assert.ok(ordinals.includes('première'));
  assert.ok(ordinals.includes('deuxième'));
  assert.ok(ordinals.includes('troisième'));
  assert.ok(ordinals.includes('quatrième'));
});

test('12. Réparation des mots coupés par une fin de ligne', () => {
  const out = normalizeForReading('Le dévelop-\npement personnel et la trans-\nformation continue.', {
    language: 'fr-FR',
  });
  assert.equal(out, 'Le développement personnel et la transformation continue.');
});

test('13. Conservation des mots composés légitimes', () => {
  const out = normalizeForReading(
    'Ma grand-\nmère a pris un rendez-\nvous, peut-\nêtre sous un arc-\nen-ciel socio-\néconomique.',
    { language: 'fr-FR' }
  );
  assert.ok(out.includes('grand-mère'));
  assert.ok(out.includes('rendez-vous'));
  assert.ok(out.includes('peut-être'));
  assert.ok(out.includes('arc-en-ciel'));
  assert.ok(out.includes('socio-économique'));
});

test('14. Gestion des dialogues (classification et rendu naturel sans mot "tiret")', () => {
  const raw = '— Bonjour, comment allez-vous ?';
  assert.equal(classifyParagraphStructure(raw), 'dialogue');

  const doc = makeDoc('doc-dialogue', [
    {
      chapter: 'Chapitre 1',
      chapterTitle: 'Rencontre',
      chapterSubtitle: '',
      page: 1,
      paragraphs: [
        { id: 'd1', text: raw },
        { id: 'd2', text: '« Très bien, merci ! » répondit-elle.' },
      ],
    },
  ]);

  const plan = planParagraphForReading(doc, 1, 0, { language: 'fr-FR' });
  assert.equal(plan.structureType, 'dialogue');
  assert.equal(plan.originalText, raw);
  assert.equal(plan.spokenText, 'Bonjour, comment allez-vous ?');
  assert.ok(!plan.spokenText.startsWith('—'));
});

test('15. Gestion des guillemets français et anglais', () => {
  const textFr = 'Il déclara : « La patience est essentielle. » Puis il repartit.';
  const segs = segmentTextNaturally(textFr, {
    language: 'fr-FR',
    maxFragmentLength: 220,
    softTargetLength: 180,
    minFragmentLength: 20,
  });
  assert.ok(segs.map((s) => s.text).join(' ').includes('« La patience est essentielle. »'));

  const textEn = 'She said, "Keep moving forward."';
  const segsEn = segmentTextNaturally(textEn, { language: 'en-US' });
  assert.ok(segsEn.map((s) => s.text).join(' ').includes('"Keep moving forward."'));
});

test('16. Détection prudente des titres (et non-classification des phrases en majuscules)', () => {
  assert.equal(classifyParagraphStructure('CHAPITRE 1'), 'title');
  assert.equal(classifyParagraphStructure('Chapitre premier'), 'title');
  assert.equal(classifyParagraphStructure('Introduction'), 'title');
  assert.equal(classifyParagraphStructure('Conclusion'), 'title');
  assert.equal(classifyParagraphStructure('1. Introduction'), 'subtitle');
  assert.equal(classifyParagraphStructure('II. Développement'), 'subtitle');

  // Long ALL-CAPS sentence ending with period must NOT become a title
  const longCapsSentence =
    'CECI EST UNE PHRASE ENTIÈRE EN LETTRES MAJUSCULES QUI EXPLIQUE UNE RÈGLE IMPORTANTE DANS LE DOCUMENT PRINCIPAL.';
  assert.equal(classifyParagraphStructure(longCapsSentence), 'paragraph');
});

test('17. Détection des listes', () => {
  assert.equal(classifyParagraphStructure('• Premier point à retenir'), 'listItem');
  assert.equal(classifyParagraphStructure('- Deuxième élément de la liste'), 'listItem');
  assert.equal(classifyParagraphStructure('1) Préparer les données'), 'listItem');
  assert.equal(classifyParagraphStructure('a) Vérifier la configuration'), 'listItem');
});

test('18. Continuité entre deux pages (phrase coupée sans point artificiel ni longue pause)', () => {
  const doc = makeDoc('doc-cross-page', [
    {
      chapter: 'Chapitre 1',
      chapterTitle: 'Persévérance',
      chapterSubtitle: '',
      page: 1,
      paragraphs: [
        {
          id: 'p1',
          text: 'Les personnes qui réussissent sont souvent celles',
        },
      ],
    },
    {
      chapter: 'Chapitre 1',
      chapterTitle: 'Persévérance',
      chapterSubtitle: '',
      page: 2,
      paragraphs: [
        {
          id: 'p2',
          text: "qui refusent d'abandonner malgré les difficultés.",
        },
      ],
    },
  ]);

  const planPage1 = planParagraphForReading(doc, 1, 0, { language: 'fr-FR' });
  const planPage2 = planParagraphForReading(doc, 2, 0, { language: 'fr-FR' });

  assert.equal(planPage1.continuesOntoNextPage, true);
  assert.equal(planPage2.isCrossPageContinuation, true);
  assert.equal(planPage2.structureType, 'continuation');
  assert.ok(!planPage1.spokenText.endsWith('.'));
  assert.equal(planPage1.transitionContext, 'continuation');
  assert.ok(planPage1.transitionToNextMs <= 140);
});

test('19. Conservation stricte du texte original du document', () => {
  const original = 'Le dévelop-\npement de 12,5 % chez M. Dupont coûte 25 €.';
  const doc = makeDoc('doc-preserve-orig', [
    {
      chapter: 'Page 1',
      chapterTitle: 'Test',
      chapterSubtitle: '',
      page: 1,
      paragraphs: [{ id: 'p-orig', text: original }],
    },
  ]);

  const plan = planParagraphForReading(doc, 1, 0, { language: 'fr-FR' });
  assert.equal(doc.pages![0].paragraphs[0].text, original);
  assert.equal(plan.originalText, original);
  assert.notEqual(plan.spokenText, original);
});

test('20. Conservation des positions sources et support multi-spans', () => {
  const text =
    'Première phrase claire et posée. Deuxième phrase suffisamment longue pour vérifier les offsets sources précis dans le texte.';
  const doc = makeDoc('doc-offsets', [
    {
      chapter: 'Page 1',
      chapterTitle: 'Offsets',
      chapterSubtitle: '',
      page: 1,
      paragraphs: [{ id: 'p1', text }],
    },
  ]);

  const plan = planParagraphForReading(doc, 1, 0, {
    language: 'fr-FR',
    config: {
      engineLimits: {
        browser: { maxFragmentLength: 90, softTargetLength: 85, minFragmentLength: 20 },
        local: { maxFragmentLength: 360, softTargetLength: 280, minFragmentLength: 32 },
        remote: { maxFragmentLength: 420, softTargetLength: 320, minFragmentLength: 36 },
        studio: { maxFragmentLength: 600, softTargetLength: 460, minFragmentLength: 36 },
      },
    },
  });

  assert.ok(plan.segments.length >= 2);
  let prevEnd = 0;
  for (const seg of plan.segments) {
    assert.ok(seg.id.startsWith('doc-offsets:p1:i0:'));
    assert.equal(seg.page, 1);
    assert.equal(seg.paragraphIndex, 0);
    assert.ok(seg.sourceStart >= prevEnd - 1);
    assert.ok(seg.sourceEnd > seg.sourceStart);
    assert.ok(seg.sourceEnd <= text.length);
    assert.ok(Array.isArray(seg.sourceSpans) && seg.sourceSpans.length >= 1);
    prevEnd = seg.sourceEnd;
  }
});

test('21. Absence de répétition entre fragments', () => {
  const input =
    "Premier bloc explicatif avec plusieurs mots précis, suivi d'un deuxième bloc indépendant ; et enfin un troisième bloc de conclusion.";
  const segs = segmentTextNaturally(input, {
    language: 'fr-FR',
    maxFragmentLength: 65,
    softTargetLength: 60,
    minFragmentLength: 15,
  });

  const reconstructed = segs.map((s) => s.text).join(' ');
  assert.equal(reconstructed, input);
});

test('22. Absence de perte de contenu (formules, citations, références préservées)', () => {
  const text = 'Selon Einstein (1905), E = mc² reste une relation fondamentale [1].';
  const doc = makeDoc('doc-no-loss', [
    {
      chapter: 'Page 1',
      chapterTitle: 'Physique',
      chapterSubtitle: '',
      page: 1,
      paragraphs: [{ id: 'p1', text }],
    },
  ]);

  const plan = planParagraphForReading(doc, 1, 0, { language: 'fr-FR' });
  assert.equal(plan.skipForSpeech, false);
  assert.ok(plan.spokenText.includes('E = mc²'));
  assert.ok(plan.spokenText.includes('Einstein'));
});

test('23. Adaptation des pauses à la vitesse de lecture', () => {
  const slowSegPause = computeSegmentExtraPauseMs({
    endingPunctuation: 'ellipsis',
    isParagraphEnd: false,
    structureType: 'paragraph',
    speed: 0.75,
  });
  const normalSegPause = computeSegmentExtraPauseMs({
    endingPunctuation: 'ellipsis',
    isParagraphEnd: false,
    structureType: 'paragraph',
    speed: 1.0,
  });
  const fastSegPause = computeSegmentExtraPauseMs({
    endingPunctuation: 'ellipsis',
    isParagraphEnd: false,
    structureType: 'paragraph',
    speed: 1.8,
  });

  assert.ok(slowSegPause > normalSegPause);
  assert.ok(normalSegPause > fastSegPause);
  assert.ok(fastSegPause > 0);

  const slowParaDelay = computeParagraphTransitionDelayMs({
    pageChanged: false,
    speed: 0.75,
  });
  const fastParaDelay = computeParagraphTransitionDelayMs({
    pageChanged: false,
    speed: 1.8,
  });
  assert.ok(slowParaDelay > fastParaDelay);
});

test('24. Désactivation complète du Natural Reading et retour au délai de 280 ms', () => {
  updateNaturalReadingConfig({ enabled: false });
  const cfg = getNaturalReadingConfig();
  assert.equal(cfg.enabled, false);

  const delay = computeParagraphTransitionDelayMs({
    pageChanged: true,
    speed: 1.0,
    config: cfg,
  });
  assert.equal(delay, 280);

  const doc = makeDoc('doc-disabled', [
    {
      chapter: 'Page 1',
      chapterTitle: 'Test',
      chapterSubtitle: '',
      page: 1,
      paragraphs: [{ id: 'p1', text: 'Rendez-vous à 14 h 30, très vite' }],
    },
  ]);

  const plan = planParagraphForReading(doc, 1, 0, { language: 'fr-FR' });
  // Legacy mode appends period at end of segment
  assert.ok(plan.spokenText.endsWith('.'));
  assert.ok(plan.spokenText.includes('14 h 30'));
});

test('25. Compatibilité avec les textes non français (pas de règles françaises appliquées)', () => {
  const enInput = 'Dr. Smith met at 14:30 with 12.5% growth and 10 km left, etc.';
  const out = normalizeForReading(enInput, { language: 'en-US' });
  assert.equal(out, enInput);
  assert.ok(!out.includes('pour cent'));
  assert.ok(!out.includes('kilomètres'));
  assert.ok(!out.includes('Docteur'));
  assert.ok(!out.includes('et cetera'));
});

test('26. Pause pendant une respiration inter-paragraphes préserve pendingAdvance sans avancer', async () => {
  const engine = new MockNaturalTTSEngine();
  const controller = new ContinuousPlaybackEngine(engine);
  const doc = makeDoc('doc-breath-pause', [
    {
      chapter: 'Chapitre 1',
      chapterTitle: 'Intro',
      chapterSubtitle: '',
      page: 1,
      paragraphs: [
        { id: 'p0', text: 'Premier paragraphe du chapitre.' },
        { id: 'p1', text: 'Deuxième paragraphe après respiration.' },
      ],
    },
  ]);

  controller.start(doc, voiceFr, 1, 0, 1.0, 0.9);
  await wait(80);
  assert.equal(controller.getState().paragraphIndex, 0);

  // Trigger natural paragraph breathing (~420 ms)
  engine.emitEnd();
  await wait(120);
  controller.pause();
  assert.equal(controller.getState().status, 'paused');

  // Wait beyond breathing duration: must NOT advance while paused
  await wait(450);
  assert.equal(controller.getState().paragraphIndex, 0);
  assert.equal(engine.playCalls.length, 1);

  // Resume advances straight to paragraph 1 without replaying paragraph 0
  controller.resume();
  await wait(50);
  assert.equal(controller.getState().status, 'playing');
  assert.equal(controller.getState().paragraphIndex, 1);
  assert.equal(engine.playCalls.length, 2);
  assert.equal(engine.playCalls[1].text, 'Deuxième paragraphe après respiration.');
  controller.dispose();
});

test('27. Reprise après une respiration intra-paragraphe interrompue dans BrowserEngine sans répétition', async () => {
  const spokenUtterances: Array<{
    text: string;
    onstart: (() => void) | null;
    onend: (() => void) | null;
    onerror: ((e: any) => void) | null;
  }> = [];
  const synthState = { speaking: false, pending: false, paused: false };
  const prevWindow = (globalThis as any).window;
  const prevUtt = (globalThis as any).SpeechSynthesisUtterance;
  (globalThis as any).SpeechSynthesisUtterance = class {
    text: string;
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
      getVoices: () => [],
      cancel: () => {
        synthState.speaking = false;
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
        spokenUtterances.push(u);
      },
    },
  };

  try {
    const browserEngine = new BrowserEngine();
    browserEngine.play({
      text: 'Première phrase... Deuxième phrase.',
      chunks: ['Première phrase...', 'Deuxième phrase.'],
      chunkPausesMs: [200],
      voiceId: 'default',
      language: 'fr-FR',
      speed: 1,
      volume: 1,
      sessionId: 1,
      fragmentId: 'seg-breath',
    });

    assert.equal(spokenUtterances.length, 1);
    spokenUtterances[0].onstart?.();
    spokenUtterances[0].onend?.();

    // During 200ms intra-paragraph breathing pause, chunk 1 must not start yet
    await wait(60);
    assert.equal(spokenUtterances.length, 1);
    browserEngine.pause();
    await wait(220);
    assert.equal(spokenUtterances.length, 1);

    // Resume starts chunk 1 immediately without replaying chunk 0
    browserEngine.resume();
    assert.equal(spokenUtterances.length, 2);
    assert.equal(spokenUtterances[1].text, 'Deuxième phrase.');
    browserEngine.dispose();
  } finally {
    (globalThis as any).window = prevWindow;
    (globalThis as any).SpeechSynthesisUtterance = prevUtt;
  }
});

test('28. Arrêt pendant une transition naturelle annule la respiration en attente', async () => {
  const engine = new MockNaturalTTSEngine();
  const controller = new ContinuousPlaybackEngine(engine);
  const doc = makeDoc('doc-stop-natural', [
    {
      chapter: 'Chapitre 1',
      chapterTitle: 'Titre',
      chapterSubtitle: '',
      page: 1,
      paragraphs: [
        { id: 'p0', text: 'Chapitre 1' },
        { id: 'p1', text: 'Contenu principal.' },
      ],
    },
  ]);

  controller.start(doc, voiceFr, 1, 0, 1.0, 0.9);
  await wait(80);
  engine.emitEnd();
  await wait(120);
  controller.stop();

  await wait(800);
  assert.equal(controller.getState().status, 'stopped');
  assert.equal(controller.getState().paragraphIndex, 0);
  assert.equal(engine.playCalls.length, 1);
  controller.dispose();
});

test('29. Changement de voix pendant une transition naturelle engage la nouvelle voix sans répétition', async () => {
  const engine = new MockNaturalTTSEngine();
  const controller = new ContinuousPlaybackEngine(engine);
  const doc = makeDoc('doc-voice-natural', [
    {
      chapter: 'Chapitre 1',
      chapterTitle: 'Voix',
      chapterSubtitle: '',
      page: 1,
      paragraphs: [
        { id: 'p0', text: 'Premier paragraphe terminé.' },
        { id: 'p1', text: 'Deuxième paragraphe avec la nouvelle voix.' },
      ],
    },
  ]);

  controller.start(doc, voiceFr, 1, 0, 1.0, 0.9);
  await wait(80);
  engine.emitEnd();
  await wait(100);
  controller.setVoice(voiceFrAlt);
  await wait(80);

  assert.equal(controller.getState().status, 'playing');
  assert.equal(controller.getState().paragraphIndex, 1);
  assert.equal(engine.lastParams?.voiceId, 'fr-alt');
  assert.equal(engine.lastParams?.text, 'Deuxième paragraphe avec la nouvelle voix.');
  controller.dispose();
});

test('30. Protection contre le double avancement avec Natural Reading actif', async () => {
  const engine = new MockNaturalTTSEngine();
  const controller = new ContinuousPlaybackEngine(engine);
  const doc = makeDoc('doc-double-adv-nat', [
    {
      chapter: 'Chapitre 1',
      chapterTitle: 'Test',
      chapterSubtitle: '',
      page: 1,
      paragraphs: [
        { id: 'p0', text: 'Paragraphe 0.' },
        { id: 'p1', text: 'Paragraphe 1.' },
        { id: 'p2', text: 'Paragraphe 2.' },
      ],
    },
  ]);

  controller.start(doc, voiceFr, 1, 0, 1.0, 0.9);
  await wait(80);

  const p0 = engine.lastParams!;
  const e0 = engine.lastEvents!;
  engine.emitEnd(p0, e0);
  engine.emitEnd(p0, e0);
  await wait(100);
  controller.pause();
  controller.resume();
  controller.resume();
  await wait(500);

  assert.equal(controller.getState().paragraphIndex, 1);
  assert.equal(engine.playCalls.length, 2);
  assert.equal(engine.lastParams?.text, 'Paragraphe 1.');
  controller.dispose();
});

test('31. Filtrage conservateur des numéros de page isolés et en-têtes répétés sans altérer le document original', async () => {
  const pages: DocumentItem['pages'] = [1, 2, 3].map((p) => ({
    chapter: `Page ${p}`,
    chapterTitle: 'Titre du livre',
    chapterSubtitle: '',
    page: p,
    paragraphs: [
      { id: `h-${p}`, text: 'Mon Roman Passionnant' },
      { id: `b-${p}`, text: `Contenu authentique de la page ${p}.` },
      { id: `f-${p}`, text: `${p}` },
    ],
  }));

  const doc = makeDoc('Mon Roman Passionnant', pages);
  doc.title = 'Mon Roman Passionnant';

  const headerPlan = planParagraphForReading(doc, 1, 0, { language: 'fr-FR' });
  const bodyPlan = planParagraphForReading(doc, 1, 1, { language: 'fr-FR' });
  const footerPlan = planParagraphForReading(doc, 1, 2, { language: 'fr-FR' });

  assert.equal(headerPlan.skipForSpeech, true);
  assert.equal(headerPlan.skipReason, 'repeated-header');
  assert.equal(bodyPlan.skipForSpeech, false);
  assert.equal(footerPlan.skipForSpeech, true);
  assert.equal(footerPlan.skipReason, 'isolated-page-number');

  // Original paragraphs are strictly preserved
  assert.equal(doc.pages![0].paragraphs.length, 3);
  assert.equal(doc.pages![0].paragraphs[0].text, 'Mon Roman Passionnant');

  // Playback skips header and page number automatically
  const engine = new MockNaturalTTSEngine();
  const controller = new ContinuousPlaybackEngine(engine);
  controller.start(doc, voiceFr, 1, 0, 1.0, 0.9);
  await wait(80);
  assert.equal(controller.getState().page, 1);
  assert.equal(controller.getState().paragraphIndex, 1);
  assert.equal(engine.lastParams?.text, 'Contenu authentique de la page 1.');

  engine.emitEnd();
  await wait(600);
  assert.equal(controller.getState().page, 2);
  assert.equal(controller.getState().paragraphIndex, 1);
  assert.equal(engine.lastParams?.text, 'Contenu authentique de la page 2.');
  controller.dispose();
});

test('32. Performance et traitement paresseux sur un long PDF de 300 pages', () => {
  let getAccessCount = 0;
  const pages: DocumentItem['pages'] = Array.from({ length: 300 }, (_, idx) => {
    const page = idx + 1;
    return {
      chapter: `Chapitre ${Math.ceil(page / 20)}`,
      chapterTitle: `Page ${page}`,
      chapterSubtitle: '',
      page,
      paragraphs: [
        {
          id: `p-${page}-0`,
          get text() {
            getAccessCount += 1;
            return `Paragraphe principal de la page ${page} avec 10 km de marche.`;
          },
        } as any,
      ],
    };
  });

  const bigDoc = makeDoc('doc-300', pages);
  const startMs = performance.now();
  const plan = planParagraphForReading(bigDoc, 1, 0, { language: 'fr-FR' });
  const elapsedMs = performance.now() - startMs;

  assert.equal(plan.skipForSpeech, false);
  assert.ok(plan.spokenText.includes('dix kilomètres'));
  // Only touches local neighborhood (<= 10 accesses out of 300 pages)
  assert.ok(getAccessCount <= 12, `Expected lazy access, got ${getAccessCount}`);
  assert.ok(elapsedMs < 100, `Expected fast lazy planning, took ${elapsedMs}ms`);
});
