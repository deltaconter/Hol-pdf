import type {
  TTSEngine,
  TTSEngineError,
  TTSEngineEvents,
  TTSEngineType,
  TTSPlayParams,
} from '../engine';
import type { CancellationReason } from '../playbackDiagnostics';
import { isNeuralVoiceEnabled } from './localConfig';
import { KokoroRuntimeController, kokoroRuntime } from './kokoroRuntime';
import { LocalAudioPlayer } from './localAudioPlayer';
import type {
  LocalEngineState,
  NeuralErrorInfo,
  NeuralSynthesisResult,
} from './localTypes';

function mapNeuralErrorToTtsError(err: NeuralErrorInfo): TTSEngineError {
  const code =
    err.code === 'download-cancelled'
      ? 'canceled'
      : err.code === 'voice-unavailable'
      ? 'voice-unavailable'
      : err.code === 'incompatible-device' || err.code === 'disabled'
      ? 'unavailable'
      : 'synthesis-failed';

  return {
    code,
    message: err.message,
    recoverable: err.recoverable,
    cause: err,
    unavailableVoiceId: err.code === 'voice-unavailable' ? 'ff_siwis' : null,
  };
}

interface PendingBufferedPlayback {
  gen: number;
  result: NeuralSynthesisResult;
  params: TTSPlayParams;
  events?: TTSEngineEvents;
}

/**
 * Moteur TTS local conforme au contrat TTSEngine.
 * Phase 4.1.1 : machine à états stricte, pause/reprise sans régénération inutile,
 * et émission garantie de onStart uniquement après confirmation audio réelle.
 * Reste isolé et NON raccordé au flux principal continuousPlayback par défaut.
 */
export class LocalEngine implements TTSEngine {
  public readonly type: TTSEngineType = 'local';
  private playGeneration = 0;
  private state: LocalEngineState = 'idle';
  private pendingPlayback: PendingBufferedPlayback | null = null;
  private activeParams: TTSPlayParams | null = null;
  private activeEvents: TTSEngineEvents | undefined;
  private emittedStartForGen = -1;
  private stateListeners = new Set<(state: LocalEngineState) => void>();

  constructor(
    private runtime: KokoroRuntimeController = kokoroRuntime,
    private player: LocalAudioPlayer = new LocalAudioPlayer()
  ) {}

  public getState(): LocalEngineState {
    return this.state;
  }

  public subscribeState(listener: (state: LocalEngineState) => void): () => void {
    this.stateListeners.add(listener);
    listener(this.state);
    return () => {
      this.stateListeners.delete(listener);
    };
  }

  private setState(next: LocalEngineState): void {
    if (this.state === 'disposed' && next !== 'disposed') return;
    if (this.state === next) return;
    this.state = next;
    this.stateListeners.forEach((fn) => {
      try {
        fn(next);
      } catch {
        // Ignore listener errors
      }
    });
  }

  private async startBufferedPlayback(
    gen: number,
    result: NeuralSynthesisResult,
    params: TTSPlayParams,
    events?: TTSEngineEvents
  ): Promise<void> {
    if (this.state === 'disposed' || gen !== this.playGeneration || this.state === 'stopped') {
      return;
    }

    if (this.state === 'paused') {
      this.pendingPlayback = { gen, result, params, events };
      return;
    }

    const started = await this.player.play(result.samples, result.sampleRate, {
      volume: params.volume,
      onEnded: () => {
        if (this.state === 'disposed' || gen !== this.playGeneration) return;
        this.pendingPlayback = null;
        this.setState('stopped');
        events?.onEnd?.({
          sessionId: params.sessionId,
          fragmentId: params.fragmentId,
        });
      },
    });

    const postPlayState = this.getState();
    if (postPlayState === 'disposed' || gen !== this.playGeneration || postPlayState === 'stopped') {
      this.player.stop();
      return;
    }

    // If user paused while player.play was resolving AudioContext, keep buffered/paused cleanly
    if (postPlayState === 'paused') {
      if (started) {
        this.player.pause();
      } else {
        this.pendingPlayback = { gen, result, params, events };
      }
      return;
    }

    if (!started) {
      this.pendingPlayback = { gen, result, params, events };
      this.setState('error');
      events?.onError?.(
        {
          code: 'audio-hardware',
          message:
            this.player.getSnapshot().errorMessage || 'Lecture audio locale impossible.',
          recoverable: true,
        },
        {
          sessionId: params.sessionId,
          fragmentId: params.fragmentId,
          chunkIndex: 0,
        }
      );
      return;
    }

    this.pendingPlayback = null;
    this.setState('playing');

    if (this.emittedStartForGen !== gen) {
      this.emittedStartForGen = gen;
      events?.onStart?.({
        sessionId: params.sessionId,
        fragmentId: params.fragmentId,
        chunkIndex: 0,
        totalChunks: 1,
      });

      events?.onProgress?.({
        sessionId: params.sessionId,
        fragmentId: params.fragmentId,
        chunkIndex: 0,
        totalChunks: 1,
        chunkText: params.text,
      });
    }
  }

  public play(params: TTSPlayParams, events?: TTSEngineEvents): void {
    if (this.state === 'disposed') return;

    if (!isNeuralVoiceEnabled()) {
      this.setState('error');
      events?.onError?.(
        {
          code: 'unavailable',
          message: 'Holpdf Neural Voice est désactivé.',
          recoverable: true,
        },
        {
          sessionId: params.sessionId,
          fragmentId: params.fragmentId,
          chunkIndex: 0,
        }
      );
      return;
    }

    this.playGeneration += 1;
    const myGen = this.playGeneration;
    this.pendingPlayback = null;
    this.activeParams = params;
    this.activeEvents = events;
    this.emittedStartForGen = -1;
    this.player.stop();

    const runtimeSnap = this.runtime.getSnapshot();
    this.setState(runtimeSnap.modelStatus === 'ready' ? 'generating' : 'loading');

    const unsubRuntime = this.runtime.subscribe((snap) => {
      if (myGen !== this.playGeneration) return;
      if (this.state === 'paused' || this.state === 'stopped' || this.state === 'disposed') {
        return;
      }
      if (snap.modelStatus === 'loading' && !snap.isGenerating) {
        this.setState('loading');
      } else if (snap.isGenerating) {
        this.setState('generating');
      }
    });

    void (async () => {
      try {
        const result = await this.runtime.generate({
          text: params.text,
          speed: params.speed,
          voiceId: params.voiceId === 'default' ? undefined : params.voiceId,
          extractLabel: 'LocalEngine',
        });

        unsubRuntime();

        if (this.state === 'disposed' || myGen !== this.playGeneration || this.state === 'stopped') {
          return;
        }

        if (this.state === 'paused') {
          // Generation finished while paused: retain buffer without emitting onStart or playing
          this.pendingPlayback = { gen: myGen, result, params, events };
          return;
        }

        this.setState('ready');
        await this.startBufferedPlayback(myGen, result, params, events);
      } catch (err: unknown) {
        unsubRuntime();
        if (this.state === 'disposed' || myGen !== this.playGeneration || this.state === 'stopped') {
          return;
        }

        const neuralErr =
          err && typeof err === 'object' && 'code' in err
            ? (err as NeuralErrorInfo)
            : {
                code: 'generation-failed' as const,
                message: 'Erreur de synthèse locale.',
                recoverable: true,
                canRetry: true,
                canDeleteModel: false,
                canFallbackToStandard: true,
              };

        this.setState('error');
        events?.onError?.(mapNeuralErrorToTtsError(neuralErr), {
          sessionId: params.sessionId,
          fragmentId: params.fragmentId,
          chunkIndex: 0,
        });
      }
    })();
  }

  public pause(): void {
    if (this.state === 'disposed' || this.state === 'paused') return;
    if (
      this.state !== 'loading' &&
      this.state !== 'generating' &&
      this.state !== 'ready' &&
      this.state !== 'playing'
    ) {
      return;
    }

    this.setState('paused');
    if (this.player.getSnapshot().status === 'playing') {
      this.player.pause();
    }
  }

  public resume(): void {
    if (this.state === 'disposed' || this.state !== 'paused') return;

    const myGen = this.playGeneration;
    const pending = this.pendingPlayback;

    // 1. If paused during generation and the audio buffer is now ready, play it directly without regenerating
    if (pending && pending.gen === myGen) {
      this.setState('ready');
      void this.startBufferedPlayback(myGen, pending.result, pending.params, pending.events);
      return;
    }

    // 2. If paused during active playback (or after async player.play paused before start)
    if (this.player.getSnapshot().status === 'paused') {
      this.setState('playing');
      void (async () => {
        const started = await this.player.resume();
        if (this.state === 'disposed' || myGen !== this.playGeneration || this.state === 'stopped') {
          return;
        }
        if (this.state === 'paused') {
          if (started) this.player.pause();
          return;
        }
        if (!started) {
          this.setState('error');
          if (this.activeParams) {
            this.activeEvents?.onError?.(
              {
                code: 'audio-hardware',
                message:
                  this.player.getSnapshot().errorMessage ||
                  'Reprise de la lecture audio locale impossible.',
                recoverable: true,
              },
              {
                sessionId: this.activeParams.sessionId,
                fragmentId: this.activeParams.fragmentId,
                chunkIndex: 0,
              }
            );
          }
          return;
        }
        if (this.emittedStartForGen !== myGen && this.activeParams) {
          this.emittedStartForGen = myGen;
          this.activeEvents?.onStart?.({
            sessionId: this.activeParams.sessionId,
            fragmentId: this.activeParams.fragmentId,
            chunkIndex: 0,
            totalChunks: 1,
          });
          this.activeEvents?.onProgress?.({
            sessionId: this.activeParams.sessionId,
            fragmentId: this.activeParams.fragmentId,
            chunkIndex: 0,
            totalChunks: 1,
            chunkText: this.activeParams.text,
          });
        }
      })();
      return;
    }

    // 3. Still generating when user resumed: return to generating/loading state so completion auto-plays
    const snap = this.runtime.getSnapshot();
    this.setState(snap.isGenerating ? 'generating' : 'loading');
  }

  public stop(reason?: CancellationReason): void {
    if (this.state === 'disposed') return;
    this.playGeneration += 1;
    this.pendingPlayback = null;
    this.activeParams = null;
    this.activeEvents = undefined;
    this.emittedStartForGen = -1;
    const cancelReason =
      reason === 'superseded'
        ? 'generation-replaced'
        : reason === 'voice-change'
        ? 'backend-change'
        : 'user-cancel';
    this.runtime.cancelActiveGeneration(cancelReason, `LocalEngine.stop:${reason || 'manual'}`);
    this.player.stop();
    this.setState('stopped');
  }

  public dispose(options?: { disposeRuntime?: boolean }): void {
    if (this.state === 'disposed') return;
    this.playGeneration += 1;
    this.pendingPlayback = null;
    this.activeParams = null;
    this.activeEvents = undefined;
    this.emittedStartForGen = -1;
    this.runtime.cancelActiveGeneration('runtime-dispose', 'LocalEngine.dispose');
    this.player.stop();
    this.setState('disposed');
    this.stateListeners.clear();
    void this.player.dispose();
    if (options?.disposeRuntime) {
      void this.runtime.dispose();
    }
  }
}
