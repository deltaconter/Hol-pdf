import type {
  TTSEngine,
  TTSEngineError,
  TTSEngineEvents,
  TTSEngineType,
  TTSPlayParams,
} from '../engine';
import type { CancellationReason } from '../playbackDiagnostics';
import { RemoteAdaptiveController, normalizeBufferConfig } from './RemoteAdaptiveBuffer';
import {
  buildRemoteCacheKey,
  hashTextForCacheKey,
  remoteAudioCache,
  type RemoteAudioCache,
} from './RemoteAudioCache';
import { RemoteAudioPlayer, type RemoteAudioPlayerLike } from './RemoteAudioPlayer';
import {
  clearRemoteTTSConsentsForUser,
  hasRemoteTTSConsent,
  revokeRemoteTTSConsentForDocument,
} from './RemoteConsent';
import { remoteDiagnostics, type RemoteDiagnosticsCollector } from './RemoteDiagnostics';
import {
  classifyRemoteError,
  createRemoteError,
  isRemoteTTSError,
  mapRemoteErrorToTTSErrorCode,
} from './RemoteErrorHandler';
import {
  remotePerformanceStore,
  type RemotePerfBucketKey,
  type RemotePerformanceStore,
} from './RemotePerformanceStore';
import { RemotePrefetchQueue } from './RemotePrefetchQueue';
import { getRemoteTTSConfig } from './RemoteProviderConfig';
import { remoteProviderRegistry, type RemoteProviderRegistry } from './RemoteProviderRegistry';
import type {
  RemoteAdaptiveMode,
  RemoteBufferConfig,
  RemoteBufferSnapshot,
  RemotePlaybackStage,
  RemoteProviderDescriptor,
  RemoteStartupStrategy,
  RemoteSynthesisResult,
} from './RemoteTypes';
import type { RemoteTTSProvider } from './providers/RemoteTTSProvider';

export interface RemoteEngineStatusSnapshot {
  stage: RemotePlaybackStage;
  message: string;
  providerId: string | null;
  providerName: string | null;
  adaptiveMode: RemoteAdaptiveMode;
  startupStrategy: RemoteStartupStrategy;
  startupBufferTargetSec: number;
  currentFragmentRemainingSec: number;
  futureReadyAudioSec: number;
  totalPlayableBufferSec: number;
  bufferAvailableSec: number;
  targetBufferSec: number;
  isBufferingAhead: boolean;
  isInitialPreparing: boolean;
  isWaitingForAudio: boolean;
}

export interface RemoteEngineOptions {
  registry?: RemoteProviderRegistry;
  cache?: RemoteAudioCache;
  player?: RemoteAudioPlayerLike;
  diagnostics?: RemoteDiagnosticsCollector;
  performanceStore?: RemotePerformanceStore;
  prefetchCount?: number;
  bufferConfig?: Partial<RemoteBufferConfig>;
  /** Override environment bucket key for isolated performance history tests */
  environmentBucket?: string;
  checkConsent?: (params: {
    userId?: string | null;
    documentId: string;
    provider: RemoteTTSProvider;
  }) => boolean;
}

const STAGE_MESSAGES: Record<RemotePlaybackStage, string> = {
  idle: '',
  connecting: 'Préparation de votre lecture…',
  preparing: 'Préparation de votre lecture…',
  prefetching: 'Lecture en cours.',
  playing: 'Lecture en cours.',
  paused: 'Lecture en pause.',
  error: 'Service vocal temporairement indisponible.',
  stopped: '',
};

const MSG_INITIAL_PREPARING = 'Préparation de votre lecture…';
const MSG_WAITING_NEXT = 'Préparation de la suite…';
const MSG_PLAYING = 'Lecture en cours.';
const MSG_PAUSED = 'Lecture en pause.';

function nowMs(): number {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now();
  }
  return Date.now();
}

function estimateTextDurationSec(text: string, speed: number): number {
  const words = text.trim().split(/\s+/).filter(Boolean).length;
  const rawSec = Math.max(0.8, (words / 145) * 60);
  const safeSpeed = speed > 0 ? speed : 1.0;
  return Math.round((rawSec / safeSpeed) * 100) / 100;
}

/**
 * RemoteEngine implements HolPdf's TTSEngine contract with fully autonomous
 * audio preparation and adaptive lookahead buffering (Phase 4.4.3 / v1.3.3).
 *
 * Guarantees:
 * - Users only press Play; zero manual prebuffer decisions or orange warnings.
 * - Zero dependency on Hugging Face, Gradio, or Kokoro specifics.
 * - Zero silent fallback to Web Speech or local model downloads.
 * - Zero network transmission (including prefetch) before explicit consent.
 * - Separates currentFragmentRemainingSec, futureReadyAudioSec, and totalPlayableBufferSec
 *   so a long active fragment never blocks prefetching the next fragment.
 * - Strictly 1 simultaneous remote synthesis request per player.
 * - Deduplicates physical synthesis metrics via physicalRequestId.
 * - Isolated per-provider/version/model/voice/environment local timing history.
 */
export class RemoteEngine implements TTSEngine {
  public readonly type: TTSEngineType = 'remote';

  private readonly registry: RemoteProviderRegistry;
  private readonly cache: RemoteAudioCache;
  private readonly player: RemoteAudioPlayerLike;
  private readonly diagnostics: RemoteDiagnosticsCollector;
  private readonly performanceStore: RemotePerformanceStore;
  private readonly prefetchQueue: RemotePrefetchQueue;
  private readonly adaptiveController: RemoteAdaptiveController;
  private readonly environmentBucket?: string;
  private readonly customConsentCheck?: RemoteEngineOptions['checkConsent'];

  private statusListeners = new Set<(snapshot: RemoteEngineStatusSnapshot) => void>();
  private statusSnapshot: RemoteEngineStatusSnapshot = {
    stage: 'idle',
    message: '',
    providerId: null,
    providerName: null,
    adaptiveMode: 'fluid',
    startupStrategy: 'fluid',
    startupBufferTargetSec: 0,
    currentFragmentRemainingSec: 0,
    futureReadyAudioSec: 0,
    totalPlayableBufferSec: 0,
    bufferAvailableSec: 0,
    targetBufferSec: 20,
    isBufferingAhead: false,
    isInitialPreparing: false,
    isWaitingForAudio: false,
  };

  private activeUserId: string | null = null;
  private activeDocumentId: string | null = null;
  private activeVoiceId: string | null = null;
  private currentChunks: string[] = [];
  private currentChunkIndex = 0;
  private extraPrefetchTexts: string[] = [];
  private currentParams: TTSPlayParams | null = null;
  private currentEvents: TTSEngineEvents | undefined = undefined;
  private activeResult: RemoteSynthesisResult | null = null;
  private currentSpeed = 1.0;
  private currentVolume = 0.9;

  private playGeneration = 0;
  private isDisposed = false;
  private isPausedState = false;
  private hasStartedCurrentFragment = false;
  private pausedByReserve = false;
  private lastFragmentEndedAtMs: number | null = null;
  private prefetchedKeysInReserve = new Set<string>();
  private promotedPhysicalIds = new Set<string>();
  private failedPrefetchKeys = new Set<string>();
  private prefetchHaltedByQuota = false;
  private lastFragmentBytes = 0;
  private lastPrefetchError: ReturnType<typeof createRemoteError> | null = null;
  private unlockRegistrySession: (() => void) | null = null;
  private unsubRegistryStatus: (() => void) | null = null;
  private unsubQueueAvailable: (() => void) | null = null;

  // Autonomous startup state (Phase 4.4.3)
  private activeSessionKey: string | null = null;
  private isInitialPreparing = false;
  private isWaitingForAudio = false;
  private isNewSessionStart = true;
  private sessionStartAtMs = 0;
  private startupWaitTimer: ReturnType<typeof setTimeout> | null = null;
  private startupWaitResolve: (() => void) | null = null;
  private startupWaitCheck: (() => void) | null = null;
  private reserveMonitorTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: RemoteEngineOptions = {}) {
    this.registry = options.registry ?? remoteProviderRegistry;
    this.cache = options.cache ?? remoteAudioCache;
    this.player = options.player ?? new RemoteAudioPlayer();
    this.diagnostics = options.diagnostics ?? remoteDiagnostics;
    this.performanceStore = options.performanceStore ?? remotePerformanceStore;
    this.environmentBucket = options.environmentBucket;
    this.customConsentCheck = options.checkConsent;

    const cfg = getRemoteTTSConfig();
    const resolvedMaxPrefetch =
      options.prefetchCount !== undefined
        ? options.prefetchCount
        : options.bufferConfig?.maxPrefetchFragments !== undefined
        ? options.bufferConfig.maxPrefetchFragments
        : cfg.prefetchCount;

    const normalizedBuffer = normalizeBufferConfig({
      ...options.bufferConfig,
      maxPrefetchFragments: resolvedMaxPrefetch,
      maxMemoryBytes: options.bufferConfig?.maxMemoryBytes ?? cfg.cacheMaxBytes,
    });

    this.performanceStore.setRetentionMs(normalizedBuffer.statsRetentionMs);
    this.diagnostics.setAutoPreparationEnabled(normalizedBuffer.autoPreparationEnabled);

    this.adaptiveController = new RemoteAdaptiveController(normalizedBuffer);
    this.prefetchQueue = new RemotePrefetchQueue({
      maxPrefetchCount: normalizedBuffer.maxPrefetchFragments,
      maxConcurrent: 1,
      bufferConfig: normalizedBuffer,
    });
    this.cache.setLimits({
      maxItems: Math.max(cfg.cacheMaxItems, normalizedBuffer.maxPrefetchFragments + 2),
      maxBytes: normalizedBuffer.maxMemoryBytes,
    });

    this.statusSnapshot.targetBufferSec = normalizedBuffer.targetBufferSec;

    this.unsubRegistryStatus = this.registry.onStatus((message) => {
      if (this.statusSnapshot.stage === 'connecting' || this.statusSnapshot.stage === 'preparing') {
        this.emitStatus(this.statusSnapshot.stage, message || MSG_INITIAL_PREPARING);
      }
    });

    // Guarantee autonomous refill resumes whenever the queue becomes idle
    this.unsubQueueAvailable = this.prefetchQueue.onAvailable(() => {
      if (
        this.isDisposed ||
        this.isPausedState ||
        !this.activeResult ||
        !this.currentParams ||
        !this.activeDocumentId
      ) {
        return;
      }
      try {
        const provider = this.registry.resolveActiveProvider();
        this.pumpAdaptiveBuffer(
          this.playGeneration,
          provider,
          this.currentParams,
          this.activeUserId,
          this.activeDocumentId,
          this.currentChunkIndex
        );
      } catch {
        // Ignore if provider not active
      }
    });
  }

  public getBufferConfig(): RemoteBufferConfig {
    return this.adaptiveController.getConfig();
  }

  public setBufferConfig(overrides?: Partial<RemoteBufferConfig>): void {
    this.adaptiveController.setConfig(overrides);
    const updated = this.adaptiveController.getConfig();
    this.performanceStore.setRetentionMs(updated.statsRetentionMs);
    this.diagnostics.setAutoPreparationEnabled(updated.autoPreparationEnabled);
    this.prefetchQueue.setBufferConfig(updated);
    this.cache.setLimits({ maxBytes: updated.maxMemoryBytes });
    this.refreshStatusBufferMetrics();
  }

  public setContext(context: { userId?: string | null; documentId?: string | null }): void {
    const nextUser = context.userId ?? null;
    const nextDoc = context.documentId ?? null;
    if (this.activeUserId !== nextUser || this.activeDocumentId !== nextDoc) {
      this.clearStartupWait();
      this.clearReserveMonitor();
      this.abandonUnusedPrefetches();
      this.player.clearPreparedNext?.();
      this.extraPrefetchTexts = [];
      this.pausedByReserve = false;
      this.lastPrefetchError = null;
      this.failedPrefetchKeys.clear();
      this.prefetchHaltedByQuota = false;
      this.activeSessionKey = null;
      this.isNewSessionStart = true;
      this.prefetchQueue.setContext({ documentId: nextDoc, userId: nextUser });
      this.activeUserId = nextUser;
      this.activeDocumentId = nextDoc;
    }
  }

  /**
   * Supplies upcoming fragment texts across paragraph and page boundaries without blocking startup.
   * Strictly bounded to a small lookahead window for the current document only.
   */
  public setUpcomingPrefetchTexts(texts: string[], sessionId?: number | string): void {
    if (this.isDisposed) return;
    if (
      sessionId !== undefined &&
      this.currentParams &&
      String(this.currentParams.sessionId) !== String(sessionId)
    ) {
      return;
    }
    this.extraPrefetchTexts = texts
      .map((t) => t.trim())
      .filter(Boolean)
      .slice(0, 6);

    if (
      !this.isPausedState &&
      this.activeResult &&
      this.currentParams &&
      this.activeDocumentId
    ) {
      try {
        const provider = this.registry.resolveActiveProvider();
        this.pumpAdaptiveBuffer(
          this.playGeneration,
          provider,
          this.currentParams,
          this.activeUserId,
          this.activeDocumentId,
          this.currentChunkIndex
        );
      } catch {
        // Ignore if provider not currently active
      }
    }
  }

  public onStatus(listener: (snapshot: RemoteEngineStatusSnapshot) => void): () => void {
    this.statusListeners.add(listener);
    listener({ ...this.statusSnapshot });
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  public getStatus(): RemoteEngineStatusSnapshot {
    return { ...this.statusSnapshot };
  }

  public getActiveProviderDescriptor(): RemoteProviderDescriptor | null {
    return this.registry.getActiveDescriptor();
  }

  private clearStartupWait(): void {
    this.startupWaitCheck = null;
    if (this.startupWaitTimer !== null) {
      clearTimeout(this.startupWaitTimer);
      this.startupWaitTimer = null;
    }
    if (this.startupWaitResolve) {
      const resolve = this.startupWaitResolve;
      this.startupWaitResolve = null;
      resolve();
    }
  }

  private clearReserveMonitor(): void {
    if (this.reserveMonitorTimer !== null) {
      clearTimeout(this.reserveMonitorTimer);
      this.reserveMonitorTimer = null;
    }
  }

  /**
   * Event-driven reserve monitor timer based on the remaining duration of the active fragment.
   * No high-frequency polling loop; cancels cleanly on pause, stop, end, or dispose.
   */
  private scheduleReserveMonitor(myGen: number): void {
    this.clearReserveMonitor();
    if (this.isDisposed || this.isPausedState || myGen !== this.playGeneration || !this.activeResult) {
      return;
    }
    const snap = this.computeBufferSnapshot();
    if (snap.currentFragmentRemainingSec <= 0.25 || !snap.hasMoreToPrefetch) {
      return;
    }
    const nextCheckMs = Math.max(
      1200,
      Math.min(6000, Math.round(snap.currentFragmentRemainingSec * 500))
    );
    const timer = setTimeout(() => {
      this.reserveMonitorTimer = null;
      if (this.isDisposed || this.isPausedState || myGen !== this.playGeneration || !this.activeResult) {
        return;
      }
      if (this.currentParams && this.activeDocumentId) {
        try {
          const provider = this.registry.resolveActiveProvider();
          this.pumpAdaptiveBuffer(
            myGen,
            provider,
            this.currentParams,
            this.activeUserId,
            this.activeDocumentId,
            this.currentChunkIndex
          );
        } catch {
          // Ignore if provider not active
        }
      }
      this.scheduleReserveMonitor(myGen);
    }, nextCheckMs);
    if (typeof (timer as unknown as { unref?: () => void }).unref === 'function') {
      (timer as unknown as { unref: () => void }).unref();
    }
    this.reserveMonitorTimer = timer;
  }

  private getPerfBucket(provider: RemoteTTSProvider, voiceId: string): RemotePerfBucketKey {
    return {
      providerId: provider.id,
      providerVersion: provider.version,
      modelName: provider.getCapabilities().modelName ?? null,
      voiceId,
      environment: this.environmentBucket,
    };
  }

  private recordPerfSample(
    provider: RemoteTTSProvider,
    result: RemoteSynthesisResult,
    speed: number
  ): void {
    const durSec = result.durationSec;
    const totalMs = result.totalRequestMs ?? result.generationMs;
    if (
      typeof durSec !== 'number' ||
      !Number.isFinite(durSec) ||
      durSec <= 0 ||
      typeof totalMs !== 'number' ||
      !Number.isFinite(totalMs) ||
      totalMs < 0
    ) {
      return;
    }
    const audioDurationMs = durSec * 1000;
    const rtf = totalMs / audioDurationMs;
    const safeSpeed = speed > 0 ? speed : 1.0;
    const effectiveRtf = rtf * safeSpeed;
    this.performanceStore.record(this.getPerfBucket(provider, result.voiceId), {
      rtf,
      effectiveRtf,
      totalRequestMs: totalMs,
      audioDurationMs,
    });
  }

  private evaluateAdaptiveState(provider?: RemoteTTSProvider | null, voiceId?: string | null) {
    const rolling = this.diagnostics.getRollingWindowSummary();
    const recentErrorCount = this.diagnostics.getRecentErrorCount(8);

    let validSampleCount = rolling.validSampleCount;
    let medianEffectiveRtf = rolling.medianEffectiveRtf;
    let rtfStdDev = rolling.rtfStdDev;

    // When live samples are still sparse, consult isolated local history for THIS exact provider/model/voice/env
    const activeProvider = provider ?? this.registry.getActiveProvider();
    const activeVoice = voiceId ?? this.currentParams?.voiceId ?? this.activeVoiceId;
    if (activeProvider && activeVoice && validSampleCount < this.adaptiveController.getConfig().minReliableSamples) {
      const hist = this.performanceStore.getSummary(
        this.getPerfBucket(activeProvider, activeVoice),
        {
          liveMedianEffectiveRtf: rolling.medianEffectiveRtf,
          liveSampleCount: rolling.validSampleCount,
        }
      );
      if (hist.sampleCount > validSampleCount && hist.medianEffectiveRtf !== null) {
        validSampleCount = hist.sampleCount;
        medianEffectiveRtf = hist.medianEffectiveRtf;
        rtfStdDev = hist.rtfStdDev;
      }
    }

    return this.adaptiveController.evaluate({
      validSampleCount,
      medianEffectiveRtf,
      rtfStdDev,
      recentErrorCount,
      observationCount: validSampleCount + recentErrorCount,
    });
  }

  private emitStatus(stage: RemotePlaybackStage, customMessage?: string): void {
    const active = this.registry.getActiveProvider();
    const buf = this.computeBufferSnapshot();
    this.statusSnapshot = {
      stage,
      message: customMessage ?? STAGE_MESSAGES[stage],
      providerId: active?.id ?? this.statusSnapshot.providerId,
      providerName: active?.name ?? this.statusSnapshot.providerName,
      adaptiveMode: buf.adaptiveMode,
      startupStrategy: buf.startupStrategy,
      startupBufferTargetSec: buf.startupBufferTargetSec,
      currentFragmentRemainingSec: buf.currentFragmentRemainingSec,
      futureReadyAudioSec: buf.futureReadyAudioSec,
      totalPlayableBufferSec: buf.totalPlayableBufferSec,
      bufferAvailableSec: buf.availableBufferSec,
      targetBufferSec: buf.targetBufferSec,
      isBufferingAhead: buf.isBufferingAhead,
      isInitialPreparing: this.isInitialPreparing,
      isWaitingForAudio: this.isWaitingForAudio,
    };
    this.statusListeners.forEach((cb) => {
      try {
        cb({ ...this.statusSnapshot });
      } catch {
        // Ignore listener errors
      }
    });
  }

  private refreshStatusBufferMetrics(): void {
    this.emitStatus(this.statusSnapshot.stage, this.statusSnapshot.message);
  }

  private abandonUnusedPrefetches(): void {
    if (this.prefetchedKeysInReserve.size > 0) {
      this.diagnostics.recordPrefetchedAbandoned(this.prefetchedKeysInReserve.size);
      this.prefetchedKeysInReserve.clear();
    }
  }

  private releaseSessionLock(): void {
    if (this.unlockRegistrySession) {
      this.unlockRegistrySession();
      this.unlockRegistrySession = null;
    }
  }

  private isConsentValid(
    provider: RemoteTTSProvider,
    userId: string | null,
    documentId: string,
    overrideGranted?: boolean
  ): boolean {
    if (overrideGranted === true) return true;
    if (overrideGranted === false) return false;
    if (this.customConsentCheck) {
      return this.customConsentCheck({ userId, documentId, provider });
    }
    const descriptor = provider.getDescriptor();
    return hasRemoteTTSConsent({
      userId,
      documentId,
      providerId: provider.id,
      providerTarget: descriptor.targetLabel,
    });
  }

  private makeCacheKeyParts(params: {
    provider: RemoteTTSProvider;
    userId: string | null;
    documentId: string;
    voiceId: string;
    language: string;
    text: string;
    speed: number;
  }) {
    const caps = params.provider.getCapabilities();
    const synthSpeedParam = caps.supportsSpeedControl
      ? Number((params.speed || 1.0).toFixed(2))
      : 1.0;

    return {
      userId: params.userId || 'anon',
      documentId: params.documentId || 'none',
      providerId: params.provider.id,
      providerVersion: params.provider.version,
      modelId: caps.modelName || 'default',
      voiceId: params.voiceId,
      language: params.language || 'fr-FR',
      normalizedTextHash: hashTextForCacheKey(params.text),
      paramsSignature: `sp:${synthSpeedParam}`,
    };
  }

  private getUpcomingCandidateTexts(currentIndex: number): string[] {
    const seen = new Set<string>();
    const list: string[] = [];

    for (let i = currentIndex + 1; i < this.currentChunks.length; i += 1) {
      const txt = this.currentChunks[i]?.trim();
      if (txt && !seen.has(txt)) {
        seen.add(txt);
        list.push(txt);
      }
    }

    const extraSources =
      this.extraPrefetchTexts.length > 0
        ? this.extraPrefetchTexts
        : this.currentParams?.prefetchTexts ?? [];

    for (const raw of extraSources) {
      const txt = raw?.trim();
      if (txt && !seen.has(txt)) {
        seen.add(txt);
        list.push(txt);
      }
    }

    return list;
  }

  /**
   * Computes strictly REAL ready audio seconds, cleanly separating:
   * - currentFragmentRemainingSec (active playing fragment)
   * - futureReadyAudioSec (consecutive READY upcoming fragments, never in-flight)
   * - totalPlayableBufferSec (currentFragmentRemainingSec + futureReadyAudioSec)
   */
  public computeBufferSnapshot(): RemoteBufferSnapshot {
    const evaluation = this.evaluateAdaptiveState();
    const cfg = this.adaptiveController.getConfig();
    const safeSpeed = this.currentSpeed > 0 ? this.currentSpeed : 1.0;

    let rawAvailableAudioSec = 0;
    let currentFragmentRemainingSec = 0;
    let futureReadyAudioSec = 0;
    let bufferedFragmentCount = 0;
    let hasMoreToPrefetch = false;

    if (
      this.activeResult &&
      typeof this.activeResult.durationSec === 'number' &&
      this.activeResult.durationSec > 0
    ) {
      const remainingAdjusted =
        typeof this.player.getRemainingDurationSec === 'function'
          ? this.player.getRemainingDurationSec()
          : this.activeResult.durationSec / safeSpeed;
      currentFragmentRemainingSec = Math.max(0, remainingAdjusted);
      rawAvailableAudioSec += currentFragmentRemainingSec * safeSpeed;
    }

    const provider = this.registry.getActiveProvider();
    if (provider && this.currentParams && this.activeDocumentId) {
      const candidates = this.getUpcomingCandidateTexts(this.currentChunkIndex);
      for (const candidateText of candidates) {
        const keyParts = this.makeCacheKeyParts({
          provider,
          userId: this.activeUserId,
          documentId: this.activeDocumentId,
          voiceId: this.currentParams.voiceId,
          language: this.currentParams.language || 'fr-FR',
          text: candidateText,
          speed: safeSpeed,
        });
        const key = buildRemoteCacheKey(keyParts);
        const cached = this.cache.peek(key);
        if (!cached) {
          hasMoreToPrefetch = true;
          break;
        }
        const dur = cached.result.durationSec;
        if (typeof dur === 'number' && Number.isFinite(dur) && dur > 0) {
          rawAvailableAudioSec += dur;
          futureReadyAudioSec += dur / safeSpeed;
        }
        bufferedFragmentCount += 1;
      }
    }

    const cleanCurrent = Math.round(currentFragmentRemainingSec * 100) / 100;
    const cleanFuture = Math.round(futureReadyAudioSec * 100) / 100;
    const totalPlayableBufferSec = Math.round((cleanCurrent + cleanFuture) * 100) / 100;
    const cacheStats = this.cache.getStats();
    const rolling = this.diagnostics.getRollingWindowSummary();

    return {
      autoPreparationEnabled: cfg.autoPreparationEnabled,
      startupStrategy: evaluation.startupStrategy,
      startupBufferTargetSec: evaluation.startupTargetSec,
      currentFragmentRemainingSec: cleanCurrent,
      futureReadyAudioSec: cleanFuture,
      totalPlayableBufferSec,
      availableBufferSec: totalPlayableBufferSec,
      rawAvailableAudioSec: Math.round(rawAvailableAudioSec * 100) / 100,
      bufferedFragmentCount,
      // Kept STRICTLY separate — NEVER added into futureReadyAudioSec or totalPlayableBufferSec
      inFlightEstimatedSec: this.prefetchQueue.getInFlightEstimatedSec(),
      targetBufferSec: evaluation.targetBufferSec,
      minBufferSec: cfg.minBufferSec,
      maxBufferSec: cfg.maxBufferSec,
      maxPrefetchFragments: cfg.maxPrefetchFragments,
      memoryUsedBytes: cacheStats.currentBytes,
      memoryLimitBytes: cfg.maxMemoryBytes,
      adaptiveMode: evaluation.mode,
      medianEffectiveRtf: rolling.medianEffectiveRtf,
      rtfStdDev: rolling.rtfStdDev,
      unstableNetwork: evaluation.unstableNetwork,
      isBufferingAhead: this.prefetchQueue.hasActivePrefetch(),
      isInitialPreparing: this.isInitialPreparing,
      isWaitingForAudio: this.isWaitingForAudio,
      pausedByReserve: this.pausedByReserve,
      hasMoreToPrefetch,
    };
  }

  public getBufferSnapshot(): RemoteBufferSnapshot {
    return this.computeBufferSnapshot();
  }

  public setSpeed(speed: number): void {
    this.currentSpeed = Math.max(0.5, Math.min(2.0, speed || 1.0));
    this.player.setPlaybackRate(this.currentSpeed);
    if (!this.isPausedState && this.activeResult && this.currentParams && this.activeDocumentId) {
      try {
        const provider = this.registry.resolveActiveProvider();
        this.pumpAdaptiveBuffer(
          this.playGeneration,
          provider,
          this.currentParams,
          this.activeUserId,
          this.activeDocumentId,
          this.currentChunkIndex
        );
      } catch {
        // Ignore if provider unavailable
      }
    } else {
      this.refreshStatusBufferMetrics();
    }
  }

  public setVolume(volume: number): void {
    this.currentVolume = Math.max(0, Math.min(1, volume ?? 0.9));
    this.player.setVolume(this.currentVolume);
  }

  public prepareAudioFromUserGesture(): void {
    this.player.prepareFromUserGesture?.();
  }

  public play(params: TTSPlayParams, events?: TTSEngineEvents): void {
    if (this.isDisposed) return;

    this.playGeneration += 1;
    const myGen = this.playGeneration;

    this.clearStartupWait();
    this.clearReserveMonitor();

    // Stop previous audio playback cleanly (prevents double play / voice overlap on rapid click)
    this.player.stop();
    this.releaseSessionLock();

    const voiceChanged = Boolean(this.activeVoiceId && this.activeVoiceId !== params.voiceId);
    if (voiceChanged) {
      this.abandonUnusedPrefetches();
      this.player.clearPreparedNext?.();
    }

    const userId = params.userId ?? this.activeUserId;
    const documentId = params.documentId ?? this.activeDocumentId ?? 'session';
    this.setContext({ userId, documentId });

    const nextSessionKey = `${userId || 'anon'}::${documentId}::${params.voiceId}::${String(params.sessionId)}`;
    const isSameActiveSession =
      this.activeSessionKey !== null &&
      this.activeSessionKey === nextSessionKey &&
      !voiceChanged;

    this.isPausedState = false;
    this.hasStartedCurrentFragment = false;
    this.activeResult = null;
    this.pausedByReserve = false;
    this.lastFragmentEndedAtMs = null;
    this.isWaitingForAudio = false;

    if (isSameActiveSession) {
      // Continuing the same playback session (e.g. next paragraph from ContinuousPlaybackEngine):
      // never repeat initial startup wait and keep session-level prefetch error/quota guards intact.
      this.isInitialPreparing = false;
      this.isNewSessionStart = false;
    } else {
      this.activeSessionKey = nextSessionKey;
      this.lastPrefetchError = null;
      this.failedPrefetchKeys.clear();
      this.prefetchHaltedByQuota = false;
      this.isInitialPreparing = true;
      this.isNewSessionStart = true;
      this.sessionStartAtMs = nowMs();
    }

    this.currentParams = params;
    this.currentEvents = events;
    this.activeVoiceId = params.voiceId;
    this.currentSpeed = Math.max(0.5, Math.min(2.0, params.speed || 1.0));
    this.currentVolume = Math.max(0, Math.min(1, params.volume ?? 0.9));
    this.extraPrefetchTexts = (params.prefetchTexts ?? [])
      .map((t) => t.trim())
      .filter(Boolean)
      .slice(0, 6);

    const chunks =
      Array.isArray(params.chunks) && params.chunks.length > 0
        ? params.chunks.map((c) => c.trim()).filter(Boolean)
        : [params.text.trim()].filter(Boolean);

    this.currentChunks = chunks;
    this.currentChunkIndex = Math.max(
      0,
      Math.min(params.startChunkIndex ?? 0, Math.max(0, chunks.length - 1))
    );

    if (chunks.length === 0) {
      this.isInitialPreparing = false;
      events?.onEnd?.({
        sessionId: params.sessionId,
        fragmentId: params.fragmentId,
      });
      return;
    }

    let provider: RemoteTTSProvider;
    try {
      provider = this.registry.resolveActiveProvider();
      this.diagnostics.setActiveProvider(
        provider.id,
        provider.version,
        provider.getCapabilities().modelName ?? null
      );
      this.diagnostics.setActiveVoice(params.voiceId);
    } catch (err) {
      this.isInitialPreparing = false;
      this.prefetchQueue.cancelAll('superseded');
      const classified = classifyRemoteError(err, { fallbackCode: 'provider-unavailable' });
      this.emitStatus('error', classified.message);
      this.emitError(classified, params, this.currentChunkIndex, events);
      return;
    }

    // Strict consent gate BEFORE any connection, synthesis, or prefetch
    if (!this.isConsentValid(provider, userId, documentId, params.remoteConsentGranted)) {
      this.isInitialPreparing = false;
      this.abandonUnusedPrefetches();
      this.prefetchQueue.cancelAll('superseded');
      const consentError = createRemoteError('consent-required', {
        providerId: provider.id,
        recoverable: true,
      });
      this.emitStatus('error', consentError.message);
      this.emitError(consentError, params, this.currentChunkIndex, events);
      return;
    }

    // Keep an already in-flight prefetch if it matches the exact fragment we are about to play!
    const targetChunkText = this.currentChunks[this.currentChunkIndex];
    const targetCacheKey = targetChunkText
      ? buildRemoteCacheKey(
          this.makeCacheKeyParts({
            provider,
            userId,
            documentId,
            voiceId: params.voiceId,
            language: params.language || 'fr-FR',
            text: targetChunkText,
            speed: this.currentSpeed,
          })
        )
      : null;
    const adopted = this.prefetchQueue.cancelExcept(targetCacheKey, 'superseded');
    if (adopted && targetCacheKey) {
      const physId = this.prefetchQueue.getInFlightPhysicalRequestId(targetCacheKey);
      if (physId && !this.promotedPhysicalIds.has(physId)) {
        this.promotedPhysicalIds.add(physId);
        this.diagnostics.recordPromotedPrefetch(1);
      }
    }

    this.unlockRegistrySession = this.registry.lockSession();
    void this.playChunkAt(myGen, provider, params, userId, documentId, this.currentChunkIndex);
  }

  /**
   * Autonomous startup buffer cushion (Phase 4.4.3).
   * Runs strictly when starting a new session / navigation / voice change (never on every paragraph).
   * - 'fluid': starts immediately on fragment 1.
   * - 'balanced': starts prefetch 2 immediately, optionally waits up to ~2.5s extra.
   * - 'auto-prepare': starts prefetch 2 immediately, waits until 2 ready fragments OR 10–15s
   *   OR startupAdditionalWaitMaxMs (default 5s) expires.
   * Single-fragment documents NEVER wait.
   */
  private async maybeRunAutonomousStartupWait(
    myGen: number,
    provider: RemoteTTSProvider,
    params: TTSPlayParams,
    userId: string | null,
    documentId: string,
    chunkIndex: number,
    firstResult: RemoteSynthesisResult
  ): Promise<void> {
    const cfg = this.adaptiveController.getConfig();
    const evaluation = this.evaluateAdaptiveState(provider, params.voiceId);
    const firstReadyMs = Math.max(0, nowMs() - this.sessionStartAtMs);
    const firstDurSec = (firstResult.durationSec ?? 0) / (this.currentSpeed > 0 ? this.currentSpeed : 1.0);
    const candidates = this.getUpcomingCandidateTexts(chunkIndex);

    this.diagnostics.recordStartupMetrics({
      strategy: evaluation.startupStrategy,
      targetSec: evaluation.startupTargetSec,
      firstAudioReadyMs: firstReadyMs,
    });

    if (
      !cfg.autoPreparationEnabled ||
      candidates.length === 0 ||
      this.prefetchQueue.getMaxPrefetchCount() <= 0 ||
      evaluation.startupStrategy === 'fluid' ||
      evaluation.startupAdditionalWaitMaxMs <= 0
    ) {
      this.diagnostics.recordStartupMetrics({
        reachedSec: firstDurSec,
        additionalWaitMs: 0,
      });
      return;
    }

    // Check if upcoming audio is already ready in cache
    const preSnap = this.computeBufferSnapshot();
    const totalAlreadyReadySec = firstDurSec + preSnap.futureReadyAudioSec;
    const readyFragmentsTotal = 1 + preSnap.bufferedFragmentCount;
    if (
      readyFragmentsTotal >= evaluation.startupTargetFragments ||
      totalAlreadyReadySec >= evaluation.startupTargetSec
    ) {
      this.diagnostics.recordStartupMetrics({
        reachedSec: totalAlreadyReadySec,
        additionalWaitMs: 0,
      });
      return;
    }

    // Start preparing fragment 2 immediately, then wait up to startupAdditionalWaitMaxMs
    const waitStartMs = nowMs();
    this.isInitialPreparing = true;
    this.emitStatus('preparing', MSG_INITIAL_PREPARING);

    // Temporarily allow pumpAdaptiveBuffer to run using this firstResult as the baseline
    this.activeResult = firstResult;
    this.currentChunkIndex = chunkIndex;
    this.pumpAdaptiveBuffer(myGen, provider, params, userId, documentId, chunkIndex);

    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        this.startupWaitCheck = null;
        if (this.startupWaitTimer !== null) {
          clearTimeout(this.startupWaitTimer);
          this.startupWaitTimer = null;
        }
        if (this.startupWaitResolve === done) {
          this.startupWaitResolve = null;
        }
        unsub();
        resolve();
      };

      const checkReady = () => {
        if (this.isDisposed || this.isPausedState || myGen !== this.playGeneration) {
          done();
          return;
        }
        const snapNow = this.computeBufferSnapshot();
        const readyFrags = 1 + snapNow.bufferedFragmentCount;
        const readySec = firstDurSec + snapNow.futureReadyAudioSec;
        if (
          readyFrags >= evaluation.startupTargetFragments ||
          readySec >= evaluation.startupTargetSec ||
          this.prefetchHaltedByQuota ||
          (!this.prefetchQueue.hasAnyActiveTask() && !snapNow.hasMoreToPrefetch)
        ) {
          done();
        }
      };

      const unsub = this.prefetchQueue.onAvailable(checkReady);
      this.startupWaitCheck = checkReady;
      this.startupWaitResolve = done;
      const waitTimer = setTimeout(done, evaluation.startupAdditionalWaitMaxMs);
      if (typeof (waitTimer as unknown as { unref?: () => void }).unref === 'function') {
        (waitTimer as unknown as { unref: () => void }).unref();
      }
      this.startupWaitTimer = waitTimer;
      // Immediate check in case prefetch resolved synchronously
      checkReady();
    });

    if (this.isDisposed || myGen !== this.playGeneration) return;

    const postSnap = this.computeBufferSnapshot();
    const additionalWaitMs = Math.max(0, nowMs() - waitStartMs);
    this.diagnostics.recordStartupMetrics({
      reachedSec: firstDurSec + postSnap.futureReadyAudioSec,
      additionalWaitMs,
    });
  }

  private async playChunkAt(
    myGen: number,
    provider: RemoteTTSProvider,
    params: TTSPlayParams,
    userId: string | null,
    documentId: string,
    chunkIndex: number
  ): Promise<void> {
    if (this.isDisposed || myGen !== this.playGeneration) return;

    const chunkText = this.currentChunks[chunkIndex];
    if (!chunkText) {
      this.clearReserveMonitor();
      this.isInitialPreparing = false;
      this.isWaitingForAudio = false;
      this.releaseSessionLock();
      this.emitStatus('idle');
      this.currentEvents?.onEnd?.({
        sessionId: params.sessionId,
        fragmentId: params.fragmentId,
      });
      return;
    }

    const requestStartMs = nowMs();
    const isInitialStart = this.isNewSessionStart;
    this.isNewSessionStart = false;
    const logicalFragmentId = `${params.sessionId}-${params.fragmentId}-c${chunkIndex}`;

    const keyParts = this.makeCacheKeyParts({
      provider,
      userId,
      documentId,
      voiceId: params.voiceId,
      language: params.language || 'fr-FR',
      text: chunkText,
      speed: this.currentSpeed,
    });
    const cacheKey = buildRemoteCacheKey(keyParts);

    let result: RemoteSynthesisResult | null = null;
    let cacheHit = false;
    let wasPrefetchedUsed = false;
    let wasPromotedPrefetch = false;
    let hadUnderrun = false;
    let wasSeamless = false;

    const cached = this.cache.get(cacheKey);
    if (cached) {
      result = cached.result;
      cacheHit = true;
      if (this.prefetchedKeysInReserve.has(cacheKey)) {
        wasPrefetchedUsed = true;
        this.prefetchedKeysInReserve.delete(cacheKey);
        this.diagnostics.recordPrefetchedUsed(1);
      }
      if (this.lastFragmentEndedAtMs !== null) {
        wasSeamless = true;
        this.diagnostics.recordSeamlessTransition();
      }
      if (isInitialStart) {
        this.diagnostics.recordStartupMetrics({
          firstAudioReadyMs: Math.max(0, nowMs() - this.sessionStartAtMs),
        });
      }
    } else {
      if (this.lastFragmentEndedAtMs !== null) {
        hadUnderrun = true;
        this.isWaitingForAudio = true;
        this.diagnostics.recordBufferUnderrun();
        this.emitStatus('preparing', MSG_WAITING_NEXT);
      } else {
        this.isInitialPreparing = isInitialStart;
        this.emitStatus('preparing', isInitialStart ? MSG_INITIAL_PREPARING : MSG_WAITING_NEXT);
      }

      const existingInFlightPhysId = this.prefetchQueue.getInFlightPhysicalRequestId(cacheKey);
      if (existingInFlightPhysId) {
        wasPromotedPrefetch = true;
      }

      try {
        result = await this.prefetchQueue.enqueue({
          cacheKey,
          documentId,
          userId: userId || 'anon',
          providerId: provider.id,
          priority: 'current',
          estimatedDurationSec: estimateTextDurationSec(chunkText, this.currentSpeed),
          onPromoted: (_k, physId) => {
            wasPromotedPrefetch = true;
            if (!this.promotedPhysicalIds.has(physId)) {
              this.promotedPhysicalIds.add(physId);
              this.diagnostics.recordPromotedPrefetch(1);
            }
          },
          run: async (signal, physId) => {
            // Re-verify consent right before dispatch
            if (!this.isConsentValid(provider, userId, documentId, params.remoteConsentGranted)) {
              throw createRemoteError('consent-required', { providerId: provider.id });
            }
            const synthRes = await provider.synthesize(
              {
                text: chunkText,
                voiceId: params.voiceId,
                language: params.language || 'fr-FR',
                speed: provider.getCapabilities().supportsSpeedControl ? this.currentSpeed : 1.0,
                requestId: logicalFragmentId,
              },
              signal
            );
            return {
              ...synthRes,
              physicalRequestId: synthRes.physicalRequestId ?? physId,
            };
          },
          onPrefetchAbandoned: () => {
            this.diagnostics.recordPrefetchedAbandoned(1);
          },
        });
        if (this.isDisposed || myGen !== this.playGeneration) {
          if (result) {
            this.diagnostics.record({
              providerId: provider.id,
              providerVersion: provider.version,
              modelName: provider.getCapabilities().modelName ?? null,
              voiceId: params.voiceId,
              language: params.language || 'fr-FR',
              fragmentChars: chunkText.length,
              playbackSpeed: this.currentSpeed,
              physicalRequestId: result.physicalRequestId ?? null,
              logicalFragmentId,
              stale: true,
            });
          }
          return;
        }
        if (result) {
          this.lastPrefetchError = null;
          this.lastFragmentBytes = Math.max(this.lastFragmentBytes, result.audioData.byteLength);
          this.diagnostics.recordAudioBytesDownloaded(
            result.audioData.byteLength,
            result.physicalRequestId ?? null
          );
          this.recordPerfSample(provider, result, this.currentSpeed);
          this.cache.set(keyParts, result);
          if (wasPromotedPrefetch || (result.physicalRequestId && this.promotedPhysicalIds.has(result.physicalRequestId))) {
            wasPromotedPrefetch = true;
          }
        }
      } catch (err) {
        const errName = (err as { name?: string })?.name;
        if (errName === 'AbortError') {
          if (!this.isDisposed) {
            this.diagnostics.record({
              providerId: provider.id,
              providerVersion: provider.version,
              modelName: provider.getCapabilities().modelName ?? null,
              voiceId: params.voiceId,
              language: params.language || 'fr-FR',
              fragmentChars: chunkText.length,
              playbackSpeed: this.currentSpeed,
              logicalFragmentId,
              cancelled: true,
              stale: myGen !== this.playGeneration,
            });
          }
          return;
        }
        if (this.isDisposed || myGen !== this.playGeneration) return;
        this.isInitialPreparing = false;
        this.isWaitingForAudio = false;
        const classified = isRemoteTTSError(err)
          ? err
          : classifyRemoteError(err, { providerId: provider.id });
        this.diagnostics.record({
          providerId: provider.id,
          providerVersion: provider.version,
          modelName: provider.getCapabilities().modelName ?? null,
          voiceId: params.voiceId,
          language: params.language || 'fr-FR',
          fragmentChars: chunkText.length,
          playbackSpeed: this.currentSpeed,
          logicalFragmentId,
          errorCode: classified.code,
          bufferUnderrun: hadUnderrun,
          synthesisMs: Math.max(0, nowMs() - requestStartMs),
          totalRequestMs: Math.max(0, nowMs() - requestStartMs),
        });
        this.activeSessionKey = null;
        this.releaseSessionLock();
        this.emitStatus('error', classified.message);
        this.emitError(classified, params, chunkIndex, this.currentEvents);
        return;
      }
    }

    if (this.isDisposed || myGen !== this.playGeneration || !result) return;

    // Autonomous startup wait on new session start (never blocks paragraph-to-paragraph transitions)
    if (isInitialStart) {
      await this.maybeRunAutonomousStartupWait(
        myGen,
        provider,
        params,
        userId,
        documentId,
        chunkIndex,
        result
      );
      if (this.isDisposed || myGen !== this.playGeneration || this.isPausedState) return;
    }

    this.activeResult = result;
    this.currentChunkIndex = chunkIndex;
    this.lastFragmentEndedAtMs = null;

    const silenceMs = this.diagnostics.consumeInterFragmentSilenceMs(nowMs());
    let startRecorded = false;

    try {
      await this.player.play(
        result,
        { speed: this.currentSpeed, volume: this.currentVolume },
        {
          onStart: ({ decodeMs, durationSec }) => {
            if (this.isDisposed || myGen !== this.playGeneration) return;
            this.isInitialPreparing = false;
            this.isWaitingForAudio = false;

            if (!startRecorded) {
              startRecorded = true;
              this.diagnostics.recordLogicalPlaybackFragment();
              if (isInitialStart) {
                this.diagnostics.recordFirstAudiblePlaybackMs(
                  Math.max(0, nowMs() - this.sessionStartAtMs)
                );
              }
              const plannedPauseMs =
                chunkIndex === 0
                  ? params.plannedPauseBeforeMs ?? this.diagnostics.consumePlannedPauseMs()
                  : null;
              const snap = this.computeBufferSnapshot();
              this.diagnostics.recordBufferBreakdown(
                snap.currentFragmentRemainingSec,
                snap.futureReadyAudioSec,
                snap.adaptiveMode
              );
              this.diagnostics.record({
                providerId: provider.id,
                providerVersion: provider.version,
                modelName: provider.getCapabilities().modelName ?? null,
                voiceId: result!.voiceId,
                language: params.language || 'fr-FR',
                textPrepMs: chunkIndex === 0 ? params.prepDurationMs ?? null : 0,
                providerInitMs: cacheHit ? 0 : result!.providerInitMs ?? null,
                connectionMs: cacheHit ? 0 : result!.connectionMs ?? 0,
                schemaInspectionMs: cacheHit ? 0 : result!.schemaInspectionMs ?? null,
                queueWaitMs: cacheHit ? null : result!.queueWaitMs ?? null,
                serverSynthesisMs: cacheHit ? null : result!.serverSynthesisMs ?? null,
                totalRequestMs: cacheHit ? 0 : result!.totalRequestMs ?? result!.generationMs,
                timeToFirstAudioMs: Math.max(0, nowMs() - requestStartMs),
                synthesisMs: cacheHit ? 0 : result!.generationMs,
                downloadMs: cacheHit ? 0 : result!.downloadMs ?? 0,
                decodeMs,
                audioDurationMs: durationSec !== null ? durationSec * 1000 : null,
                audioBytes: cacheHit ? 0 : result!.audioData.byteLength,
                bufferAvailableSec: snap.totalPlayableBufferSec,
                adaptiveMode: snap.adaptiveMode,
                interFragmentSilenceMs: silenceMs,
                plannedPauseMs,
                fragmentChars: result!.fragmentChars ?? chunkText.length,
                playbackSpeed: this.currentSpeed,
                connectionReused: cacheHit ? null : result!.connectionReused ?? null,
                schemaReused: cacheHit ? null : result!.schemaReused ?? null,
                reconnectCount: cacheHit ? 0 : result!.reconnectCount ?? 0,
                cacheHit,
                prefetched: false,
                prefetchedUsed: wasPrefetchedUsed,
                promotedPrefetch: wasPromotedPrefetch,
                isInitialSessionStart: isInitialStart,
                physicalRequestId: cacheHit ? null : result!.physicalRequestId ?? null,
                logicalFragmentId,
                bufferUnderrun: hadUnderrun,
                seamlessTransition: wasSeamless,
              });
            }

            this.emitStatus('playing', MSG_PLAYING);

            if (!this.hasStartedCurrentFragment) {
              this.hasStartedCurrentFragment = true;
              this.currentEvents?.onStart?.({
                sessionId: params.sessionId,
                fragmentId: params.fragmentId,
                chunkIndex,
                totalChunks: this.currentChunks.length,
              });
            }

            this.currentEvents?.onProgress?.({
              sessionId: params.sessionId,
              fragmentId: params.fragmentId,
              chunkIndex,
              totalChunks: this.currentChunks.length,
              chunkText,
            });

            // Trigger adaptive reserve fill & opportunistic next-fragment pre-decoding
            this.pumpAdaptiveBuffer(myGen, provider, params, userId, documentId, chunkIndex);
            this.scheduleReserveMonitor(myGen);
          },
          onEnd: () => {
            if (this.isDisposed || myGen !== this.playGeneration) return;
            this.clearReserveMonitor();
            this.lastFragmentEndedAtMs = nowMs();
            this.diagnostics.recordPlaybackEnded(this.lastFragmentEndedAtMs);
            this.activeResult = null;
            if (chunkIndex + 1 < this.currentChunks.length) {
              void this.playChunkAt(myGen, provider, params, userId, documentId, chunkIndex + 1);
            } else {
              this.isInitialPreparing = false;
              this.isWaitingForAudio = false;
              this.releaseSessionLock();
              this.emitStatus('idle');
              this.currentEvents?.onEnd?.({
                sessionId: params.sessionId,
                fragmentId: params.fragmentId,
              });
            }
          },
          onError: (playErr) => {
            if (this.isDisposed || myGen !== this.playGeneration) return;
            this.clearReserveMonitor();
            this.isInitialPreparing = false;
            this.isWaitingForAudio = false;
            const classified = isRemoteTTSError(playErr)
              ? playErr
              : classifyRemoteError(playErr, {
                  providerId: provider.id,
                  fallbackCode: 'audio-invalid',
                });
            this.diagnostics.record({
              providerId: provider.id,
              providerVersion: provider.version,
              voiceId: params.voiceId,
              language: params.language || 'fr-FR',
              logicalFragmentId,
              errorCode: classified.code,
            });
            this.releaseSessionLock();
            this.emitStatus('error', classified.message);
            this.emitError(classified, params, chunkIndex, this.currentEvents);
          },
        }
      );
    } catch (err) {
      if (this.isDisposed || myGen !== this.playGeneration) return;
      this.clearReserveMonitor();
      this.isInitialPreparing = false;
      this.isWaitingForAudio = false;
      const classified = isRemoteTTSError(err)
        ? err
        : classifyRemoteError(err, {
            providerId: provider.id,
            fallbackCode: 'audio-playback-blocked',
          });
      this.diagnostics.record({
        providerId: provider.id,
        providerVersion: provider.version,
        voiceId: params.voiceId,
        language: params.language || 'fr-FR',
        logicalFragmentId,
        errorCode: classified.code,
      });
      this.releaseSessionLock();
      this.emitStatus('error', classified.message);
      this.emitError(classified, params, chunkIndex, this.currentEvents);
    }
  }

  /**
   * Adaptive buffer refill loop:
   * - Pre-decodes the immediately next cached fragment before current finishes.
   * - Fetches strictly ONE uncached upcoming fragment at a time while futureReadyAudioSec < target.
   * - Never lets a long active fragment block fetching the next fragment when futureReadyAudioSec === 0.
   * - Relies on RemotePrefetchQueue releasing its slot BEFORE calling onPrefetchSuccess.
   */
  private pumpAdaptiveBuffer(
    myGen: number,
    provider: RemoteTTSProvider,
    params: TTSPlayParams,
    userId: string | null,
    documentId: string,
    currentIndex: number
  ): void {
    if (this.isPausedState || this.isDisposed || myGen !== this.playGeneration) return;
    if (this.prefetchQueue.getMaxPrefetchCount() <= 0) return;
    if (!this.isConsentValid(provider, userId, documentId, params.remoteConsentGranted)) return;

    const candidates = this.getUpcomingCandidateTexts(currentIndex);

    // Pre-decode the immediately next fragment if it is already in cache
    if (candidates.length > 0) {
      const nextKeyParts = this.makeCacheKeyParts({
        provider,
        userId,
        documentId,
        voiceId: params.voiceId,
        language: params.language || 'fr-FR',
        text: candidates[0],
        speed: this.currentSpeed,
      });
      const nextCached = this.cache.peek(buildRemoteCacheKey(nextKeyParts));
      if (nextCached) {
        this.player.prepareNext?.(nextCached.result, {
          speed: this.currentSpeed,
          volume: this.currentVolume,
        });
      }
    }

    if (this.prefetchHaltedByQuota) {
      if (this.player.isPlaying()) {
        this.emitStatus('playing', MSG_PLAYING);
      }
      return;
    }

    // Find first uncached candidate in order (current paragraph -> next paragraph -> next page)
    let nextTarget: {
      text: string;
      keyParts: ReturnType<RemoteEngine['makeCacheKeyParts']>;
      cacheKey: string;
    } | null = null;
    for (const txt of candidates) {
      const keyParts = this.makeCacheKeyParts({
        provider,
        userId,
        documentId,
        voiceId: params.voiceId,
        language: params.language || 'fr-FR',
        text: txt,
        speed: this.currentSpeed,
      });
      const cacheKey = buildRemoteCacheKey(keyParts);
      if (
        !this.cache.has(cacheKey) &&
        !this.prefetchQueue.hasInFlightOrQueued(cacheKey) &&
        !this.failedPrefetchKeys.has(cacheKey)
      ) {
        nextTarget = { text: txt, keyParts, cacheKey };
        break;
      }
    }

    const snap = this.computeBufferSnapshot();
    const evalRes = this.evaluateAdaptiveState(provider, params.voiceId);

    this.diagnostics.recordBufferBreakdown(
      snap.currentFragmentRemainingSec,
      snap.futureReadyAudioSec,
      snap.adaptiveMode
    );

    const effectiveMemoryUsed =
      snap.bufferedFragmentCount >= 1 && this.lastFragmentBytes > 0
        ? snap.memoryUsedBytes + this.lastFragmentBytes
        : snap.memoryUsedBytes;

    const decision = this.adaptiveController.shouldPrefetchMore({
      currentFragmentRemainingSec: snap.currentFragmentRemainingSec,
      futureReadyAudioSec: snap.futureReadyAudioSec,
      availableBufferSec: snap.totalPlayableBufferSec,
      bufferedFragmentCount: snap.bufferedFragmentCount,
      memoryUsedBytes: effectiveMemoryUsed,
      hasMoreCandidates: Boolean(nextTarget),
      currentlyPausedByReserve: this.pausedByReserve,
      targetBufferSec: evalRes.targetBufferSec,
      resumeBufferThresholdSec: evalRes.resumeBufferThresholdSec,
    });

    this.pausedByReserve = decision.pausedByReserve;

    if (!decision.shouldFetch || !nextTarget) {
      if (this.player.isPlaying()) {
        this.emitStatus('playing', MSG_PLAYING);
      }
      return;
    }

    if (this.prefetchQueue.hasAnyActiveTask()) {
      return;
    }

    const target = nextTarget;
    if (this.player.isPlaying()) {
      this.emitStatus('prefetching', MSG_PLAYING);
    }

    void this.prefetchQueue
      .enqueue({
        cacheKey: target.cacheKey,
        documentId,
        userId: userId || 'anon',
        providerId: provider.id,
        priority: 'prefetch',
        estimatedDurationSec: estimateTextDurationSec(target.text, this.currentSpeed),
        onPromoted: (_k, physId) => {
          if (this.isDisposed || myGen !== this.playGeneration) return;
          if (!this.promotedPhysicalIds.has(physId)) {
            this.promotedPhysicalIds.add(physId);
            this.diagnostics.recordPromotedPrefetch(1);
          }
        },
        run: async (signal, physId) => {
          if (!this.isConsentValid(provider, userId, documentId, params.remoteConsentGranted)) {
            throw createRemoteError('consent-required', { providerId: provider.id });
          }
          const synthRes = await provider.synthesize(
            {
              text: target.text,
              voiceId: params.voiceId,
              language: params.language || 'fr-FR',
              speed: provider.getCapabilities().supportsSpeedControl ? this.currentSpeed : 1.0,
              requestId: `prefetch-${params.sessionId}-${currentIndex + 1}-${Date.now()}`,
            },
            signal
          );
          return {
            ...synthRes,
            physicalRequestId: synthRes.physicalRequestId ?? physId,
          };
        },
        onPrefetchAbandoned: () => {
          this.diagnostics.recordPrefetchedAbandoned(1);
        },
        onPrefetchSuccess: (res, physId) => {
          if (this.isDisposed || myGen !== this.playGeneration) return;
          this.lastPrefetchError = null;
          this.lastFragmentBytes = Math.max(this.lastFragmentBytes, res.audioData.byteLength);
          this.diagnostics.recordAudioBytesDownloaded(res.audioData.byteLength, physId);
          this.recordPerfSample(provider, res, this.currentSpeed);
          const evictionsBefore = this.cache.getStats().evictions;
          this.cache.set(target.keyParts, res);
          const evictedOnInsert = this.cache.getStats().evictions > evictionsBefore;
          this.prefetchedKeysInReserve.add(target.cacheKey);
          this.diagnostics.recordPrefetchRefill(1);

          const afterSnap = this.computeBufferSnapshot();
          this.diagnostics.recordBufferBreakdown(
            afterSnap.currentFragmentRemainingSec,
            afterSnap.futureReadyAudioSec,
            afterSnap.adaptiveMode
          );
          this.diagnostics.record({
            providerId: provider.id,
            providerVersion: provider.version,
            modelName: provider.getCapabilities().modelName ?? null,
            voiceId: res.voiceId,
            language: params.language || 'fr-FR',
            providerInitMs: res.providerInitMs ?? null,
            connectionMs: res.connectionMs ?? 0,
            schemaInspectionMs: res.schemaInspectionMs ?? null,
            queueWaitMs: res.queueWaitMs ?? null,
            serverSynthesisMs: res.serverSynthesisMs ?? null,
            totalRequestMs: res.totalRequestMs ?? res.generationMs,
            synthesisMs: res.generationMs,
            downloadMs: res.downloadMs ?? 0,
            audioDurationMs: res.durationSec !== null ? res.durationSec * 1000 : null,
            audioBytes: res.audioData.byteLength,
            bufferAvailableSec: afterSnap.totalPlayableBufferSec,
            adaptiveMode: afterSnap.adaptiveMode,
            fragmentChars: res.fragmentChars ?? target.text.length,
            playbackSpeed: this.currentSpeed,
            connectionReused: res.connectionReused ?? null,
            schemaReused: res.schemaReused ?? null,
            reconnectCount: res.reconnectCount ?? 0,
            physicalRequestId: physId,
            prefetched: true,
          });

          // Opportunistically pre-decode the immediately next fragment right away
          if (target.text === candidates[0]) {
            this.player.prepareNext?.(res, {
              speed: this.currentSpeed,
              volume: this.currentVolume,
            });
          }

          // CRITICAL: Release autonomous startup wait immediately once the target reserve is reached,
          // even before pumpAdaptiveBuffer starts preparing a 3rd fragment!
          this.startupWaitCheck?.();

          if (this.player.isPlaying()) {
            this.emitStatus('playing', MSG_PLAYING);
          }

          // Stop chaining if inserting this fragment forced an LRU eviction (memory ceiling reached)
          if (evictedOnInsert) {
            this.pausedByReserve = true;
            return;
          }

          // Continue autonomous refill chain (slot is ALREADY released before this callback runs!)
          if (!this.isPausedState && myGen === this.playGeneration) {
            this.pumpAdaptiveBuffer(
              myGen,
              provider,
              params,
              userId,
              documentId,
              this.currentChunkIndex
            );
          }
        },
      })
      .catch((err) => {
        const errName = (err as { name?: string })?.name;
        if (errName === 'AbortError') return;
        // CRITICAL: Stale rejection from a previous generation must never affect the active session.
        if (this.isDisposed || myGen !== this.playGeneration) return;
        const classified = isRemoteTTSError(err)
          ? err
          : classifyRemoteError(err, { providerId: provider.id });
        this.lastPrefetchError = classified;
        this.failedPrefetchKeys.add(target.cacheKey);
        if (classified.code === 'provider-quota-exceeded') {
          this.prefetchHaltedByQuota = true;
        }
        this.diagnostics.record({
          providerId: provider.id,
          providerVersion: provider.version,
          modelName: provider.getCapabilities().modelName ?? null,
          voiceId: params.voiceId,
          language: params.language || 'fr-FR',
          fragmentChars: target.text.length,
          playbackSpeed: this.currentSpeed,
          errorCode: classified.code,
          prefetched: true,
        });
        this.startupWaitCheck?.();
        // Never interrupt already-playing buffered audio on a prefetch failure!
        if (this.player.isPlaying() && myGen === this.playGeneration) {
          this.emitStatus('playing', MSG_PLAYING);
        }
      });
  }

  private emitError(
    error: ReturnType<typeof createRemoteError>,
    params: TTSPlayParams,
    chunkIndex: number,
    events?: TTSEngineEvents
  ): void {
    const ttsError: TTSEngineError = {
      code: mapRemoteErrorToTTSErrorCode(error.code),
      message: error.message,
      recoverable: error.recoverable,
      cause: error.cause,
      remoteErrorCode: error.code,
    };
    events?.onError?.(ttsError, {
      sessionId: params.sessionId,
      fragmentId: params.fragmentId,
      chunkIndex,
    });
  }

  public pause(): void {
    if (this.isDisposed || this.isPausedState) return;
    this.isPausedState = true;
    this.clearStartupWait();
    this.clearReserveMonitor();
    this.prefetchQueue.setPaused(true);

    if (this.player.isPlaying()) {
      this.player.pause();
    } else if (!this.hasStartedCurrentFragment) {
      // Paused while still generating / preparing: cancel cleanly without losing position
      this.isInitialPreparing = false;
      this.isWaitingForAudio = false;
      this.playGeneration += 1;
      this.prefetchQueue.cancelAll('user-pause');
      this.releaseSessionLock();
    }
    this.emitStatus('paused', MSG_PAUSED);
  }

  public resume(): void {
    if (this.isDisposed || !this.isPausedState) return;
    this.isPausedState = false;
    this.prefetchQueue.setPaused(false);

    if (this.player.isPaused() && this.activeResult) {
      void this.player.resume().then((ok) => {
        if (ok) {
          this.emitStatus('playing', MSG_PLAYING);
          if (this.currentParams && this.activeDocumentId) {
            try {
              const provider = this.registry.resolveActiveProvider();
              this.pumpAdaptiveBuffer(
                this.playGeneration,
                provider,
                this.currentParams,
                this.activeUserId,
                this.activeDocumentId,
                this.currentChunkIndex
              );
              this.scheduleReserveMonitor(this.playGeneration);
            } catch {
              // Ignore if provider unavailable
            }
          }
        }
      });
      return;
    }

    // If paused before playback started (or player lost buffer), restart cleanly from current chunk (cache hit if available!)
    if (this.currentParams) {
      this.play(
        {
          ...this.currentParams,
          startChunkIndex: this.currentChunkIndex,
          speed: this.currentSpeed,
          volume: this.currentVolume,
        },
        this.currentEvents
      );
    }
  }

  public stop(reason: CancellationReason = 'user-stop'): void {
    this.playGeneration += 1;
    this.clearStartupWait();
    this.clearReserveMonitor();
    this.isPausedState = false;
    this.isInitialPreparing = false;
    this.isWaitingForAudio = false;
    this.hasStartedCurrentFragment = false;
    this.activeResult = null;
    this.pausedByReserve = false;
    this.lastPrefetchError = null;
    this.failedPrefetchKeys.clear();
    this.prefetchHaltedByQuota = false;
    this.activeSessionKey = null;
    this.lastFragmentEndedAtMs = null;
    if (
      reason === 'navigation' ||
      reason === 'document-change' ||
      reason === 'voice-change' ||
      reason === 'user-stop'
    ) {
      this.abandonUnusedPrefetches();
    }
    this.player.stop();
    this.prefetchQueue.cancelAll(reason);
    this.releaseSessionLock();
    this.diagnostics.resetTimeline();
    this.emitStatus('stopped', '');
  }

  public clearDocumentData(documentId: string): void {
    this.cache.clearForDocument(documentId);
    this.abandonUnusedPrefetches();
    this.player.clearPreparedNext?.();
    revokeRemoteTTSConsentForDocument({ userId: this.activeUserId, documentId });
  }

  public clearUserData(userId: string): void {
    this.stop('document-change');
    this.cache.clearForUser(userId);
    clearRemoteTTSConsentsForUser(userId);
  }

  public getLastPrefetchError(): ReturnType<typeof createRemoteError> | null {
    return this.lastPrefetchError;
  }

  public dispose(): void {
    this.stop('user-stop');
    this.isDisposed = true;
    this.unsubRegistryStatus?.();
    this.unsubRegistryStatus = null;
    this.unsubQueueAvailable?.();
    this.unsubQueueAvailable = null;
    this.statusListeners.clear();
    this.currentParams = null;
    this.currentEvents = undefined;
    this.player.dispose();
    this.registry.disposeActive();
  }
}

let sharedMainRemoteEngine: RemoteEngine | null = null;

export function getMainRemoteEngine(): RemoteEngine {
  if (!sharedMainRemoteEngine) {
    sharedMainRemoteEngine = new RemoteEngine();
  }
  return sharedMainRemoteEngine;
}
