import { VoiceOption } from '../types';
import {
  createCheckedUtterance,
  SpeechVoiceResolution,
  SpeechVoiceResolutionPolicy,
} from './browserVoices';
import {
  LANGUAGE_UNAVAILABLE_MESSAGE,
  VOICE_UNAVAILABLE_MESSAGE,
} from './voices/voiceRecommendation';
import type { VoiceSelectionMode } from './voices/voiceTypes';
import { normalizeForReading } from './reading/textNormalizer';
import { segmentTextNaturally } from './reading/sentenceSegmenter';
import { getEngineFragmentLimits, getNaturalReadingConfig } from './reading/readingConfig';
import {
  CancellationReason,
  playbackDiagnostics,
  PlaybackDiagnosticSource,
  VoiceLocality,
} from './tts/playbackDiagnostics';

export interface SpeechErrorDetail {
  code: string;
  message: string;
  chunkIndex: number;
  cause?: unknown;
  unavailableVoiceId?: string | null;
  suggestedAlternatives?: VoiceOption[];
}

export interface SpeakChunkedOptions {
  text: string;
  voiceId?: string;
  voice?: VoiceOption | null;
  targetLanguage?: string | null;
  selectionMode?: VoiceSelectionMode;
  allowRemoteVoice?: boolean;
  requireLocalVoice?: boolean;
  allowUnknownOrigin?: boolean;
  remoteConsentGranted?: boolean;
  strictLanguageMatch?: boolean;
  speed?: number;
  volume?: number;
  startChunkIndex?: number;
  chunks?: string[];
  chunkPausesMs?: number[];
  naturalReading?: boolean;
  sessionId?: number | string;
  fragmentId?: string;
  prepDurationMs?: number;
  experimentalQueueNext?: boolean;
  playbackSource?: PlaybackDiagnosticSource;
  plannedPauseBeforeMs?: number | null;
  onChunkPrepared?: (index: number, total: number, chunk: string) => void;
  onChunkStart?: (index: number, total: number, chunk: string) => void;
  onEnd: () => void;
  onError?: (error: SpeechErrorDetail) => void;
}

export interface SpeechChunkHandle {
  cancel: (reason?: CancellationReason) => void;
  pause: () => void;
  resume: () => boolean;
  getCurrentChunkIndex: () => number;
}

export function prepareTextForSpeech(text: string): string {
  if (!text) return '';

  let prepared = text.normalize('NFKC');

  // Remove soft hyphens and zero-width characters
  prepared = prepared.replace(/[\u00AD\u200B-\u200D\uFEFF\u2060]/g, '');

  // Remove URLs and bracketed note markers like [12]
  prepared = prepared.replace(/https?:\/\/\S+|www\.\S+/gi, ' ');
  prepared = prepared.replace(/\[\s*\d+\s*\]/g, '');

  // Standard spoken replacements
  prepared = prepared.replace(/&/g, ' et ');
  prepared = prepared.replace(/%/g, ' pour cent');
  prepared = prepared.replace(/°\s*C\b/g, ' degrés Celsius');
  prepared = prepared.replace(/(?<![A-Za-zÀ-ÖØ-öø-ÿ])n°\s*/gi, 'numéro ');
  prepared = prepared.replace(/\betc\./gi, 'et cetera');
  prepared = prepared.replace(/(?<![A-Za-zÀ-ÖØ-öø-ÿ])M\.(?=\s|$)/g, 'Monsieur');
  prepared = prepared.replace(/(?<![A-Za-zÀ-ÖØ-öø-ÿ])Mme\.?(?=\s|$)/gi, 'Madame');
  prepared = prepared.replace(/(?<![A-Za-zÀ-ÖØ-öø-ÿ])Dr\.?(?=\s|$)/gi, 'Docteur');
  prepared = prepared.replace(/(?<![A-Za-zÀ-ÖØ-öø-ÿ])p\.(?=\s*\d|\s|$)/gi, 'page');
  prepared = prepared.replace(/(?<![A-Za-zÀ-ÖØ-öø-ÿ])fig\.(?=\s*\d|\s|$)/gi, 'figure');
  prepared = prepared.replace(/(?<![A-Za-zÀ-ÖØ-öø-ÿ])cf\.(?=\s|$)/gi, 'voir');
  prepared = prepared.replace(/(?<![A-Za-zÀ-ÖØ-öø-ÿ])ex\.(?=\s|,|$)/gi, 'par exemple');

  // French ordinals: 1er -> premier, 1re -> première, Ne -> Nième
  prepared = prepared.replace(/\b1er\b/gi, 'premier');
  prepared = prepared.replace(/\b1(?:re|ère)\b/gi, 'première');
  prepared = prepared.replace(/\b([2-9]|\d{2,})e\b/g, '$1ième');

  // Bullets replaced with comma pause
  prepared = prepared.replace(/[•▪●◦‣]/g, ', ');

  // Collapse multiple whitespace
  prepared = prepared.replace(/\s+/g, ' ').trim();

  return prepared;
}

function splitLongFragment(fragment: string, maxLen: number): string[] {
  const parts: string[] = [];
  let remaining = fragment.trim();

  while (remaining.length > maxLen) {
    const windowSlice = remaining.slice(0, maxLen);
    const punctIdx = Math.max(
      windowSlice.lastIndexOf(','),
      windowSlice.lastIndexOf(';'),
      windowSlice.lastIndexOf(':')
    );

    if (punctIdx > 0) {
      const piece = remaining.slice(0, punctIdx).trim();
      if (piece) parts.push(piece);
      remaining = remaining.slice(punctIdx + 1).trim();
      continue;
    }

    const spaceIdx = windowSlice.lastIndexOf(' ');
    if (spaceIdx > 0) {
      const piece = remaining.slice(0, spaceIdx).trim();
      if (piece) parts.push(piece);
      remaining = remaining.slice(spaceIdx + 1).trim();
      continue;
    }

    // Hard cut fallback for unbroken strings exceeding maxLen
    parts.push(remaining.slice(0, maxLen).trim());
    remaining = remaining.slice(maxLen).trim();
  }

  if (remaining) {
    parts.push(remaining);
  }

  return parts;
}

export function splitIntoSpeechChunks(text: string, maxLen = 220): string[] {
  const cleaned = prepareTextForSpeech(text);
  if (!cleaned) return [];

  // Split into sentences on . ! ? … followed by whitespace and uppercase, quote, or digit
  const rawSentences = cleaned
    .split(/(?<=[.!?…])\s+(?=[A-ZÀ-ÖØ-Þ0-9"«“'‘])/u)
    .map((s) => s.trim())
    .filter(Boolean);

  // Merge fragments shorter than 30 characters with the following fragment
  const merged: string[] = [];
  let buffer = '';

  for (const sentence of rawSentences) {
    buffer = buffer ? `${buffer} ${sentence}` : sentence;
    if (buffer.length >= 30) {
      merged.push(buffer);
      buffer = '';
    }
  }
  if (buffer) {
    merged.push(buffer);
  }

  // Enforce maxLen and natural ending punctuation
  const chunks: string[] = [];
  for (const item of merged) {
    const pieces = item.length > maxLen ? splitLongFragment(item, maxLen) : [item];
    for (const piece of pieces) {
      let normalized = piece.trim();
      if (!normalized) continue;
      normalized = normalized.replace(/[,;:]+$/, '').trim();
      if (!normalized) continue;
      if (!/[.!?…]$/.test(normalized)) {
        normalized += '.';
      }
      chunks.push(normalized);
    }
  }

  return chunks;
}

export function speakChunked(options: SpeakChunkedOptions): SpeechChunkHandle {
  const {
    text,
    voice = null,
    speed = 1.15,
    volume = 0.85,
    startChunkIndex = 0,
    onChunkPrepared,
    onChunkStart,
    onEnd,
    onError,
  } = options;

  interface QueuedUtteranceState {
    idx: number;
    chunk: string;
    utterance: SpeechSynthesisUtterance;
    started: boolean;
    ended: boolean;
    errored: SpeechSynthesisErrorEvent | null;
  }

  let cancelled = false;
  let paused = false;
  let pausedBeforeStart = false;
  let finishedOrFailed = false;
  let initCompleted = false;
  let waitingChunkPause = false;
  let currentChunkHasStarted = false;
  let activeChunkIndex = Math.max(0, startChunkIndex);
  let fallbackTimer: ReturnType<typeof setTimeout> | null = null;
  let chunkPauseTimer: ReturnType<typeof setTimeout> | null = null;
  let currentUtterance: SpeechSynthesisUtterance | null = null;
  let queuedNext: QueuedUtteranceState | null = null;
  let activeArmTimerFn: (() => void) | null = null;
  const retriedConservativeForChunk = new Set<number>();

  const diagSessionId = options.sessionId ?? 'direct';
  const diagFragmentId = options.fragmentId ?? 'direct';
  const diagSource: PlaybackDiagnosticSource = options.playbackSource ?? 'main';

  const clearTimer = () => {
    if (fallbackTimer !== null) {
      clearTimeout(fallbackTimer);
      fallbackTimer = null;
    }
    if (chunkPauseTimer !== null) {
      clearTimeout(chunkPauseTimer);
      chunkPauseTimer = null;
    }
  };

  const detachUtterance = () => {
    if (currentUtterance) {
      currentUtterance.onstart = null;
      currentUtterance.onend = null;
      currentUtterance.onerror = null;
      currentUtterance = null;
    }
  };

  const detachQueuedUtterance = () => {
    if (queuedNext) {
      queuedNext.utterance.onstart = null;
      queuedNext.utterance.onend = null;
      queuedNext.utterance.onerror = null;
      queuedNext = null;
    }
  };

  const cancel = (reason: CancellationReason = 'user-stop') => {
    if (cancelled) return;
    cancelled = true;
    paused = false;
    waitingChunkPause = false;
    activeArmTimerFn = null;
    playbackDiagnostics.markCancelled(diagSessionId, diagFragmentId, activeChunkIndex, reason);
    if (queuedNext) {
      playbackDiagnostics.markCancelled(diagSessionId, diagFragmentId, queuedNext.idx, reason);
    }
    clearTimer();
    detachUtterance();
    detachQueuedUtterance();

    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      try {
        window.speechSynthesis.cancel();
      } catch {
        // Ignore cancel errors
      }
    }
  };

  const pause = () => {
    if (cancelled || finishedOrFailed || paused) return;
    paused = true;
    if (!currentChunkHasStarted) {
      pausedBeforeStart = true;
      playbackDiagnostics.markCancelled(diagSessionId, diagFragmentId, activeChunkIndex, 'user-pause');
    }
    clearTimer();

    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      try {
        window.speechSynthesis.pause();
      } catch {
        // Ignore pause errors
      }
    }
  };

  let speakIndexRef: ((idx: number) => void) | null = null;

  const resume = (): boolean => {
    if (cancelled || finishedOrFailed) return false;
    if (!paused) return true;
    paused = false;

    if (waitingChunkPause) {
      waitingChunkPause = false;
      if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
        try {
          window.speechSynthesis.cancel();
        } catch {
          // Ignore
        }
      }
      if (speakIndexRef) {
        speakIndexRef(activeChunkIndex);
        return true;
      }
    }

    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      try {
        const synth = window.speechSynthesis;
        if (synth.paused && (synth.speaking || synth.pending)) {
          synth.resume();
          activeArmTimerFn?.();
          return true;
        }
      } catch {
        // Fallback below if native resume fails
      }
    }

    // Native paused utterance is unavailable or dropped by browser: cancel cleanly without triggering onError
    cancelled = true;
    waitingChunkPause = false;
    activeArmTimerFn = null;
    clearTimer();
    detachUtterance();
    detachQueuedUtterance();
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      try {
        window.speechSynthesis.cancel();
      } catch {
        // Ignore
      }
    }
    return false;
  };

  const getCurrentChunkIndex = () => activeChunkIndex;

  const reportError = (detail: SpeechErrorDetail) => {
    finishedOrFailed = true;
    activeArmTimerFn = null;
    clearTimer();
    detachUtterance();
    detachQueuedUtterance();

    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      try {
        window.speechSynthesis.cancel();
      } catch {
        // Ignore cancel cleanup errors
      }
    }

    if (onError) {
      onError(detail);
    }
  };

  const hasSpeech =
    typeof window !== 'undefined' &&
    'speechSynthesis' in window &&
    typeof SpeechSynthesisUtterance !== 'undefined';

  if (!hasSpeech) {
    queueMicrotask(() => {
      if (cancelled) return;
      reportError({
        code: 'unavailable',
        message: 'SpeechSynthesis non disponible',
        chunkIndex: activeChunkIndex,
      });
    });
    return { cancel, pause, resume, getCurrentChunkIndex };
  }

  let chunks: string[];
  if (options.chunks && options.chunks.length > 0) {
    chunks = options.chunks.map((c) => c.trim()).filter(Boolean);
  } else if (options.naturalReading) {
    const cfg = getNaturalReadingConfig();
    const lang = voice?.language || 'fr-FR';
    const limits = getEngineFragmentLimits('browser', cfg);
    const normalized = normalizeForReading(text, {
      language: lang,
      enableNormalization: cfg.enableNormalization,
      enableFrenchPronunciation: cfg.enableFrenchPronunciation,
    });
    chunks = segmentTextNaturally(normalized, {
      language: lang,
      maxFragmentLength: limits.maxFragmentLength,
      softTargetLength: limits.softTargetLength,
      minFragmentLength: limits.minFragmentLength,
      enableIntelligentSegmentation: cfg.enableIntelligentSegmentation,
    }).map((s) => s.text);
  } else {
    chunks = splitIntoSpeechChunks(text);
  }
  if (chunks.length === 0) {
    queueMicrotask(() => {
      if (!cancelled) {
        finishedOrFailed = true;
        onEnd();
      }
    });
    return { cancel, pause, resume, getCurrentChunkIndex };
  }

  const initialIdx = Math.max(0, Math.min(startChunkIndex, chunks.length - 1));
  activeChunkIndex = initialIdx;
  const chunkPauses = options.chunkPausesMs ? [...options.chunkPausesMs] : [];

  // Only cancel when speechSynthesis actually holds active/pending/paused audio.
  // Unconditional cancel() between paragraphs tears down remote Online TTS connections.
  try {
    const synth = window.speechSynthesis;
    if (synth.speaking || synth.pending || synth.paused) {
      synth.cancel();
    }
  } catch {
    // Ignore
  }

  const clampedSpeed = Math.max(0.5, Math.min(2, Number.isFinite(speed) ? speed : 1.15));

  const getVoiceLocality = (utt: SpeechSynthesisUtterance): VoiceLocality => {
    if (!utt.voice) return 'unknown';
    return utt.voice.localService === false ? 'remote' : 'local';
  };

  const countWords = (value: string): number => {
    const parts = value.trim().split(/\s+/).filter(Boolean);
    return parts.length || 1;
  };

  const requestedVoiceOption: VoiceOption | null =
    voice && (voice.id !== 'default' || !options.voiceId || options.voiceId === 'default')
      ? voice
      : options.voiceId
      ? {
          id: options.voiceId,
          name: voice?.name || options.voiceId,
          tone: voice?.tone || 'Standard',
          engine: 'browser',
          isPremiumOnly: false,
          isGeminiHd: false,
          language: options.targetLanguage || voice?.language || '',
          rate: voice?.rate ?? 1,
          pitch: voice?.pitch ?? 1,
        }
      : null;

  const voicePolicy: SpeechVoiceResolutionPolicy = {
    targetLanguage:
      options.targetLanguage !== undefined
        ? options.targetLanguage
        : requestedVoiceOption?.language ?? null,
    selectionMode: options.selectionMode,
    allowRemote: options.allowRemoteVoice,
    requireLocal: options.requireLocalVoice,
    allowUnknownOrigin: options.allowUnknownOrigin,
    remoteConsentGranted: options.remoteConsentGranted,
    strictLanguageMatch: options.strictLanguageMatch,
  };

  let activeResolvedOption: VoiceOption | null = requestedVoiceOption;

  const recordSubmittedForChunk = (
    idx: number,
    chunk: string,
    utt: SpeechSynthesisUtterance,
    resolvedOpt?: VoiceOption | null
  ) => {
    const plannedPauseBeforeMs =
      idx === initialIdx
        ? options.plannedPauseBeforeMs ?? null
        : Math.max(0, Math.round(chunkPauses[idx - 1] ?? 0));

    const effectiveOpt = resolvedOpt ?? activeResolvedOption;
    const boundVoiceId =
      utt.voice?.voiceURI ||
      utt.voice?.name ||
      effectiveOpt?.id ||
      options.voiceId ||
      voice?.id ||
      'default';
    const boundVoiceName =
      utt.voice?.name || effectiveOpt?.name || voice?.name || 'Voix par défaut';
    const boundLanguage =
      utt.lang || effectiveOpt?.language || voice?.language || 'fr-FR';

    playbackDiagnostics.recordSpeakSubmitted({
      sessionId: diagSessionId,
      fragmentId: diagFragmentId,
      fragmentIndex: idx,
      source: diagSource,
      voiceId: boundVoiceId,
      voiceName: boundVoiceName,
      language: boundLanguage,
      voiceLocality: getVoiceLocality(utt),
      characters: chunk.length,
      words: countWords(chunk),
      prepDurationMs: idx === initialIdx ? options.prepDurationMs ?? 0 : 0,
      plannedPauseMs: Math.max(0, Math.round(chunkPauses[idx] ?? 0)),
      plannedPauseBeforeMs,
    });
  };

  const tryConservativeFallback = (
    idx: number,
    chunk: string,
    errCode: string,
    resolvedLang: string
  ): boolean => {
    const CONSERVATIVE_MAX_LEN = 220;
    const isRetryableChunkError =
      errCode === 'synthesis-failed' ||
      errCode === 'timeout' ||
      errCode === 'audio-busy' ||
      errCode === 'unknown';

    if (
      !isRetryableChunkError ||
      chunk.length <= CONSERVATIVE_MAX_LEN ||
      retriedConservativeForChunk.has(idx)
    ) {
      return false;
    }

    const subFragments = segmentTextNaturally(chunk, {
      language: resolvedLang,
      maxFragmentLength: CONSERVATIVE_MAX_LEN,
      softTargetLength: 180,
      minFragmentLength: 40,
      enableIntelligentSegmentation: true,
    })
      .map((s) => s.text.trim())
      .filter(Boolean);

    if (subFragments.length <= 1) {
      return false;
    }

    const origPause = chunkPauses[idx] ?? 0;
    chunks.splice(idx, 1, ...subFragments);
    const insertedPauses = subFragments.map((_, subIdx) =>
      subIdx === subFragments.length - 1 ? origPause : 0
    );
    chunkPauses.splice(idx, 1, ...insertedPauses);

    for (let k = 0; k < subFragments.length; k++) {
      retriedConservativeForChunk.add(idx + k);
    }

    return true;
  };

  const bindActiveUtterance = (
    idx: number,
    chunk: string,
    utterance: SpeechSynthesisUtterance,
    alreadySubmitted: boolean,
    initialStarted: boolean
  ) => {
    currentUtterance = utterance;
    let settled = false;
    let chunkStarted = initialStarted;
    currentChunkHasStarted = initialStarted;
    pausedBeforeStart = false;
    let extensionsUsed = 0;
    const maxExtensions = 2;

    const wordCount = countWords(chunk);
    const timeoutMs = Math.max(8000, (wordCount / (1.0 * clampedSpeed) + 6) * 1000);
    const resolvedLang = utterance.lang || voice?.language || 'fr-FR';

    const armSafetyTimer = () => {
      clearTimer();
      if (cancelled || settled || paused || finishedOrFailed) return;

      fallbackTimer = setTimeout(() => {
        if (cancelled || settled || paused || finishedOrFailed) return;
        if (currentUtterance !== utterance) return;

        let isStillSpeaking = false;
        let isPending = false;
        let isNativePaused = false;
        try {
          isStillSpeaking = Boolean(window.speechSynthesis.speaking);
          isPending = Boolean(window.speechSynthesis.pending);
          isNativePaused = Boolean(window.speechSynthesis.paused);
        } catch {
          // Ignore status check error
        }

        if ((isStillSpeaking || isPending) && !isNativePaused && extensionsUsed < maxExtensions) {
          extensionsUsed += 1;
          armSafetyTimer();
          return;
        }

        settled = true;
        playbackDiagnostics.recordOnError(diagSessionId, diagFragmentId, idx, 'timeout');
        if (tryConservativeFallback(idx, chunk, 'timeout', resolvedLang)) {
          activeArmTimerFn = null;
          clearTimer();
          detachUtterance();
          detachQueuedUtterance();
          try {
            window.speechSynthesis.cancel();
          } catch {
            // Ignore
          }
          speakIndex(idx);
          return;
        }

        reportError({
          code: 'timeout',
          message: 'La synthèse vocale ne répond plus.',
          chunkIndex: idx,
        });
      }, timeoutMs);
    };

    activeArmTimerFn = armSafetyTimer;

    const maybePreQueueNext = () => {
      if (!options.experimentalQueueNext) return;
      if (queuedNext || paused || cancelled || finishedOrFailed) return;
      const nextIdx = idx + 1;
      if (nextIdx >= chunks.length) return;
      const extraPauseMs = Math.max(0, Math.round(chunkPauses[idx] ?? 0));
      if (extraPauseMs > 0) return;

      const nextChunk = chunks[nextIdx];
      const { resolution: nextResolution, utterance: nextUtt } = createCheckedUtterance(
        nextChunk,
        requestedVoiceOption,
        clampedSpeed,
        volume,
        voicePolicy
      );
      if (!nextResolution.ok || !nextUtt) {
        return;
      }

      const qState: QueuedUtteranceState = {
        idx: nextIdx,
        chunk: nextChunk,
        utterance: nextUtt,
        started: false,
        ended: false,
        errored: null,
      };
      queuedNext = qState;

      nextUtt.onstart = () => {
        if (cancelled || finishedOrFailed || queuedNext !== qState) return;
        qState.started = true;
        playbackDiagnostics.recordOnStart(diagSessionId, diagFragmentId, nextIdx);
      };
      nextUtt.onend = () => {
        if (cancelled || finishedOrFailed || queuedNext !== qState) return;
        qState.ended = true;
        playbackDiagnostics.recordOnEnd(diagSessionId, diagFragmentId, nextIdx);
      };
      nextUtt.onerror = (event: SpeechSynthesisErrorEvent) => {
        if (cancelled || finishedOrFailed || queuedNext !== qState) return;
        qState.errored = event;
      };

      recordSubmittedForChunk(nextIdx, nextChunk, nextUtt, nextResolution.resolvedOption);
      try {
        window.speechSynthesis.speak(nextUtt);
      } catch (err) {
        if (queuedNext === qState) {
          detachQueuedUtterance();
        }
        void err;
      }
    };

    utterance.onstart = () => {
      if (cancelled || settled || finishedOrFailed) return;
      if (currentUtterance !== utterance) return;
      if (paused) {
        try {
          window.speechSynthesis.pause();
        } catch {
          // Ignore pause error
        }
        return;
      }
      if (!chunkStarted) {
        chunkStarted = true;
        currentChunkHasStarted = true;
        if (!pausedBeforeStart) {
          playbackDiagnostics.recordOnStart(diagSessionId, diagFragmentId, idx);
        }
        onChunkStart?.(idx, chunks.length, chunk);
      }
      maybePreQueueNext();
    };

    utterance.onend = () => {
      if (cancelled || settled || finishedOrFailed) return;
      if (currentUtterance !== utterance) return;
      settled = true;
      activeArmTimerFn = null;
      clearTimer();
      detachUtterance();

      if (!pausedBeforeStart) {
        playbackDiagnostics.recordOnEnd(diagSessionId, diagFragmentId, idx);
      }

      // Fallback for browsers with incomplete events that emit onend without prior onstart
      if (!chunkStarted && !paused) {
        chunkStarted = true;
        currentChunkHasStarted = true;
        onChunkStart?.(idx, chunks.length, chunk);
      }

      const nextIdx = idx + 1;
      activeChunkIndex = nextIdx;
      if (nextIdx >= chunks.length) {
        detachQueuedUtterance();
        finishedOrFailed = true;
        onEnd();
        return;
      }

      onChunkPrepared?.(nextIdx, chunks.length, chunks[nextIdx]);
      const extraPauseMs = Math.max(0, Math.round(chunkPauses[idx] ?? 0));
      if (extraPauseMs > 0) {
        detachQueuedUtterance();
        waitingChunkPause = true;
        if (paused || cancelled || finishedOrFailed) {
          return;
        }
        chunkPauseTimer = setTimeout(() => {
          chunkPauseTimer = null;
          waitingChunkPause = false;
          if (!paused && !cancelled && !finishedOrFailed) {
            speakIndex(nextIdx);
          }
        }, extraPauseMs);
        return;
      }

      if (paused || cancelled || finishedOrFailed) {
        return;
      }

      // Promote already-queued next utterance if experimentalQueueNext submitted it
      if (queuedNext && queuedNext.idx === nextIdx) {
        const promoted = queuedNext;
        queuedNext = null;
        if (promoted.errored) {
          const qErrCode =
            typeof promoted.errored?.error === 'string' && promoted.errored.error
              ? promoted.errored.error
              : 'synthesis-failed';
          playbackDiagnostics.recordOnError(diagSessionId, diagFragmentId, nextIdx, qErrCode);
          if (tryConservativeFallback(nextIdx, promoted.chunk, qErrCode, resolvedLang)) {
            speakIndex(nextIdx);
            return;
          }
          reportError({
            code: qErrCode,
            message: 'La lecture vocale a été interrompue.',
            chunkIndex: nextIdx,
            cause: promoted.errored,
          });
          return;
        }

        const activeRef = bindActiveUtterance(
          nextIdx,
          promoted.chunk,
          promoted.utterance,
          true,
          promoted.started
        );
        if (promoted.started) {
          onChunkStart?.(nextIdx, chunks.length, promoted.chunk);
        }
        if (promoted.ended) {
          queueMicrotask(() => {
            if (!cancelled && !finishedOrFailed && currentUtterance === promoted.utterance) {
              activeRef.triggerOnEnd();
            }
          });
        }
        return;
      }

      speakIndex(nextIdx);
    };

    utterance.onerror = (event: SpeechSynthesisErrorEvent) => {
      if (cancelled || settled || finishedOrFailed) return;
      if (currentUtterance !== utterance) return;

      const errCode =
        typeof event?.error === 'string' && event.error ? event.error : 'synthesis-failed';
      settled = true;
      playbackDiagnostics.recordOnError(diagSessionId, diagFragmentId, idx, errCode);

      if (tryConservativeFallback(idx, chunk, errCode, resolvedLang)) {
        activeArmTimerFn = null;
        clearTimer();
        detachUtterance();
        detachQueuedUtterance();
        speakIndex(idx);
        return;
      }

      const nativeMsg =
        errCode === 'voice-unavailable'
          ? VOICE_UNAVAILABLE_MESSAGE
          : errCode === 'language-unavailable'
          ? LANGUAGE_UNAVAILABLE_MESSAGE
          : 'La lecture vocale a été interrompue.';

      reportError({
        code: errCode,
        message: nativeMsg,
        chunkIndex: idx,
        cause: event,
        unavailableVoiceId:
          errCode === 'voice-unavailable'
            ? utterance.voice?.voiceURI || utterance.voice?.name || options.voiceId || voice?.id || null
            : null,
      });
    };

    if (initialStarted) {
      maybePreQueueNext();
    }

    armSafetyTimer();

    if (!alreadySubmitted) {
      recordSubmittedForChunk(idx, chunk, utterance);
      try {
        window.speechSynthesis.speak(utterance);
      } catch (err) {
        if (cancelled || settled || finishedOrFailed) return { triggerOnEnd: () => {} };
        settled = true;
        playbackDiagnostics.recordOnError(diagSessionId, diagFragmentId, idx, 'synthesis-failed');
        if (tryConservativeFallback(idx, chunk, 'synthesis-failed', resolvedLang)) {
          activeArmTimerFn = null;
          clearTimer();
          detachUtterance();
          detachQueuedUtterance();
          speakIndex(idx);
          return { triggerOnEnd: () => {} };
        }
        reportError({
          code: 'synthesis-failed',
          message: 'Impossible de démarrer la synthèse vocale.',
          chunkIndex: idx,
          cause: err,
        });
      }
    }

    return {
      triggerOnEnd: () => {
        utterance.onend?.(new Event('end') as SpeechSynthesisEvent);
      },
    };
  };

  const emitResolutionFailure = (idx: number, resolution: SpeechVoiceResolution) => {
    const detail: SpeechErrorDetail = {
      code: resolution.errorCode || 'voice-unavailable',
      message: resolution.errorMessage || VOICE_UNAVAILABLE_MESSAGE,
      chunkIndex: idx,
      unavailableVoiceId: resolution.unavailableVoiceId,
      suggestedAlternatives: resolution.suggestedAlternatives,
    };
    if (!initCompleted) {
      queueMicrotask(() => {
        if (!cancelled && !finishedOrFailed) {
          reportError(detail);
        }
      });
    } else {
      reportError(detail);
    }
  };

  const speakIndex = (idx: number) => {
    if (cancelled || paused || finishedOrFailed) return;
    if (idx >= chunks.length) {
      finishedOrFailed = true;
      activeArmTimerFn = null;
      clearTimer();
      detachUtterance();
      detachQueuedUtterance();
      onEnd();
      return;
    }

    activeChunkIndex = idx;
    const chunk = chunks[idx];
    onChunkPrepared?.(idx, chunks.length, chunk);

    if (cancelled || paused || finishedOrFailed) return;

    const { resolution, utterance } = createCheckedUtterance(
      chunk,
      requestedVoiceOption,
      clampedSpeed,
      volume,
      voicePolicy
    );

    if (!resolution.ok || !utterance) {
      emitResolutionFailure(idx, resolution);
      return;
    }

    activeResolvedOption = resolution.resolvedOption ?? requestedVoiceOption;
    bindActiveUtterance(idx, chunk, utterance, false, false);
  };

  speakIndexRef = speakIndex;
  speakIndex(initialIdx);
  initCompleted = true;

  return { cancel, pause, resume, getCurrentChunkIndex };
}

