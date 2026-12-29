import { createRemoteError } from './RemoteErrorHandler';
import type { RemoteSynthesisResult } from './RemoteTypes';

export interface RemoteAudioPlaybackCallbacks {
  onStart?: (info: { decodeMs: number; durationSec: number | null }) => void;
  onEnd?: () => void;
  onError?: (error: unknown) => void;
}

export interface RemoteAudioPlayerLike {
  play(
    result: RemoteSynthesisResult,
    options: { speed: number; volume: number },
    callbacks?: RemoteAudioPlaybackCallbacks
  ): Promise<void>;
  pause(): void;
  resume(): Promise<boolean>;
  stop(): void;
  setPlaybackRate(rate: number): void;
  setVolume(volume: number): void;
  isPlaying(): boolean;
  isPaused(): boolean;
  prepareFromUserGesture?(): void;
  dispose(): void;
}

/**
 * Plays synthesized remote audio cleanly via HTMLAudioElement + Blob URL
 * (supporting instant pause, resume without regeneration, volume, and playbackRate).
 *
 * Always revokes previous ObjectURLs immediately on stop or replacement to avoid leaks.
 */
export class RemoteAudioPlayer implements RemoteAudioPlayerLike {
  private audioEl: HTMLAudioElement | null = null;
  private activeObjectUrl: string | null = null;
  private playing = false;
  private paused = false;
  private playbackGeneration = 0;
  private callbacks: RemoteAudioPlaybackCallbacks | undefined = undefined;
  private currentSpeed = 1.0;
  private currentVolume = 0.9;

  private cleanupAudio(): void {
    const el = this.audioEl;
    this.audioEl = null;
    if (el) {
      el.onended = null;
      el.onerror = null;
      el.onplay = null;
      try {
        el.pause();
      } catch {
        // Ignore pause errors
      }
      try {
        el.removeAttribute('src');
        el.load();
      } catch {
        // Ignore cleanup errors
      }
    }
    if (
      this.activeObjectUrl &&
      typeof URL !== 'undefined' &&
      typeof URL.revokeObjectURL === 'function'
    ) {
      try {
        URL.revokeObjectURL(this.activeObjectUrl);
      } catch {
        // Ignore revoke errors
      }
    }
    this.activeObjectUrl = null;
    this.playing = false;
    this.paused = false;
  }

  public async play(
    result: RemoteSynthesisResult,
    options: { speed: number; volume: number },
    callbacks?: RemoteAudioPlaybackCallbacks
  ): Promise<void> {
    this.playbackGeneration += 1;
    const myGen = this.playbackGeneration;
    this.cleanupAudio();
    this.callbacks = callbacks;
    this.currentSpeed = Math.max(0.5, Math.min(2.0, options.speed || 1.0));
    this.currentVolume = Math.max(0, Math.min(1, options.volume ?? 0.9));

    if (typeof Audio === 'undefined' || typeof Blob === 'undefined' || typeof URL === 'undefined') {
      throw createRemoteError('audio-playback-blocked', {
        message: 'La lecture audio directe n’est pas disponible dans cet environnement.',
      });
    }

    const decodeStart =
      typeof performance !== 'undefined' && typeof performance.now === 'function'
        ? performance.now()
        : Date.now();

    const copy = result.audioData.slice(0);
    const blob = new Blob([copy], { type: result.mimeType || 'audio/wav' });
    const objectUrl = URL.createObjectURL(blob);
    this.activeObjectUrl = objectUrl;

    const el = new Audio(objectUrl);
    el.preload = 'auto';
    el.volume = this.currentVolume;
    const synthesized = result.synthesizedSpeed || 1.0;
    el.playbackRate = Math.max(0.5, Math.min(2.5, this.currentSpeed / synthesized));
    this.audioEl = el;

    let startNotified = false;
    const notifyStart = () => {
      if (startNotified || myGen !== this.playbackGeneration) return;
      startNotified = true;
      const decodeMs = Math.max(
        0,
        Math.round(
          ((typeof performance !== 'undefined' && typeof performance.now === 'function'
            ? performance.now()
            : Date.now()) -
            decodeStart) *
            100
        ) / 100
      );
      const durationSec =
        Number.isFinite(el.duration) && el.duration > 0 ? el.duration : result.durationSec;
      this.playing = true;
      this.paused = false;
      callbacks?.onStart?.({ decodeMs, durationSec });
    };

    el.onplay = () => {
      if (myGen !== this.playbackGeneration) return;
      notifyStart();
    };

    el.onended = () => {
      if (myGen !== this.playbackGeneration) return;
      this.cleanupAudio();
      callbacks?.onEnd?.();
    };

    el.onerror = () => {
      if (myGen !== this.playbackGeneration) return;
      const err = createRemoteError('audio-invalid', {
        message: 'Impossible de décoder ou lire le fichier audio reçu.',
      });
      this.cleanupAudio();
      callbacks?.onError?.(err);
    };

    try {
      await el.play();
      if (myGen !== this.playbackGeneration) {
        this.cleanupAudio();
        return;
      }
      notifyStart();
    } catch (err) {
      if (myGen !== this.playbackGeneration) return;
      const errObj = err as { name?: string; message?: string };
      const isAutoplayBlocked =
        errObj?.name === 'NotAllowedError' ||
        String(errObj?.message || '').toLowerCase().includes('notallowed') ||
        String(errObj?.message || '').toLowerCase().includes('interact');
      this.cleanupAudio();
      throw createRemoteError(isAutoplayBlocked ? 'audio-playback-blocked' : 'audio-invalid', {
        cause: err,
      });
    }
  }

  public pause(): void {
    if (!this.audioEl || this.paused) return;
    try {
      this.audioEl.pause();
      this.playing = false;
      this.paused = true;
    } catch {
      // Ignore pause errors
    }
  }

  public async resume(): Promise<boolean> {
    if (!this.audioEl || !this.paused) return false;
    const myGen = this.playbackGeneration;
    try {
      await this.audioEl.play();
      if (myGen !== this.playbackGeneration) return false;
      this.playing = true;
      this.paused = false;
      return true;
    } catch (err) {
      if (myGen !== this.playbackGeneration) return false;
      this.callbacks?.onError?.(
        createRemoteError('audio-playback-blocked', { cause: err })
      );
      return false;
    }
  }

  public stop(): void {
    this.playbackGeneration += 1;
    this.cleanupAudio();
    this.callbacks = undefined;
  }

  public setPlaybackRate(rate: number): void {
    this.currentSpeed = Math.max(0.5, Math.min(2.0, rate || 1.0));
    if (this.audioEl) {
      try {
        this.audioEl.playbackRate = this.currentSpeed;
      } catch {
        // Ignore unsupported playbackRate errors
      }
    }
  }

  public setVolume(volume: number): void {
    this.currentVolume = Math.max(0, Math.min(1, volume ?? 0.9));
    if (this.audioEl) {
      try {
        this.audioEl.volume = this.currentVolume;
      } catch {
        // Ignore volume errors
      }
    }
  }

  public isPlaying(): boolean {
    return this.playing;
  }

  public isPaused(): boolean {
    return this.paused;
  }

  public prepareFromUserGesture(): void {
    // Safely prime HTMLAudioElement autoplay permission synchronously from a user tap
    // without starting audible playback or reporting a fake 'playing' state.
    if (typeof Audio === 'undefined') return;
    try {
      const primer = new Audio();
      primer.preload = 'none';
      primer.muted = true;
      const maybePromise = primer.play();
      if (maybePromise && typeof maybePromise.catch === 'function') {
        void maybePromise.catch(() => {});
      }
      primer.pause();
    } catch {
      // Ignore browser gesture unlock errors
    }
  }

  public dispose(): void {
    this.stop();
  }
}
