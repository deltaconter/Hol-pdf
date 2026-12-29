import type {
  TTSEngine,
  TTSEngineError,
  TTSEngineEvents,
  TTSEngineType,
  TTSPlayParams,
} from '../engine';
import type { CancellationReason } from '../playbackDiagnostics';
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
}

export interface RemoteEngineOptions {
  registry?: RemoteProviderRegistry;
  cache?: RemoteAudioCache;
  player?: RemoteAudioPlayerLike;
  diagnostics?: RemoteDiagnosticsCollector;
  prefetchCount?: number;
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
  prefetching: 'Préparation du prochain extrait…',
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

/**
 * RemoteEngine implements HolPdf's existing TTSEngine contract using any
 * registered RemoteTTSProvider via RemoteProviderRegistry.
 *
 * Strictly guarantees:
 * - Zero dependency on Hugging Face, Gradio, or Kokoro specifics.
 * - Zero silent fallback to Web Speech or local model downloads.
 * - Zero network transmission (including prefetch) before explicit consent.
 * - Seamless pause/resume and speed adjustment without regenerating audio.
 * - Late-response rejection via monotonically increasing generation IDs.
 */
export class RemoteEngine implements TTSEngine {
  public readonly type: TTSEngineType = 'remote';

  private readonly registry: RemoteProviderRegistry;
  private readonly cache: RemoteAudioCache;
  private readonly player: RemoteAudioPlayerLike;
  private readonly diagnostics: RemoteDiagnosticsCollector;
  private readonly prefetchQueue: RemotePrefetchQueue;
  private readonly customConsentCheck?: RemoteEngineOptions['checkConsent'];

  private statusListeners = new Set<(snapshot: RemoteEngineStatusSnapshot) => void>();
  private statusSnapshot: RemoteEngineStatusSnapshot = {
    stage: 'idle',
    message: '',
    providerId: null,
    providerName: null,
  };

  private activeUserId: string | null = null;
  private activeDocumentId: string | null = null;
  private currentChunks: string[] = [];
  private currentChunkIndex = 0;
  private currentParams: TTSPlayParams | null = null;
  private currentEvents: TTSEngineEvents | undefined = undefined;
  private activeResult: RemoteSynthesisResult | null = null;
  private currentSpeed = 1.0;
  private currentVolume = 0.9;

  private playGeneration = 0;
  private isDisposed = false;
  private isPausedState = false;
  private hasStartedCurrentFragment = false;
  private unlockRegistrySession: (() => void) | null = null;
  private unsubRegistryStatus: (() => void) | null = null;

  constructor(options: RemoteEngineOptions = {}) {
    this.registry = options.registry ?? remoteProviderRegistry;
    this.cache = options.cache ?? remoteAudioCache;
    this.player = options.player ?? new RemoteAudioPlayer();
    this.diagnostics = options.diagnostics ?? remoteDiagnostics;
    this.customConsentCheck = options.checkConsent;

    const cfg = getRemoteTTSConfig();
    this.prefetchQueue = new RemotePrefetchQueue({
      maxPrefetchCount: options.prefetchCount ?? cfg.prefetchCount,
      maxConcurrent: 1,
    });
    this.cache.setLimits({ maxItems: cfg.cacheMaxItems, maxBytes: cfg.cacheMaxBytes });

    this.unsubRegistryStatus = this.registry.onStatus((message) => {
      if (this.statusSnapshot.stage === 'connecting' || this.statusSnapshot.stage === 'preparing') {
        this.emitStatus(this.statusSnapshot.stage, message);
      }
    });
  }

  public setContext(context: { userId?: string | null; documentId?: string | null }): void {
    const nextUser = context.userId ?? null;
    const nextDoc = context.documentId ?? null;
    if (this.activeUserId !== nextUser || this.activeDocumentId !== nextDoc) {
      this.prefetchQueue.setContext({ documentId: nextDoc, userId: nextUser });
      this.activeUserId = nextUser;
      this.activeDocumentId = nextDoc;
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
    this.statusSnapshot = {
      stage,
      message: customMessage ?? STAGE_MESSAGES[stage],
      providerId: active?.id ?? this.statusSnapshot.providerId,
      providerName: active?.name ?? this.statusSnapshot.providerName,
    };
    this.statusListeners.forEach((cb) => {
      try {
        cb({ ...this.statusSnapshot });
      } catch {
        // Ignore listener errors
      }
    });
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

  public setSpeed(speed: number): void {
    this.currentSpeed = Math.max(0.5, Math.min(2.0, speed || 1.0));
    this.player.setPlaybackRate(this.currentSpeed);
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

    // Stop previous audio playback cleanly (prevents double play on rapid click)
    this.player.stop();
    this.releaseSessionLock();

    this.isPausedState = false;
    this.hasStartedCurrentFragment = false;
    this.activeResult = null;
    this.currentParams = params;
    this.currentEvents = events;
    this.currentSpeed = Math.max(0.5, Math.min(2.0, params.speed || 1.0));
    this.currentVolume = Math.max(0, Math.min(1, params.volume ?? 0.9));

    const userId = params.userId ?? this.activeUserId;
    const documentId = params.documentId ?? this.activeDocumentId ?? 'session';
    this.setContext({ userId, documentId });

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

    const cached = this.cache.get(cacheKey);
    if (cached) {
      result = cached.result;
      cacheHit = true;
    } else {
      this.emitStatus('preparing', 'Préparation de la voix…');
      try {
        result = await this.prefetchQueue.enqueue({
          cacheKey,
          documentId,
          userId: userId || 'anon',
          providerId: provider.id,
          priority: 'current',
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
                interFragmentSilenceMs: silenceMs,
                plannedPauseMs,
                fragmentChars: result!.fragmentChars ?? chunkText.length,
                playbackSpeed: this.currentSpeed,
                connectionReused: cacheHit ? null : result!.connectionReused ?? null,
                schemaReused: cacheHit ? null : result!.schemaReused ?? null,
                reconnectCount: cacheHit ? 0 : result!.reconnectCount ?? 0,
                cacheHit,
                prefetched: false,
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

            // Trigger bounded lookahead prefetch for the next chunk or next paragraph excerpt
            this.schedulePrefetch(myGen, provider, params, userId, documentId, chunkIndex);
          },
          onEnd: () => {
            if (this.isDisposed || myGen !== this.playGeneration) return;
            this.diagnostics.recordPlaybackEnded();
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

  private schedulePrefetch(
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

    const nextText =
      currentIndex + 1 < this.currentChunks.length
        ? this.currentChunks[currentIndex + 1]
        : params.prefetchTexts?.[0]?.trim() || '';

    if (!nextText) return;

    const keyParts = this.makeCacheKeyParts({
      provider,
      userId,
      documentId,
      voiceId: params.voiceId,
      language: params.language || 'fr-FR',
      text: nextText,
      speed: this.currentSpeed,
    });
    const cacheKey = buildRemoteCacheKey(keyParts);

    if (this.cache.has(cacheKey)) return;

    this.emitStatus('prefetching', 'Préparation du prochain extrait…');

    void this.prefetchQueue
      .enqueue({
        cacheKey,
        documentId,
        userId: userId || 'anon',
        providerId: provider.id,
        priority: 'prefetch',
        run: async (signal) => {
          if (!this.isConsentValid(provider, userId, documentId, params.remoteConsentGranted)) {
            throw createRemoteError('consent-required', { providerId: provider.id });
          }
          return provider.synthesize(
            {
              text: nextText,
              voiceId: params.voiceId,
              language: params.language || 'fr-FR',
              speed: provider.getCapabilities().supportsSpeedControl ? this.currentSpeed : 1.0,
              requestId: `prefetch-${params.sessionId}-${currentIndex + 1}`,
            },
            signal
          );
        },
        onPrefetchSuccess: (res) => {
          if (this.isDisposed || myGen !== this.playGeneration) return;
          this.cache.set(keyParts, res);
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
            fragmentChars: res.fragmentChars ?? nextText.length,
            playbackSpeed: this.currentSpeed,
            connectionReused: res.connectionReused ?? null,
            schemaReused: res.schemaReused ?? null,
            reconnectCount: res.reconnectCount ?? 0,
            prefetched: true,
          });
          if (this.player.isPlaying()) {
            this.emitStatus('playing', 'Lecture en cours.');
          }
        },
      })
      .catch(() => {
        // Prefetch errors are silent and never interrupt active audio playback.
        // If needed when playback advances, the real synthesis error will surface cleanly.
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
    this.player.stop();
    this.prefetchQueue.cancelAll(reason);
    this.releaseSessionLock();
    this.diagnostics.resetTimeline();
    this.emitStatus('stopped', '');
  }

  public clearDocumentData(documentId: string): void {
    this.cache.clearForDocument(documentId);
    revokeRemoteTTSConsentForDocument({ userId: this.activeUserId, documentId });
  }

  public clearUserData(userId: string): void {
    this.stop('document-change');
    this.cache.clearForUser(userId);
    clearRemoteTTSConsentsForUser(userId);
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
