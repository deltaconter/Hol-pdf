import {
  playbackDiagnostics,
  type PlaybackDiagnosticEntry,
} from '../tts/playbackDiagnostics';
import { mergeSmartVoiceConfig } from './voiceConfig';
import type {
  SmartVoiceConfig,
  VoicePerformanceCategory,
  VoicePerformanceStats,
  VoiceSampleRecord,
} from './voiceTypes';

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

export function computeMedian(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return round2(sorted[mid]);
  }
  return round2((sorted[mid - 1] + sorted[mid]) / 2);
}

export function computePercentile(values: number[], percentile: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const clampedP = Math.max(0, Math.min(100, percentile));
  const rank = Math.ceil((clampedP / 100) * sorted.length) - 1;
  const idx = Math.max(0, Math.min(sorted.length - 1, rank));
  return round2(sorted[idx]);
}

export function computeStdDev(values: number[]): number | null {
  if (values.length < 2) return null;
  const mean = values.reduce((s, v) => s + v, 0) / values.length;
  const variance =
    values.reduce((s, v) => s + (v - mean) * (v - mean), 0) / values.length;
  return round2(Math.sqrt(variance));
}

export function classifyVoicePerformanceCategory(
  stats: Pick<VoicePerformanceStats, 'hasEnoughData' | 'medianStartupMs' | 'avgStartupMs'>,
  config: SmartVoiceConfig = mergeSmartVoiceConfig()
): VoicePerformanceCategory {
  if (!stats.hasEnoughData) {
    return 'À évaluer';
  }
  const refMs = stats.medianStartupMs ?? stats.avgStartupMs;
  if (refMs === null) {
    return 'À évaluer';
  }

  if (refMs < config.thresholds.fastMs) return 'Rapide';
  if (refMs <= config.thresholds.moderateMs) return 'Correct';
  if (refMs <= config.thresholds.slowMs) return 'Lent';
  return 'Latence élevée';
}

export function createEmptyVoicePerformance(
  voiceId: string,
  voiceName = voiceId,
  language = 'fr-FR'
): VoicePerformanceStats {
  return {
    voiceId,
    voiceName,
    language,
    startedCount: 0,
    completedCount: 0,
    failureCount: 0,
    validSampleCount: 0,
    previewCount: 0,
    avgStartupMs: null,
    medianStartupMs: null,
    p95StartupMs: null,
    highLatencyCount: 0,
    over2000MsCount: 0,
    highLatencyFrequency: 0,
    successRate: null,
    delayVariabilityMs: null,
    lastUsedAt: null,
    category: 'À évaluer',
    hasEnoughData: false,
    recentSamples: [],
  };
}

export function buildVoicePerformanceMap(
  entries: PlaybackDiagnosticEntry[],
  options?: {
    config?: Partial<SmartVoiceConfig>;
    resetOffsetId?: number;
  }
): Record<string, VoicePerformanceStats> {
  const cfg = mergeSmartVoiceConfig(options?.config);
  const offsetId = options?.resetOffsetId ?? 0;

  const perVoiceMain = new Map<
    string,
    {
      voiceName: string;
      language: string;
      samples: VoiceSampleRecord[];
      completedTotal: number;
      failureTotal: number;
      previewTotal: number;
      lastUsedAt: number | null;
    }
  >();

  const ensureBucket = (voiceId: string, voiceName: string, language: string) => {
    let bucket = perVoiceMain.get(voiceId);
    if (!bucket) {
      bucket = {
        voiceName: voiceName || voiceId,
        language: language || 'fr-FR',
        samples: [],
        completedTotal: 0,
        failureTotal: 0,
        previewTotal: 0,
        lastUsedAt: null,
      };
      perVoiceMain.set(voiceId, bucket);
    }
    return bucket;
  };

  for (const entry of entries) {
    if (entry.id <= offsetId) continue;

    const voiceId = (entry.voiceId || entry.voiceName || 'default').trim();
    const bucket = ensureBucket(voiceId, entry.voiceName, entry.language);

    // Previews & comparisons MUST NOT contaminate main reading metrics
    if (entry.source === 'preview' || entry.source === 'comparison') {
      bucket.previewTotal += 1;
      continue;
    }

    // Cancelled / voluntary interruptions / invalid entries are excluded from voice reliability & startup metrics
    if (entry.cancelled) {
      continue;
    }

    const hasValidStartup =
      typeof entry.engineStartupMs === 'number' &&
      Number.isFinite(entry.engineStartupMs) &&
      entry.engineStartupMs >= 0;
    const isCompleted = entry.onEndAtMs !== null && entry.errorCode === null;
    const isFailed = entry.errorCode !== null;

    if (!hasValidStartup && !isFailed) {
      continue;
    }

    if (isCompleted) {
      bucket.completedTotal += 1;
    }
    if (isFailed) {
      bucket.failureTotal += 1;
    }

    const atMs = entry.onStartAtMs ?? entry.speakSubmittedAtMs;
    if (bucket.lastUsedAt === null || atMs > bucket.lastUsedAt) {
      bucket.lastUsedAt = atMs;
    }

    bucket.samples.push({
      id: entry.id,
      startupMs: hasValidStartup ? round2(entry.engineStartupMs!) : null,
      dispatchDelayMs:
        typeof entry.dispatchDelayMs === 'number' && Number.isFinite(entry.dispatchDelayMs)
          ? round2(entry.dispatchDelayMs)
          : null,
      failed: isFailed,
      completed: isCompleted,
      errorCode: entry.errorCode,
      atMs,
    });
  }

  const result: Record<string, VoicePerformanceStats> = {};

  for (const [voiceId, bucket] of perVoiceMain.entries()) {
    const recentSamples = bucket.samples.slice(-cfg.rollingWindowSize);
    const startupValues = recentSamples
      .map((s) => s.startupMs)
      .filter((v): v is number => v !== null);

    const startedCount = startupValues.length;
    const completedCount = recentSamples.filter((s) => s.completed === true).length;
    const failureCount = recentSamples.filter((s) => s.failed).length;
    const validSampleCount = startedCount;
    const hasEnoughData = validSampleCount >= cfg.minSamplesForEvaluation;

    const avgStartupMs =
      startupValues.length > 0
        ? round2(startupValues.reduce((s, v) => s + v, 0) / startupValues.length)
        : null;
    const medianStartupMs = computeMedian(startupValues);
    const p95StartupMs = hasEnoughData ? computePercentile(startupValues, 95) : null;
    const delayVariabilityMs = computeStdDev(startupValues);

    const highLatencyCount = startupValues.filter(
      (ms) => ms >= cfg.thresholds.moderateMs
    ).length;
    const over2000MsCount = startupValues.filter(
      (ms) => ms > cfg.adaptive.highStartupThresholdMs
    ).length;
    const highLatencyFrequency =
      startedCount > 0 ? round2(highLatencyCount / startedCount) : 0;

    const attemptsInWindow = recentSamples.length;
    const successRate =
      attemptsInWindow > 0
        ? round2(Math.max(0, attemptsInWindow - failureCount) / attemptsInWindow)
        : null;

    const stats: VoicePerformanceStats = {
      voiceId,
      voiceName: bucket.voiceName,
      language: bucket.language,
      startedCount,
      completedCount,
      failureCount,
      validSampleCount,
      previewCount: bucket.previewTotal,
      avgStartupMs,
      medianStartupMs,
      p95StartupMs,
      highLatencyCount,
      over2000MsCount,
      highLatencyFrequency,
      successRate,
      delayVariabilityMs,
      lastUsedAt: bucket.lastUsedAt,
      category: 'À évaluer',
      hasEnoughData,
      recentSamples,
    };

    stats.category = classifyVoicePerformanceCategory(stats, cfg);
    result[voiceId] = stats;
  }

  return result;
}

export function getAllVoicePerformance(
  config?: Partial<SmartVoiceConfig>
): Record<string, VoicePerformanceStats> {
  return buildVoicePerformanceMap(playbackDiagnostics.getEntries(), {
    config,
    resetOffsetId: playbackDiagnostics.getPerformanceResetOffsetId(),
  });
}

export function getVoicePerformanceById(
  voiceId: string,
  voiceName?: string,
  language?: string,
  config?: Partial<SmartVoiceConfig>
): VoicePerformanceStats {
  const all = getAllVoicePerformance(config);
  return all[voiceId] || createEmptyVoicePerformance(voiceId, voiceName || voiceId, language || 'fr-FR');
}

export function resetVoicePerformance(): void {
  playbackDiagnostics.resetPerformanceBaseline();
}
