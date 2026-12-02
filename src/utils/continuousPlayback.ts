import { VoiceOption, DocumentItem } from '../types';
import { getDocumentPageContent } from './documentPages';
import { getVoiceOptions, getDefaultVoiceOption } from './browserVoices';
import { speakChunked, SpeechChunkHandle } from './speechText';
import { loadStoredProfile } from './profileStorage';

export interface ContinuousPlaybackState {
  isPlaying: boolean;
  isPaused: boolean;
  page: number;
  paragraphIndex: number;
  totalParagraphs: number;
  totalPages: number;
  speed: number;
  progressPercent: number;
}

type PlaybackListener = (state: ContinuousPlaybackState) => void;

class ContinuousPlaybackEngine {
  private document: DocumentItem | null = null;
  private totalPages = 28;
  private currentPage = 1;
  private currentParagraphIndex = 0;
  private voice: VoiceOption | null = null;
  private speed = 1.15;
  private volume = 0.85;

  private isPlaying = false;
  private isPaused = false;
  private activeSpeechHandle: SpeechChunkHandle | null = null;

  private listeners: PlaybackListener[] = [];
  private fallbackTimer: number | null = null;
  private nextParagraphTimer: number | null = null;
  private speechCheckInterval: number | null = null;
  private onPageChangedExternal?: (page: number) => void;

  private isAdvancing = false;

  public subscribe(fn: PlaybackListener) {
    this.listeners.push(fn);
    fn(this.getState());
    return () => {
      this.listeners = this.listeners.filter((l) => l !== fn);
    };
  }

  public setPageChangeCallback(fn: (page: number) => void) {
    this.onPageChangedExternal = fn;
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

    return {
      isPlaying: this.isPlaying,
      isPaused: this.isPaused,
      page: this.currentPage,
      paragraphIndex: this.currentParagraphIndex,
      totalParagraphs: totalParas,
      totalPages: this.totalPages,
      speed: this.speed,
      progressPercent,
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

  private clearTimers() {
    if (this.fallbackTimer) {
      clearTimeout(this.fallbackTimer);
      this.fallbackTimer = null;
    }
    if (this.nextParagraphTimer) {
      clearTimeout(this.nextParagraphTimer);
      this.nextParagraphTimer = null;
    }
  }

  private cancelSpeechSynthesisSafely() {
    if (this.activeSpeechHandle) {
      this.activeSpeechHandle.cancel();
      this.activeSpeechHandle = null;
      return;
    }
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      try {
        window.speechSynthesis.cancel();
      } catch (e) {
        console.warn('speechSynthesis.cancel failed:', e);
      }
    }
  }

  /**
   * Synchronizes active voice with user profile if it was updated in the selector
   */
  private syncVoiceFromProfile() {
    try {
      const profile = loadStoredProfile();
      const options = getVoiceOptions();
      if (profile?.currentVoiceId) {
        if (!this.voice || this.voice.id !== profile.currentVoiceId) {
          const matched = options.find((v) => v.id === profile.currentVoiceId);
          this.voice = matched || getDefaultVoiceOption();
        }
      } else if (!this.voice || this.voice.id === 'default') {
        this.voice = getDefaultVoiceOption();
      }
    } catch {
      if (!this.voice) {
        this.voice = getDefaultVoiceOption();
      }
    }
  }

  /**
   * Set voice directly from UI components
   */
  public setVoice(voice: VoiceOption) {
    const previousVoiceId = this.voice?.id;
    this.voice = voice;
    if (this.isPlaying && previousVoiceId !== voice.id) {
      this.speakCurrent();
    }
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
    this.clearTimers();
    this.cancelSpeechSynthesisSafely();

    this.document = document;
    this.totalPages = document.pagesCount || 28;
    this.voice = voice;
    this.syncVoiceFromProfile();

    this.speed = speed;
    this.volume = volume;
    this.currentPage = Math.max(1, Math.min(page, this.totalPages));
    this.currentParagraphIndex = Math.max(0, paragraphIdx);

    this.isPlaying = true;
    this.isPaused = false;
    this.isAdvancing = false;

    this.startWatchdog();

    setTimeout(() => {
      if (this.isPlaying && !this.isPaused) {
        this.speakCurrent();
      }
    }, 50);
  }

  public setSpeed(newSpeed: number) {
    this.speed = newSpeed;
    if (this.isPlaying && !this.isPaused) {
      this.speakCurrent();
    } else {
      this.notify();
    }
  }

  public setVolume(newVolume: number) {
    this.volume = Math.max(0, Math.min(1, newVolume));
    this.notify();
  }

  public jumpToPage(page: number, paragraphIdx: number = 0) {
    if (page < 1 || page > this.totalPages) return;
    this.clearTimers();
    this.cancelSpeechSynthesisSafely();

    this.currentPage = page;
    this.currentParagraphIndex = paragraphIdx;

    this.isAdvancing = false;
    this.onPageChangedExternal?.(page);

    if (this.isPlaying && !this.isPaused) {
      setTimeout(() => {
        if (this.isPlaying && !this.isPaused) {
          this.speakCurrent();
        }
      }, 50);
    } else {
      this.notify();
    }
  }

  public jumpToParagraph(idx: number) {
    if (!this.document) return;
    const pageContent = getDocumentPageContent(this.document, this.currentPage);
    if (idx >= 0 && idx < pageContent.paragraphs.length) {
      this.clearTimers();
      this.cancelSpeechSynthesisSafely();

      this.currentParagraphIndex = idx;
      this.isAdvancing = false;

      if (this.isPlaying && !this.isPaused) {
        setTimeout(() => {
          if (this.isPlaying && !this.isPaused) {
            this.speakCurrent();
          }
        }, 50);
      } else {
        const activeVoice = this.voice || getDefaultVoiceOption();
        this.start(this.document, activeVoice, this.currentPage, idx, this.speed, this.volume);
      }
    }
  }

  public nextParagraph() {
    if (!this.document) return;
    const pageContent = getDocumentPageContent(this.document, this.currentPage);
    if (this.currentParagraphIndex + 1 < pageContent.paragraphs.length) {
      this.jumpToParagraph(this.currentParagraphIndex + 1);
    } else if (this.currentPage < this.totalPages) {
      this.jumpToPage(this.currentPage + 1, 0);
    }
  }

  public previousParagraph() {
    if (this.currentParagraphIndex > 0) {
      this.jumpToParagraph(this.currentParagraphIndex - 1);
    } else if (this.currentPage > 1) {
      const prevPage = this.currentPage - 1;
      const prevContent = getDocumentPageContent(this.document!, prevPage);
      this.jumpToPage(prevPage, Math.max(0, prevContent.paragraphs.length - 1));
    }
  }

  public togglePlayPause() {
    if (this.isPlaying) {
      if (this.isPaused) {
        this.resume();
      } else {
        this.pause();
      }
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
    this.clearTimers();
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      try {
        window.speechSynthesis.pause();
      } catch (e) {
        console.warn('speechSynthesis pause failed:', e);
      }
    }
    this.isPaused = true;
    this.notify();
  }

  public resume() {
    if (this.isPaused) {
      this.isPaused = false;
      this.isPlaying = true;

      if (
        typeof window !== 'undefined' &&
        'speechSynthesis' in window &&
        window.speechSynthesis.paused
      ) {
        try {
          window.speechSynthesis.resume();
          this.notify();
          return;
        } catch {
          // fallback to speaking current
        }
      }
      this.speakCurrent();
    }
  }

  public stop() {
    this.clearTimers();
    this.stopWatchdog();
    this.cancelSpeechSynthesisSafely();
    this.isPlaying = false;
    this.isPaused = false;
    this.isAdvancing = false;
    this.notify();
  }

  /**
   * Safe paragraph advance routine with anti-cascade guards,
   * automatically skipping empty pages and pages marked with hasNoText.
   */
  private advanceToNextParagraph() {
    if (this.isAdvancing || !this.isPlaying || this.isPaused) return;
    this.isAdvancing = true;
    this.clearTimers();
    this.cancelSpeechSynthesisSafely();

    this.nextParagraphTimer = setTimeout(() => {
      this.isAdvancing = false;
      if (!this.isPlaying || this.isPaused || !this.document) return;

      const pageContent = getDocumentPageContent(this.document, this.currentPage);
      const paragraphs = pageContent.paragraphs;

      if (this.currentParagraphIndex + 1 < paragraphs.length) {
        // Next paragraph on the same page
        this.currentParagraphIndex += 1;
        this.speakCurrent();
      } else if (this.currentPage < this.totalPages) {
        // Continuous page transition: find next page that has exploitable text
        let nextPage = this.currentPage + 1;
        while (nextPage <= this.totalPages) {
          const nextContent = getDocumentPageContent(this.document, nextPage);
          if (nextContent && !nextContent.hasNoText && nextContent.paragraphs.length > 0) {
            break;
          }
          nextPage++;
        }

        if (nextPage <= this.totalPages) {
          this.currentPage = nextPage;
          this.currentParagraphIndex = 0;
          this.onPageChangedExternal?.(this.currentPage);
          this.notify();
          this.speakCurrent();
        } else {
          // End of document
          this.stop();
        }
      } else {
        // End of document
        this.stop();
      }
    }, 280) as unknown as number;
  }

  /**
   * Fallback to timed simulation when Web Speech synthesis fails or is blocked
   */
  private fallbackToTimedSimulation(expectedSeconds: number) {
    this.clearTimers();
    this.cancelSpeechSynthesisSafely();

    const durationMs = Math.max(3000, expectedSeconds * 1000);
    this.fallbackTimer = setTimeout(() => {
      if (this.isPlaying && !this.isPaused) {
        this.advanceToNextParagraph();
      }
    }, durationMs) as unknown as number;
  }

  /**
   * Core reading routine: Speaks current page & paragraph safely.
   */
  private async speakCurrent() {
    this.clearTimers();
    this.cancelSpeechSynthesisSafely();

    if (!this.document) {
      this.stop();
      return;
    }

    // Sync voice selection from local profile if changed in UI
    this.syncVoiceFromProfile();

    const pageContent = getDocumentPageContent(this.document, this.currentPage);
    const paragraphs = pageContent.paragraphs;

    // Boundary check
    if (this.currentParagraphIndex >= paragraphs.length) {
      if (this.currentPage < this.totalPages) {
        let nextPage = this.currentPage + 1;
        while (nextPage <= this.totalPages) {
          const nextContent = getDocumentPageContent(this.document, nextPage);
          if (nextContent && !nextContent.hasNoText && nextContent.paragraphs.length > 0) {
            break;
          }
          nextPage++;
        }

        if (nextPage <= this.totalPages) {
          this.currentPage = nextPage;
          this.currentParagraphIndex = 0;
          this.onPageChangedExternal?.(this.currentPage);
          this.notify();
          this.speakCurrent();
          return;
        } else {
          this.stop();
          return;
        }
      } else {
        this.stop();
        return;
      }
    }

    const paragraph = paragraphs[this.currentParagraphIndex];
    const textToSpeak = paragraph?.text?.trim();

    if (!textToSpeak) {
      this.advanceToNextParagraph();
      return;
    }

    this.notify();

    // Calculate reading duration estimate for logs / timed fallback
    const wordCount = textToSpeak.split(/\s+/).filter(Boolean).length || 8;
    const expectedSec = Math.max(2.8, wordCount / (2.2 * this.speed) + 0.6);

    console.info('[lecture]', {
      moteur: 'navigateur',
      voiceId: this.voice?.id || 'standard',
      caracteres: textToSpeak.length,
      ms_synthese: 0,
      duree_audio_ms: Math.round(expectedSec * 1000),
      facteur_temps_reel: 0,
    });

    const activeVoice = this.voice || getDefaultVoiceOption();
    this.activeSpeechHandle = speakChunked({
      text: textToSpeak,
      voice: activeVoice,
      speed: this.speed,
      volume: this.volume,
      onEnd: () => {
        this.activeSpeechHandle = null;
        this.advanceToNextParagraph();
      },
      onError: (err) => {
        this.activeSpeechHandle = null;
        console.warn('SpeechSynthesis error:', err, '- using timed reading simulation');
        this.fallbackToTimedSimulation(expectedSec);
      },
    });
  }

  private startWatchdog() {
    this.stopWatchdog();
    this.speechCheckInterval = setInterval(() => {
      if (
        this.isPlaying &&
        !this.isPaused &&
        typeof window !== 'undefined' &&
        'speechSynthesis' in window
      ) {
        if (window.speechSynthesis.paused) {
          try {
            window.speechSynthesis.resume();
          } catch {
            // ignore
          }
        }
      }
    }, 4000) as unknown as number;
  }

  private stopWatchdog() {
    if (this.speechCheckInterval) {
      clearInterval(this.speechCheckInterval);
      this.speechCheckInterval = null;
    }
  }
}

export const continuousPlayback = new ContinuousPlaybackEngine();
