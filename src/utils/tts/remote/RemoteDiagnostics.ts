import { APP_VERSION } from '../../../config';
import type {
  RemoteAdaptiveMode,
  RemoteBufferSummary,
  RemoteDiagnosticEntry,
  RemoteDiagnosticReport,
  RemotePerformanceSummary,
  RemoteProviderVoiceStats,
  RemoteRtfClassification,
  RemoteStartupStrategy,
  RemoteTTSErrorCode,
} from './RemoteTypes';

const MAX_REMOTE_DIAGNOSTIC_ENTRIES = 200;
export const RTF_ROLLING_WINDOW_SIZE = 30;
export const REMOTE_DIAGNOSTIC_FILENAME = `HolPdf_Audio_Diagnostic_v${APP_VERSION}.json`;

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function nonNeg(value: number | null | undefined): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Math.max(0, round2(value));
}

function avg(values: number[]): number | null {
  if (values.length === 0) return null;
  return round2(values.reduce((sum, v) => sum + v, 0) / values.length);
}

function avg3(values: number[]): number | null {
  if (values.length === 0) return null;
  return round3(values.reduce((sum, v) => sum + v, 0) / values.length);
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 0) {
    return round3((sorted[mid - 1] + sorted[mid]) / 2);
  }
  return round3(sorted[mid]);
}

function percentile(values: number[], pct: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((pct / 100) * sorted.length) - 1)
  );
  return round3(sorted[rank]);
}

function stdDev(values: number[]): number | null {
  if (values.length < 2) return null;
  const mean = values.reduce((s, v) => s + v, 0) / values.length;
  const variance = values.reduce((s, v) => s + (v - mean) ** 2, 0) / values.length;
  return round3(Math.sqrt(variance));
}

export function classifyRtf(rtf: number | null): RemoteRtfClassification | null {
  if (rtf === null || !Number.isFinite(rtf) || rtf < 0) return null;
  if (rtf < 0.5) return 'excellent';
  if (rtf < 0.8) return 'favorable';
  if (rtf <= 1.0) return 'fragile';
  return 'slower-than-realtime';
}

function detectGenericClientEnvironment(): { platform: string; browserFamily: string } {
  if (typeof navigator === 'undefined') {
    return { platform: 'node', browserFamily: 'runtime-node' };
  }
  const ua = (navigator.userAgent || '').toLowerCase();
  let platform = 'autre';
  if (/android/.test(ua)) platform = 'android';
  else if (/iphone|ipad|ipod/.test(ua)) platform = 'ios';
  else if (/windows/.test(ua)) platform = 'windows';
  else if (/mac os x|macintosh/.test(ua)) platform = 'macos';
  else if (/linux/.test(ua)) platform = 'linux';

  let browserFamily = 'autre';
  if (/edg\//.test(ua)) browserFamily = 'edge';
  else if (/opr\/|opera/.test(ua)) browserFamily = 'opera';
  else if (/firefox\//.test(ua)) browserFamily = 'firefox';
  else if (/chrome\//.test(ua) && !/chromium/.test(ua)) browserFamily = 'chrome';
  else if (/safari\//.test(ua) && !/chrome/.test(ua)) browserFamily = 'safari';

  return { platform, browserFamily };
}

function isValidGenerationEntry(e: RemoteDiagnosticEntry): boolean {
  return (
    !e.cancelled &&
    !e.stale &&
    !e.cacheHit &&
    e.errorCode === null &&
    e.rtf !== null &&
    e.audioDurationMs !== null &&
    e.audioDurationMs > 0
  );
}

/**
 * Anonymized remote TTS diagnostics collector (Phase 4.4.3 / v1.3.3).
 *
 * Strictly isolated from Web Speech browser voice metrics.
 * Deduplicates physical synthesis requests via `physicalRequestId` so promoted
 * prefetches are never double-counted in RTF, bytes downloaded, or synthesis totals.
 * NEVER stores PDF content, text excerpts, document titles, user emails, tokens, or URLs.
 */
export class RemoteDiagnosticsCollector {
  private entries: RemoteDiagnosticEntry[] = [];
  private duplicatePhysicalEntryIds = new Set<number>();
  private seenPhysicalRequestIds = new Set<string>();
  private seenAudioBytesRequestIds = new Set<string>();
  private seq = 0;

  private activeProviderId: string | null = null;
  private activeProviderVersion: string | null = null;
  private activeModelName: string | null = null;
  private activeVoiceId: string | null = null;
  private lastPlaybackEndAtMs: number | null = null;
  private lastPlannedPauseMs: number | null = null;

  // Phase 4.4.2 / 4.4.3 adaptive & autonomous startup telemetry
  private autoPreparationEnabled = true;
  private startupStrategy: RemoteStartupStrategy = 'fluid';
  private startupBufferTargetSec = 0;
  private startupBufferReachedSec: number | null = null;
  private startupAdditionalWaitMs: number | null = null;
  private firstAudioReadyMs: number | null = null;
  private firstAudiblePlaybackMs: number | null = null;

  private activeAdaptiveMode: RemoteAdaptiveMode = 'fluid';
  private currentFragmentRemainingSec = 0;
  private futureReadyAudioSec = 0;
  private currentAvailableBufferSec = 0;
  private minObservedBufferSec: number | null = null;
  private maxObservedBufferSec: number | null = null;

  private physicalSynthesisRequests = 0;
  private logicalPlaybackFragments = 0;
  private promotedPrefetchCount = 0;
  private prefetchRefillCount = 0;
  private bufferUnderrunCount = 0;
  private seamlessTransitionsCount = 0;
  private prefetchedFragmentsUsed = 0;
  private prefetchedFragmentsAbandoned = 0;
  private totalUniqueAudioBytesDownloaded = 0;
  private cumulativeInvoluntaryWaitMs = 0;
  private interruptionDurationsMs: number[] = [];

  public setActiveProvider(
    id: string | null,
    version: string | null,
    modelName?: string | null
  ): void {
    this.activeProviderId = id;
    this.activeProviderVersion = version;
    if (modelName !== undefined) {
      this.activeModelName = modelName;
    }
  }

  public setActiveVoice(voiceId: string | null): void {
    this.activeVoiceId = voiceId;
  }

  public setAutoPreparationEnabled(enabled: boolean): void {
    this.autoPreparationEnabled = Boolean(enabled);
  }

  public recordStartupMetrics(input: {
    strategy?: RemoteStartupStrategy;
    targetSec?: number;
    reachedSec?: number | null;
    additionalWaitMs?: number | null;
    firstAudioReadyMs?: number | null;
    firstAudiblePlaybackMs?: number | null;
  }): void {
    if (input.strategy) {
      this.startupStrategy = input.strategy;
    }
    if (typeof input.targetSec === 'number' && Number.isFinite(input.targetSec)) {
      this.startupBufferTargetSec = Math.max(0, round2(input.targetSec));
    }
    if (input.reachedSec !== undefined) {
      this.startupBufferReachedSec = nonNeg(input.reachedSec);
    }
    if (input.additionalWaitMs !== undefined) {
      this.startupAdditionalWaitMs = nonNeg(input.additionalWaitMs);
    }
    if (input.firstAudioReadyMs !== undefined && input.firstAudioReadyMs !== null) {
      this.firstAudioReadyMs = nonNeg(input.firstAudioReadyMs);
    }
    if (input.firstAudiblePlaybackMs !== undefined && input.firstAudiblePlaybackMs !== null) {
      this.firstAudiblePlaybackMs = nonNeg(input.firstAudiblePlaybackMs);
    }
  }

  public recordFirstAudiblePlaybackMs(ms: number): void {
    if (typeof ms === 'number' && Number.isFinite(ms) && ms >= 0) {
      this.firstAudiblePlaybackMs = round2(ms);
    }
  }

  public recordBufferBreakdown(
    currentFragmentRemainingSec: number,
    futureReadyAudioSec: number,
    adaptiveMode: RemoteAdaptiveMode
  ): void {
    const cleanCurrent = Math.max(
      0,
      round2(Number.isFinite(currentFragmentRemainingSec) ? currentFragmentRemainingSec : 0)
    );
    const cleanFuture = Math.max(
      0,
      round2(Number.isFinite(futureReadyAudioSec) ? futureReadyAudioSec : 0)
    );
    const total = round2(cleanCurrent + cleanFuture);
    this.currentFragmentRemainingSec = cleanCurrent;
    this.futureReadyAudioSec = cleanFuture;
    this.currentAvailableBufferSec = total;
    this.activeAdaptiveMode = adaptiveMode;
    if (this.minObservedBufferSec === null || total < this.minObservedBufferSec) {
      this.minObservedBufferSec = total;
    }
    if (this.maxObservedBufferSec === null || total > this.maxObservedBufferSec) {
      this.maxObservedBufferSec = total;
    }
  }

  public recordBufferState(availableSec: number, adaptiveMode: RemoteAdaptiveMode): void {
    const clean = Math.max(0, round2(Number.isFinite(availableSec) ? availableSec : 0));
    this.currentAvailableBufferSec = clean;
    this.activeAdaptiveMode = adaptiveMode;
    if (this.minObservedBufferSec === null || clean < this.minObservedBufferSec) {
      this.minObservedBufferSec = clean;
    }
    if (this.maxObservedBufferSec === null || clean > this.maxObservedBufferSec) {
      this.maxObservedBufferSec = clean;
    }
  }

  public recordLogicalPlaybackFragment(): void {
    this.logicalPlaybackFragments += 1;
  }

  public recordPromotedPrefetch(count: number = 1): void {
    this.promotedPrefetchCount += Math.max(0, Math.trunc(count));
  }

  public recordPrefetchRefill(count: number = 1): void {
    this.prefetchRefillCount += Math.max(0, Math.trunc(count));
  }

  public recordBufferUnderrun(): void {
    this.bufferUnderrunCount += 1;
  }

  public recordSeamlessTransition(): void {
    this.seamlessTransitionsCount += 1;
  }

  public recordPrefetchedUsed(count: number = 1): void {
    this.prefetchedFragmentsUsed += Math.max(0, Math.trunc(count));
  }

  public recordPrefetchedAbandoned(count: number = 1): void {
    this.prefetchedFragmentsAbandoned += Math.max(0, Math.trunc(count));
  }

  public recordAudioBytesDownloaded(bytes: number, physicalRequestId?: string | null): void {
    if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return;
    if (physicalRequestId) {
      if (this.seenAudioBytesRequestIds.has(physicalRequestId)) {
        return;
      }
      this.seenAudioBytesRequestIds.add(physicalRequestId);
    }
    this.totalUniqueAudioBytesDownloaded += Math.trunc(bytes);
  }

  public recordPlannedPause(pauseMs: number | null): void {
    this.lastPlannedPauseMs = nonNeg(pauseMs);
  }

  public consumePlannedPauseMs(): number | null {
    const val = this.lastPlannedPauseMs;
    this.lastPlannedPauseMs = null;
    return val;
  }

  public recordPlaybackEnded(atMs?: number): void {
    const now =
      atMs ??
      (typeof performance !== 'undefined' && typeof performance.now === 'function'
        ? performance.now()
        : Date.now());
    this.lastPlaybackEndAtMs = now;
  }

  public consumeInterFragmentSilenceMs(startedAtMs?: number): number | null {
    if (this.lastPlaybackEndAtMs === null) return null;
    const now =
      startedAtMs ??
      (typeof performance !== 'undefined' && typeof performance.now === 'function'
        ? performance.now()
        : Date.now());
    const delta = Math.max(0, round2(now - this.lastPlaybackEndAtMs));
    this.lastPlaybackEndAtMs = null;
    return delta;
  }

  public resetTimeline(): void {
    this.lastPlaybackEndAtMs = null;
    this.lastPlannedPauseMs = null;
  }

  public record(input: {
    providerId: string;
    providerVersion: string;
    modelName?: string | null;
    voiceId: string;
    language: string;
    textPrepMs?: number | null;
    providerInitMs?: number | null;
    connectionMs?: number | null;
    schemaInspectionMs?: number | null;
    queueWaitMs?: number | null;
    serverSynthesisMs?: number | null;
    totalRequestMs?: number | null;
    timeToFirstAudioMs?: number | null;
    synthesisMs?: number | null;
    downloadMs?: number | null;
    decodeMs?: number | null;
    audioDurationMs?: number | null;
    audioBytes?: number | null;
    bufferAvailableSec?: number | null;
    adaptiveMode?: RemoteAdaptiveMode | null;
    interFragmentSilenceMs?: number | null;
    plannedPauseMs?: number | null;
    fragmentChars?: number | null;
    playbackSpeed?: number | null;
    connectionReused?: boolean | null;
    schemaReused?: boolean | null;
    reconnectCount?: number;
    cacheHit?: boolean;
    prefetched?: boolean;
    prefetchedUsed?: boolean;
    bufferUnderrun?: boolean;
    seamlessTransition?: boolean;
    stale?: boolean;
    retryCount?: number;
    cancelled?: boolean;
    physicalRequestId?: string | null;
    logicalFragmentId?: string | null;
    promotedPrefetch?: boolean;
    isInitialSessionStart?: boolean;
    errorCode?: RemoteTTSErrorCode | null;
  }): RemoteDiagnosticEntry {
    this.seq += 1;
    const entryId = this.seq;

    const physicalRequestId = input.physicalRequestId ?? null;
    let isDuplicatePhysical = false;
    if (physicalRequestId && !input.cacheHit) {
      if (this.seenPhysicalRequestIds.has(physicalRequestId)) {
        isDuplicatePhysical = true;
      } else {
        this.seenPhysicalRequestIds.add(physicalRequestId);
        if (!input.cancelled && !input.stale) {
          this.physicalSynthesisRequests += 1;
        }
      }
    } else if (
      !input.cacheHit &&
      !input.cancelled &&
      !input.stale &&
      input.errorCode == null &&
      input.audioDurationMs != null &&
      input.audioDurationMs > 0
    ) {
      // Legacy callers without physicalRequestId
      this.physicalSynthesisRequests += 1;
    }

    if (isDuplicatePhysical) {
      this.duplicatePhysicalEntryIds.add(entryId);
    }

    const synthesisMs = isDuplicatePhysical ? 0 : nonNeg(input.synthesisMs);
    const totalRequestMs = isDuplicatePhysical
      ? 0
      : nonNeg(input.totalRequestMs) ?? synthesisMs;
    const audioDurationMs = nonNeg(input.audioDurationMs);
    const rawAudioBytes =
      typeof input.audioBytes === 'number' &&
      Number.isFinite(input.audioBytes) &&
      input.audioBytes >= 0
        ? Math.trunc(input.audioBytes)
        : null;
    const audioBytes = isDuplicatePhysical ? 0 : rawAudioBytes;

    const playbackSpeed =
      typeof input.playbackSpeed === 'number' &&
      Number.isFinite(input.playbackSpeed) &&
      input.playbackSpeed > 0
        ? round2(input.playbackSpeed)
        : 1.0;

    // RTF = total audio preparation time / generated audio duration (excluded for cache hits & duplicate physical refs)
    const rtf =
      !isDuplicatePhysical &&
      !input.cacheHit &&
      !input.cancelled &&
      !input.stale &&
      totalRequestMs !== null &&
      audioDurationMs !== null &&
      audioDurationMs > 0
        ? round3(totalRequestMs / audioDurationMs)
        : null;

    const effectiveRtf = rtf !== null ? round3(rtf * playbackSpeed) : null;

    const interFragmentSilenceMs = nonNeg(input.interFragmentSilenceMs);
    const plannedPauseMs = nonNeg(input.plannedPauseMs);
    const involuntarySilenceMs =
      interFragmentSilenceMs !== null
        ? Math.max(0, round2(interFragmentSilenceMs - (plannedPauseMs ?? 0)))
        : null;

    if (
      involuntarySilenceMs !== null &&
      involuntarySilenceMs > 0 &&
      !input.cancelled &&
      !input.stale
    ) {
      this.cumulativeInvoluntaryWaitMs = round2(
        this.cumulativeInvoluntaryWaitMs + involuntarySilenceMs
      );
      if (this.interruptionDurationsMs.length >= MAX_REMOTE_DIAGNOSTIC_ENTRIES) {
        this.interruptionDurationsMs.shift();
      }
      this.interruptionDurationsMs.push(involuntarySilenceMs);
    }

    if (typeof input.bufferAvailableSec === 'number' && Number.isFinite(input.bufferAvailableSec)) {
      const mode = input.adaptiveMode ?? this.activeAdaptiveMode;
      this.recordBufferState(input.bufferAvailableSec, mode);
    }

    if (input.adaptiveMode) {
      this.activeAdaptiveMode = input.adaptiveMode;
    }

    const entry: RemoteDiagnosticEntry = {
      id: entryId,
      providerId: input.providerId,
      providerVersion: input.providerVersion,
      modelName: input.modelName ?? this.activeModelName,
      voiceId: input.voiceId,
      language: input.language,
      textPrepMs: nonNeg(input.textPrepMs),
      providerInitMs: isDuplicatePhysical ? 0 : nonNeg(input.providerInitMs),
      connectionMs: isDuplicatePhysical ? 0 : nonNeg(input.connectionMs),
      schemaInspectionMs: isDuplicatePhysical ? 0 : nonNeg(input.schemaInspectionMs),
      // Never invent values not exposed separately by Gradio
      queueWaitMs: isDuplicatePhysical ? null : nonNeg(input.queueWaitMs),
      serverSynthesisMs: isDuplicatePhysical ? null : nonNeg(input.serverSynthesisMs),
      totalRequestMs,
      timeToFirstAudioMs: nonNeg(input.timeToFirstAudioMs),
      synthesisMs,
      downloadMs: isDuplicatePhysical ? 0 : nonNeg(input.downloadMs),
      decodeMs: nonNeg(input.decodeMs),
      audioDurationMs,
      audioBytes,
      bufferAvailableSec: nonNeg(input.bufferAvailableSec),
      adaptiveMode: input.adaptiveMode ?? this.activeAdaptiveMode,
      rtf,
      playbackSpeed,
      effectiveRtf,
      rtfClassification: classifyRtf(rtf),
      interFragmentSilenceMs,
      plannedPauseMs,
      involuntarySilenceMs,
      fragmentChars:
        typeof input.fragmentChars === 'number' && Number.isFinite(input.fragmentChars)
          ? Math.max(0, Math.trunc(input.fragmentChars))
          : null,
      connectionReused:
        typeof input.connectionReused === 'boolean' ? input.connectionReused : null,
      schemaReused: typeof input.schemaReused === 'boolean' ? input.schemaReused : null,
      reconnectCount: isDuplicatePhysical ? 0 : Math.max(0, Math.trunc(input.reconnectCount ?? 0)),
      cacheHit: Boolean(input.cacheHit),
      prefetched: Boolean(input.prefetched),
      prefetchedUsed: Boolean(input.prefetchedUsed),
      bufferUnderrun: Boolean(input.bufferUnderrun),
      seamlessTransition: Boolean(input.seamlessTransition),
      stale: Boolean(input.stale),
      retryCount: Math.max(0, Math.trunc(input.retryCount ?? 0)),
      cancelled: Boolean(input.cancelled),
      physicalRequestId,
      logicalFragmentId: input.logicalFragmentId ?? null,
      promotedPrefetch: Boolean(input.promotedPrefetch),
      isInitialSessionStart: Boolean(input.isInitialSessionStart),
      errorCode: input.errorCode ?? null,
      recordedAt: new Date().toISOString(),
    };

    if (this.entries.length >= MAX_REMOTE_DIAGNOSTIC_ENTRIES) {
      const removed = this.entries.shift();
      if (removed) {
        this.duplicatePhysicalEntryIds.delete(removed.id);
      }
    }
    this.entries.push(entry);
    this.activeVoiceId = input.voiceId;
    return entry;
  }

  public getEntries(): RemoteDiagnosticEntry[] {
    return this.entries.map((e) => ({ ...e }));
  }

  private getUniquePhysicalEntries(): RemoteDiagnosticEntry[] {
    return this.entries.filter((e) => !this.duplicatePhysicalEntryIds.has(e.id));
  }

  public getRecentErrorCount(windowSize: number = 10): number {
    return this.entries
      .slice(-windowSize)
      .filter(
        (e) =>
          !e.cancelled &&
          !e.stale &&
          e.errorCode !== null &&
          e.errorCode !== 'consent-required'
      ).length;
  }

  public getRollingWindowSummary(
    windowSize: number = RTF_ROLLING_WINDOW_SIZE
  ): RemotePerformanceSummary {
    const uniqueEntries = this.getUniquePhysicalEntries();
    const valid = uniqueEntries.filter(isValidGenerationEntry).slice(-windowSize);
    const rtfValues = valid.map((e) => e.rtf).filter((v): v is number => v !== null);
    const effRtfValues = valid
      .map((e) => e.effectiveRtf)
      .filter((v): v is number => v !== null);
    const ttfaValues = this.entries
      .filter((e) => !e.cancelled && !e.stale && !e.cacheHit && e.timeToFirstAudioMs !== null)
      .slice(-windowSize)
      .map((e) => e.timeToFirstAudioMs as number);
    const charValues = valid.map((e) => e.fragmentChars).filter((v): v is number => v !== null);
    const durValues = valid.map((e) => e.audioDurationMs).filter((v): v is number => v !== null);
    const silenceValues = this.entries
      .filter((e) => !e.cancelled && !e.stale && e.interFragmentSilenceMs !== null)
      .slice(-windowSize)
      .map((e) => e.interFragmentSilenceMs as number);
    const plannedValues = this.entries
      .filter((e) => !e.cancelled && !e.stale && e.plannedPauseMs !== null)
      .slice(-windowSize)
      .map((e) => e.plannedPauseMs as number);
    const involuntaryValues = this.entries
      .filter((e) => !e.cancelled && !e.stale && e.involuntarySilenceMs !== null)
      .slice(-windowSize)
      .map((e) => e.involuntarySilenceMs as number);

    const cacheHits = this.entries.filter((e) => e.cacheHit).length;
    const cacheMisses = uniqueEntries.filter(
      (e) => !e.cacheHit && !e.prefetched && !e.cancelled && !e.stale
    ).length;
    const cacheTotal = cacheHits + cacheMisses;

    const avgRtf = avg3(rtfValues);
    const avgEffectiveRtf = avg3(effRtfValues);

    return {
      windowSize,
      validSampleCount: valid.length,
      avgRtf,
      medianRtf: median(rtfValues),
      p95Rtf: percentile(rtfValues, 95),
      rtfStdDev: stdDev(rtfValues),
      rtfClassification: classifyRtf(avgRtf),
      avgEffectiveRtf,
      medianEffectiveRtf: median(effRtfValues),
      effectiveRtfClassification: classifyRtf(avgEffectiveRtf),
      medianTimeToFirstAudioMs: median(ttfaValues),
      p95TimeToFirstAudioMs: percentile(ttfaValues, 95),
      avgFragmentChars: avg(charValues),
      medianFragmentChars: median(charValues),
      maxFragmentChars: charValues.length > 0 ? Math.max(...charValues) : null,
      avgAudioDurationMs: avg(durValues),
      avgInterFragmentSilenceMs: avg(silenceValues),
      avgPlannedPauseMs: avg(plannedValues),
      avgInvoluntarySilenceMs: avg(involuntaryValues),
      cacheHitRatePercent: cacheTotal > 0 ? round2((cacheHits / cacheTotal) * 100) : null,
    };
  }

  public getBufferSummary(): RemoteBufferSummary {
    const rolling = this.getRollingWindowSummary(RTF_ROLLING_WINDOW_SIZE);
    const cacheHits = this.entries.filter((e) => e.cacheHit).length;
    const totalPlayable = round2(this.currentFragmentRemainingSec + this.futureReadyAudioSec);

    return {
      autoPreparationEnabled: this.autoPreparationEnabled,
      startupStrategy: this.startupStrategy,
      startupBufferTargetSec: this.startupBufferTargetSec,
      startupBufferReachedSec: this.startupBufferReachedSec,
      startupAdditionalWaitMs: this.startupAdditionalWaitMs,
      firstAudioReadyMs: this.firstAudioReadyMs,
      firstAudiblePlaybackMs: this.firstAudiblePlaybackMs,
      currentFragmentRemainingSec: this.currentFragmentRemainingSec,
      futureReadyAudioSec: this.futureReadyAudioSec,
      totalPlayableBufferSec: totalPlayable > 0 ? totalPlayable : this.currentAvailableBufferSec,
      currentAvailableBufferSec: this.currentAvailableBufferSec,
      minObservedBufferSec: this.minObservedBufferSec,
      maxObservedBufferSec: this.maxObservedBufferSec,
      physicalSynthesisRequests: this.physicalSynthesisRequests,
      logicalPlaybackFragments: this.logicalPlaybackFragments,
      promotedPrefetchCount: this.promotedPrefetchCount,
      bufferUnderrunCount: this.bufferUnderrunCount,
      seamlessTransitionsCount: this.seamlessTransitionsCount,
      cumulativeInvoluntaryWaitMs: this.cumulativeInvoluntaryWaitMs,
      medianInterruptionMs: median(this.interruptionDurationsMs),
      p95InterruptionMs: percentile(this.interruptionDurationsMs, 95),
      prefetchedFragmentsUsed: this.prefetchedFragmentsUsed,
      prefetchRefillCount: this.prefetchRefillCount,
      prefetchedFragmentsAbandoned: this.prefetchedFragmentsAbandoned,
      prefetchAbandonedCount: this.prefetchedFragmentsAbandoned,
      requestsAvoidedByCache: cacheHits,
      totalUniqueAudioBytesDownloaded: this.totalUniqueAudioBytesDownloaded,
      totalAudioBytesDownloaded: this.totalUniqueAudioBytesDownloaded,
      effectiveRtf: rolling.medianEffectiveRtf ?? rolling.avgEffectiveRtf,
      cacheHitRatePercent: rolling.cacheHitRatePercent,
      activeAdaptiveMode: this.activeAdaptiveMode,
    };
  }

  public getStatsByProviderAndVoice(): RemoteProviderVoiceStats[] {
    const groups = new Map<string, RemoteDiagnosticEntry[]>();
    for (const entry of this.entries) {
      const key = `${entry.providerId}::${entry.providerVersion}::${entry.voiceId}`;
      const list = groups.get(key);
      if (list) list.push(entry);
      else groups.set(key, [entry]);
    }

    const stats: RemoteProviderVoiceStats[] = [];
    for (const items of groups.values()) {
      const first = items[0];
      const uniqueItems = items.filter((e) => !this.duplicatePhysicalEntryIds.has(e.id));
      const validGen = uniqueItems.filter(isValidGenerationEntry).slice(-RTF_ROLLING_WINDOW_SIZE);
      const nums = (
        arr: RemoteDiagnosticEntry[],
        picker: (e: RemoteDiagnosticEntry) => number | null
      ) => arr.map(picker).filter((v): v is number => v !== null);

      const cacheHits = items.filter((e) => e.cacheHit).length;
      const cacheMisses = uniqueItems.filter(
        (e) => !e.cacheHit && !e.prefetched && !e.cancelled && !e.stale
      ).length;
      const cacheTotal = cacheHits + cacheMisses;
      const rtfValues = nums(validGen, (e) => e.rtf);
      const avgRtf = avg3(rtfValues);
      const ttfaNonCached = nums(
        items.filter((e) => !e.cancelled && !e.stale && !e.cacheHit),
        (e) => e.timeToFirstAudioMs
      );

      stats.push({
        providerId: first.providerId,
        providerVersion: first.providerVersion,
        voiceId: first.voiceId,
        totalRequests: uniqueItems.length,
        cacheHits,
        cacheMisses,
        cacheHitRatePercent: cacheTotal > 0 ? round2((cacheHits / cacheTotal) * 100) : null,
        prefetchSuccesses: uniqueItems.filter(
          (e) => e.prefetched && !e.errorCode && !e.cancelled && !e.stale
        ).length,
        errorsCount: uniqueItems.filter(
          (e) => e.errorCode !== null && !e.cancelled && !e.stale
        ).length,
        retriesCount: items.reduce((s, e) => s + e.retryCount, 0),
        reconnectsCount: uniqueItems.reduce((s, e) => s + e.reconnectCount, 0),
        voluntaryCancellations: items.filter((e) => e.cancelled).length,
        avgTextPrepMs: avg(nums(items, (e) => e.textPrepMs)),
        avgProviderInitMs: avg(nums(uniqueItems, (e) => e.providerInitMs)),
        avgConnectionMs: avg(nums(validGen, (e) => e.connectionMs)),
        avgSchemaInspectionMs: avg(nums(uniqueItems, (e) => e.schemaInspectionMs)),
        avgTotalRequestMs: avg(nums(validGen, (e) => e.totalRequestMs)),
        avgTimeToFirstAudioMs: avg(ttfaNonCached),
        medianTimeToFirstAudioMs: median(ttfaNonCached),
        avgSynthesisMs: avg(nums(validGen, (e) => e.synthesisMs)),
        avgDownloadMs: avg(nums(validGen, (e) => e.downloadMs)),
        avgDecodeMs: avg(nums(items, (e) => e.decodeMs)),
        avgAudioDurationMs: avg(nums(validGen, (e) => e.audioDurationMs)),
        avgFragmentChars: avg(nums(validGen, (e) => e.fragmentChars)),
        avgRtf,
        medianRtf: median(rtfValues),
        p95Rtf: percentile(rtfValues, 95),
        rtfClassification: classifyRtf(avgRtf),
        avgEffectiveRtf: avg3(nums(validGen, (e) => e.effectiveRtf)),
        avgInterFragmentSilenceMs: avg(nums(items, (e) => e.interFragmentSilenceMs)),
        avgPlannedPauseMs: avg(nums(items, (e) => e.plannedPauseMs)),
        avgInvoluntarySilenceMs: avg(nums(items, (e) => e.involuntarySilenceMs)),
      });
    }

    return stats;
  }

  public exportReport(): RemoteDiagnosticReport {
    const uniqueEntries = this.getUniquePhysicalEntries();
    const cacheHits = this.entries.filter((e) => e.cacheHit).length;
    const cacheMisses = uniqueEntries.filter(
      (e) => !e.cacheHit && !e.prefetched && !e.cancelled && !e.stale
    ).length;
    const cacheTotal = cacheHits + cacheMisses;

    const totals = {
      totalRequests: uniqueEntries.length,
      cacheHits,
      cacheMisses,
      cacheHitRatePercent: cacheTotal > 0 ? round2((cacheHits / cacheTotal) * 100) : null,
      prefetchSuccesses: uniqueEntries.filter(
        (e) => e.prefetched && !e.errorCode && !e.cancelled && !e.stale
      ).length,
      errorsCount: uniqueEntries.filter(
        (e) => e.errorCode !== null && !e.cancelled && !e.stale
      ).length,
      retriesCount: this.entries.reduce((s, e) => s + e.retryCount, 0),
      reconnectsCount: uniqueEntries.reduce((s, e) => s + e.reconnectCount, 0),
      voluntaryCancellations: this.entries.filter((e) => e.cancelled).length,
      staleResultsIgnored: this.entries.filter((e) => e.stale).length,
    };

    return {
      format: 'holpdf-remote-tts-diagnostic-v1',
      holpdfVersion: APP_VERSION,
      generatedAt: new Date().toISOString(),
      clientEnvironment: detectGenericClientEnvironment(),
      activeProviderId: this.activeProviderId,
      activeProviderVersion: this.activeProviderVersion,
      activeModelName: this.activeModelName,
      activeVoiceId: this.activeVoiceId,
      totals,
      bufferSummary: this.getBufferSummary(),
      rollingWindow: this.getRollingWindowSummary(RTF_ROLLING_WINDOW_SIZE),
      byProviderAndVoice: this.getStatsByProviderAndVoice(),
      recentEntries: this.getEntries(),
      privacyNote:
        'Rapport anonymisé : aucun contenu de PDF, aucun extrait, aucun nom de document, aucun identifiant de compte, aucune URL temporaire et aucun secret ne sont inclus.',
    };
  }

  public downloadReportJson(): boolean {
    if (
      typeof document === 'undefined' ||
      typeof Blob === 'undefined' ||
      typeof URL === 'undefined'
    ) {
      return false;
    }
    try {
      const json = JSON.stringify(this.exportReport(), null, 2);
      const blob = new Blob([json], { type: 'application/json;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = REMOTE_DIAGNOSTIC_FILENAME;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => {
        try {
          URL.revokeObjectURL(url);
        } catch {
          // ignore
        }
      }, 1000);
      return true;
    } catch {
      return false;
    }
  }

  public clear(): void {
    this.entries = [];
    this.duplicatePhysicalEntryIds.clear();
    this.seenPhysicalRequestIds.clear();
    this.seenAudioBytesRequestIds.clear();
    this.lastPlaybackEndAtMs = null;
    this.lastPlannedPauseMs = null;
    this.startupStrategy = 'fluid';
    this.startupBufferTargetSec = 0;
    this.startupBufferReachedSec = null;
    this.startupAdditionalWaitMs = null;
    this.firstAudioReadyMs = null;
    this.firstAudiblePlaybackMs = null;
    this.activeAdaptiveMode = 'fluid';
    this.currentFragmentRemainingSec = 0;
    this.futureReadyAudioSec = 0;
    this.currentAvailableBufferSec = 0;
    this.minObservedBufferSec = null;
    this.maxObservedBufferSec = null;
    this.physicalSynthesisRequests = 0;
    this.logicalPlaybackFragments = 0;
    this.promotedPrefetchCount = 0;
    this.prefetchRefillCount = 0;
    this.bufferUnderrunCount = 0;
    this.seamlessTransitionsCount = 0;
    this.prefetchedFragmentsUsed = 0;
    this.prefetchedFragmentsAbandoned = 0;
    this.totalUniqueAudioBytesDownloaded = 0;
    this.cumulativeInvoluntaryWaitMs = 0;
    this.interruptionDurationsMs = [];
  }
}

export const remoteDiagnostics = new RemoteDiagnosticsCollector();

if (typeof globalThis !== 'undefined') {
  try {
    (globalThis as Record<string, unknown>).__HOLPDF_REMOTE_TTS_DIAGNOSTICS__ = {
      exportReport: () => remoteDiagnostics.exportReport(),
      downloadReportJson: () => remoteDiagnostics.downloadReportJson(),
      getStats: () => remoteDiagnostics.getStatsByProviderAndVoice(),
      getRollingWindow: () => remoteDiagnostics.getRollingWindowSummary(),
      getBufferSummary: () => remoteDiagnostics.getBufferSummary(),
      getEntries: () => remoteDiagnostics.getEntries(),
      clear: () => remoteDiagnostics.clear(),
    };
  } catch {
    // Ignore global attachment errors
  }
}
