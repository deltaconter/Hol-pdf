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
import { RemotePrefetchQueue } from './RemotePrefetchQueue';
import { getRemoteTTSConfig } from './RemoteProviderConfig';
import { remoteProviderRegistry, type RemoteProviderRegistry } from './RemoteProviderRegistry';
import type {
  RemoteAdaptiveMode,
  RemoteBufferConfig,
  RemoteBufferSnapshot,
  RemotePlaybackStage,
  RemoteProviderDescriptor,
  RemoteSynthesisResult,
} from './RemoteTypes';
import type { RemoteTTSProvider } from './providers/RemoteTTSProvider';

export interface RemoteEngineStatusSnapshot {
  stage: RemotePlaybackStage;
  message: string;
  providerId: string | null;
  providerName: string | null;
  adaptiveMode: RemoteAdaptiveMode;
  bufferAvailableSec: number;
  targetBufferSec: number;
  isBufferingAhead: boolean;
  prebufferRecommended: boolean;
  slowConnectionNotice: string | null;
}

export interface RemoteEngineOptions {
  registry?: RemoteProviderRegistry;
  cache?: RemoteAudioCache;
  player?: RemoteAudioPlayerLike;
  diagnostics?: RemoteDiagnosticsCollector;
  prefetchCount?: number;
  bufferConfig?: Partial<RemoteBufferConfig>;
  checkConsent?: (params: {
    userId?: string | null;
    documentId: string;
    provider: RemoteTTSProvider;
  }) => boolean;
}

const STAGE_MESSAGES: Record<RemotePlaybackStage, string> = {
  idle: '',
  connecting: 'Connexion au service vocal…',
  preparing: 'Préparation de la voix…',
  prefetching: 'Préparation audio en avance…',
  playing: 'Lecture en cours.',
  paused: 'Lecture en pause.',
  error: 'Service vocal temporairement indisponible.',
  stopped: '',
};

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
 * RemoteEngine implements HolPdf's existing TTSEngine contract using any
 * registered RemoteTTSProvider via RemoteProviderRegistry.
 *
 * Phase 4.4.2 guarantees:
 * - Zero dependency on Hugging Face, Gradio, or Kokoro specifics.
 * - Zero silent fallback to Web Speech or local model downloads.
 * - Zero network transmission (including prefetch) before explicit consent.
 * - Adaptive buffer controller driven strictly by REAL audio seconds (never in-flight estimates).
 * - Strictly 1 simultaneous remote synthesis request per player.
 * - Bounded reserve (default: 8s min / 20s target / 30s max, max 4 fragments, configurable memory cap).
 * - Pre-decoding of the next fragment before current fragment finishes without overlapping voices.
 * - Graceful continuation from already-buffered audio on network loss / 429 / 503.
 * - Late-response rejection via monotonically increasing generation IDs.
 */
export class RemoteEngine implements TTSEngine {
  public readonly type: TTSEngineType = 'remote';

  private readonly registry: RemoteProviderRegistry;
  private readonly cache: RemoteAudioCache;
  private readonly player: RemoteAudioPlayerLike;
  private readonly diagnostics: RemoteDiagnosticsCollector;
  private readonly prefetchQueue: RemotePrefetchQueue;
  private readonly adaptiveController: RemoteAdaptiveController;
  private readonly customConsentCheck?: RemoteEngineOptions['checkConsent'];

  private statusListeners = new Set<(snapshot: RemoteEngineStatusSnapshot) => void>();
  private statusSnapshot: RemoteEngineStatusSnapshot = {
    stage: 'idle',
    message: '',
    providerId: null,
    providerName: null,
    adaptiveMode: 'fluid',
    bufferAvailableSec: 0,
    targetBufferSec: 20,
    isBufferingAhead: false,
    prebufferRecommended: false,
    slowConnectionNotice: null,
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
  private lastPrefetchError: ReturnType<typeof createRemoteError> | null = null;
  private unlockRegistrySession: (() => void) | null = null;
  private unsubRegistryStatus: (() => void) | null = null;

  constructor(options: RemoteEngineOptions = {}) {
    this.registry = options.registry ?? remoteProviderRegistry;
    this.cache = options.cache ?? remoteAudioCache;
    this.player = options.player ?? new RemoteAudioPlayer();
    this.diagnostics = options.diagnostics ?? remoteDiagnostics;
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
        this.emitStatus(this.statusSnapshot.stage, message);
      }
    });
  }

  public getBufferConfig(): RemoteBufferConfig {
    return this.adaptiveController.getConfig();
  }

  public setBufferConfig(overrides?: Partial<RemoteBufferConfig>): void {
    this.adaptiveController.setConfig(overrides);
    const updated = this.adaptiveController.getConfig();
    this.prefetchQueue.setBufferConfig(updated);
    this.cache.setLimits({ maxBytes: updated.maxMemoryBytes });
    this.refreshStatusBufferMetrics();
  }

  public setContext(context: { userId?: string | null; documentId?: string | null }): void {
    const nextUser = context.userId ?? null;
    const nextDoc = context.documentId ?? null;
    if (this.activeUserId !== nextUser || this.activeDocumentId !== nextDoc) {
      this.abandonUnusedPrefetches();
      this.player.clearPreparedNext?.();
      this.extraPrefetchTexts = [];
      this.pausedByReserve = false;
      this.lastPrefetchError = null;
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

  private emitStatus(stage: RemotePlaybackStage, customMessage?: string): void {
    const active = this.registry.getActiveProvider();
    const buf = this.computeBufferSnapshot();
    this.statusSnapshot = {
      stage,
      message: customMessage ?? STAGE_MESSAGES[stage],
      providerId: active?.id ?? this.statusSnapshot.providerId,
      providerName: active?.name ?? this.statusSnapshot.providerName,
      adaptiveMode: buf.adaptiveMode,
      bufferAvailableSec: buf.availableBufferSec,
      targetBufferSec: buf.targetBufferSec,
      isBufferingAhead: buf.isBufferingAhead,
      prebufferRecommended: buf.prebufferRecommended,
      slowConnectionNotice: buf.slowConnectionNotice,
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
   * Computes strictly REAL ready audio seconds available ahead (never in-flight estimates).
   */
  public computeBufferSnapshot(): RemoteBufferSnapshot {
    const rolling = this.diagnostics.getRollingWindowSummary();
    const recentErrorCount = this.diagnostics.getRecentErrorCount(8);
    const evaluation = this.adaptiveController.evaluate({
      validSampleCount: rolling.validSampleCount,
      medianEffectiveRtf: rolling.medianEffectiveRtf,
      rtfStdDev: rolling.rtfStdDev,
      recentErrorCount,
      observationCount: rolling.validSampleCount + recentErrorCount,
    });
    const cfg = this.adaptiveController.getConfig();
    const safeSpeed = this.currentSpeed > 0 ? this.currentSpeed : 1.0;

    let rawAvailableAudioSec = 0;
    let availableBufferSec = 0;
    let bufferedFragmentCount = 0;
    let hasMoreToPrefetch = false;

    if (this.activeResult && typeof this.activeResult.durationSec === 'number' && this.activeResult.durationSec > 0) {
      const remainingAdjusted =
        typeof this.player.getRemainingDurationSec === 'function'
          ? this.player.getRemainingDurationSec()
          : this.activeResult.durationSec / safeSpeed;
      availableBufferSec += Math.max(0, remainingAdjusted);
      rawAvailableAudioSec += Math.max(0, remainingAdjusted * safeSpeed);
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
          availableBufferSec += dur / safeSpeed;
        }
        bufferedFragmentCount += 1;
      }
    }

    const cacheStats = this.cache.getStats();

    return {
      availableBufferSec: Math.round(availableBufferSec * 100) / 100,
      rawAvailableAudioSec: Math.round(rawAvailableAudioSec * 100) / 100,
      bufferedFragmentCount,
      // Kept STRICTLY separate — NEVER added into availableBufferSec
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
      pausedByReserve: this.pausedByReserve,
      prebufferRecommended: evaluation.prebufferRecommended,
      slowConnectionNotice: evaluation.slowConnectionNotice,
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

  /**
   * Optional bounded pre-buffering (recommended when adaptive mode is 'prepare').
   * Strictly respects consent, maxBufferSec, maxPrefetchFragments (4), and maxMemoryBytes.
   */
  public startPrebuffering(): void {
    if (this.isDisposed || !this.currentParams || !this.activeDocumentId) return;
    try {
      const provider = this.registry.resolveActiveProvider();
      if (
        !this.isConsentValid(
          provider,
          this.activeUserId,
          this.activeDocumentId,
          this.currentParams.remoteConsentGranted
        )
      ) {
        return;
      }
      this.pausedByReserve = false;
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
  }

  public play(params: TTSPlayParams, events?: TTSEngineEvents): void {
    if (this.isDisposed) return;

    this.playGeneration += 1;
    const myGen = this.playGeneration;

    // Stop previous audio playback cleanly (prevents double play / voice overlap on rapid click)
    this.player.stop();
    this.releaseSessionLock();

    const voiceChanged = Boolean(this.activeVoiceId && this.activeVoiceId !== params.voiceId);
    if (voiceChanged) {
      this.abandonUnusedPrefetches();
      this.player.clearPreparedNext?.();
    }

    this.isPausedState = false;
    this.hasStartedCurrentFragment = false;
    this.activeResult = null;
    this.pausedByReserve = false;
    this.lastPrefetchError = null;
    this.lastFragmentEndedAtMs = null;
    this.currentParams = params;
    this.currentEvents = events;
    this.activeVoiceId = params.voiceId;
    this.currentSpeed = Math.max(0.5, Math.min(2.0, params.speed || 1.0));
    this.currentVolume = Math.max(0, Math.min(1, params.volume ?? 0.9));

    const userId = params.userId ?? this.activeUserId;
    const documentId = params.documentId ?? this.activeDocumentId ?? 'session';
    this.setContext({ userId, documentId });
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
      this.prefetchQueue.cancelAll('superseded');
      const classified = classifyRemoteError(err, { fallbackCode: 'provider-unavailable' });
      this.emitStatus('error', classified.message);
      this.emitError(classified, params, this.currentChunkIndex, events);
      return;
    }

    // Strict consent gate BEFORE any connection, synthesis, or prefetch
    if (!this.isConsentValid(provider, userId, documentId, params.remoteConsentGranted)) {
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
    this.prefetchQueue.cancelExcept(targetCacheKey, 'superseded');

    this.unlockRegistrySession = this.registry.lockSession();
    void this.playChunkAt(myGen, provider, params, userId, documentId, this.currentChunkIndex);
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
      this.releaseSessionLock();
      this.emitStatus('idle');
      this.currentEvents?.onEnd?.({
        sessionId: params.sessionId,
        fragmentId: params.fragmentId,
      });
      return;
    }

    const requestStartMs = nowMs();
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
    } else {
      if (this.lastFragmentEndedAtMs !== null) {
        hadUnderrun = true;
        this.diagnostics.recordBufferUnderrun();
      }
      // If a previous prefetch hit a network/429/503 error and reserve is now empty,
      // surface a clean recoverable error at the exact interrupted fragment after verifying retry/current failure.
      this.emitStatus('preparing', 'Préparation de la voix…');
      try {
        result = await this.prefetchQueue.enqueue({
          cacheKey,
          documentId,
          userId: userId || 'anon',
          providerId: provider.id,
          priority: 'current',
          estimatedDurationSec: estimateTextDurationSec(chunkText, this.currentSpeed),
          run: async (signal) => {
            // Re-verify consent right before dispatch
            if (!this.isConsentValid(provider, userId, documentId, params.remoteConsentGranted)) {
              throw createRemoteError('consent-required', { providerId: provider.id });
            }
            return provider.synthesize(
              {
                text: chunkText,
                voiceId: params.voiceId,
                language: params.language || 'fr-FR',
                speed: provider.getCapabilities().supportsSpeedControl ? this.currentSpeed : 1.0,
                requestId: `${params.sessionId}-${params.fragmentId}-c${chunkIndex}`,
              },
              signal
            );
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
              stale: true,
            });
          }
          return;
        }
        if (result) {
          this.lastPrefetchError = null;
          this.diagnostics.recordAudioBytesDownloaded(result.audioData.byteLength);
          this.cache.set(keyParts, result);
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
              cancelled: true,
              stale: myGen !== this.playGeneration,
            });
          }
          return;
        }
        if (this.isDisposed || myGen !== this.playGeneration) return;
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
          errorCode: classified.code,
          bufferUnderrun: hadUnderrun,
          synthesisMs: Math.max(0, nowMs() - requestStartMs),
          totalRequestMs: Math.max(0, nowMs() - requestStartMs),
        });
        this.releaseSessionLock();
        this.emitStatus('error', classified.message);
        this.emitError(classified, params, chunkIndex, this.currentEvents);
        return;
      }
    }

    if (this.isDisposed || myGen !== this.playGeneration || !result) return;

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
            if (!startRecorded) {
              startRecorded = true;
              const plannedPauseMs =
                chunkIndex === 0
                  ? params.plannedPauseBeforeMs ?? this.diagnostics.consumePlannedPauseMs()
                  : null;
              const snap = this.computeBufferSnapshot();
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
                bufferAvailableSec: snap.availableBufferSec,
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
                bufferUnderrun: hadUnderrun,
                seamlessTransition: wasSeamless,
              });
            }

            this.emitStatus('playing', 'Lecture en cours.');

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
          },
          onEnd: () => {
            if (this.isDisposed || myGen !== this.playGeneration) return;
            this.lastFragmentEndedAtMs = nowMs();
            this.diagnostics.recordPlaybackEnded(this.lastFragmentEndedAtMs);
            this.activeResult = null;
            if (chunkIndex + 1 < this.currentChunks.length) {
              void this.playChunkAt(myGen, provider, params, userId, documentId, chunkIndex + 1);
            } else {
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
   * - Fetches strictly ONE uncached upcoming fragment at a time while real available audio < target.
   * - Automatically pauses fetching once reserve target, maxBufferSec, fragment cap, or memory cap is reached.
   * - Resumes progressively as the reserve drains.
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

    // Find first uncached candidate in order (current paragraph -> next paragraph -> next page)
    let nextTarget: { text: string; keyParts: ReturnType<RemoteEngine['makeCacheKeyParts']>; cacheKey: string } | null =
      null;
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
      if (!this.cache.has(cacheKey) && !this.prefetchQueue.hasInFlightOrQueued(cacheKey)) {
        nextTarget = { text: txt, keyParts, cacheKey };
        break;
      }
    }

    const snap = this.computeBufferSnapshot();
    const rolling = this.diagnostics.getRollingWindowSummary();
    const evalRes = this.adaptiveController.evaluate({
      validSampleCount: rolling.validSampleCount,
      medianEffectiveRtf: rolling.medianEffectiveRtf,
      rtfStdDev: rolling.rtfStdDev,
      recentErrorCount: this.diagnostics.getRecentErrorCount(8),
      observationCount: rolling.validSampleCount + this.diagnostics.getRecentErrorCount(8),
    });

    this.diagnostics.recordBufferState(snap.availableBufferSec, snap.adaptiveMode);

    const decision = this.adaptiveController.shouldPrefetchMore({
      availableBufferSec: snap.availableBufferSec,
      bufferedFragmentCount: snap.bufferedFragmentCount,
      memoryUsedBytes: snap.memoryUsedBytes,
      hasMoreCandidates: Boolean(nextTarget),
      currentlyPausedByReserve: this.pausedByReserve,
      targetBufferSec: evalRes.targetBufferSec,
      resumeBufferThresholdSec: evalRes.resumeBufferThresholdSec,
    });

    this.pausedByReserve = decision.pausedByReserve;

    if (!decision.shouldFetch || !nextTarget) {
      if (this.player.isPlaying()) {
        this.emitStatus('playing', 'Lecture en cours.');
      }
      return;
    }

    if (this.prefetchQueue.hasActivePrefetch()) {
      return;
    }

    const target = nextTarget;
    this.emitStatus('prefetching', 'Préparation audio en avance…');

    void this.prefetchQueue
      .enqueue({
        cacheKey: target.cacheKey,
        documentId,
        userId: userId || 'anon',
        providerId: provider.id,
        priority: 'prefetch',
        estimatedDurationSec: estimateTextDurationSec(target.text, this.currentSpeed),
        run: async (signal) => {
          if (!this.isConsentValid(provider, userId, documentId, params.remoteConsentGranted)) {
            throw createRemoteError('consent-required', { providerId: provider.id });
          }
          return provider.synthesize(
            {
              text: target.text,
              voiceId: params.voiceId,
              language: params.language || 'fr-FR',
              speed: provider.getCapabilities().supportsSpeedControl ? this.currentSpeed : 1.0,
              requestId: `prefetch-${params.sessionId}-${currentIndex + 1}-${Date.now()}`,
            },
            signal
          );
        },
        onPrefetchAbandoned: () => {
          this.diagnostics.recordPrefetchedAbandoned(1);
        },
        onPrefetchSuccess: (res) => {
          if (this.isDisposed || myGen !== this.playGeneration) return;
          this.lastPrefetchError = null;
          this.diagnostics.recordAudioBytesDownloaded(res.audioData.byteLength);
          this.cache.set(target.keyParts, res);
          this.prefetchedKeysInReserve.add(target.cacheKey);

          const afterSnap = this.computeBufferSnapshot();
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
            bufferAvailableSec: afterSnap.availableBufferSec,
            adaptiveMode: afterSnap.adaptiveMode,
            fragmentChars: res.fragmentChars ?? target.text.length,
            playbackSpeed: this.currentSpeed,
            connectionReused: res.connectionReused ?? null,
            schemaReused: res.schemaReused ?? null,
            reconnectCount: res.reconnectCount ?? 0,
            prefetched: true,
          });

          // Opportunistically pre-decode the immediately next fragment right away
          if (target.text === candidates[0]) {
            this.player.prepareNext?.(res, {
              speed: this.currentSpeed,
              volume: this.currentVolume,
            });
          }

          if (this.player.isPlaying()) {
            this.emitStatus('playing', 'Lecture en cours.');
          }

          // Continue adaptive refill until target reserve, fragment cap, or memory cap is reached
          if (!this.isPausedState && myGen === this.playGeneration) {
            this.pumpAdaptiveBuffer(myGen, provider, params, userId, documentId, this.currentChunkIndex);
          }
        },
      })
      .catch((err) => {
        const errName = (err as { name?: string })?.name;
        if (errName === 'AbortError') return;
        const classified = isRemoteTTSError(err)
          ? err
          : classifyRemoteError(err, { providerId: provider.id });
        this.lastPrefetchError = classified;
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
        // Never interrupt already-playing buffered audio on a prefetch failure!
        if (this.player.isPlaying() && myGen === this.playGeneration) {
          this.emitStatus('playing', 'Lecture en cours.');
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
    this.prefetchQueue.setPaused(true);

    if (this.player.isPlaying()) {
      this.player.pause();
    } else if (!this.hasStartedCurrentFragment) {
      // Paused while still generating: cancel active generation cleanly without losing position
      this.playGeneration += 1;
      this.prefetchQueue.cancelAll('user-pause');
      this.releaseSessionLock();
    }
    this.emitStatus('paused', 'Lecture en pause.');
  }

  public resume(): void {
    if (this.isDisposed || !this.isPausedState) return;
    this.isPausedState = false;
    this.prefetchQueue.setPaused(false);

    if (this.player.isPaused() && this.activeResult) {
      void this.player.resume().then((ok) => {
        if (ok) {
          this.emitStatus('playing', 'Lecture en cours.');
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
    this.isPausedState = false;
    this.hasStartedCurrentFragment = false;
    this.activeResult = null;
    this.pausedByReserve = false;
    this.lastPrefetchError = null;
    this.lastFragmentEndedAtMs = null;
    if (reason === 'navigation' || reason === 'document-change' || reason === 'voice-change' || reason === 'user-stop') {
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
