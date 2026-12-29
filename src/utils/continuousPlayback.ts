import { VoiceOption, DocumentItem } from '../types';
import { getDocumentPageContent } from './documentPages';
import { getDefaultVoiceOption } from './browserVoices';
import {
  resolveVoiceOptionForPlayback,
  VOICE_UNAVAILABLE_MESSAGE,
} from './voices/voiceRecommendation';
import { loadStoredProfile } from './profileStorage';
import { BrowserEngine } from './tts/BrowserEngine';
import type { TTSEngine, TTSErrorCode } from './tts/engine';
import {
  type CancellationReason,
  classifyStartupLatency,
  playbackDiagnostics,
  type StartupLatencyClass,
} from './tts/playbackDiagnostics';
import {
  computeParagraphTransitionDelayMs,
  detectMarginSkipReason,
  getNaturalReadingConfig,
  mergeNaturalReadingConfig,
  NaturalReadingConfig,
  ParagraphReadingPlan,
  planParagraphForReading,
} from './reading';
import { segmentParagraphForRemoteTTS } from './tts/remote/RemoteTextSegmenter';

export type PlaybackStatus =
  | 'idle'
  | 'loading'
  | 'playing'
  | 'paused'
  | 'stopped'
  | 'error'
  | 'completed';

export interface ContinuousPlaybackError {
  code: TTSErrorCode;
  message: string;
  recoverable: boolean;
  unavailableVoiceId?: string | null;
  suggestedAlternatives?: VoiceOption[];
}

export interface PendingAdvance {
  fromPage: number;
  fromParagraphIndex: number;
  targetPage: number;
  targetParagraphIndex: number;
  pageChanged: boolean;
}

export interface ContinuousPlaybackState {
  status: PlaybackStatus;
  isPlaying: boolean;
  isPaused: boolean;
  sessionId: number;
  documentId: string | null;
  page: number;
  paragraphIndex: number;
  fragmentIndex: number;
  totalParagraphs: number;
  totalPages: number;
  speed: number;
  progressPercent: number;
  isSlowVoiceStartup: boolean;
  startupLatencyClass: StartupLatencyClass | null;
  error: ContinuousPlaybackError | null;
}

type PlaybackListener = (state: ContinuousPlaybackState) => void;

const INTERRUPTED_MESSAGE = 'La lecture vocale a été interrompue.';

export class ContinuousPlaybackEngine {
  private engine: TTSEngine;
  private document: DocumentItem | null = null;
  private totalPages = 28;
  private currentPage = 1;
  private currentParagraphIndex = 0;
  private currentFragmentIndex = 0;
  private voice: VoiceOption | null = null;
  private speed = 1.15;
  private volume = 0.85;

  private status: PlaybackStatus = 'idle';
  private error: ContinuousPlaybackError | null = null;

  private sessionCounter = 0;
  private activeSessionId = 0;
  private fragmentSeq = 0;
  private activeFragmentId = '';
  private fragmentSettled = false;
  private engineStartedForCurrentFragment = false;

  private pendingAdvance: PendingAdvance | null = null;
  private needsRestartOnResume = false;
  private readingConfigOverrides?: Partial<NaturalReadingConfig>;
  private currentPlan: ParagraphReadingPlan | null = null;

  private listeners: PlaybackListener[] = [];
  private startTimer: ReturnType<typeof setTimeout> | null = null;
  private nextParagraphTimer: ReturnType<typeof setTimeout> | null = null;
  private slowStartupTimer: ReturnType<typeof setTimeout> | null = null;
  private speechCheckInterval: ReturnType<typeof setInterval> | null = null;
  private onPageChangedExternal?: (page: number) => void;

  private isSlowVoiceStartup = false;
  private startupLatencyClass: StartupLatencyClass | null = null;
  private speakRequestedAtMs: number | null = null;
  private lastTransitionPlannedPauseMs: number | null = null;
  private isAdvancing = false;
  private activeUserId: string | null = null;
  private needsFastStartFragment = true;

  constructor(engine?: TTSEngine, options?: { readingConfig?: Partial<NaturalReadingConfig> }) {
    this.engine = engine || new BrowserEngine();
    this.readingConfigOverrides = options?.readingConfig;
  }

  public getEngine(): TTSEngine {
    return this.engine;
  }

  public setActiveUserId(userId: string | null): void {
    this.activeUserId = userId;
    const maybeRemote = this.engine as TTSEngine & {
      setContext?: (ctx: { userId?: string | null; documentId?: string | null }) => void;
    };
    maybeRemote.setContext?.({
      userId,
      documentId: this.document?.id ?? null,
    });
  }

  public setReadingConfig(overrides?: Partial<NaturalReadingConfig>): void {
    this.readingConfigOverrides = overrides;
    this.currentPlan = null;
  }

  public getCurrentPlan(): ParagraphReadingPlan | null {
    return this.currentPlan;
  }

  private getResolvedReadingConfig(): NaturalReadingConfig {
    return mergeNaturalReadingConfig(getNaturalReadingConfig(), this.readingConfigOverrides);
  }

  public setEngine(nextEngine: TTSEngine): void {
    const previousEngine = this.engine;
    this.invalidateActiveSession('superseded');
    this.stopWatchdog();
    if (previousEngine && previousEngine !== nextEngine) {
      previousEngine.dispose();
    }
    this.engine = nextEngine;
    this.status = 'stopped';
    this.error = null;
    this.notify();
  }

  public subscribe(fn: PlaybackListener): () => void {
    this.listeners.push(fn);
    fn(this.getState());
    return () => {
      this.listeners = this.listeners.filter((l) => l !== fn);
    };
  }

  public setPageChangeCallback(fn?: (page: number) => void): () => void {
    this.onPageChangedExternal = fn;
    return () => {
      if (this.onPageChangedExternal === fn) {
        this.onPageChangedExternal = undefined;
      }
    };
  }

  public getState(): ContinuousPlaybackState {
    const pageContent = this.document
      ? getDocumentPageContent(this.document, this.currentPage)
      : null;
    const totalParas = pageContent ? pageContent.paragraphs.length : 1;

    const pageWeight = 100 / Math.max(1, this.totalPages);
    const inPageFraction = totalParas > 0 ? this.currentParagraphIndex / totalParas : 0;
    const progressPercent = Math.min(
      100,
      Math.round((this.currentPage - 1 + inPageFraction) * pageWeight)
    );

    // isPlaying is true only when actively speaking or paused inside an active playback session
    // Never true while status === 'loading' or 'error'.
    const isPlaying = this.status === 'playing' || this.status === 'paused';
    const isPaused = this.status === 'paused';

    return {
      status: this.status,
      isPlaying,
      isPaused,
      sessionId: this.activeSessionId,
      documentId: this.document ? this.document.id : null,
      page: this.currentPage,
      paragraphIndex: this.currentParagraphIndex,
      fragmentIndex: this.currentFragmentIndex,
      totalParagraphs: totalParas,
      totalPages: this.totalPages,
      speed: this.speed,
      progressPercent,
      isSlowVoiceStartup: this.isSlowVoiceStartup,
      startupLatencyClass: this.startupLatencyClass,
      error: this.error,
    };
  }

  private notify() {
    const state = this.getState();
    this.listeners.forEach((fn) => {
      try {
        fn(state);
      } catch (err) {
        console.error('Error in playback listener:', err);
      }
    });
  }

  private clearSlowStartupTimer() {
    if (this.slowStartupTimer !== null) {
      clearTimeout(this.slowStartupTimer);
      this.slowStartupTimer = null;
    }
  }

  private clearTimers() {
    if (this.startTimer !== null) {
      clearTimeout(this.startTimer);
      this.startTimer = null;
    }
    if (this.nextParagraphTimer !== null) {
      clearTimeout(this.nextParagraphTimer);
      this.nextParagraphTimer = null;
    }
    this.clearSlowStartupTimer();
  }

  private invalidateActiveSession(reason: CancellationReason = 'superseded'): number {
    this.sessionCounter += 1;
    this.activeSessionId = this.sessionCounter;
    this.activeFragmentId = '';
    this.fragmentSettled = false;
    this.isAdvancing = false;
    this.engineStartedForCurrentFragment = false;
    this.pendingAdvance = null;
    this.needsRestartOnResume = false;
    this.currentPlan = null;
    this.isSlowVoiceStartup = false;
    this.startupLatencyClass = null;
    this.speakRequestedAtMs = null;
    this.lastTransitionPlannedPauseMs = null;
    this.clearTimers();
    this.engine.stop(reason);
    return this.activeSessionId;
  }

  /**
   * Synchronizes active voice with stored user profile when needed without silently replacing missing voices.
   */
  private syncVoiceFromProfile() {
    if (this.engine.type === 'remote') {
      // Preserve explicit HolPdf remote voice IDs without falling back to browser catalog.
      return;
    }
    try {
      const profile = loadStoredProfile();
      if (profile?.currentVoiceId && profile.currentVoiceId !== 'default') {
        if (!this.voice || this.voice.id === 'default') {
          const { voiceOption } = resolveVoiceOptionForPlayback({
            explicitVoiceId: profile.currentVoiceId,
            targetLanguage: null,
          });
          if (voiceOption) {
            this.voice = voiceOption;
          } else {
            this.voice = {
              id: profile.currentVoiceId,
              name: profile.currentVoiceId,
              tone: 'Standard',
              engine: 'browser',
              isPremiumOnly: false,
              isGeminiHd: false,
              language: 'fr-FR',
              rate: 1,
              pitch: 1,
            };
          }
        }
      } else if (!this.voice) {
        const { voiceOption } = resolveVoiceOptionForPlayback({
          selectionMode: 'automatic',
        });
        this.voice = voiceOption || getDefaultVoiceOption();
      }
    } catch {
      if (!this.voice) {
        this.voice = getDefaultVoiceOption();
      }
    }
  }

  private applyPendingAdvance(pending: PendingAdvance) {
    this.currentPage = pending.targetPage;
    this.currentParagraphIndex = pending.targetParagraphIndex;
    this.currentFragmentIndex = 0;
    if (pending.pageChanged) {
      this.onPageChangedExternal?.(this.currentPage);
    }
  }

  /**
   * Set voice directly from UI components
   */
  public setVoice(voice: VoiceOption) {
    const previousVoiceId = this.voice?.id;
    this.voice = voice;

    if (previousVoiceId === voice.id && this.status !== 'error') {
      return;
    }

    if (
      this.status === 'error' &&
      this.document &&
      (this.error?.code === 'voice-unavailable' || this.error?.code === 'language-unavailable')
    ) {
      this.error = null;
      this.retry();
      return;
    }

    if (this.status === 'paused') {
      // Preserve position & pendingAdvance while paused; restart cleanly on next resume()
      if (!this.pendingAdvance && this.engineStartedForCurrentFragment) {
        this.needsRestartOnResume = true;
        this.engineStartedForCurrentFragment = false;
        this.engine.stop('voice-change');
      }
      this.notify();
      return;
    }

    if (this.status === 'playing' || this.status === 'loading') {
      const pending = this.pendingAdvance;
      if (pending) {
        // Previous paragraph already finished: commit transition to next paragraph/page instead of repeating
        const newSessionId = this.invalidateActiveSession('voice-change');
        this.applyPendingAdvance(pending);
        this.error = null;
        this.status = 'loading';
        this.notify();
        this.scheduleStartCurrent(newSessionId, 0, 50);
        return;
      }

      const preservedFragment = this.currentFragmentIndex;
      const newSessionId = this.invalidateActiveSession('voice-change');
      this.error = null;
      this.status = 'loading';
      this.notify();

      this.scheduleStartCurrent(newSessionId, preservedFragment, 50);
    } else {
      this.notify();
    }
  }

  private scheduleStartCurrent(
    expectedSessionId: number,
    startFragmentIndex: number,
    delayMs: number = 50
  ) {
    this.clearTimers();
    if (this.engine.type === 'remote' && delayMs <= 50) {
      // Fast start: dispatch immediately without artificial 50ms delay on remote engines
      if (
        expectedSessionId === this.activeSessionId &&
        (this.status === 'loading' || this.status === 'playing')
      ) {
        this.speakCurrent(startFragmentIndex, expectedSessionId);
      }
      return;
    }
    this.startTimer = setTimeout(() => {
      this.startTimer = null;
      if (
        expectedSessionId === this.activeSessionId &&
        (this.status === 'loading' || this.status === 'playing')
      ) {
        this.speakCurrent(startFragmentIndex, expectedSessionId);
      }
    }, delayMs);
  }

  /**
   * Start continuous reading for a document at a given page & paragraph
   */
  public start(
    document: DocumentItem,
    voice: VoiceOption,
    page: number = 1,
    paragraphIdx: number = 0,
    speed: number = 1.15,
    volume: number = 0.85
  ) {
    const reason: CancellationReason =
      this.document && this.document.id !== document.id ? 'document-change' : 'superseded';
    const newSessionId = this.invalidateActiveSession(reason);
    this.stopWatchdog();

    this.document = document;
    this.totalPages = document.pagesCount || 28;
    this.voice = voice;
    this.syncVoiceFromProfile();

    this.speed = speed;
    this.volume = Math.max(0, Math.min(1, volume));
    this.currentPage = Math.max(1, Math.min(page, this.totalPages));
    this.currentParagraphIndex = Math.max(0, paragraphIdx);
    this.currentFragmentIndex = 0;
    this.needsFastStartFragment = true;

    this.error = null;
    this.status = 'loading';
    this.notify();

    if (this.engine.type === 'remote') {
      const maybeRemote = this.engine as TTSEngine & {
        prepareAudioFromUserGesture?: () => void;
      };
      maybeRemote.prepareAudioFromUserGesture?.();
    }

    this.startWatchdog();
    this.scheduleStartCurrent(newSessionId, 0, 50);
  }

  /**
   * Retry speaking from the exact page, paragraph, and confirmed/interrupted fragment
   */
  public retry() {
    if (!this.document) return;

    const pending = this.pendingAdvance;
    const resumeFragment = pending ? 0 : this.currentFragmentIndex;
    const newSessionId = this.invalidateActiveSession('superseded');
    if (pending) {
      this.applyPendingAdvance(pending);
    }

    this.stopWatchdog();
    this.needsFastStartFragment = true;
    this.error = null;
    this.status = 'loading';
    this.notify();

    this.startWatchdog();
    this.scheduleStartCurrent(newSessionId, resumeFragment, 50);
  }

  public setSpeed(newSpeed: number) {
    if (this.speed === newSpeed) return;
    this.speed = newSpeed;

    if (this.engine.type === 'remote') {
      // RemoteEngine adjusts playbackRate locally without regenerating audio.
      const maybeRemote = this.engine as TTSEngine & { setSpeed?: (speed: number) => void };
      maybeRemote.setSpeed?.(newSpeed);
      this.notify();
      return;
    }

    if (this.status === 'paused') {
      if (!this.pendingAdvance && this.engineStartedForCurrentFragment) {
        this.needsRestartOnResume = true;
        this.engineStartedForCurrentFragment = false;
        this.engine.stop('speed-change');
      }
      this.notify();
      return;
    }

    if (this.status === 'playing' || this.status === 'loading') {
      const pending = this.pendingAdvance;
      if (pending) {
        const newSessionId = this.invalidateActiveSession('speed-change');
        this.applyPendingAdvance(pending);
        this.error = null;
        this.status = 'loading';
        this.notify();
        this.scheduleStartCurrent(newSessionId, 0, 50);
        return;
      }

      const preservedFragment = this.currentFragmentIndex;
      const newSessionId = this.invalidateActiveSession('speed-change');
      this.error = null;
      this.status = 'loading';
      this.notify();
      this.scheduleStartCurrent(newSessionId, preservedFragment, 50);
    } else {
      this.notify();
    }
  }

  public setVolume(newVolume: number) {
    this.volume = Math.max(0, Math.min(1, newVolume));
    const maybeVolume = this.engine as TTSEngine & { setVolume?: (volume: number) => void };
    maybeVolume.setVolume?.(this.volume);
    this.notify();
  }

  public jumpToPage(page: number, paragraphIdx: number = 0) {
    if (!this.document) return;
    if (page < 1 || page > this.totalPages) return;

    const wasActive = this.status === 'playing' || this.status === 'loading';
    const wasPaused = this.status === 'paused';
    const newSessionId = this.invalidateActiveSession('navigation');

    this.currentPage = page;
    this.currentParagraphIndex = Math.max(0, paragraphIdx);
    this.currentFragmentIndex = 0;
    this.needsFastStartFragment = true;
    this.error = null;
    this.onPageChangedExternal?.(page);

    if (wasActive) {
      this.status = 'loading';
      this.notify();
      this.scheduleStartCurrent(newSessionId, 0, 50);
    } else if (wasPaused) {
      this.status = 'paused';
      this.notify();
    } else {
      if (this.status === 'error') {
        this.status = 'idle';
      }
      this.notify();
    }
  }

  public jumpToParagraph(idx: number) {
    if (!this.document) return;
    const pageContent = getDocumentPageContent(this.document, this.currentPage);
    if (idx >= 0 && idx < pageContent.paragraphs.length) {
      this.start(
        this.document,
        this.voice || getDefaultVoiceOption(),
        this.currentPage,
        idx,
        this.speed,
        this.volume
      );
    }
  }

  public nextParagraph() {
    if (!this.document) return;
    const basePage = this.pendingAdvance ? this.pendingAdvance.targetPage : this.currentPage;
    const baseParagraph = this.pendingAdvance
      ? this.pendingAdvance.targetParagraphIndex
      : this.currentParagraphIndex;

    const pageContent = getDocumentPageContent(this.document, basePage);
    if (this.pendingAdvance) {
      this.jumpToPage(basePage, baseParagraph);
      return;
    }

    if (baseParagraph + 1 < pageContent.paragraphs.length) {
      this.jumpToParagraph(baseParagraph + 1);
    } else if (basePage < this.totalPages) {
      const wasActive = this.status === 'playing' || this.status === 'loading';
      if (wasActive) {
        this.jumpToPage(basePage + 1, 0);
      } else {
        this.start(
          this.document,
          this.voice || getDefaultVoiceOption(),
          basePage + 1,
          0,
          this.speed,
          this.volume
        );
      }
    }
  }

  public previousParagraph() {
    if (!this.document) return;
    if (this.currentParagraphIndex > 0) {
      this.jumpToParagraph(this.currentParagraphIndex - 1);
    } else if (this.currentPage > 1) {
      const prevPage = this.currentPage - 1;
      const prevContent = getDocumentPageContent(this.document, prevPage);
      const targetIdx = Math.max(0, prevContent.paragraphs.length - 1);
      const wasActive = this.status === 'playing' || this.status === 'loading';
      if (wasActive) {
        this.jumpToPage(prevPage, targetIdx);
      } else {
        this.start(
          this.document,
          this.voice || getDefaultVoiceOption(),
          prevPage,
          targetIdx,
          this.speed,
          this.volume
        );
      }
    }
  }

  public togglePlayPause() {
    if (this.status === 'error') {
      this.retry();
      return;
    }

    if (this.status === 'paused') {
      this.resume();
    } else if (this.status === 'playing' || this.status === 'loading') {
      this.pause();
    } else if (this.document) {
      this.start(
        this.document,
        this.voice || getDefaultVoiceOption(),
        this.currentPage,
        this.currentParagraphIndex,
        this.speed,
        this.volume
      );
    }
  }

  public pause() {
    if (this.status !== 'playing' && this.status !== 'loading') return;

    this.clearTimers();
    this.isAdvancing = false;
    this.isSlowVoiceStartup = false;
    this.status = 'paused';
    this.stopWatchdog();
    playbackDiagnostics.resetTimeline();

    // Do not call engine.pause() if we are only holding a pendingAdvance between paragraphs
    if (!this.pendingAdvance && this.engineStartedForCurrentFragment) {
      this.engine.pause();
    }

    this.notify();
  }

  public resume() {
    if (this.status !== 'paused' || !this.document) return;

    this.error = null;
    this.isSlowVoiceStartup = false;
    this.startWatchdog();

    if (this.pendingAdvance) {
      const pending = this.pendingAdvance;
      this.pendingAdvance = null;
      this.isAdvancing = false;
      this.engineStartedForCurrentFragment = false;
      this.needsRestartOnResume = false;
      this.applyPendingAdvance(pending);
      this.status = 'loading';
      this.notify();
      this.speakCurrent(0, this.activeSessionId);
      return;
    }

    if (this.engineStartedForCurrentFragment && !this.needsRestartOnResume) {
      this.status = 'playing';
      this.notify();
      this.engine.resume();
      return;
    }

    // Paused during loading, after voice/speed change, or after paused-state interruption
    this.needsRestartOnResume = false;
    this.status = 'loading';
    this.notify();
    this.speakCurrent(this.currentFragmentIndex, this.activeSessionId);
  }

  public stop() {
    this.invalidateActiveSession('user-stop');
    this.stopWatchdog();
    playbackDiagnostics.resetTimeline();
    this.error = null;
    this.currentFragmentIndex = 0;
    this.status = 'stopped';
    this.notify();
  }

  public dispose() {
    this.invalidateActiveSession('user-stop');
    this.stopWatchdog();
    playbackDiagnostics.resetTimeline();
    this.engine.dispose();
    this.listeners = [];
    this.onPageChangedExternal = undefined;
    this.document = null;
    this.status = 'idle';
    this.error = null;
  }

  private findNextReadablePage(fromPageExclusive: number): number | null {
    if (!this.document) return null;
    const resolvedConfig = this.getResolvedReadingConfig();
    let nextPage = fromPageExclusive + 1;
    while (nextPage <= this.totalPages) {
      const nextContent = getDocumentPageContent(this.document, nextPage);
      if (nextContent && !nextContent.hasNoText && nextContent.paragraphs.length > 0) {
        const hasSpeakable = nextContent.paragraphs.some(
          (_, idx) => !detectMarginSkipReason(this.document!, nextPage, idx, nextContent, resolvedConfig)
        );
        if (hasSpeakable) {
          return nextPage;
        }
      }
      nextPage += 1;
    }
    return null;
  }

  private computeNextAdvanceTarget(): PendingAdvance | null {
    if (!this.document) return null;
    const resolvedConfig = this.getResolvedReadingConfig();
    const pageContent = getDocumentPageContent(this.document, this.currentPage);
    const paragraphs = pageContent.paragraphs;

    for (let idx = this.currentParagraphIndex + 1; idx < paragraphs.length; idx++) {
      if (!detectMarginSkipReason(this.document, this.currentPage, idx, pageContent, resolvedConfig)) {
        return {
          fromPage: this.currentPage,
          fromParagraphIndex: this.currentParagraphIndex,
          targetPage: this.currentPage,
          targetParagraphIndex: idx,
          pageChanged: false,
        };
      }
    }

    if (this.currentPage < this.totalPages) {
      const nextPage = this.findNextReadablePage(this.currentPage);
      if (nextPage !== null) {
        const nextContent = getDocumentPageContent(this.document, nextPage);
        const firstIdx = nextContent.paragraphs.findIndex(
          (_, idx) => !detectMarginSkipReason(this.document!, nextPage, idx, nextContent, resolvedConfig)
        );
        if (firstIdx >= 0) {
          return {
            fromPage: this.currentPage,
            fromParagraphIndex: this.currentParagraphIndex,
            targetPage: nextPage,
            targetParagraphIndex: firstIdx,
            pageChanged: true,
          };
        }
      }
    }

    return null;
  }

  private completePlayback() {
    this.invalidateActiveSession();
    this.stopWatchdog();
    this.error = null;
    this.currentFragmentIndex = 0;
    this.status = 'completed';
    this.notify();
  }

  /**
   * Safe paragraph advance routine triggered ONLY on real engine completion confirmation.
   */
  private advanceToNextParagraph(expectedSessionId: number) {
    if (expectedSessionId !== this.activeSessionId || this.isAdvancing) {
      return;
    }

    if (this.status !== 'playing' && this.status !== 'loading' && this.status !== 'paused') {
      return;
    }

    const target = this.computeNextAdvanceTarget();
    if (!target || !this.document) {
      this.completePlayback();
      return;
    }

    const resolvedConfig = this.getResolvedReadingConfig();
    const activeVoice = this.voice || getDefaultVoiceOption();
    const toPlan = planParagraphForReading(
      this.document,
      target.targetPage,
      target.targetParagraphIndex,
      {
        language: activeVoice.language || 'fr-FR',
        engineProfile: this.engine.type,
        speed: this.speed,
        config: this.readingConfigOverrides,
      }
    );
    const transitionDelayMs = computeParagraphTransitionDelayMs({
      fromPlan: this.currentPlan,
      toPlan,
      pageChanged: target.pageChanged,
      speed: this.speed,
      config: resolvedConfig,
    });

    this.pendingAdvance = target;

    // If paused when the paragraph finished, hold the confirmed transition until resume()
    if (this.status === 'paused') {
      this.isAdvancing = false;
      this.clearTimers();
      this.notify();
      return;
    }

    this.isAdvancing = true;
    this.clearTimers();

    this.nextParagraphTimer = setTimeout(() => {
      this.nextParagraphTimer = null;
      this.isAdvancing = false;

      if (
        expectedSessionId !== this.activeSessionId ||
        (this.status !== 'playing' && this.status !== 'loading') ||
        !this.document
      ) {
        return;
      }

      const pending = this.pendingAdvance;
      if (!pending) return;

      this.pendingAdvance = null;
      this.applyPendingAdvance(pending);
      this.lastTransitionPlannedPauseMs = transitionDelayMs;
      this.status = 'loading';
      this.notify();
      this.speakCurrent(0, expectedSessionId);
    }, transitionDelayMs);
  }

  /**
   * Core reading routine: Speaks current page & paragraph at startChunkIndex via TTSEngine.
   */
  private speakCurrent(startChunkIndex: number, expectedSessionId: number) {
    if (expectedSessionId !== this.activeSessionId) return;
    if (this.status !== 'loading' && this.status !== 'playing') return;

    if (!this.document) {
      this.stop();
      return;
    }

    const pageContent = getDocumentPageContent(this.document, this.currentPage);
    const paragraphs = pageContent.paragraphs;

    // Boundary check
    if (this.currentParagraphIndex >= paragraphs.length) {
      const target = this.computeNextAdvanceTarget();
      if (target) {
        this.applyPendingAdvance(target);
        this.notify();
        this.speakCurrent(0, expectedSessionId);
      } else {
        this.completePlayback();
      }
      return;
    }

    const activeVoice = this.voice || getDefaultVoiceOption();
    const resolvedConfig = this.getResolvedReadingConfig();
    playbackDiagnostics.setThresholds(resolvedConfig.latencyThresholdsMs);

    const prepStartMs =
      typeof performance !== 'undefined' && typeof performance.now === 'function'
        ? performance.now()
        : Date.now();
    const plan = planParagraphForReading(
      this.document,
      this.currentPage,
      this.currentParagraphIndex,
      {
        language: activeVoice.language || 'fr-FR',
        engineProfile: this.engine.type,
        speed: this.speed,
        config: this.readingConfigOverrides,
      }
    );
    const prepEndMs =
      typeof performance !== 'undefined' && typeof performance.now === 'function'
        ? performance.now()
        : Date.now();
    const prepDurationMs = Math.max(0, prepEndMs - prepStartMs);

    if (plan.skipForSpeech || !plan.spokenText) {
      const target = this.computeNextAdvanceTarget();
      if (target) {
        this.applyPendingAdvance(target);
        this.notify();
        this.speakCurrent(0, expectedSessionId);
      } else {
        this.completePlayback();
      }
      return;
    }

    this.currentPlan = plan;
    this.currentFragmentIndex = Math.max(0, startChunkIndex);
    this.isSlowVoiceStartup = false;
    this.startupLatencyClass = null;
    this.status = 'loading';
    this.notify();

    this.fragmentSeq += 1;
    const fragmentId = `s${expectedSessionId}-p${this.currentPage}-i${this.currentParagraphIndex}-f${this.fragmentSeq}`;
    this.activeFragmentId = fragmentId;
    this.fragmentSettled = false;
    this.engineStartedForCurrentFragment = true;

    const playbackUnits =
      plan.utterances && plan.utterances.length > 0 ? plan.utterances : plan.segments;

    let remoteChunks: string[] | null = null;
    let remotePrepEndMs = prepEndMs;
    if (this.engine.type === 'remote' && this.document) {
      const useFastStart = this.needsFastStartFragment && this.currentFragmentIndex === 0;
      this.needsFastStartFragment = false;
      const remoteFragments = segmentParagraphForRemoteTTS(plan.spokenText, {
        documentId: this.document.id,
        pageIndex: Math.max(0, this.currentPage - 1),
        paragraphIndex: this.currentParagraphIndex,
        language: activeVoice.language || 'fr-FR',
        speed: this.speed,
        useFastStartFirstFragment: useFastStart,
        alreadyNormalized: true,
        originalSourceText: plan.originalText,
      });
      if (remoteFragments.length > 0) {
        remoteChunks = remoteFragments.map((f) => f.spokenText);
      }
      remotePrepEndMs =
        typeof performance !== 'undefined' && typeof performance.now === 'function'
          ? performance.now()
          : Date.now();
    }
    const finalPrepDurationMs =
      this.engine.type === 'remote' ? Math.max(0, remotePrepEndMs - prepStartMs) : prepDurationMs;

    this.speakRequestedAtMs =
      typeof performance !== 'undefined' && typeof performance.now === 'function'
        ? performance.now()
        : Date.now();

    this.clearSlowStartupTimer();
    const slowThresholdMs = Math.max(50, resolvedConfig.latencyThresholdsMs?.moderateMs ?? 1500);
    this.slowStartupTimer = setTimeout(() => {
      this.slowStartupTimer = null;
      if (
        expectedSessionId !== this.activeSessionId ||
        this.activeFragmentId !== fragmentId ||
        this.status !== 'loading'
      ) {
        return;
      }
      const nowMs =
        typeof performance !== 'undefined' && typeof performance.now === 'function'
          ? performance.now()
          : Date.now();
      const elapsed =
        this.speakRequestedAtMs !== null
          ? Math.max(slowThresholdMs, nowMs - this.speakRequestedAtMs)
          : slowThresholdMs;
      this.isSlowVoiceStartup = true;
      this.startupLatencyClass = classifyStartupLatency(
        elapsed,
        resolvedConfig.latencyThresholdsMs
      );
      this.notify();
    }, slowThresholdMs);

    const plannedPauseBeforeMs = this.lastTransitionPlannedPauseMs;
    this.lastTransitionPlannedPauseMs = null;

    const finalChunks = remoteChunks ?? playbackUnits.map((u) => u.spokenText);

    // Dispatch current paragraph immediately; supply cross-paragraph/cross-page remote lookahead
    // asynchronously in a microtask so Play latency stays minimal while enabling smooth buffering.
    const prefetchTexts: string[] = [];

    this.engine.play(
      {
        text: plan.spokenText,
        voiceId: activeVoice.id,
        voice: activeVoice,
        language: activeVoice.language || 'fr-FR',
        speed: this.speed,
        volume: this.volume,
        sessionId: expectedSessionId,
        fragmentId,
        startChunkIndex: this.currentFragmentIndex,
        chunks: finalChunks,
        chunkPausesMs:
          remoteChunks !== null
            ? new Array(Math.max(0, remoteChunks.length - 1)).fill(0)
            : playbackUnits.slice(0, -1).map((u) => u.recommendedExtraPauseMs),
        naturalReading: resolvedConfig.enabled,
        prepDurationMs: finalPrepDurationMs,
        experimentalNativeQueue: resolvedConfig.experimentalNativeQueue,
        playbackSource: 'main',
        plannedPauseBeforeMs,
        selectionMode: activeVoice.id === 'default' ? 'automatic' : 'explicit',
        documentId: this.document?.id ?? null,
        userId: this.activeUserId,
        prefetchTexts: prefetchTexts.length > 0 ? prefetchTexts : undefined,
      },
      {
        onStart: (info) => {
          if (info.sessionId !== this.activeSessionId || info.fragmentId !== this.activeFragmentId) {
            return;
          }
          this.clearSlowStartupTimer();
          this.isSlowVoiceStartup = false;
          if (this.speakRequestedAtMs !== null) {
            const nowMs =
              typeof performance !== 'undefined' && typeof performance.now === 'function'
                ? performance.now()
                : Date.now();
            this.startupLatencyClass = classifyStartupLatency(
              Math.max(0, nowMs - this.speakRequestedAtMs),
              resolvedConfig.latencyThresholdsMs
            );
          }
          if (this.status === 'loading') {
            this.status = 'playing';
            this.notify();
          } else {
            this.notify();
          }

          if (resolvedConfig.enableTextLookahead) {
            this.scheduleLookaheadPreparation(expectedSessionId);
          }
          if (this.engine.type === 'remote') {
            this.scheduleRemoteUpcomingCandidates(expectedSessionId);
          }
        },
        onProgress: (info) => {
          if (info.sessionId !== this.activeSessionId || info.fragmentId !== this.activeFragmentId) {
            return;
          }
          this.currentFragmentIndex = info.chunkIndex;
          this.notify();
        },
        onEnd: (info) => {
          if (
            info.sessionId !== this.activeSessionId ||
            info.fragmentId !== this.activeFragmentId ||
            this.fragmentSettled
          ) {
            return;
          }
          if (
            this.status !== 'playing' &&
            this.status !== 'loading' &&
            this.status !== 'paused'
          ) {
            return;
          }
          this.clearSlowStartupTimer();
          this.isSlowVoiceStartup = false;
          this.fragmentSettled = true;
          this.engineStartedForCurrentFragment = false;
          this.advanceToNextParagraph(expectedSessionId);
        },
        onError: (err, info) => {
          if (
            info.sessionId !== this.activeSessionId ||
            info.fragmentId !== this.activeFragmentId ||
            this.fragmentSettled
          ) {
            return;
          }
          if (
            this.status !== 'playing' &&
            this.status !== 'loading' &&
            this.status !== 'paused'
          ) {
            return;
          }
          this.clearSlowStartupTimer();
          this.isSlowVoiceStartup = false;
          this.fragmentSettled = true;
          this.engineStartedForCurrentFragment = false;
          this.currentFragmentIndex = info.chunkIndex;

          // If interrupted/canceled while intentionally paused, stay paused at preserved fragment
          if (this.status === 'paused' && (err.code === 'canceled' || err.code === 'interrupted')) {
            this.needsRestartOnResume = true;
            this.notify();
            return;
          }

          this.clearTimers();
          this.stopWatchdog();
          this.engine.stop();
          this.isAdvancing = false;
          this.status = 'error';
          const preserveExactMessage =
            err.code === 'voice-unavailable' ||
            err.code === 'language-unavailable' ||
            err.code === 'consent-required' ||
            err.code === 'provider-unavailable' ||
            err.code === 'provider-timeout' ||
            err.code === 'provider-quota-exceeded' ||
            err.code === 'provider-api-changed' ||
            err.code === 'network-offline' ||
            err.code === 'audio-invalid' ||
            err.code === 'audio-playback-blocked';
          const errorMessage = preserveExactMessage
            ? err.message || VOICE_UNAVAILABLE_MESSAGE
            : INTERRUPTED_MESSAGE;
          this.error = {
            code: err.code,
            message: errorMessage,
            recoverable: err.recoverable,
            unavailableVoiceId: err.unavailableVoiceId ?? null,
            suggestedAlternatives: err.suggestedAlternatives,
          };
          this.notify();
        },
      }
    );
  }

  /**
   * Non-blocking text/plan lookahead: pre-populates readingPlanner cache for next paragraph.
   * Never claims Web Speech audio pre-caching.
   */
  private scheduleLookaheadPreparation(expectedSessionId: number) {
    const doc = this.document;
    if (!doc) return;
    const target = this.computeNextAdvanceTarget();
    if (!target) return;

    const activeVoice = this.voice || getDefaultVoiceOption();
    const speed = this.speed;
    const engineType = this.engine.type;
    const configOverrides = this.readingConfigOverrides;

    queueMicrotask(() => {
      if (
        expectedSessionId !== this.activeSessionId ||
        this.document !== doc ||
        (this.status !== 'playing' && this.status !== 'loading')
      ) {
        return;
      }
      planParagraphForReading(doc, target.targetPage, target.targetParagraphIndex, {
        language: activeVoice.language || 'fr-FR',
        engineProfile: engineType,
        speed,
        config: configOverrides,
      });
    });
  }

  /**
   * Collects up to 6 upcoming remote TTS fragments across paragraph and page boundaries
   * for the active document ONLY (never generates a whole book, never blocks startup).
   */
  private scheduleRemoteUpcomingCandidates(expectedSessionId: number) {
    const doc = this.document;
    if (!doc || this.engine.type !== 'remote') return;

    const activeVoice = this.voice || getDefaultVoiceOption();
    const speed = this.speed;
    const configOverrides = this.readingConfigOverrides;
    const resolvedConfig = this.getResolvedReadingConfig();
    const startPage = this.currentPage;
    const startParagraph = this.currentParagraphIndex;
    const totalPages = this.totalPages;

    queueMicrotask(() => {
      if (
        expectedSessionId !== this.activeSessionId ||
        this.document !== doc ||
        (this.status !== 'playing' && this.status !== 'loading')
      ) {
        return;
      }

      const collected: string[] = [];
      let page = startPage;
      let paragraphIdx = startParagraph + 1;
      let paragraphsVisited = 0;

      while (
        collected.length < 6 &&
        paragraphsVisited < 4 &&
        page <= totalPages
      ) {
        const content = getDocumentPageContent(doc, page);
        if (!content || content.hasNoText || content.paragraphs.length === 0) {
          page += 1;
          paragraphIdx = 0;
          continue;
        }
        if (paragraphIdx >= content.paragraphs.length) {
          page += 1;
          paragraphIdx = 0;
          continue;
        }

        if (detectMarginSkipReason(doc, page, paragraphIdx, content, resolvedConfig)) {
          paragraphIdx += 1;
          continue;
        }

        const nextPlan = planParagraphForReading(doc, page, paragraphIdx, {
          language: activeVoice.language || 'fr-FR',
          engineProfile: 'remote',
          speed,
          config: configOverrides,
        });
        paragraphsVisited += 1;
        paragraphIdx += 1;

        if (!nextPlan.skipForSpeech && nextPlan.spokenText) {
          const fragments = segmentParagraphForRemoteTTS(nextPlan.spokenText, {
            documentId: doc.id,
            pageIndex: Math.max(0, page - 1),
            paragraphIndex: paragraphIdx - 1,
            language: activeVoice.language || 'fr-FR',
            speed,
            useFastStartFirstFragment: false,
            alreadyNormalized: true,
            originalSourceText: nextPlan.originalText,
          });
          for (const frag of fragments) {
            if (collected.length >= 6) break;
            if (frag.spokenText) {
              collected.push(frag.spokenText);
            }
          }
        }
      }

      if (collected.length > 0) {
        const maybeRemote = this.engine as TTSEngine & {
          setUpcomingPrefetchTexts?: (texts: string[], sessionId?: number | string) => void;
        };
        maybeRemote.setUpcomingPrefetchTexts?.(collected, expectedSessionId);
      }
    });
  }

  private startWatchdog() {
    this.stopWatchdog();
    this.speechCheckInterval = setInterval(() => {
      if (this.status !== 'playing') return;
      if (this.engine.type !== 'browser') return;

      if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
        try {
          if (window.speechSynthesis.paused && window.speechSynthesis.speaking) {
            window.speechSynthesis.resume();
          }
        } catch {
          // ignore
        }
      }
    }, 4000);
  }

  private stopWatchdog() {
    if (this.speechCheckInterval !== null) {
      clearInterval(this.speechCheckInterval);
      this.speechCheckInterval = null;
    }
  }
}

export const continuousPlayback = new ContinuousPlaybackEngine();
