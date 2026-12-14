import type { VoiceOption } from '../../types';
import { getDefaultVoiceOption, getVoiceOptions } from '../browserVoices';
import { speakChunked, SpeechChunkHandle, SpeechErrorDetail } from '../speechText';
import type {
  TTSEngine,
  TTSEngineError,
  TTSEngineEvents,
  TTSEngineType,
  TTSErrorCode,
  TTSPlayParams,
} from './engine';
import { playbackDiagnostics } from './playbackDiagnostics';

const KNOWN_SPEECH_ERROR_CODES = new Set<TTSErrorCode>([
  'canceled',
  'interrupted',
  'network',
  'synthesis-failed',
  'voice-unavailable',
  'language-unavailable',
  'audio-busy',
  'audio-hardware',
  'unavailable',
  'timeout',
]);

export function classifySpeechError(rawError: unknown): TTSEngineError {
  const detail = rawError as Partial<SpeechErrorDetail> & { error?: unknown; message?: unknown };
  const rawCode =
    typeof detail?.code === 'string'
      ? detail.code
      : typeof detail?.error === 'string'
      ? detail.error
      : '';

  const code: TTSErrorCode = KNOWN_SPEECH_ERROR_CODES.has(rawCode as TTSErrorCode)
    ? (rawCode as TTSErrorCode)
    : 'unknown';

  const message =
    typeof detail?.message === 'string' && detail.message.trim()
      ? detail.message
      : 'La lecture vocale a été interrompue.';

  const recoverable = code !== 'unavailable';

  return {
    code,
    message,
    recoverable,
    cause: rawError,
  };
}

export class BrowserEngine implements TTSEngine {
  public readonly type: TTSEngineType = 'browser';

  private activeHandle: SpeechChunkHandle | null = null;
  private playGeneration = 0;
  private isDisposed = false;
  private isPausedState = false;
  private currentChunkIndex = 0;
  private lastParams: TTSPlayParams | null = null;
  private lastEvents: TTSEngineEvents | undefined = undefined;

  private resolveVoice(params: TTSPlayParams): VoiceOption {
    if (params.voice) {
      return params.voice;
    }

    if (params.voiceId && params.voiceId !== 'default') {
      const matched = getVoiceOptions().find((v) => v.id === params.voiceId);
      if (matched) return matched;
    }

    return getDefaultVoiceOption();
  }

  private clearActiveHandle() {
    if (this.activeHandle) {
      this.activeHandle.cancel();
      this.activeHandle = null;
    }
  }

  public play(params: TTSPlayParams, events?: TTSEngineEvents): void {
    if (this.isDisposed) return;

    this.playGeneration += 1;
    const myGen = this.playGeneration;

    this.clearActiveHandle();
    this.isPausedState = false;
    this.currentChunkIndex = Math.max(0, params.startChunkIndex ?? 0);
    this.lastParams = params;
    this.lastEvents = events;

    const resolvedVoice = this.resolveVoice(params);
    let startedNotified = false;

    this.activeHandle = speakChunked({
      text: params.text,
      voice: resolvedVoice,
      speed: params.speed,
      volume: params.volume,
      startChunkIndex: this.currentChunkIndex,
      chunks: params.chunks,
      chunkPausesMs: params.chunkPausesMs,
      naturalReading: params.naturalReading,
      sessionId: params.sessionId,
      fragmentId: params.fragmentId,
      prepDurationMs: params.prepDurationMs,
      experimentalQueueNext: params.experimentalNativeQueue,
      onChunkPrepared: (chunkIndex) => {
        if (this.isDisposed || myGen !== this.playGeneration) return;
        this.currentChunkIndex = chunkIndex;
      },
      onChunkStart: (chunkIndex, totalChunks, chunkText) => {
        if (this.isDisposed || myGen !== this.playGeneration) return;
        this.currentChunkIndex = chunkIndex;

        if (!startedNotified) {
          startedNotified = true;
          events?.onStart?.({
            sessionId: params.sessionId,
            fragmentId: params.fragmentId,
            chunkIndex,
            totalChunks,
          });
        }

        events?.onProgress?.({
          sessionId: params.sessionId,
          fragmentId: params.fragmentId,
          chunkIndex,
          totalChunks,
          chunkText,
        });
      },
      onEnd: () => {
        if (this.isDisposed || myGen !== this.playGeneration) return;
        this.activeHandle = null;
        this.isPausedState = false;
        events?.onEnd?.({
          sessionId: params.sessionId,
          fragmentId: params.fragmentId,
        });
      },
      onError: (err) => {
        if (this.isDisposed || myGen !== this.playGeneration) return;
        const failedChunk = this.activeHandle?.getCurrentChunkIndex() ?? this.currentChunkIndex;
        this.currentChunkIndex = failedChunk;
        this.activeHandle = null;
        this.isPausedState = false;

        const classified = classifySpeechError(err);
        events?.onError?.(classified, {
          sessionId: params.sessionId,
          fragmentId: params.fragmentId,
          chunkIndex: failedChunk,
        });
      },
    });
  }

  public pause(): void {
    if (this.isDisposed || this.isPausedState) return;
    this.isPausedState = true;
    if (this.activeHandle) {
      this.currentChunkIndex = this.activeHandle.getCurrentChunkIndex();
      this.activeHandle.pause();
    }
  }

  public resume(): void {
    if (this.isDisposed || !this.isPausedState) return;
    this.isPausedState = false;

    if (this.activeHandle) {
      const resumedNatively = this.activeHandle.resume();
      if (resumedNatively) {
        return;
      }
      this.activeHandle = null;
    }

    // Native speechSynthesis pause was dropped or unavailable: restart at interrupted chunk
    if (this.lastParams) {
      this.play(
        {
          ...this.lastParams,
          startChunkIndex: this.currentChunkIndex,
        },
        this.lastEvents
      );
    }
  }

  public stop(): void {
    this.playGeneration += 1;
    this.isPausedState = false;
    this.clearActiveHandle();
    playbackDiagnostics.resetTimeline();
  }

  public dispose(): void {
    this.stop();
    this.isDisposed = true;
    this.lastParams = null;
    this.lastEvents = undefined;
  }
}
