import test from 'node:test';
import assert from 'node:assert/strict';

import type { DocumentItem, VoiceOption } from '../src/types.ts';
import {
  ContinuousPlaybackEngine,
  type ContinuousPlaybackState,
} from '../src/utils/continuousPlayback.ts';
import type {
  TTSEngine,
  TTSEngineEvents,
  TTSErrorCode,
  TTSPlayParams,
} from '../src/utils/tts/engine.ts';
import { BrowserEngine, classifySpeechError } from '../src/utils/tts/BrowserEngine.ts';
import { speakChunked } from '../src/utils/speechText.ts';

class MockTTSEngine implements TTSEngine {
  public readonly type = 'browser' as const;
  public calls: Array<{
    action: 'play' | 'pause' | 'resume' | 'stop' | 'dispose';
    params?: TTSPlayParams;
  }> = [];
  public lastParams: TTSPlayParams | null = null;
  public lastEvents: TTSEngineEvents | undefined = undefined;
  public isPaused = false;
  public autoStart = true;

  play(params: TTSPlayParams, events?: TTSEngineEvents): void {
    this.isPaused = false;
    this.lastParams = params;
    this.lastEvents = events;
    this.calls.push({ action: 'play', params });

    if (this.autoStart) {
      events?.onStart?.({
        sessionId: params.sessionId,
        fragmentId: params.fragmentId,
        chunkIndex: params.startChunkIndex ?? 0,
        totalChunks: 3,
      });
    }
  }

  pause(): void {
    this.isPaused = true;
    this.calls.push({ action: 'pause' });
  }

  resume(): void {
    this.isPaused = false;
    this.calls.push({ action: 'resume' });
  }

  stop(): void {
    this.isPaused = false;
    this.calls.push({ action: 'stop' });
  }

  dispose(): void {
    this.isPaused = false;
    this.calls.push({ action: 'dispose' });
  }

  emitProgress(chunkIndex: number, params = this.lastParams, events = this.lastEvents) {
    if (!params || !events) return;
    events.onProgress?.({
      sessionId: params.sessionId,
      fragmentId: params.fragmentId,
      chunkIndex,
      totalChunks: 3,
      chunkText: `chunk ${chunkIndex}`,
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
      {
        code,
        message: `error:${code}`,
        recoverable: code !== 'unavailable',
      },
      {
        sessionId: params.sessionId,
        fragmentId: params.fragmentId,
        chunkIndex,
      }
    );
  }
}

const sampleVoiceA: VoiceOption = {
  id: 'voice-a',
  name: 'Voix A',
  language: 'fr-FR',
  tone: 'Naturelle',
  rate: 1,
  pitch: 1,
  engine: 'browser',
};

const sampleVoiceB: VoiceOption = {
  id: 'voice-b',
  name: 'Voix B',
  language: 'fr-FR',
  tone: 'Bonne',
  rate: 1,
  pitch: 1,
  engine: 'browser',
};

function makeTestDoc(id = 'doc-1'): DocumentItem {
  return {
    id,
    title: `Document ${id}`,
    fileSize: '1.2 Mo',
    pagesCount: 3,
    lastRead: 'Maintenant',
    color: 'red',
    coverGradient: '',
    isFavorite: false,
    category: 'pdf',
    progressPage: 1,
    content: {
      chapter: 'Chapitre 1',
      chapterTitle: 'Page 1',
      chapterSubtitle: '',
      page: 1,
      paragraphs: [
        { id: 'p1-1', text: 'Premier paragraphe de test. Deuxième phrase.' },
        { id: 'p1-2', text: 'Deuxième paragraphe de test.' },
      ],
    },
    pages: [
      {
        chapter: 'Chapitre 1',
        chapterTitle: 'Page 1',
        chapterSubtitle: '',
        page: 1,
        paragraphs: [
          { id: 'p1-1', text: 'Premier paragraphe de test. Deuxième phrase.' },
          { id: 'p1-2', text: 'Deuxième paragraphe de test.' },
        ],
      },
      {
        chapter: 'Chapitre 2',
        chapterTitle: 'Page 2 (image)',
        chapterSubtitle: '',
        page: 2,
        paragraphs: [],
        hasNoText: true,
      },
      {
        chapter: 'Chapitre 3',
        chapterTitle: 'Page 3',
        chapterSubtitle: '',
        page: 3,
        paragraphs: [{ id: 'p3-1', text: 'Paragraphe final de la page 3.' }],
      },
    ],
  };
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test('multi-paragraph and multi-page playback advances ONLY on real onEnd and completes cleanly', async () => {
  const engine = new MockTTSEngine();
  const controller = new ContinuousPlaybackEngine(engine, { readingConfig: { useLegacyTransitionDelay: true } });
  const doc = makeTestDoc('doc-multi');
  const pageChanges: number[] = [];
  const clearPageCb = controller.setPageChangeCallback((p) => pageChanges.push(p));

  controller.start(doc, sampleVoiceA, 1, 0, 1.15, 0.85);
  await wait(80);

  let st = controller.getState();
  assert.equal(st.status, 'playing');
  assert.equal(st.page, 1);
  assert.equal(st.paragraphIndex, 0);

  // Double onEnd on same fragment must advance ONLY ONCE
  const firstParams = engine.lastParams!;
  const firstEvents = engine.lastEvents!;
  engine.emitEnd(firstParams, firstEvents);
  engine.emitEnd(firstParams, firstEvents);

  await wait(330);
  st = controller.getState();
  assert.equal(st.page, 1);
  assert.equal(st.paragraphIndex, 1);

  // Finish paragraph 2 -> should skip page 2 (hasNoText) and reach page 3 paragraph 0
  engine.emitEnd();
  await wait(330);
  st = controller.getState();
  assert.equal(st.page, 3);
  assert.equal(st.paragraphIndex, 0);
  assert.deepEqual(pageChanges, [3]);

  // Finish final paragraph -> completed
  engine.emitEnd();
  await wait(330);
  st = controller.getState();
  assert.equal(st.status, 'completed');
  assert.equal(st.isPlaying, false);
  assert.equal(st.isPaused, false);

  clearPageCb();
  controller.dispose();
});

test('synthesis error suspends without silent progression, preserves fragment, and retry resumes at interrupted fragment', async () => {
  const engine = new MockTTSEngine();
  const controller = new ContinuousPlaybackEngine(engine, { readingConfig: { useLegacyTransitionDelay: true } });
  const doc = makeTestDoc('doc-err');

  controller.start(doc, sampleVoiceA, 1, 0, 1.0, 0.9);
  await wait(80);

  // Progress to chunk 2 within paragraph 0
  engine.emitProgress(2);
  assert.equal(controller.getState().fragmentIndex, 2);

  // Simulate synthesis error (e.g. network / voice-unavailable / audio-hardware)
  engine.emitError('network', 2);

  const errState: ContinuousPlaybackState = controller.getState();
  assert.equal(errState.status, 'error');
  assert.equal(errState.isPlaying, false);
  assert.equal(errState.isPaused, false);
  assert.equal(errState.page, 1);
  assert.equal(errState.paragraphIndex, 0);
  assert.equal(errState.fragmentIndex, 2);
  assert.equal(errState.error?.message, 'La lecture vocale a été interrompue.');

  // Wait longer than old fallback timers: MUST NOT advance silently!
  await wait(500);
  assert.equal(controller.getState().page, 1);
  assert.equal(controller.getState().paragraphIndex, 0);
  assert.equal(controller.getState().status, 'error');

  // Retry resumes at preserved page=1, paragraph=0, fragment=2
  controller.retry();
  await wait(80);
  const retryState = controller.getState();
  assert.equal(retryState.status, 'playing');
  assert.equal(retryState.page, 1);
  assert.equal(retryState.paragraphIndex, 0);
  assert.equal(engine.lastParams?.startChunkIndex, 2);

  controller.dispose();
});

test('stale onEnd and onError events from superseded sessions or stopped playback are ignored', async () => {
  const engine = new MockTTSEngine();
  const controller = new ContinuousPlaybackEngine(engine, { readingConfig: { useLegacyTransitionDelay: true } });
  const docA = makeTestDoc('doc-A');
  const docB = makeTestDoc('doc-B');

  controller.start(docA, sampleVoiceA, 1, 0, 1.15, 0.85);
  await wait(80);
  const session1Params = engine.lastParams!;
  const session1Events = engine.lastEvents!;

  // Switch document (invalidates session 1)
  controller.start(docB, sampleVoiceB, 1, 1, 1.25, 0.8);
  await wait(80);
  const stateAfterSwitch = controller.getState();
  assert.equal(stateAfterSwitch.documentId, 'doc-B');
  assert.equal(stateAfterSwitch.paragraphIndex, 1);

  // Late onEnd / onError from doc-A session MUST NOT affect doc-B
  engine.emitEnd(session1Params, session1Events);
  engine.emitError('synthesis-failed', 0, session1Params, session1Events);
  await wait(330);

  const stateLater = controller.getState();
  assert.equal(stateLater.documentId, 'doc-B');
  assert.equal(stateLater.paragraphIndex, 1);
  assert.equal(stateLater.status, 'playing');
  assert.equal(stateLater.error, null);

  // Stop playback and emit late onEnd -> MUST remain stopped and NOT restart
  const session2Params = engine.lastParams!;
  const session2Events = engine.lastEvents!;
  controller.stop();
  assert.equal(controller.getState().status, 'stopped');

  engine.emitEnd(session2Params, session2Events);
  await wait(330);
  assert.equal(controller.getState().status, 'stopped');
  assert.equal(controller.getState().isPlaying, false);

  controller.dispose();
});

test('pause/resume, rapid clicks, voice change, speed change, and navigation invalidate cleanly', async () => {
  const engine = new MockTTSEngine();
  const controller = new ContinuousPlaybackEngine(engine, { readingConfig: { useLegacyTransitionDelay: true } });
  const doc = makeTestDoc('doc-nav');

  // Rapid Play -> Pause before 50ms start timer fires
  controller.start(doc, sampleVoiceA, 1, 0, 1.0, 0.85);
  controller.pause();
  await wait(100);
  let st = controller.getState();
  assert.equal(st.status, 'paused');
  assert.equal(st.isPaused, true);
  assert.equal(engine.calls.filter((c) => c.action === 'play').length, 0);

  // Resume starts cleanly
  controller.resume();
  await wait(80);
  st = controller.getState();
  assert.equal(st.status, 'playing');
  assert.equal(st.isPaused, false);
  assert.equal(engine.calls.filter((c) => c.action === 'play').length, 1);

  // Progress to chunk 1, then pause & resume repeatedly
  engine.emitProgress(1);
  controller.pause();
  assert.equal(controller.getState().status, 'paused');
  await wait(350);
  assert.equal(controller.getState().paragraphIndex, 0);

  controller.resume();
  assert.equal(controller.getState().status, 'playing');
  assert.equal(controller.getState().fragmentIndex, 1);

  // Voice change mid-playback invalidates prior session and keeps fragmentIndex=1
  const beforeVoiceSession = controller.getState().sessionId;
  controller.setVoice(sampleVoiceB);
  await wait(80);
  st = controller.getState();
  assert.notEqual(st.sessionId, beforeVoiceSession);
  assert.equal(st.fragmentIndex, 1);
  assert.equal(engine.lastParams?.voiceId, 'voice-b');
  assert.equal(engine.lastParams?.startChunkIndex, 1);

  // Speed change mid-playback invalidates prior session and keeps fragmentIndex=1
  const beforeSpeedSession = controller.getState().sessionId;
  controller.setSpeed(1.5);
  await wait(80);
  st = controller.getState();
  assert.notEqual(st.sessionId, beforeSpeedSession);
  assert.equal(st.speed, 1.5);
  assert.equal(engine.lastParams?.startChunkIndex, 1);

  // Forward / backward navigation
  controller.nextParagraph();
  await wait(80);
  assert.equal(controller.getState().paragraphIndex, 1);

  controller.previousParagraph();
  await wait(80);
  assert.equal(controller.getState().paragraphIndex, 0);

  controller.jumpToPage(3, 0);
  await wait(80);
  assert.equal(controller.getState().page, 3);
  assert.equal(controller.getState().paragraphIndex, 0);

  controller.dispose();
});

test('speakChunked reports unavailable error when speechSynthesis is absent and classifies Web Speech errors', async () => {
  const errMissing = await new Promise<{ code: string }>((resolve) => {
    speakChunked({
      text: 'Bonjour HolPDF.',
      onEnd: () => resolve({ code: 'unexpected-end' }),
      onError: (err) => resolve(err),
    });
  });
  assert.equal(errMissing.code, 'unavailable');

  assert.equal(classifySpeechError({ error: 'network' }).code, 'network');
  assert.equal(classifySpeechError({ error: 'voice-unavailable' }).code, 'voice-unavailable');
  assert.equal(classifySpeechError({ error: 'language-unavailable' }).code, 'language-unavailable');
  assert.equal(classifySpeechError({ error: 'audio-busy' }).code, 'audio-busy');
  assert.equal(classifySpeechError({ error: 'audio-hardware' }).code, 'audio-hardware');
  assert.equal(classifySpeechError({ error: 'interrupted' }).code, 'interrupted');
  assert.equal(classifySpeechError({ error: 'canceled' }).code, 'canceled');
  assert.equal(classifySpeechError({ error: 'synthesis-failed' }).code, 'synthesis-failed');
});

test('BrowserEngine with mocked Web Speech API waits for real onstart and restarts at interrupted chunk when native pause drops', async () => {
  const spokenUtterances: Array<{
    text: string;
    onstart?: (() => void) | null;
    onend?: (() => void) | null;
    onerror?: ((e: any) => void) | null;
  }> = [];
  const synthState = { speaking: false, pending: false, paused: false };

  class MockUtterance {
    text: string;
    lang = '';
    rate = 1;
    pitch = 1;
    volume = 1;
    voice: unknown = null;
    onstart: (() => void) | null = null;
    onend: (() => void) | null = null;
    onerror: ((e: any) => void) | null = null;
    constructor(text: string) {
      this.text = text;
    }
  }

  const prevWindow = (globalThis as any).window;
  const prevUtterance = (globalThis as any).SpeechSynthesisUtterance;

  (globalThis as any).SpeechSynthesisUtterance = MockUtterance;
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
        synthState.pending = false;
        synthState.paused = false;
      },
      pause: () => {
        synthState.paused = true;
      },
      resume: () => {
        synthState.paused = false;
      },
      speak: (utt: any) => {
        synthState.speaking = true;
        spokenUtterances.push(utt);
      },
    },
  };

  try {
    const engine = new BrowserEngine();
    const eventsLog: string[] = [];

    engine.play(
      {
        text: 'Première phrase suffisamment longue pour former un premier fragment. Deuxième phrase suffisamment longue pour former un deuxième fragment.',
        voiceId: 'default',
        language: 'fr-FR',
        speed: 1,
        volume: 0.9,
        sessionId: 1,
        fragmentId: 'f1',
      },
      {
        onStart: (info) => eventsLog.push(`start:${info.chunkIndex}`),
        onProgress: (info) => eventsLog.push(`progress:${info.chunkIndex}`),
        onEnd: () => eventsLog.push('end'),
        onError: (err) => eventsLog.push(`error:${err.code}`),
      }
    );

    // Preparing chunk 0 must NOT emit onStart/onProgress before native utterance.onstart
    assert.equal(spokenUtterances.length, 1);
    assert.deepEqual(eventsLog, []);

    // Native utterance.onstart confirms audible speech
    spokenUtterances[0].onstart?.();
    assert.deepEqual(eventsLog, ['start:0', 'progress:0']);

    // Finish chunk 0 -> chunk 1 utterance is queued, progress:1 waits for chunk 1 onstart
    spokenUtterances[0].onend?.();
    assert.equal(spokenUtterances.length, 2);
    assert.deepEqual(eventsLog, ['start:0', 'progress:0']);

    spokenUtterances[1].onstart?.();
    assert.deepEqual(eventsLog, ['start:0', 'progress:0', 'progress:1']);

    // Pause, then simulate browser dropping native paused state before resume
    engine.pause();
    synthState.paused = false;
    synthState.speaking = false;

    engine.resume();
    // Should restart at chunk 1 instead of chunk 0 or losing progress
    assert.equal(spokenUtterances.length, 3);
    assert.equal(spokenUtterances[2].text, spokenUtterances[1].text);

    spokenUtterances[2].onstart?.();
    // Unexpected interrupted error must fire onError (not silently advance)
    spokenUtterances[2].onerror?.({ error: 'interrupted' });
    assert.equal(eventsLog[eventsLog.length - 1], 'error:interrupted');

    engine.dispose();
  } finally {
    (globalThis as any).window = prevWindow;
    (globalThis as any).SpeechSynthesisUtterance = prevUtterance;
  }
});

test('Phase 1.1 #1: pause during 280 ms transition between two paragraphs advances to paragraph 1 on resume without repeating paragraph 0', async () => {
  const engine = new MockTTSEngine();
  const controller = new ContinuousPlaybackEngine(engine, { readingConfig: { useLegacyTransitionDelay: true } });
  const doc = makeTestDoc('doc-pause-gap');

  controller.start(doc, sampleVoiceA, 1, 0, 1.0, 0.9);
  await wait(80);
  assert.equal(controller.getState().paragraphIndex, 0);
  assert.equal(controller.getState().status, 'playing');

  // Paragraph 0 finishes -> 280 ms timer begins
  engine.emitEnd();
  await wait(80);

  // User pauses inside the 280 ms gap
  controller.pause();
  let st = controller.getState();
  assert.equal(st.status, 'paused');
  assert.equal(st.isPaused, true);
  assert.equal(st.paragraphIndex, 0);

  // Wait beyond 280 ms while paused -> must NOT advance while paused
  await wait(350);
  assert.equal(controller.getState().status, 'paused');
  assert.equal(controller.getState().paragraphIndex, 0);
  assert.equal(engine.calls.filter((c) => c.action === 'play').length, 1);

  // Resume -> must advance directly to paragraph 1 and NOT replay paragraph 0
  controller.resume();
  await wait(50);
  st = controller.getState();
  assert.equal(st.status, 'playing');
  assert.equal(st.page, 1);
  assert.equal(st.paragraphIndex, 1);

  const playCalls = engine.calls.filter((c) => c.action === 'play');
  assert.equal(playCalls.length, 2);
  assert.equal(playCalls[1].params?.text, 'Deuxième paragraphe de test.');

  controller.dispose();
});

test('Phase 1.1 #2: pause during transition between two pages holds page 1 until resume then commits page 3', async () => {
  const engine = new MockTTSEngine();
  const controller = new ContinuousPlaybackEngine(engine, { readingConfig: { useLegacyTransitionDelay: true } });
  const doc = makeTestDoc('doc-pause-page-gap');
  const pageChanges: number[] = [];
  const clearPageCb = controller.setPageChangeCallback((p) => pageChanges.push(p));

  // Start at last paragraph of page 1 (index 1); page 2 has no text, next readable is page 3
  controller.start(doc, sampleVoiceA, 1, 1, 1.0, 0.9);
  await wait(80);
  assert.equal(controller.getState().page, 1);
  assert.equal(controller.getState().paragraphIndex, 1);

  engine.emitEnd();
  await wait(80);
  controller.pause();

  // While paused, page stays 1 and pageChangeCallback must not fire prematurely
  await wait(350);
  assert.equal(controller.getState().status, 'paused');
  assert.equal(controller.getState().page, 1);
  assert.deepEqual(pageChanges, []);

  // Resume commits transition to page 3 paragraph 0
  controller.resume();
  await wait(50);
  const st = controller.getState();
  assert.equal(st.status, 'playing');
  assert.equal(st.page, 3);
  assert.equal(st.paragraphIndex, 0);
  assert.deepEqual(pageChanges, [3]);
  assert.equal(engine.lastParams?.text, 'Paragraphe final de la page 3.');

  clearPageCb();
  controller.dispose();
});

test('Phase 1.1 #3: stop during a confirmed transition clears pending advance and never advances', async () => {
  const engine = new MockTTSEngine();
  const controller = new ContinuousPlaybackEngine(engine, { readingConfig: { useLegacyTransitionDelay: true } });
  const doc = makeTestDoc('doc-stop-gap');

  controller.start(doc, sampleVoiceA, 1, 0, 1.0, 0.9);
  await wait(80);
  assert.equal(engine.calls.filter((c) => c.action === 'play').length, 1);

  engine.emitEnd();
  await wait(80);
  controller.stop();

  await wait(350);
  const st = controller.getState();
  assert.equal(st.status, 'stopped');
  assert.equal(st.isPlaying, false);
  assert.equal(st.paragraphIndex, 0);
  assert.equal(engine.calls.filter((c) => c.action === 'play').length, 1);

  // Subsequent resume on a stopped controller must stay stopped
  controller.resume();
  await wait(50);
  assert.equal(controller.getState().status, 'stopped');
  assert.equal(engine.calls.filter((c) => c.action === 'play').length, 1);

  controller.dispose();
});

test('Phase 1.1 #4: double pause and double resume during a transition execute the transition once', async () => {
  const engine = new MockTTSEngine();
  const controller = new ContinuousPlaybackEngine(engine, { readingConfig: { useLegacyTransitionDelay: true } });
  const doc = makeTestDoc('doc-double-pause-resume');

  controller.start(doc, sampleVoiceA, 1, 0, 1.0, 0.9);
  await wait(80);

  engine.emitEnd();
  await wait(60);

  controller.pause();
  controller.pause();
  assert.equal(controller.getState().status, 'paused');

  await wait(320);
  assert.equal(controller.getState().paragraphIndex, 0);
  assert.equal(engine.calls.filter((c) => c.action === 'play').length, 1);

  controller.resume();
  controller.resume();
  await wait(80);

  const st = controller.getState();
  assert.equal(st.status, 'playing');
  assert.equal(st.page, 1);
  assert.equal(st.paragraphIndex, 1);
  assert.equal(engine.calls.filter((c) => c.action === 'play').length, 2);

  controller.dispose();
});

test('Phase 1.1 #5: state stays loading with isPlaying false before real onstart and switches to playing only on onstart', async () => {
  const engine = new MockTTSEngine();
  engine.autoStart = false;
  const controller = new ContinuousPlaybackEngine(engine, { readingConfig: { useLegacyTransitionDelay: true } });
  const doc = makeTestDoc('doc-loading-state');
  const observedStatuses: Array<{ status: string; isPlaying: boolean }> = [];
  const unsubscribe = controller.subscribe((s) => {
    observedStatuses.push({ status: s.status, isPlaying: s.isPlaying });
  });

  controller.start(doc, sampleVoiceA, 1, 0, 1.0, 0.9);
  assert.equal(controller.getState().status, 'loading');
  assert.equal(controller.getState().isPlaying, false);

  await wait(80);
  // engine.play was invoked, but autoStart=false so real onStart has NOT fired yet
  assert.equal(engine.calls.filter((c) => c.action === 'play').length, 1);
  assert.equal(controller.getState().status, 'loading');
  assert.equal(controller.getState().isPlaying, false);
  assert.ok(observedStatuses.every((entry) => entry.isPlaying === false));

  // Real onStart fires -> becomes playing
  engine.lastEvents?.onStart?.({
    sessionId: engine.lastParams!.sessionId,
    fragmentId: engine.lastParams!.fragmentId,
    chunkIndex: 0,
    totalChunks: 2,
  });

  assert.equal(controller.getState().status, 'playing');
  assert.equal(controller.getState().isPlaying, true);

  // Also check incomplete-browser fallback in BrowserEngine: onend without prior onstart still emits start + end
  const spoken: Array<{ onstart: (() => void) | null; onend: (() => void) | null }> = [];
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
    const browserEngine = new BrowserEngine();
    const log: string[] = [];
    browserEngine.play(
      {
        text: 'Phrase unique.',
        voiceId: 'default',
        language: 'fr-FR',
        speed: 1,
        volume: 1,
        sessionId: 9,
        fragmentId: 'f9',
      },
      {
        onStart: () => log.push('start'),
        onProgress: () => log.push('progress'),
        onEnd: () => log.push('end'),
      }
    );
    assert.deepEqual(log, []);
    spoken[0].onend?.();
    assert.deepEqual(log, ['start', 'progress', 'end']);
    browserEngine.dispose();
  } finally {
    (globalThis as any).window = prevWindow;
    (globalThis as any).SpeechSynthesisUtterance = prevUtt;
  }

  unsubscribe();
  controller.dispose();
});

test('Phase 1.1 #6: synthesis error before onstart preserves fragment index, enters error state, and retry recovers cleanly', async () => {
  const engine = new MockTTSEngine();
  engine.autoStart = false;
  const controller = new ContinuousPlaybackEngine(engine, { readingConfig: { useLegacyTransitionDelay: true } });
  const doc = makeTestDoc('doc-err-before-start');

  controller.start(doc, sampleVoiceA, 1, 0, 1.0, 0.9);
  await wait(80);
  assert.equal(controller.getState().status, 'loading');
  assert.equal(controller.getState().isPlaying, false);

  // Error arrives BEFORE onStart
  engine.emitError('synthesis-failed', 0);
  let st = controller.getState();
  assert.equal(st.status, 'error');
  assert.equal(st.isPlaying, false);
  assert.equal(st.page, 1);
  assert.equal(st.paragraphIndex, 0);
  assert.equal(st.fragmentIndex, 0);

  // Wait to ensure no silent advance
  await wait(350);
  assert.equal(controller.getState().status, 'error');
  assert.equal(controller.getState().paragraphIndex, 0);

  // Retry succeeds when real onStart arrives
  engine.autoStart = true;
  controller.retry();
  await wait(80);
  st = controller.getState();
  assert.equal(st.status, 'playing');
  assert.equal(st.isPlaying, true);
  assert.equal(st.paragraphIndex, 0);
  assert.equal(engine.lastParams?.startChunkIndex, 0);

  controller.dispose();
});

test('Phase 1.1 #7: late onEnd or onError received during pause preserves consistency and avoids replay', async () => {
  const engine = new MockTTSEngine();
  const controller = new ContinuousPlaybackEngine(engine, { readingConfig: { useLegacyTransitionDelay: true } });
  const doc = makeTestDoc('doc-late-paused');

  controller.start(doc, sampleVoiceA, 1, 0, 1.0, 0.9);
  await wait(80);
  const p0Params = engine.lastParams!;
  const p0Events = engine.lastEvents!;

  // Pause mid-paragraph 0
  controller.pause();
  assert.equal(controller.getState().status, 'paused');

  // Late onEnd from active fragment arrives while paused -> queues pendingAdvance
  engine.emitEnd(p0Params, p0Events);
  assert.equal(controller.getState().status, 'paused');
  assert.equal(controller.getState().paragraphIndex, 0);

  // Resume advances straight to paragraph 1 (does not repeat paragraph 0)
  controller.resume();
  await wait(50);
  assert.equal(controller.getState().status, 'playing');
  assert.equal(controller.getState().paragraphIndex, 1);

  // Now pause mid-paragraph 1 at chunk 1, then receive canceled error -> stays paused at fragment 1
  engine.emitProgress(1);
  const p1Params = engine.lastParams!;
  const p1Events = engine.lastEvents!;
  controller.pause();
  engine.emitError('canceled', 1, p1Params, p1Events);
  assert.equal(controller.getState().status, 'paused');
  assert.equal(controller.getState().fragmentIndex, 1);

  // Resume restarts at paragraph 1 chunk 1
  controller.resume();
  await wait(50);
  assert.equal(controller.getState().status, 'playing');
  assert.equal(controller.getState().paragraphIndex, 1);
  assert.equal(engine.lastParams?.startChunkIndex, 1);

  // Pause again, then hardware/network error arrives -> transitions to error at preserved fragment 1
  const p1RetryParams = engine.lastParams!;
  const p1RetryEvents = engine.lastEvents!;
  controller.pause();
  engine.emitError('network', 1, p1RetryParams, p1RetryEvents);
  assert.equal(controller.getState().status, 'error');
  assert.equal(controller.getState().paragraphIndex, 1);
  assert.equal(controller.getState().fragmentIndex, 1);

  controller.dispose();
});

test('Phase 1.1 #8: voice change after confirmed end of paragraph commits next paragraph with new voice without repeating finished paragraph', async () => {
  const engine = new MockTTSEngine();
  const controller = new ContinuousPlaybackEngine(engine, { readingConfig: { useLegacyTransitionDelay: true } });
  const doc = makeTestDoc('doc-voice-after-end');

  // Case A: voice change while paused during 280 ms transition
  controller.start(doc, sampleVoiceA, 1, 0, 1.0, 0.9);
  await wait(80);
  engine.emitEnd();
  await wait(60);
  controller.pause();
  controller.setVoice(sampleVoiceB);
  assert.equal(controller.getState().status, 'paused');

  controller.resume();
  await wait(50);
  assert.equal(controller.getState().status, 'playing');
  assert.equal(controller.getState().paragraphIndex, 1);
  assert.equal(engine.lastParams?.voiceId, 'voice-b');
  assert.equal(engine.lastParams?.text, 'Deuxième paragraphe de test.');

  // Case B: voice change directly during active 280 ms transition to page 3
  engine.emitEnd();
  await wait(60);
  controller.setVoice(sampleVoiceA);
  await wait(80);
  assert.equal(controller.getState().status, 'playing');
  assert.equal(controller.getState().page, 3);
  assert.equal(controller.getState().paragraphIndex, 0);
  assert.equal(engine.lastParams?.voiceId, 'voice-a');
  assert.equal(engine.lastParams?.text, 'Paragraphe final de la page 3.');

  controller.dispose();
});

test('Phase 1.1 #9: absence of repetition across paragraph and page transitions with pauses', async () => {
  const engine = new MockTTSEngine();
  const controller = new ContinuousPlaybackEngine(engine, { readingConfig: { useLegacyTransitionDelay: true } });
  const doc = makeTestDoc('doc-no-repeat');
  const playedPositions: string[] = [];

  const origPlay = engine.play.bind(engine);
  engine.play = (params, events) => {
    const st = controller.getState();
    playedPositions.push(`${st.page}:${st.paragraphIndex}`);
    origPlay(params, events);
  };

  controller.start(doc, sampleVoiceA, 1, 0, 1.0, 0.9);
  await wait(80);

  // Pause inside gap between paragraph 0 and 1
  engine.emitEnd();
  await wait(60);
  controller.pause();
  await wait(300);
  controller.resume();
  await wait(80);

  // Pause inside gap between page 1 and page 3
  engine.emitEnd();
  await wait(60);
  controller.pause();
  await wait(300);
  controller.resume();
  await wait(80);

  engine.emitEnd();
  await wait(320);

  assert.equal(controller.getState().status, 'completed');
  assert.deepEqual(playedPositions, ['1:0', '1:1', '3:0']);

  controller.dispose();
});

test('Phase 1.1 #10: absence of double advancement under duplicate onEnd, rapid resume, speed change, and nextParagraph', async () => {
  const engine = new MockTTSEngine();
  const controller = new ContinuousPlaybackEngine(engine, { readingConfig: { useLegacyTransitionDelay: true } });
  const doc: DocumentItem = {
    ...makeTestDoc('doc-no-double-advance'),
    pagesCount: 1,
    pages: [
      {
        chapter: 'Chapitre 1',
        chapterTitle: 'Page 1',
        chapterSubtitle: '',
        page: 1,
        paragraphs: [
          { id: 'p0', text: 'Paragraphe zéro.' },
          { id: 'p1', text: 'Paragraphe un.' },
          { id: 'p2', text: 'Paragraphe deux.' },
          { id: 'p3', text: 'Paragraphe trois.' },
        ],
      },
    ],
  };

  controller.start(doc, sampleVoiceA, 1, 0, 1.0, 0.9);
  await wait(80);

  // Duplicate onEnd + pause + multiple resume must advance from 0 -> 1 only
  const p0Params = engine.lastParams!;
  const p0Events = engine.lastEvents!;
  engine.emitEnd(p0Params, p0Events);
  engine.emitEnd(p0Params, p0Events);
  await wait(60);
  controller.pause();
  controller.resume();
  controller.resume();
  await wait(320);

  assert.equal(controller.getState().paragraphIndex, 1);
  assert.equal(engine.lastParams?.text, 'Paragraphe un.');

  // Speed change during 280 ms transition advances 1 -> 2 only (never jumps to 3)
  engine.emitEnd();
  await wait(60);
  controller.setSpeed(1.4);
  await wait(320);

  assert.equal(controller.getState().paragraphIndex, 2);
  assert.equal(engine.lastParams?.text, 'Paragraphe deux.');

  // nextParagraph during 280 ms transition advances 2 -> 3 only
  engine.emitEnd();
  await wait(60);
  controller.nextParagraph();
  await wait(320);

  assert.equal(controller.getState().paragraphIndex, 3);
  assert.equal(engine.lastParams?.text, 'Paragraphe trois.');

  controller.dispose();
});

