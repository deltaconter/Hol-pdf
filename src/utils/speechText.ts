import { VoiceOption } from '../types';
import { createUtterance } from './browserVoices';

export interface SpeakChunkedOptions {
  text: string;
  voice?: VoiceOption | null;
  speed?: number;
  volume?: number;
  onChunkStart?: (index: number, total: number, chunk: string) => void;
  onEnd: () => void;
  onError?: (error: unknown) => void;
}

export interface SpeechChunkHandle {
  cancel: () => void;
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
    onChunkStart,
    onEnd,
    onError,
  } = options;

  let cancelled = false;
  let fallbackTimer: ReturnType<typeof setTimeout> | null = null;
  let currentUtterance: SpeechSynthesisUtterance | null = null;

  const clearTimer = () => {
    if (fallbackTimer !== null) {
      clearTimeout(fallbackTimer);
      fallbackTimer = null;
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

  const cancel = () => {
    if (cancelled) return;
    cancelled = true;
    clearTimer();
    detachUtterance();

    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      try {
        window.speechSynthesis.cancel();
      } catch {
        // Ignore cancel errors
      }
    }
  };

  const hasSpeech =
    typeof window !== 'undefined' &&
    'speechSynthesis' in window &&
    typeof SpeechSynthesisUtterance !== 'undefined';

  if (!hasSpeech) {
    queueMicrotask(() => {
      if (cancelled) return;
      if (onError) {
        onError(new Error('SpeechSynthesis non disponible'));
      } else {
        onEnd();
      }
    });
    return { cancel };
  }

  const chunks = splitIntoSpeechChunks(text);
  if (chunks.length === 0) {
    queueMicrotask(() => {
      if (!cancelled) onEnd();
    });
    return { cancel };
  }

  try {
    window.speechSynthesis.cancel();
  } catch {
    // Ignore
  }

  const clampedSpeed = Math.max(0.5, Math.min(2, Number.isFinite(speed) ? speed : 1.15));

  const speakIndex = (idx: number) => {
    if (cancelled) return;
    if (idx >= chunks.length) {
      clearTimer();
      detachUtterance();
      onEnd();
      return;
    }

    const chunk = chunks[idx];
    onChunkStart?.(idx, chunks.length, chunk);

    const utterance = createUtterance(chunk, voice, clampedSpeed, volume);
    currentUtterance = utterance;
    let settled = false;

    const wordCount = chunk.split(/\s+/).filter(Boolean).length || 1;
    const timeoutMs = (wordCount / (1.2 * clampedSpeed) + 5) * 1000;

    const armSafetyTimer = () => {
      clearTimer();
      fallbackTimer = setTimeout(() => {
        if (cancelled || settled) return;
        try {
          if (window.speechSynthesis.speaking || window.speechSynthesis.paused) {
            armSafetyTimer();
            return;
          }
        } catch {
          // Ignore status check error
        }
        settled = true;
        detachUtterance();
        speakIndex(idx + 1);
      }, timeoutMs);
    };

    utterance.onend = () => {
      if (cancelled || settled) return;
      settled = true;
      clearTimer();
      detachUtterance();
      speakIndex(idx + 1);
    };

    utterance.onerror = (event: SpeechSynthesisErrorEvent) => {
      if (cancelled || settled) return;
      const errCode = event?.error;
      if (errCode === 'canceled' || errCode === 'interrupted') {
        return;
      }
      settled = true;
      clearTimer();
      detachUtterance();
      if (onError) {
        onError(event);
      } else {
        onEnd();
      }
    };

    armSafetyTimer();

    try {
      window.speechSynthesis.speak(utterance);
    } catch (err) {
      if (cancelled || settled) return;
      settled = true;
      clearTimer();
      detachUtterance();
      if (onError) {
        onError(err);
      } else {
        onEnd();
      }
    }
  };

  speakIndex(0);

  return { cancel };
}
