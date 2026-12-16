import { NEURAL_SAMPLE_RATE, QUICK_TEST_EXTRACT_ID } from './localConfig';
import type { NeuralSynthesisResult } from './localTypes';

export interface ParsedWavHeader {
  chunkId: string;
  chunkSize: number;
  format: string;
  subchunk1Id: string;
  subchunk1Size: number;
  audioFormat: number;
  numChannels: number;
  sampleRate: number;
  byteRate: number;
  blockAlign: number;
  bitsPerSample: number;
  subchunk2Id: string;
  dataByteLength: number;
  sampleCount: number;
  durationSec: number;
}

export function encodeFloat32ToWavBytes(
  samples: Float32Array,
  sampleRate: number = NEURAL_SAMPLE_RATE,
  numChannels: number = 1
): Uint8Array {
  if (!samples || samples.length === 0) {
    throw new Error('WAV_EMPTY_SAMPLES');
  }
  if (!Number.isFinite(sampleRate) || sampleRate < 8000 || sampleRate > 192000) {
    throw new Error(`WAV_INVALID_SAMPLE_RATE:${sampleRate}`);
  }
  if (!Number.isInteger(numChannels) || numChannels < 1 || numChannels > 2) {
    throw new Error(`WAV_INVALID_CHANNELS:${numChannels}`);
  }

  const bitsPerSample = 16;
  const bytesPerSample = bitsPerSample / 8;
  const blockAlign = numChannels * bytesPerSample;
  const byteRate = sampleRate * blockAlign;
  const dataByteLength = samples.length * bytesPerSample;
  const headerLength = 44;
  const buffer = new ArrayBuffer(headerLength + dataByteLength);
  const view = new DataView(buffer);

  const writeAscii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i += 1) {
      view.setUint8(offset + i, text.charCodeAt(i));
    }
  };

  writeAscii(0, 'RIFF');
  view.setUint32(4, 36 + dataByteLength, true);
  writeAscii(8, 'WAVE');
  writeAscii(12, 'fmt ');
  view.setUint32(16, 16, true); // PCM fmt subchunk size
  view.setUint16(20, 1, true); // AudioFormat = 1 (Linear PCM)
  view.setUint16(22, numChannels, true);
  view.setUint32(24, Math.round(sampleRate), true);
  view.setUint32(28, Math.round(byteRate), true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitsPerSample, true);
  writeAscii(36, 'data');
  view.setUint32(40, dataByteLength, true);

  let writeOffset = headerLength;
  for (let i = 0; i < samples.length; i += 1) {
    const raw = samples[i];
    const safe = Number.isFinite(raw) ? raw : 0;
    const clamped = Math.max(-1, Math.min(1, safe));
    const int16 = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
    const boundedInt16 = Math.max(-32768, Math.min(32767, int16));
    view.setInt16(writeOffset, boundedInt16, true);
    writeOffset += 2;
  }

  return new Uint8Array(buffer);
}

export function encodeFloat32ToWavBlob(
  samples: Float32Array,
  sampleRate: number = NEURAL_SAMPLE_RATE,
  numChannels: number = 1
): Blob {
  const bytes = encodeFloat32ToWavBytes(samples, sampleRate, numChannels);
  return new Blob([bytes.buffer as ArrayBuffer], { type: 'audio/wav' });
}

export function parseWavHeader(bytes: Uint8Array): ParsedWavHeader {
  if (!bytes || bytes.byteLength < 44) {
    throw new Error('WAV_HEADER_TOO_SHORT');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const readAscii = (offset: number, len: number): string => {
    let out = '';
    for (let i = 0; i < len; i += 1) {
      out += String.fromCharCode(view.getUint8(offset + i));
    }
    return out;
  };

  const chunkId = readAscii(0, 4);
  const chunkSize = view.getUint32(4, true);
  const format = readAscii(8, 4);
  const subchunk1Id = readAscii(12, 4);
  const subchunk1Size = view.getUint32(16, true);
  const audioFormat = view.getUint16(20, true);
  const numChannels = view.getUint16(22, true);
  const sampleRate = view.getUint32(24, true);
  const byteRate = view.getUint32(28, true);
  const blockAlign = view.getUint16(32, true);
  const bitsPerSample = view.getUint16(34, true);
  const subchunk2Id = readAscii(36, 4);
  const dataByteLength = view.getUint32(40, true);

  const bytesPerSample = Math.max(1, bitsPerSample / 8);
  const sampleCount = Math.floor(dataByteLength / (bytesPerSample * Math.max(1, numChannels)));
  const durationSec = sampleRate > 0 ? sampleCount / sampleRate : 0;

  return {
    chunkId,
    chunkSize,
    format,
    subchunk1Id,
    subchunk1Size,
    audioFormat,
    numChannels,
    sampleRate,
    byteRate,
    blockAlign,
    bitsPerSample,
    subchunk2Id,
    dataByteLength,
    sampleCount,
    durationSec,
  };
}

export function buildWavDownloadFilename(extractLabel?: string): string {
  const safeSlug = (extractLabel || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  if (!safeSlug || safeSlug === 'narration' || safeSlug === 'demo') {
    return 'Holpdf_Kokoro_ff_siwis_demo.wav';
  }
  return `Holpdf_Kokoro_ff_siwis_${safeSlug}.wav`;
}

export function buildWavDownloadFilenameFromResult(
  result: Pick<NeuralSynthesisResult, 'extractId' | 'extractLabel' | 'voiceId'>
): string {
  const voiceSlug = (result.voiceId || 'ff_siwis')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '') || 'ff_siwis';

  const normalizedId = (result.extractId || '').trim().toLowerCase();
  const normalizedLabel = (result.extractLabel || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');

  let extractSlug: string;
  if (normalizedId === QUICK_TEST_EXTRACT_ID || normalizedLabel === 'test_rapide') {
    extractSlug = 'test_rapide';
  } else if (normalizedId === 'narration' || normalizedLabel === 'narration') {
    extractSlug = 'narration';
  } else if (normalizedId === 'dialogue' || normalizedLabel === 'dialogue') {
    extractSlug = 'dialogue';
  } else if (normalizedId === 'educational' || normalizedLabel === 'educatif') {
    extractSlug = 'educatif';
  } else if (normalizedId === 'custom' || normalizedLabel === 'personnalise') {
    extractSlug = 'personnalise';
  } else {
    extractSlug = normalizedLabel || 'extrait';
  }

  return `Holpdf_Kokoro_${voiceSlug}_${extractSlug}.wav`;
}

export function triggerBrowserBlobDownload(blob: Blob, filename: string): boolean {
  if (
    typeof document === 'undefined' ||
    typeof URL === 'undefined' ||
    typeof URL.createObjectURL !== 'function'
  ) {
    return false;
  }

  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 1500);
  return true;
}
