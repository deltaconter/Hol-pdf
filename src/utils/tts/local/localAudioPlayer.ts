import { NEURAL_SAMPLE_RATE } from './localConfig';
import { neuralDiagnostics } from './localDiagnostics';

export type LocalAudioPlayerStatus = 'idle' | 'playing' | 'paused' | 'stopped' | 'error';

export interface LocalAudioPlayerSnapshot {
  status: LocalAudioPlayerStatus;
  durationSec: number;
  currentTimeSec: number;
  sampleRate: number;
  volume: number;
  audioContextState: 'none' | 'suspended' | 'running' | 'closed';
  isBlockedByAutoplay: boolean;
  errorMessage: string | null;
}

export interface AudioContextLike {
  readonly state: 'suspended' | 'running' | 'closed';
  readonly currentTime: number;
  readonly destination: AudioNode;
  resume(): Promise<void>;
  close(): Promise<void>;
  createBuffer(numberOfChannels: number, length: number, sampleRate: number): AudioBuffer;
  createBufferSource(): AudioBufferSourceNode;
  createGain(): GainNode;
}

export type AudioContextFactory = (sampleRate: number) => AudioContextLike | null;

function defaultAudioContextFactory(sampleRate: number): AudioContextLike | null {
  if (typeof window === 'undefined') return null;
  const Ctor =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) return null;
  try {
    return new Ctor({ sampleRate }) as unknown as AudioContextLike;
  } catch {
    try {
      return new Ctor() as unknown as AudioContextLike;
    } catch {
      return null;
    }
  }
}

export function validateAudioSamples(
  samples: Float32Array | null | undefined,
  sampleRate: number
): { ok: true } | { ok: false; message: string } {
  if (!samples || samples.length === 0) {
    return { ok: false, message: 'Audio généré vide ou indisponible.' };
  }
  if (!Number.isFinite(sampleRate) || sampleRate < 8000 || sampleRate > 96000) {
    return { ok: false, message: `Fréquence d'échantillonnage invalide (${sampleRate} Hz).` };
  }
  for (let i = 0; i < Math.min(samples.length, 4096); i += 1) {
    if (!Number.isFinite(samples[i])) {
      return { ok: false, message: 'Données audio corrompues (valeurs non finies).' };
    }
  }
  return { ok: true };
}

export class LocalAudioPlayer {
  private ctx: AudioContextLike | null = null;
  private source: AudioBufferSourceNode | null = null;
  private gainNode: GainNode | null = null;

  private lastSamples: Float32Array | null = null;
  private lastSampleRate = NEURAL_SAMPLE_RATE;
  private status: LocalAudioPlayerStatus = 'idle';
  private volume = 0.9;
  private startedAtCtxTime = 0;
  private pausedOffsetSec = 0;
  private durationSec = 0;
  private playbackGen = 0;
  private isBlockedByAutoplay = false;
  private errorMessage: string | null = null;

  private listeners = new Set<(snap: LocalAudioPlayerSnapshot) => void>();
  private onBeforePlayExternal?: () => void;
  private onEndedExternal?: () => void;

  constructor(
    private createContext: AudioContextFactory = defaultAudioContextFactory,
    onBeforePlay?: () => void
  ) {
    this.onBeforePlayExternal = onBeforePlay;
  }

  public setBeforePlayHook(fn: (() => void) | undefined): void {
    this.onBeforePlayExternal = fn;
  }

  public subscribe(listener: (snap: LocalAudioPlayerSnapshot) => void): () => void {
    this.listeners.add(listener);
    listener(this.getSnapshot());
    return () => {
      this.listeners.delete(listener);
    };
  }

  public getSnapshot(): LocalAudioPlayerSnapshot {
    let currentTimeSec = this.pausedOffsetSec;
    if (this.status === 'playing' && this.ctx) {
      currentTimeSec = Math.min(
        this.durationSec,
        Math.max(0, this.pausedOffsetSec + (this.ctx.currentTime - this.startedAtCtxTime))
      );
    }
    return {
      status: this.status,
      durationSec: this.durationSec,
      currentTimeSec,
      sampleRate: this.lastSampleRate,
      volume: this.volume,
      audioContextState: this.ctx ? this.ctx.state : 'none',
      isBlockedByAutoplay: this.isBlockedByAutoplay,
      errorMessage: this.errorMessage,
    };
  }

  private notify(): void {
    const snap = this.getSnapshot();
    this.listeners.forEach((fn) => {
      try {
        fn(snap);
      } catch {
        // Ignore subscriber errors
      }
    });
  }

  private teardownSourceOnly(): void {
    if (this.source) {
      try {
        this.source.onended = null;
        this.source.stop();
        this.source.disconnect();
      } catch {
        // Ignore if already stopped
      }
      this.source = null;
    }
  }

  /**
   * Prépare et déverrouille synchroniquement l'AudioContext dès le geste utilisateur
   * (clic sur "Tester la voix" ou "Test rapide"), avant la génération asynchrone.
   */
  public async prepareFromUserGesture(
    sampleRate: number = NEURAL_SAMPLE_RATE
  ): Promise<'running' | 'suspended' | 'none'> {
    if (!this.ctx || this.ctx.state === 'closed' || this.lastSampleRate !== sampleRate) {
      if (this.ctx && this.ctx.state !== 'closed') {
        try {
          await this.ctx.close();
        } catch {
          // ignore
        }
      }
      this.lastSampleRate = sampleRate;
      this.ctx = this.createContext(sampleRate);
    }

    if (!this.ctx) {
      return 'none';
    }

    if (this.ctx.state === 'suspended') {
      try {
        await this.ctx.resume();
      } catch {
        // Ignore; state check below reflects true status
      }
    }

    return this.ctx.state === 'running' ? 'running' : 'suspended';
  }

  private async ensureContext(
    sampleRate: number
  ): Promise<{ ctx: AudioContextLike | null; state: 'none' | 'suspended' | 'running' | 'closed' }> {
    if (this.ctx && this.ctx.state !== 'closed' && this.lastSampleRate === sampleRate) {
      if (this.ctx.state === 'suspended') {
        try {
          await this.ctx.resume();
        } catch {
          try {
            await this.ctx.close();
          } catch {
            // ignore
          }
          this.ctx = null;
          return { ctx: null, state: 'suspended' };
        }
      }
      if (this.ctx.state === 'running') {
        return { ctx: this.ctx, state: 'running' };
      }
      return { ctx: null, state: this.ctx.state };
    }

    if (this.ctx && this.ctx.state !== 'closed') {
      try {
        await this.ctx.close();
      } catch {
        // ignore
      }
    }

    this.ctx = this.createContext(sampleRate);
    if (!this.ctx) {
      return { ctx: null, state: 'none' };
    }

    if (this.ctx.state === 'suspended') {
      try {
        await this.ctx.resume();
      } catch {
        try {
          await this.ctx.close();
        } catch {
          // ignore
        }
        this.ctx = null;
        return { ctx: null, state: 'suspended' };
      }
    }

    if (this.ctx.state !== 'running') {
      return { ctx: null, state: this.ctx.state };
    }

    return { ctx: this.ctx, state: 'running' };
  }

  private async startFromOffset(offsetSec: number, onEnded?: () => void): Promise<boolean> {
    if (!this.lastSamples) return false;
    const validation = validateAudioSamples(this.lastSamples, this.lastSampleRate);
    if (!validation.ok) {
      this.status = 'error';
      this.isBlockedByAutoplay = false;
      this.errorMessage = validation.message;
      this.notify();
      return false;
    }

    this.onBeforePlayExternal?.();
    this.teardownSourceOnly();
    this.playbackGen += 1;
    const myGen = this.playbackGen;

    const { ctx, state } = await this.ensureContext(this.lastSampleRate);
    if (myGen !== this.playbackGen) {
      return false;
    }

    neuralDiagnostics.recordGenerationStage('audio-context-created', {
      audioContextState: state,
    });

    if (!ctx || state !== 'running') {
      const blockedBySuspend = state === 'suspended';
      this.status = 'error';
      this.isBlockedByAutoplay = blockedBySuspend;
      this.errorMessage = blockedBySuspend
        ? 'Lecture audio bloquée par le navigateur (AudioContext suspendu). Touchez « Réessayer la lecture » ou téléchargez l’extrait WAV.'
        : "Impossible d'activer la lecture audio. Touchez « Réessayer la lecture » pour autoriser le son.";
      neuralDiagnostics.recordGenerationStage('audio-context-resumed', {
        audioContextState: state,
        audioOutcome: 'audio-blocked',
      });
      this.notify();
      return false;
    }

    neuralDiagnostics.recordGenerationStage('audio-context-resumed', {
      audioContextState: 'running',
    });

    try {
      const buffer = ctx.createBuffer(1, this.lastSamples.length, this.lastSampleRate);
      const channelSamples =
        this.lastSamples.buffer instanceof ArrayBuffer
          ? (this.lastSamples as Float32Array<ArrayBuffer>)
          : new Float32Array(this.lastSamples);
      buffer.copyToChannel(channelSamples, 0);

      const gainNode = ctx.createGain();
      gainNode.gain.value = this.volume;
      gainNode.connect(ctx.destination);
      this.gainNode = gainNode;

      const source = ctx.createBufferSource();
      source.buffer = buffer;
      source.connect(gainNode);
      this.source = source;

      const safeOffset = Math.max(0, Math.min(offsetSec, Math.max(0, this.durationSec - 0.01)));
      this.pausedOffsetSec = safeOffset;
      this.startedAtCtxTime = ctx.currentTime;
      this.isBlockedByAutoplay = false;
      this.errorMessage = null;
      this.status = 'playing';
      this.onEndedExternal = onEnded;

      source.onended = () => {
        if (myGen !== this.playbackGen || this.status !== 'playing') return;
        this.source = null;
        this.pausedOffsetSec = 0;
        this.status = 'stopped';
        neuralDiagnostics.recordGenerationStage('playback-ended', {
          audioContextState: this.ctx ? this.ctx.state : 'closed',
          audioOutcome: 'playback-ended',
        });
        this.notify();
        this.onEndedExternal?.();
      };

      source.start(0, safeOffset);
      neuralDiagnostics.recordGenerationStage('playback-started', {
        audioContextState: 'running',
        audioOutcome: 'playback-started',
      });
      this.notify();
      return true;
    } catch {
      this.status = 'error';
      this.isBlockedByAutoplay = false;
      this.errorMessage =
        "Erreur lors du démarrage du lecteur audio. Touchez « Réessayer la lecture » ou téléchargez l'extrait WAV.";
      neuralDiagnostics.recordGenerationStage('audio-context-resumed', {
        audioContextState: this.ctx ? this.ctx.state : 'none',
        audioOutcome: 'audio-blocked',
      });
      this.notify();
      return false;
    }
  }

  public async play(
    samples: Float32Array,
    sampleRate: number,
    options?: { volume?: number; onEnded?: () => void }
  ): Promise<boolean> {
    const validation = validateAudioSamples(samples, sampleRate);
    if (!validation.ok) {
      this.status = 'error';
      this.isBlockedByAutoplay = false;
      this.errorMessage = validation.message;
      this.notify();
      return false;
    }

    if (typeof options?.volume === 'number' && Number.isFinite(options.volume)) {
      this.volume = Math.max(0, Math.min(1, options.volume));
    }

    this.lastSamples = samples;
    this.lastSampleRate = sampleRate;
    this.durationSec = samples.length / sampleRate;
    this.pausedOffsetSec = 0;

    return this.startFromOffset(0, options?.onEnded);
  }

  public pause(): void {
    if (this.status !== 'playing') return;
    if (this.ctx) {
      this.pausedOffsetSec = Math.min(
        this.durationSec,
        Math.max(0, this.pausedOffsetSec + (this.ctx.currentTime - this.startedAtCtxTime))
      );
    }
    this.playbackGen += 1;
    this.teardownSourceOnly();
    this.status = 'paused';
    this.notify();
  }

  public async resume(): Promise<boolean> {
    if (this.status !== 'paused' || !this.lastSamples) return false;
    return this.startFromOffset(this.pausedOffsetSec, this.onEndedExternal);
  }

  public async replay(): Promise<boolean> {
    if (!this.lastSamples) return false;
    this.pausedOffsetSec = 0;
    return this.startFromOffset(0, this.onEndedExternal);
  }

  public stop(): void {
    this.playbackGen += 1;
    this.teardownSourceOnly();
    this.pausedOffsetSec = 0;
    this.status = this.lastSamples ? 'stopped' : 'idle';
    this.notify();
  }

  public setVolume(volume: number): void {
    const clamped = Math.max(0, Math.min(1, Number.isFinite(volume) ? volume : 0.9));
    this.volume = clamped;
    if (this.gainNode) {
      this.gainNode.gain.value = clamped;
    }
    this.notify();
  }

  public hasLastAudio(): boolean {
    return Boolean(this.lastSamples && this.lastSamples.length > 0);
  }

  public async dispose(): Promise<void> {
    this.stop();
    this.lastSamples = null;
    this.durationSec = 0;
    this.isBlockedByAutoplay = false;
    if (this.ctx && this.ctx.state !== 'closed') {
      try {
        await this.ctx.close();
      } catch {
        // Ignore close errors
      }
    }
    this.ctx = null;
    this.gainNode = null;
  }
}
