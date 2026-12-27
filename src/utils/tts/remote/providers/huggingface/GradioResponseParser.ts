import { createRemoteError } from '../../RemoteErrorHandler';
import type { RemoteAudioFormat } from '../../RemoteTypes';

export interface GradioApiParameter {
  label?: string;
  parameter_name?: string;
  parameter_has_default?: boolean;
  parameter_default?: unknown;
  type?: string;
  python_type?: { type?: string; description?: string };
  component?: string;
  example_input?: unknown;
  choices?: string[];
}

export interface GradioEndpointInfo {
  parameters?: GradioApiParameter[];
  returns?: GradioApiParameter[];
  type?: { generator?: boolean; cancel?: boolean };
}

export interface GradioApiSchema {
  named_endpoints?: Record<string, GradioEndpointInfo>;
  unnamed_endpoints?: Record<string, GradioEndpointInfo>;
}

export interface ParsedKokoroEndpoint {
  endpoint: string;
  info: GradioEndpointInfo;
  textParam: string | null;
  languageParam: string | null;
  voiceParam: string | null;
  speedParam: string | null;
  usesNamedParams: boolean;
  availableVoices: string[];
  availableLanguages: string[];
}

function normalizeText(value: string | undefined): string {
  return (value || '').trim().toLowerCase();
}

function extractChoices(param?: GradioApiParameter): string[] {
  if (!param) return [];
  if (Array.isArray(param.choices)) {
    return param.choices.filter((c): c is string => typeof c === 'string' && c.trim().length > 0);
  }
  const pyType = param.python_type?.type || '';
  const literalMatch = pyType.match(/Literal\[([^\]]+)\]/i);
  if (literalMatch && literalMatch[1]) {
    return literalMatch[1]
      .split(',')
      .map((item) => item.trim().replace(/^['"]|['"]$/g, ''))
      .filter(Boolean);
  }
  return [];
}

/**
 * Strictly inspects the Gradio API schema for the configured Kokoro endpoint ONLY.
 * Never falls back to any other TTS engine endpoint (e.g. Bark, Edge, XTTS, F5).
 */
export function inspectKokoroEndpoint(
  schema: GradioApiSchema | null | undefined,
  expectedEndpoint: string,
  providerId: string
): ParsedKokoroEndpoint {
  const cleanExpected = expectedEndpoint.trim().startsWith('/')
    ? expectedEndpoint.trim()
    : `/${expectedEndpoint.trim()}`;

  const named = schema?.named_endpoints;
  if (!named || typeof named !== 'object') {
    throw createRemoteError('provider-api-changed', {
      providerId,
      message: `Le schéma d'API du service vocal ne expose aucun endpoint nommé pour "${cleanExpected}".`,
    });
  }

  const endpointInfo = named[cleanExpected];
  if (!endpointInfo) {
    throw createRemoteError('provider-api-changed', {
      providerId,
      message: `L'endpoint Kokoro attendu ("${cleanExpected}") est absent du service vocal distant.`,
    });
  }

  const params = Array.isArray(endpointInfo.parameters) ? endpointInfo.parameters : [];
  if (params.length === 0) {
    throw createRemoteError('provider-api-changed', {
      providerId,
      message: `L'endpoint "${cleanExpected}" ne déclare aucun paramètre exploitable.`,
    });
  }

  let textParam: string | null = null;
  let languageParam: string | null = null;
  let voiceParam: string | null = null;
  let speedParam: string | null = null;
  let availableVoices: string[] = [];
  let availableLanguages: string[] = [];

  for (const param of params) {
    const key = normalizeText(param.parameter_name) || normalizeText(param.label);
    const paramName = param.parameter_name?.trim() || null;
    if (!paramName) continue;

    if (
      !textParam &&
      (key.includes('text') || key.includes('prompt') || key.includes('input') || key.includes('phrase'))
    ) {
      textParam = paramName;
      continue;
    }
    if (!languageParam && (key.includes('lang') || key.includes('locale'))) {
      languageParam = paramName;
      availableLanguages = extractChoices(param);
      continue;
    }
    if (!voiceParam && (key.includes('voice') || key.includes('speaker') || key.includes('voix'))) {
      voiceParam = paramName;
      availableVoices = extractChoices(param);
      continue;
    }
    if (!speedParam && (key.includes('speed') || key.includes('rate') || key.includes('vitesse'))) {
      speedParam = paramName;
      continue;
    }
  }

  if (!textParam) {
    throw createRemoteError('provider-api-changed', {
      providerId,
      message: `Impossible d'identifier le paramètre texte sur l'endpoint "${cleanExpected}".`,
    });
  }

  return {
    endpoint: cleanExpected,
    info: endpointInfo,
    textParam,
    languageParam,
    voiceParam,
    speedParam,
    usesNamedParams: true,
    availableVoices,
    availableLanguages,
  };
}

/**
 * Builds the parameter payload strictly matching the inspected endpoint schema.
 */
export function buildKokoroPayload(
  parsed: ParsedKokoroEndpoint,
  input: {
    text: string;
    language: string;
    voice: string;
    speed?: number;
  }
): Record<string, unknown> {
  const payload: Record<string, unknown> = {};
  const params = parsed.info.parameters || [];

  for (const param of params) {
    const name = param.parameter_name?.trim();
    if (!name) continue;

    if (name === parsed.textParam) {
      payload[name] = input.text;
    } else if (parsed.languageParam && name === parsed.languageParam) {
      payload[name] = input.language;
    } else if (parsed.voiceParam && name === parsed.voiceParam) {
      payload[name] = input.voice;
    } else if (parsed.speedParam && name === parsed.speedParam) {
      const safeSpeed =
        typeof input.speed === 'number' && Number.isFinite(input.speed)
          ? Math.max(0.5, Math.min(2.0, input.speed))
          : 1.0;
      payload[name] = safeSpeed;
    } else if (param.parameter_has_default) {
      payload[name] = param.parameter_default;
    }
  }

  return payload;
}

export interface ExtractedGradioAudioRef {
  url: string | null;
  mimeType: string | null;
  blob: Blob | null;
  arrayBuffer: ArrayBuffer | null;
}

function isAllowedAudioUrl(raw: string): boolean {
  const clean = raw.trim();
  if (!clean) return false;
  if (clean.startsWith('data:audio/')) return true;
  if (clean.startsWith('blob:')) return true;
  try {
    const parsed = new URL(clean);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

function extractRefFromCandidate(candidate: unknown): ExtractedGradioAudioRef | null {
  if (!candidate) return null;

  if (typeof Blob !== 'undefined' && candidate instanceof Blob) {
    return {
      url: null,
      mimeType: candidate.type || null,
      blob: candidate,
      arrayBuffer: null,
    };
  }

  if (candidate instanceof ArrayBuffer) {
    return {
      url: null,
      mimeType: null,
      blob: null,
      arrayBuffer: candidate,
    };
  }

  if (ArrayBuffer.isView(candidate)) {
    const view = new Uint8Array(
      candidate.buffer,
      candidate.byteOffset,
      candidate.byteLength
    );
    const copy = new Uint8Array(view.byteLength);
    copy.set(view);
    return {
      url: null,
      mimeType: null,
      blob: null,
      arrayBuffer: copy.buffer,
    };
  }

  if (typeof candidate === 'string') {
    if (isAllowedAudioUrl(candidate)) {
      return {
        url: candidate.trim(),
        mimeType: null,
        blob: null,
        arrayBuffer: null,
      };
    }
    return null;
  }

  if (typeof candidate === 'object') {
    const obj = candidate as Record<string, unknown>;
    const url = typeof obj.url === 'string' && isAllowedAudioUrl(obj.url) ? obj.url.trim() : null;
    const mimeType = typeof obj.mime_type === 'string' ? obj.mime_type.trim() : null;
    if (url) {
      return { url, mimeType, blob: null, arrayBuffer: null };
    }
    if (obj.value !== undefined) {
      return extractRefFromCandidate(obj.value);
    }
  }

  return null;
}

export function extractAudioRefFromGradioResponse(
  response: unknown,
  providerId: string
): ExtractedGradioAudioRef {
  const dataField =
    response && typeof response === 'object' && 'data' in response
      ? (response as { data?: unknown }).data
      : response;

  const candidates = Array.isArray(dataField) ? dataField : [dataField];

  for (const item of candidates) {
    const ref = extractRefFromCandidate(item);
    if (ref) return ref;
  }

  throw createRemoteError('audio-invalid', {
    providerId,
    message: "Le service vocal n'a renvoyé aucun fichier audio exploitable.",
  });
}

export function detectAudioFormatFromBytesAndMime(
  bytes: Uint8Array,
  mimeType?: string | null
): { format: RemoteAudioFormat; mimeType: string } {
  const lowerMime = (mimeType || '').toLowerCase();

  if (bytes.byteLength >= 12) {
    const riff =
      bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46;
    const wave =
      bytes[8] === 0x57 && bytes[9] === 0x41 && bytes[10] === 0x56 && bytes[11] === 0x45;
    if (riff && wave) {
      return { format: 'wav', mimeType: 'audio/wav' };
    }

    const ogg =
      bytes[0] === 0x4f && bytes[1] === 0x67 && bytes[2] === 0x67 && bytes[3] === 0x53;
    if (ogg) {
      return { format: 'ogg', mimeType: 'audio/ogg' };
    }

    const flac =
      bytes[0] === 0x66 && bytes[1] === 0x4c && bytes[2] === 0x61 && bytes[3] === 0x43;
    if (flac) {
      return { format: 'flac', mimeType: 'audio/flac' };
    }

    const id3 = bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33;
    const mpegSync = bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0;
    if (id3 || mpegSync) {
      return { format: 'mp3', mimeType: 'audio/mpeg' };
    }

    const webm =
      bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3;
    if (webm) {
      return { format: 'webm', mimeType: 'audio/webm' };
    }
  }

  if (lowerMime.includes('wav')) return { format: 'wav', mimeType: 'audio/wav' };
  if (lowerMime.includes('mpeg') || lowerMime.includes('mp3')) {
    return { format: 'mp3', mimeType: 'audio/mpeg' };
  }
  if (lowerMime.includes('ogg')) return { format: 'ogg', mimeType: 'audio/ogg' };
  if (lowerMime.includes('flac')) return { format: 'flac', mimeType: 'audio/flac' };
  if (lowerMime.includes('webm')) return { format: 'webm', mimeType: 'audio/webm' };

  return { format: 'unknown', mimeType: lowerMime || 'application/octet-stream' };
}

export function looksLikeHtmlOrJsonErrorPayload(bytes: Uint8Array): boolean {
  const sampleLen = Math.min(bytes.byteLength, 64);
  if (sampleLen === 0) return true;
  let prefix = '';
  for (let i = 0; i < sampleLen; i += 1) {
    prefix += String.fromCharCode(bytes[i]);
  }
  const trimmed = prefix.trim().toLowerCase();
  return (
    trimmed.startsWith('<!doctype') ||
    trimmed.startsWith('<html') ||
    trimmed.startsWith('{"error') ||
    trimmed.startsWith('{"detail')
  );
}

/**
 * Parses PCM WAV metadata (sample rate and duration in seconds) directly from RIFF headers.
 */
export function parseWavMetadata(buffer: ArrayBuffer): {
  sampleRate: number | null;
  durationSec: number | null;
} {
  if (buffer.byteLength < 44) {
    return { sampleRate: null, durationSec: null };
  }
  const view = new DataView(buffer);
  const riff =
    view.getUint8(0) === 0x52 &&
    view.getUint8(1) === 0x49 &&
    view.getUint8(2) === 0x46 &&
    view.getUint8(3) === 0x46;
  const wave =
    view.getUint8(8) === 0x57 &&
    view.getUint8(9) === 0x41 &&
    view.getUint8(10) === 0x56 &&
    view.getUint8(11) === 0x45;
  if (!riff || !wave) {
    return { sampleRate: null, durationSec: null };
  }

  let offset = 12;
  let sampleRate: number | null = null;
  let byteRate: number | null = null;
  let dataSize: number | null = null;

  while (offset + 8 <= buffer.byteLength) {
    const chunkId =
      String.fromCharCode(view.getUint8(offset)) +
      String.fromCharCode(view.getUint8(offset + 1)) +
      String.fromCharCode(view.getUint8(offset + 2)) +
      String.fromCharCode(view.getUint8(offset + 3));
    const chunkSize = view.getUint32(offset + 4, true);
    const dataOffset = offset + 8;

    if (chunkId === 'fmt ' && chunkSize >= 16 && dataOffset + 16 <= buffer.byteLength) {
      sampleRate = view.getUint32(dataOffset + 4, true);
      byteRate = view.getUint32(dataOffset + 8, true);
    } else if (chunkId === 'data') {
      dataSize = Math.min(chunkSize, Math.max(0, buffer.byteLength - dataOffset));
      break;
    }

    offset = dataOffset + chunkSize + (chunkSize % 2);
  }

  const durationSec =
    byteRate && byteRate > 0 && dataSize !== null && dataSize >= 0
      ? Math.round((dataSize / byteRate) * 1000) / 1000
      : null;

  return {
    sampleRate: sampleRate && sampleRate > 0 ? sampleRate : null,
    durationSec,
  };
}
