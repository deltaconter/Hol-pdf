import { VoiceOption } from '../types';
import { getDefaultVoiceOption } from './browserVoices';
import { resolveVoiceOptionForPlayback } from './voices/voiceRecommendation';
import { BrowserEngine } from './tts/BrowserEngine';
import type { TTSEngine } from './tts/engine';

export interface SpeechState {
  isPlaying: boolean;
  isPaused: boolean;
  progress: number;
  currentParagraphIndex: number;
}

class SpeechController {
  private engine: TTSEngine = new BrowserEngine();
  private sessionCounter = 0;
  private activeSessionId = 0;
  private activeFragmentId = '';
  private fragmentSettled = false;

  private isSpeaking = false;
  private isPaused = false;
  private listeners: ((state: SpeechState) => void)[] = [];
  private progressInterval: number | null = null;
  private currentProgress = 0;
  private totalDurationSeconds = 436;

  // Multi-paragraph queue
  private currentParagraphs: string[] = [];
  private currentParagraphIndex = 0;
  private currentChunkIndex = 0;
  private currentVoice: VoiceOption | null = null;
  private currentSpeed = 1.15;
  private currentVolume = 0.8;
  private onParagraphChangeCallback?: (index: number) => void;
  private onPageEndCallback?: () => void;

  public subscribe(fn: (state: SpeechState) => void) {
    this.listeners.push(fn);
    return () => {
      this.listeners = this.listeners.filter((l) => l !== fn);
    };
  }

  private notify() {
    this.listeners.forEach((fn) =>
      fn({
        isPlaying: this.isSpeaking,
        isPaused: this.isPaused,
        progress: this.currentProgress,
        currentParagraphIndex: this.currentParagraphIndex,
      })
    );
  }

  private invalidateSession() {
    this.sessionCounter += 1;
    this.activeSessionId = this.sessionCounter;
    this.activeFragmentId = '';
    this.fragmentSettled = false;
    this.engine.stop();
  }

  /**
   * Speak an entire page paragraph-by-paragraph.
   * When the last paragraph of the page is done, onPageEnd is called immediately.
   */
  public speakPageParagraphs(
    paragraphs: string[],
    voice: VoiceOption,
    speed: number = 1.15,
    volume: number = 0.8,
    startIndex: number = 0,
    onParagraphChange?: (index: number) => void,
    onPageEnd?: () => void
  ) {
    this.stop(false);

    if (!paragraphs || paragraphs.length === 0) {
      if (onPageEnd) onPageEnd();
      return;
    }

    this.currentParagraphs = paragraphs;
    this.currentParagraphIndex = Math.max(0, Math.min(startIndex, paragraphs.length - 1));
    this.currentChunkIndex = 0;
    this.currentVoice = voice;
    this.currentSpeed = speed;
    this.currentVolume = volume;
    this.onParagraphChangeCallback = onParagraphChange;
    this.onPageEndCallback = onPageEnd;

    this.sessionCounter += 1;
    this.activeSessionId = this.sessionCounter;
    this.isSpeaking = true;
    this.isPaused = false;
    this.startProgressTracker();

    this.speakCurrentParagraph(0, this.activeSessionId);
  }

  private speakCurrentParagraph(startChunkIndex: number, expectedSessionId: number) {
    if (expectedSessionId !== this.activeSessionId || !this.isSpeaking || this.isPaused) {
      return;
    }

    if (
      this.currentParagraphIndex < 0 ||
      this.currentParagraphIndex >= this.currentParagraphs.length
    ) {
      this.stop(false);
      if (this.onPageEndCallback) {
        this.onPageEndCallback();
      } else {
        this.notify();
      }
      return;
    }

    const text = this.currentParagraphs[this.currentParagraphIndex];
    if (this.onParagraphChangeCallback) {
      this.onParagraphChangeCallback(this.currentParagraphIndex);
    }
    this.notify();

    const voice =
      this.currentVoice ||
      resolveVoiceOptionForPlayback({ selectionMode: 'automatic' }).voiceOption ||
      getDefaultVoiceOption();
    const fragmentId = `sc-${expectedSessionId}-p${this.currentParagraphIndex}`;
    this.activeFragmentId = fragmentId;
    this.fragmentSettled = false;
    this.currentChunkIndex = startChunkIndex;

    this.engine.play(
      {
        text,
        voiceId: voice.id,
        voice,
        language: voice.language || 'fr-FR',
        speed: this.currentSpeed,
        volume: this.currentVolume,
        sessionId: expectedSessionId,
        fragmentId,
        startChunkIndex,
        selectionMode: voice.id === 'default' ? 'automatic' : 'explicit',
      },
      {
        onProgress: (info) => {
          if (info.sessionId !== this.activeSessionId || info.fragmentId !== this.activeFragmentId) {
            return;
          }
          this.currentChunkIndex = info.chunkIndex;
        },
        onEnd: (info) => {
          if (
            info.sessionId !== this.activeSessionId ||
            info.fragmentId !== this.activeFragmentId ||
            this.fragmentSettled
          ) {
            return;
          }
          this.fragmentSettled = true;
          if (this.isSpeaking && !this.isPaused) {
            this.currentParagraphIndex += 1;
            this.currentChunkIndex = 0;
            this.speakCurrentParagraph(0, expectedSessionId);
          }
        },
        onError: (_err, info) => {
          if (
            info.sessionId !== this.activeSessionId ||
            info.fragmentId !== this.activeFragmentId ||
            this.fragmentSettled
          ) {
            return;
          }
          this.fragmentSettled = true;
          this.currentChunkIndex = info.chunkIndex;
          // Suspend without advancing silently
          this.isSpeaking = false;
          this.isPaused = false;
          this.stopProgressTracker();
          this.notify();
        },
      }
    );
  }

  public skipToParagraph(index: number) {
    if (index >= 0 && index < this.currentParagraphs.length) {
      this.currentParagraphIndex = index;
      this.currentChunkIndex = 0;
      if (this.isSpeaking && !this.isPaused) {
        this.sessionCounter += 1;
        this.activeSessionId = this.sessionCounter;
        this.engine.stop();
        this.speakCurrentParagraph(0, this.activeSessionId);
      } else {
        if (this.onParagraphChangeCallback) {
          this.onParagraphChangeCallback(index);
        }
        this.notify();
      }
    }
  }

  public speakText(
    text: string,
    voice: VoiceOption,
    speed: number = 1.15,
    volume: number = 0.8,
    onEnd?: () => void
  ) {
    this.speakPageParagraphs([text], voice, speed, volume, 0, undefined, onEnd);
  }

  public playAudioBook(
    text: string,
    voice: VoiceOption,
    speed: number = 1.15,
    volume: number = 0.8
  ) {
    if (this.isPaused) {
      this.resume();
      return;
    }
    this.speakText(text, voice, speed, volume);
  }

  public pause() {
    if (!this.isSpeaking || this.isPaused) return;
    this.isPaused = true;
    this.engine.pause();
    this.notify();
  }

  public resume() {
    if (this.isPaused) {
      this.isPaused = false;
      this.isSpeaking = true;
      this.engine.resume();
      this.notify();
    } else if (!this.isSpeaking && this.currentParagraphs.length > 0) {
      this.sessionCounter += 1;
      this.activeSessionId = this.sessionCounter;
      this.isSpeaking = true;
      this.isPaused = false;
      this.startProgressTracker();
      this.speakCurrentParagraph(this.currentChunkIndex, this.activeSessionId);
    }
  }

  public stop(notifyListeners = true) {
    this.invalidateSession();
    this.isSpeaking = false;
    this.isPaused = false;
    this.stopProgressTracker();
    if (notifyListeners) {
      this.notify();
    }
  }

  public seekSeconds(seconds: number) {
    this.currentProgress = Math.max(0, Math.min(this.totalDurationSeconds, seconds));
    this.notify();
  }

  private startProgressTracker() {
    if (this.progressInterval) clearInterval(this.progressInterval);
    this.progressInterval = window.setInterval(() => {
      if (this.isSpeaking && !this.isPaused) {
        this.currentProgress = (this.currentProgress + 1) % this.totalDurationSeconds;
        this.notify();
      }
    }, 1000);
  }

  private stopProgressTracker() {
    if (this.progressInterval) {
      clearInterval(this.progressInterval);
      this.progressInterval = null;
    }
  }

  public formatTime(totalSeconds: number): string {
    const mins = Math.floor(totalSeconds / 60);
    const secs = Math.floor(totalSeconds % 60);
    return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
}

export const speechController = new SpeechController();
