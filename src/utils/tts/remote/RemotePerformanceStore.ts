const STORAGE_KEY = 'holpdf_remote_tts_perf_v1';
const MAX_SAMPLES_PER_BUCKET = 30;
const DEFAULT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

export interface RemotePerfSample {
  rtf: number;
  effectiveRtf: number;
  totalRequestMs: number;
  audioDurationMs: number;
  recordedAtMs: number;
}

export interface RemotePerfBucketKey {
  providerId: string;
  providerVersion: string;
  modelName: string | null;
  voiceId: string;
  environment?: string;
}

export interface RemotePerfBucketSummary {
  sampleCount: number;
  medianRtf: number | null;
  medianEffectiveRtf: number | null;
  rtfStdDev: number | null;
  lastUpdatedAtMs: number | null;
}

type PersistedStoreMap = Record<string, RemotePerfSample[]>;

function detectEnvBucket(): string {
  if (typeof navigator === 'undefined') return 'node';
  const ua = (navigator.userAgent || '').toLowerCase();
  let platform = 'autre';
  if (/android/.test(ua)) platform = 'android';
  else if (/iphone|ipad|ipod/.test(ua)) platform = 'ios';
  else if (/windows/.test(ua)) platform = 'windows';
  else if (/mac os x|macintosh/.test(ua)) platform = 'macos';
  else if (/linux/.test(ua)) platform = 'linux';

  let browser = 'autre';
  if (/edg\//.test(ua)) browser = 'edge';
  else if (/firefox\//.test(ua)) browser = 'firefox';
  else if (/chrome\//.test(ua) && !/chromium/.test(ua)) browser = 'chrome';
  else if (/safari\//.test(ua) && !/chrome/.test(ua)) browser = 'safari';
  return `${platform}-${browser}`;
}

function buildBucketKey(parts: RemotePerfBucketKey): string {
  const env = parts.environment || detectEnvBucket();
  return [
    parts.providerId || 'unknown',
    parts.providerVersion || '0',
    parts.modelName || 'default',
    parts.voiceId || 'default',
    env,
  ].join('::');
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const raw = sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
  return Math.round(raw * 1000) / 1000;
}

function stdDev(values: number[]): number | null {
  if (values.length < 2) return null;
  const mean = values.reduce((s, v) => s + v, 0) / values.length;
  const variance = values.reduce((s, v) => s + (v - mean) ** 2, 0) / values.length;
  return Math.round(Math.sqrt(variance) * 1000) / 1000;
}

/**
 * Isolated local store for anonymized remote TTS timing statistics.
 *
 * Strict guarantees:
 * - Segregated by provider, version, model, voice, and client environment.
 * - Never mixes Kore and Lucie statistics.
 * - Never stores PDF text, filenames, excerpts, audio bytes, emails, or URLs.
 * - Automatically ignores and prunes obsolete samples past retentionMs.
 */
export class RemotePerformanceStore {
  private memory: PersistedStoreMap = {};
  private retentionMs: number;
  private persistToStorage: boolean;

  constructor(options?: { retentionMs?: number; persistToStorage?: boolean }) {
    this.retentionMs = Math.max(60_000, options?.retentionMs ?? DEFAULT_RETENTION_MS);
    this.persistToStorage = options?.persistToStorage ?? true;
    if (this.persistToStorage) {
      this.load();
    }
  }

  public setRetentionMs(ms: number): void {
    this.retentionMs = Math.max(60_000, ms);
  }

  private load(): void {
    if (typeof localStorage === 'undefined') return;
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        this.memory = parsed as PersistedStoreMap;
        this.pruneAll(Date.now());
      }
    } catch {
      this.memory = {};
    }
  }

  private save(): void {
    if (!this.persistToStorage || typeof localStorage === 'undefined') return;
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(this.memory));
    } catch {
      // Ignore storage quota or private-mode errors
    }
  }

  private pruneBucket(key: string, nowMs: number): RemotePerfSample[] {
    const existing = this.memory[key];
    if (!Array.isArray(existing)) return [];
    const cutoff = nowMs - this.retentionMs;
    const kept = existing.filter(
      (s) =>
        s &&
        typeof s.rtf === 'number' &&
        Number.isFinite(s.rtf) &&
        s.rtf >= 0 &&
        typeof s.effectiveRtf === 'number' &&
        Number.isFinite(s.effectiveRtf) &&
        s.effectiveRtf >= 0 &&
        typeof s.recordedAtMs === 'number' &&
        s.recordedAtMs >= cutoff
    );
    if (kept.length === 0) {
      delete this.memory[key];
    } else {
      this.memory[key] = kept.slice(-MAX_SAMPLES_PER_BUCKET);
    }
    return this.memory[key] ?? [];
  }

  private pruneAll(nowMs: number): void {
    for (const key of Object.keys(this.memory)) {
      this.pruneBucket(key, nowMs);
    }
  }

  public record(
    bucket: RemotePerfBucketKey,
    sample: {
      rtf: number;
      effectiveRtf: number;
      totalRequestMs: number;
      audioDurationMs: number;
      recordedAtMs?: number;
    }
  ): void {
    if (
      !Number.isFinite(sample.rtf) ||
      sample.rtf < 0 ||
      !Number.isFinite(sample.effectiveRtf) ||
      sample.effectiveRtf < 0 ||
      !Number.isFinite(sample.audioDurationMs) ||
      sample.audioDurationMs <= 0
    ) {
      return;
    }

    const nowMs = sample.recordedAtMs ?? Date.now();
    const key = buildBucketKey(bucket);
    const current = this.pruneBucket(key, nowMs);
    current.push({
      rtf: Math.round(sample.rtf * 1000) / 1000,
      effectiveRtf: Math.round(sample.effectiveRtf * 1000) / 1000,
      totalRequestMs: Math.max(0, Math.round(sample.totalRequestMs * 100) / 100),
      audioDurationMs: Math.max(1, Math.round(sample.audioDurationMs * 100) / 100),
      recordedAtMs: nowMs,
    });
    this.memory[key] = current.slice(-MAX_SAMPLES_PER_BUCKET);
    this.save();
  }

  /**
   * Returns fresh summary for a specific provider/version/model/voice/environment bucket.
   * When live session samples show a sharp shift (> 50% difference across >= 3 live samples),
   * callers should prefer live metrics so old history never imposes an excessive wait.
   */
  public getSummary(
    bucket: RemotePerfBucketKey,
    options?: { nowMs?: number; liveMedianEffectiveRtf?: number | null; liveSampleCount?: number }
  ): RemotePerfBucketSummary {
    const nowMs = options?.nowMs ?? Date.now();
    const key = buildBucketKey(bucket);
    const samples = this.pruneBucket(key, nowMs);

    if (samples.length === 0) {
      return {
        sampleCount: 0,
        medianRtf: null,
        medianEffectiveRtf: null,
        rtfStdDev: null,
        lastUpdatedAtMs: null,
      };
    }

    const rtfValues = samples.map((s) => s.rtf);
    const effValues = samples.map((s) => s.effectiveRtf);
    const histMedianEff = median(effValues);

    // Ignore obsolete historical baseline if live session clearly shifted performance regime
    if (
      typeof options?.liveSampleCount === 'number' &&
      options.liveSampleCount >= 3 &&
      typeof options?.liveMedianEffectiveRtf === 'number' &&
      histMedianEff !== null &&
      histMedianEff > 0
    ) {
      const relativeShift =
        Math.abs(options.liveMedianEffectiveRtf - histMedianEff) / histMedianEff;
      if (relativeShift >= 0.5) {
        return {
          sampleCount: 0,
          medianRtf: null,
          medianEffectiveRtf: null,
          rtfStdDev: null,
          lastUpdatedAtMs: null,
        };
      }
    }

    return {
      sampleCount: samples.length,
      medianRtf: median(rtfValues),
      medianEffectiveRtf: histMedianEff,
      rtfStdDev: stdDev(rtfValues),
      lastUpdatedAtMs: samples[samples.length - 1]?.recordedAtMs ?? null,
    };
  }

  public clearBucket(bucket: RemotePerfBucketKey): void {
    const key = buildBucketKey(bucket);
    delete this.memory[key];
    this.save();
  }

  public clearAll(): void {
    this.memory = {};
    this.save();
  }
}

export const remotePerformanceStore = new RemotePerformanceStore();
