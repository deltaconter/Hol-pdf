import { VoiceOption } from '../types';
import { getDefaultVoiceOption } from './browserVoices';
import { speakChunked, SpeechChunkHandle } from './speechText';

export interface SpeechState {
  isPlaying: boolean;
  isPaused: boolean;
  progress: number;
  currentParagraphIndex: number;
}

class SpeechController {
  private activeSpeechHandle: SpeechChunkHandle | null = null;
  private isSpeaking = false;
  private isPaused = false;
  private listeners: ((state: SpeechState) => void)[] = [];
  private progressInterval: number | null = null;
  private currentProgress = 0;
  private totalDurationSeconds = 436;

  // Multi-paragraph queue
  private currentParagraphs: string[] = [];
  private currentParagraphIndex = 0;
  private currentVoice: VoiceOption | null = null;
  private currentSpeed = 1.15;
  private currentVolume = 0.8;
  private onParagraphChangeCallback?: (index: number) => void;
  private onPageEndCallback?: () => void;
  private fallbackTimer: number | null = null;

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

  private clearFallbackTimer() {
    if (this.fallbackTimer) {
      window.clearTimeout(this.fallbackTimer);
      this.fallbackTimer = null;
    }
  }

  private cancelActiveSpeech() {
    if (this.activeSpeechHandle) {
      this.activeSpeechHandle.cancel();
      this.activeSpeechHandle = null;
    }
  }

  /**
   * Speak an entire page paragraph-by-paragraph with zero pause between pages.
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
    this.currentVoice = voice;
    this.currentSpeed = speed;
    this.currentVolume = volume;
    this.onParagraphChangeCallback = onParagraphChange;
    this.onPageEndCallback = onPageEnd;

    this.isSpeaking = true;
    this.isPaused = false;
    this.startProgressTracker();

    this.speakCurrentParagraph();
  }

  private speakCurrentParagraph() {
    this.clearFallbackTimer();
    this.cancelActiveSpeech();

    if (
      this.currentParagraphIndex < 0 ||
      this.currentParagraphIndex >= this.currentParagraphs.length
    ) {
      if (this.onPageEndCallback) {
        const nextCallback = this.onPageEndCallback;
        nextCallback();
      } else {
        this.stop();
      }
      return;
    }

    const text = this.currentParagraphs[this.currentParagraphIndex];
    if (this.onParagraphChangeCallback) {
      this.onParagraphChangeCallback(this.currentParagraphIndex);
    }
    this.notify();

    const advanceToNext = () => {
      this.clearFallbackTimer();
      this.activeSpeechHandle = null;
      if (this.isSpeaking && !this.isPaused) {
        this.currentParagraphIndex += 1;
        this.speakCurrentParagraph();
      }
    };

    const startTimedSimulation = () => {
      const wordsCount = text.split(/\s+/).filter(Boolean).length || 10;
      const estimatedSec = Math.max(2.5, wordsCount / (2.2 * this.currentSpeed) + 0.8);
      this.fallbackTimer = window.setTimeout(() => {
        advanceToNext();
      }, estimatedSec * 1000);
    };

    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      this.activeSpeechHandle = speakChunked({
        text,
        voice: this.currentVoice || getDefaultVoiceOption(),
        speed: this.currentSpeed,
        volume: this.currentVolume,
        onEnd: () => {
          advanceToNext();
        },
        onError: () => {
          this.activeSpeechHandle = null;
          if (this.isSpeaking && !this.isPaused) {
            startTimedSimulation();
          }
        },
      });
    } else {
      startTimedSimulation();
    }
  }

  public skipToParagraph(index: number) {
    if (index >= 0 && index < this.currentParagraphs.length) {
      this.currentParagraphIndex = index;
      if (this.isSpeaking && !this.isPaused) {
        this.speakCurrentParagraph();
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
    this.clearFallbackTimer();
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      window.speechSynthesis.pause();
    }
    this.isPaused = true;
    this.notify();
  }

  public resume() {
    if (this.isPaused) {
      this.isPaused = false;
      this.isSpeaking = true;
      if (
        typeof window !== 'undefined' &&
        'speechSynthesis' in window &&
        window.speechSynthesis.paused
      ) {
        window.speechSynthesis.resume();
        this.notify();
      } else {
        this.speakCurrentParagraph();
      }
    }
  }

  public stop(notifyListeners = true) {
    this.clearFallbackTimer();
    this.cancelActiveSpeech();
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
