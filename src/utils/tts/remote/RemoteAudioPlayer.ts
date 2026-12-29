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
  /** Pre-decodes the next fragment before the current one ends without interrupting playback */
  prepareNext?(
    result: RemoteSynthesisResult,
    options: { speed: number; volume: number }
  ): void;
  clearPreparedNext?(): void;
  /** Returns remaining playback-adjusted seconds for the active fragment when known */
  getRemainingDurationSec?(): number;
  dispose(): void;
}

interface PreparedAudioSlot {
  audioDataRef: ArrayBuffer;
  objectUrl: string;
  el: HTMLAudioElement;
  result: RemoteSynthesisResult;
}

/**
 * Plays synthesized remote audio cleanly via HTMLAudioElement + Blob URL
 * (supporting instant pause, resume without regeneration, volume, playbackRate,
 * reusable AudioContext priming, and next-fragment pre-decoding).
 *
 * Guarantees:
 * - Zero voice overlap (previous element is always paused & cleaned up before next plays).
 * - Never closes the shared AudioContext repeatedly between fragments.
 * - Never aggressively strips natural breaths or silences inside generated audio.
 * - Always revokes ObjectURLs immediately on replacement, stop, or dispose.
 */
export class RemoteAudioPlayer implements RemoteAudioPlayerLike {
  private audioEl: HTMLAudioElement | null = null;
  private activeObjectUrl: string | null = null;
  private activeResultDurationSec: number | null = null;
  private preparedNext: PreparedAudioSlot | null = null;
  private sharedAudioContext: AudioContext | null = null;
  private playing = false;
  private paused = false;
  private playbackGeneration = 0;
  private callbacks: RemoteAudioPlaybackCallbacks | undefined = undefined;
  private currentSpeed = 1.0;
  private currentVolume = 0.9;

  private revokeUrl(url: string | null): void {
    if (
      url &&
      typeof URL !== 'undefined' &&
      typeof URL.revokeObjectURL === 'function'
    ) {
      try {
        URL.revokeObjectURL(url);
      } catch {
        // Ignore revoke errors
      }
    }
  }

  private getOrCreateAudioContext(): AudioContext | null {
    if (this.sharedAudioContext && this.sharedAudioContext.state !== 'closed') {
      return this.sharedAudioContext;
    }
    if (typeof window === 'undefined') return null;
    const AudioCtx =
      (window as unknown as { AudioContext?: typeof AudioContext; webkitAudioContext?: typeof AudioContext })
        .AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return null;
    try {
      this.sharedAudioContext = new AudioCtx();
      return this.sharedAudioContext;
    } catch {
      return null;
    }
  }

  private cleanupAudio(): void {
    const el = this.audioEl;
    this.audioEl = null;
    this.activeResultDurationSec = null;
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
    this.revokeUrl(this.activeObjectUrl);
    this.activeObjectUrl = null;
    this.playing = false;
    this.paused = false;
  }

  public clearPreparedNext(): void {
    const slot = this.preparedNext;
    this.preparedNext = null;
    if (!slot) return;
    slot.el.onended = null;
    slot.el.onerror = null;
    slot.el.onplay = null;
    try {
      slot.el.pause();
      slot.el.removeAttribute('src');
      slot.el.load();
    } catch {
      // Ignore cleanup errors
    }
    this.revokeUrl(slot.objectUrl);
  }

  public prepareNext(
    result: RemoteSynthesisResult,
    options: { speed: number; volume: number }
  ): void {
    if (this.preparedNext?.audioDataRef === result.audioData) {
      // Already pre-decoded; only sync speed/volume
      const synthesized = result.synthesizedSpeed || 1.0;
      try {
        this.preparedNext.el.volume = Math.max(0, Math.min(1, options.volume ?? 0.9));
        this.preparedNext.el.playbackRate = Math.max(
          0.5,
          Math.min(2.5, (options.speed || 1.0) / synthesized)
        );
      } catch {
        // Ignore element sync errors
      }
      return;
    }

    this.clearPreparedNext();
    if (typeof Audio === 'undefined' || typeof Blob === 'undefined' || typeof URL === 'undefined') {
      return;
    }

    try {
      const copy = result.audioData.slice(0);
      const blob = new Blob([copy], { type: result.mimeType || 'audio/wav' });
      const objectUrl = URL.createObjectURL(blob);
      const el = new Audio(objectUrl);
      el.preload = 'auto';
      el.volume = Math.max(0, Math.min(1, options.volume ?? 0.9));
      const synthesized = result.synthesizedSpeed || 1.0;
      el.playbackRate = Math.max(0.5, Math.min(2.5, (options.speed || 1.0) / synthesized));
      el.load();
      this.preparedNext = {
        audioDataRef: result.audioData,
        objectUrl,
        el,
        result,
      };
    } catch {
      // Pre-decoding is opportunistic; failure must never interrupt current playback.
    }
  }

  public getRemainingDurationSec(): number {
    if (!this.audioEl) return 0;
    const rawDuration =
      Number.isFinite(this.audioEl.duration) && this.audioEl.duration > 0
        ? this.audioEl.duration
        : this.activeResultDurationSec ?? 0;
    if (rawDuration <= 0) return 0;
    const currentTime = Number.isFinite(this.audioEl.currentTime) ? this.audioEl.currentTime : 0;
    const rawRemaining = Math.max(0, rawDuration - currentTime);
    const rate = this.audioEl.playbackRate > 0 ? this.audioEl.playbackRate : this.currentSpeed;
    return rate > 0 ? rawRemaining / rate : rawRemaining;
  }

  public async play(
    result: RemoteSynthesisResult,
    options: { speed: number; volume: number },
    callbacks?: RemoteAudioPlaybackCallbacks
  ): Promise<void> {
    this.playbackGeneration += 1;
    const myGen = this.playbackGeneration;
    // Always stop previous element first so two voices never overlap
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

    let el: HTMLAudioElement;
    let objectUrl: string;
    const synthesized = result.synthesizedSpeed || 1.0;

    if (this.preparedNext && this.preparedNext.audioDataRef === result.audioData) {
      // Adopt already pre-decoded element for near-zero transition gap
      el = this.preparedNext.el;
      objectUrl = this.preparedNext.objectUrl;
      this.preparedNext = null;
    } else {
      this.clearPreparedNext();
      const copy = result.audioData.slice(0);
      const blob = new Blob([copy], { type: result.mimeType || 'audio/wav' });
      objectUrl = URL.createObjectURL(blob);
      el = new Audio(objectUrl);
      el.preload = 'auto';
    }

    this.activeObjectUrl = objectUrl;
    this.activeResultDurationSec = result.durationSec;
    el.volume = this.currentVolume;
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
      this.activeResultDurationSec = durationSec;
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
      const ctx = this.sharedAudioContext;
      if (ctx && ctx.state === 'suspended') {
        void ctx.resume().catch(() => {});
      }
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
      const ctx = this.sharedAudioContext;
      if (ctx && ctx.state === 'suspended') {
        void ctx.resume().catch(() => {});
      }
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
    this.clearPreparedNext();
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
    if (this.preparedNext) {
      const synthesized = this.preparedNext.result.synthesizedSpeed || 1.0;
      try {
        this.preparedNext.el.playbackRate = Math.max(
          0.5,
          Math.min(2.5, this.currentSpeed / synthesized)
        );
      } catch {
        // Ignore error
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
    if (this.preparedNext) {
      try {
        this.preparedNext.el.volume = this.currentVolume;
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
    // Reuse a single AudioContext across the session instead of creating/closing repeatedly.
    const ctx = this.getOrCreateAudioContext();
    if (ctx && ctx.state === 'suspended') {
      void ctx.resume().catch(() => {});
    }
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
    if (this.sharedAudioContext && this.sharedAudioContext.state !== 'closed') {
      void this.sharedAudioContext.close().catch(() => {});
    }
    this.sharedAudioContext = null;
  }
}
