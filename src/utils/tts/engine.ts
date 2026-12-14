import type { VoiceOption } from '../../types';
import type { CancellationReason, PlaybackDiagnosticSource } from './playbackDiagnostics';
import type { VoiceSelectionMode } from '../voices/voiceTypes';

/**
 * Supported TTS engine backends.
 * Phase 1 implements BrowserEngine; LocalEngine and StudioEngine will be added in later phases.
 */
export type TTSEngineType = 'browser' | 'local' | 'studio';

export type TTSErrorCode =
  | 'canceled'
  | 'interrupted'
  | 'network'
  | 'synthesis-failed'
  | 'voice-unavailable'
  | 'language-unavailable'
  | 'audio-busy'
  | 'audio-hardware'
  | 'unavailable'
  | 'timeout'
  | 'unknown';

export interface TTSEngineError {
  code: TTSErrorCode;
  message: string;
  recoverable: boolean;
  cause?: unknown;
  unavailableVoiceId?: string | null;
  suggestedAlternatives?: VoiceOption[];
}

export interface TTSPlayParams {
  text: string;
  voiceId: string;
  voice?: VoiceOption | null;
  language: string;
  speed: number;
  volume: number;
  sessionId: number | string;
  fragmentId: string;
  startChunkIndex?: number;
  chunks?: string[];
  chunkPausesMs?: number[];
  naturalReading?: boolean;
  prepDurationMs?: number;
  experimentalNativeQueue?: boolean;
  playbackSource?: PlaybackDiagnosticSource;
  plannedPauseBeforeMs?: number | null;
  selectionMode?: VoiceSelectionMode;
  allowRemoteVoice?: boolean;
  requireLocalVoice?: boolean;
  allowUnknownOrigin?: boolean;
  remoteConsentGranted?: boolean;
  strictLanguageMatch?: boolean;
}

export interface TTSStartEvent {
  sessionId: number | string;
  fragmentId: string;
  chunkIndex: number;
  totalChunks: number;
}

export interface TTSEndEvent {
  sessionId: number | string;
  fragmentId: string;
}

export interface TTSProgressEvent {
  sessionId: number | string;
  fragmentId: string;
  chunkIndex: number;
  totalChunks: number;
  chunkText: string;
}

export interface TTSErrorEvent {
  sessionId: number | string;
  fragmentId: string;
  chunkIndex: number;
}

export interface TTSEngineEvents {
  onStart?: (info: TTSStartEvent) => void;
  onEnd?: (info: TTSEndEvent) => void;
  onError?: (error: TTSEngineError, info: TTSErrorEvent) => void;
  onProgress?: (info: TTSProgressEvent) => void;
}

export interface TTSEngine {
  readonly type: TTSEngineType;
  play(params: TTSPlayParams, events?: TTSEngineEvents): void;
  pause(): void;
  resume(): void;
  stop(reason?: CancellationReason): void;
  dispose(): void;
}
