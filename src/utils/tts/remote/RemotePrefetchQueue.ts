import { normalizeBufferConfig } from './RemoteAdaptiveBuffer';
import type { RemoteBufferConfig, RemoteSynthesisResult } from './RemoteTypes';

export interface PrefetchTaskDescriptor {
  cacheKey: string;
  documentId: string;
  userId: string;
  providerId: string;
  priority: 'current' | 'prefetch';
  /** Optional unique ID for this physical request (auto-generated if omitted) */
  physicalRequestId?: string;
  /** Optional estimated duration in seconds (observability ONLY — never counted as available audio) */
  estimatedDurationSec?: number | null;
  run: (signal: AbortSignal, physicalRequestId: string) => Promise<RemoteSynthesisResult>;
  onPrefetchSuccess?: (result: RemoteSynthesisResult, physicalRequestId: string) => void;
  onPrefetchAbandoned?: (cacheKey: string, reason: string) => void;
  onPromoted?: (cacheKey: string, physicalRequestId: string) => void;
}

interface QueuedTask {
  descriptor: PrefetchTaskDescriptor;
  physicalRequestId: string;
  wasPromoted: boolean;
  controller: AbortController;
  promise: Promise<RemoteSynthesisResult>;
  resolve: (result: RemoteSynthesisResult) => void;
  reject: (err: unknown) => void;
}

/**
 * Concurrency-1 synthesis queue with bounded adaptive lookahead prefetching.
 *
 * Guarantees:
 * - Strictly 1 remote synthesis request in flight per player.
 * - Releases activeTask, activeCount, and inFlightByKey BEFORE firing onPrefetchSuccess
 *   and BEFORE resolving/notifying idle listeners so refill chains never stall prematurely.
 * - Deduplicates identical cacheKey requests automatically.
 * - Tracks unique physicalRequestId per actual synthesis call and detects task promotion.
 * - Suspends starting new prefetch jobs when paused.
 * - Tracks abandoned prefetches cleanly for diagnostics.
 * - Never counts estimated in-flight durations as ready audio.
 * - Cancels obsolete prefetches on navigation, stop, or document change.
 * - Never sends massive book-wide batches to public Spaces.
 */
export class RemotePrefetchQueue {
  private bufferConfig: RemoteBufferConfig;
  private maxPrefetchCount: number;
  private maxConcurrent: number;
  private paused = false;
  private activeDocumentId: string | null = null;
  private activeUserId: string | null = null;

  private activeTask: QueuedTask | null = null;
  private activeCount = 0;
  private pendingQueue: QueuedTask[] = [];
  private inFlightByKey = new Map<string, Promise<RemoteSynthesisResult>>();
  private abandonedCount = 0;
  private reqSeq = 0;
  private idleListeners = new Set<() => void>();

  constructor(options?: {
    maxPrefetchCount?: number;
    maxConcurrent?: number;
    bufferConfig?: Partial<RemoteBufferConfig>;
  }) {
    this.bufferConfig = normalizeBufferConfig({
      ...options?.bufferConfig,
      maxPrefetchFragments:
        options?.maxPrefetchCount ?? options?.bufferConfig?.maxPrefetchFragments ?? 1,
    });
    // Preserve explicit 0..4 cap from options; default remains safe and bounded.
    this.maxPrefetchCount = Math.max(
      0,
      Math.min(4, Math.trunc(options?.maxPrefetchCount ?? this.bufferConfig.maxPrefetchFragments))
    );
    // Strict rule: strictly 1 simultaneous remote synthesis per player.
    this.maxConcurrent = Math.max(1, Math.min(1, options?.maxConcurrent ?? 1));
  }

  public onAvailable(listener: () => void): () => void {
    this.idleListeners.add(listener);
    return () => {
      this.idleListeners.delete(listener);
    };
  }

  private notifyAvailable(): void {
    if (this.activeCount !== 0 || this.pendingQueue.length > 0) return;
    this.idleListeners.forEach((cb) => {
      try {
        cb();
      } catch {
        // Ignore listener errors
      }
    });
  }

  public setBufferConfig(overrides?: Partial<RemoteBufferConfig>): void {
    this.bufferConfig = normalizeBufferConfig({ ...this.bufferConfig, ...overrides });
    this.maxPrefetchCount = Math.max(0, Math.min(4, this.bufferConfig.maxPrefetchFragments));
  }

  public getBufferConfig(): RemoteBufferConfig {
    return { ...this.bufferConfig };
  }

  public setMaxPrefetchCount(count: number): void {
    const bounded = Math.max(0, Math.min(4, Math.trunc(count)));
    this.maxPrefetchCount = bounded;
    this.bufferConfig = normalizeBufferConfig({
      ...this.bufferConfig,
      maxPrefetchFragments: bounded,
    });
  }

  public getMaxPrefetchCount(): number {
    return this.maxPrefetchCount;
  }

  public getAbandonedCount(): number {
    return this.abandonedCount;
  }

  public resetAbandonedCount(): void {
    this.abandonedCount = 0;
  }

  public hasActivePrefetch(): boolean {
    return this.activeTask?.descriptor.priority === 'prefetch';
  }

  public hasAnyActiveTask(): boolean {
    return this.activeTask !== null || this.activeCount > 0;
  }

  public getInFlightCacheKey(): string | null {
    return this.activeTask?.descriptor.cacheKey ?? null;
  }

  public getInFlightPhysicalRequestId(cacheKey: string): string | null {
    if (this.activeTask?.descriptor.cacheKey === cacheKey) {
      return this.activeTask.physicalRequestId;
    }
    const queued = this.pendingQueue.find((t) => t.descriptor.cacheKey === cacheKey);
    return queued?.physicalRequestId ?? null;
  }

  public hasInFlightOrQueued(cacheKey: string): boolean {
    return this.inFlightByKey.has(cacheKey);
  }

  /**
   * Estimated duration of the currently executing prefetch task, if any.
   * STRICTLY for observability — MUST NEVER be added to real availableBufferSec.
   */
  public getInFlightEstimatedSec(): number | null {
    if (!this.activeTask || this.activeTask.descriptor.priority !== 'prefetch') {
      return null;
    }
    const est = this.activeTask.descriptor.estimatedDurationSec;
    return typeof est === 'number' && Number.isFinite(est) && est > 0 ? est : null;
  }

  public setContext(context: { documentId: string | null; userId: string | null }): void {
    if (
      this.activeDocumentId !== context.documentId ||
      this.activeUserId !== context.userId
    ) {
      this.invalidatePrefetches('context-change');
      this.activeDocumentId = context.documentId;
      this.activeUserId = context.userId;
    }
  }

  public setPaused(paused: boolean): void {
    this.paused = paused;
    if (paused) {
      // Cancel pending prefetches while paused so no unnecessary remote requests fire.
      this.invalidatePrefetches('paused');
    } else {
      this.pump();
    }
  }

  public isPaused(): boolean {
    return this.paused;
  }

  public getStatus(): {
    activeCount: number;
    pendingPrefetchCount: number;
    pendingCurrentCount: number;
    inFlightEstimatedSec: number | null;
    abandonedCount: number;
  } {
    return {
      activeCount: this.activeCount,
      pendingPrefetchCount: this.pendingQueue.filter((t) => t.descriptor.priority === 'prefetch').length,
      pendingCurrentCount: this.pendingQueue.filter((t) => t.descriptor.priority === 'current').length,
      inFlightEstimatedSec: this.getInFlightEstimatedSec(),
      abandonedCount: this.abandonedCount,
    };
  }

  private markAbandoned(task: QueuedTask, reason: string): void {
    if (task.descriptor.priority === 'prefetch') {
      this.abandonedCount += 1;
      try {
        task.descriptor.onPrefetchAbandoned?.(task.descriptor.cacheKey, reason);
      } catch {
        // Ignore callback errors
      }
    }
  }

  public enqueue(descriptor: PrefetchTaskDescriptor): Promise<RemoteSynthesisResult> {
    if (descriptor.priority === 'prefetch') {
      if (this.paused || this.maxPrefetchCount <= 0) {
        const err = new Error('Anticipation suspendue.');
        err.name = 'AbortError';
        return Promise.reject(err);
      }
      const existingPrefetches = this.pendingQueue.filter(
        (t) => t.descriptor.priority === 'prefetch'
      ).length;
      const activeIsPrefetch = this.activeTask?.descriptor.priority === 'prefetch' ? 1 : 0;
      if (existingPrefetches + activeIsPrefetch >= this.maxPrefetchCount) {
        const existingInFlight = this.inFlightByKey.get(descriptor.cacheKey);
        if (existingInFlight) return existingInFlight;
        const dropped = this.pendingQueue.find((t) => t.descriptor.priority === 'prefetch');
        if (dropped) {
          this.pendingQueue = this.pendingQueue.filter((t) => t !== dropped);
          this.inFlightByKey.delete(dropped.descriptor.cacheKey);
          this.markAbandoned(dropped, 'replaced');
          dropped.controller.abort();
          const abortErr = new Error('Anticipation remplacée.');
          abortErr.name = 'AbortError';
          dropped.reject(abortErr);
        } else {
          const skipErr = new Error('Limite d’anticipation atteinte.');
          skipErr.name = 'AbortError';
          return Promise.reject(skipErr);
        }
      }
    }

    const existing = this.inFlightByKey.get(descriptor.cacheKey);
    if (existing) {
      // Promote queued or active prefetch to current priority if requested by player
      if (descriptor.priority === 'current') {
        const queued = this.pendingQueue.find((t) => t.descriptor.cacheKey === descriptor.cacheKey);
        if (queued) {
          if (queued.descriptor.priority === 'prefetch') {
            queued.descriptor.priority = 'current';
            queued.wasPromoted = true;
            try {
              queued.descriptor.onPromoted?.(queued.descriptor.cacheKey, queued.physicalRequestId);
            } catch {
              // ignore
            }
          }
          this.pendingQueue = [queued, ...this.pendingQueue.filter((t) => t !== queued)];
        } else if (
          this.activeTask &&
          this.activeTask.descriptor.cacheKey === descriptor.cacheKey &&
          this.activeTask.descriptor.priority === 'prefetch'
        ) {
          this.activeTask.descriptor.priority = 'current';
          this.activeTask.wasPromoted = true;
          try {
            this.activeTask.descriptor.onPromoted?.(
              this.activeTask.descriptor.cacheKey,
              this.activeTask.physicalRequestId
            );
          } catch {
            // ignore
          }
        }
      }
      return existing;
    }

    this.reqSeq += 1;
    const physicalRequestId =
      descriptor.physicalRequestId || `phys-${this.reqSeq}-${Date.now()}`;

    let resolveFn!: (result: RemoteSynthesisResult) => void;
    let rejectFn!: (err: unknown) => void;
    const promise = new Promise<RemoteSynthesisResult>((resolve, reject) => {
      resolveFn = resolve;
      rejectFn = reject;
    });

    const task: QueuedTask = {
      descriptor,
      physicalRequestId,
      wasPromoted: false,
      controller: new AbortController(),
      promise,
      resolve: resolveFn,
      reject: rejectFn,
    };

    this.inFlightByKey.set(descriptor.cacheKey, promise);

    if (descriptor.priority === 'current') {
      this.pendingQueue.unshift(task);
    } else {
      this.pendingQueue.push(task);
    }

    this.pump();
    return promise;
  }

  private pump(): void {
    if (this.activeCount >= this.maxConcurrent) return;
    if (this.pendingQueue.length === 0) return;

    // When paused, never start new prefetch jobs
    const nextIndex = this.pendingQueue.findIndex(
      (t) => !(this.paused && t.descriptor.priority === 'prefetch')
    );
    if (nextIndex < 0) return;

    const [task] = this.pendingQueue.splice(nextIndex, 1);
    this.activeTask = task;
    this.activeCount += 1;

    const releaseSlot = () => {
      this.inFlightByKey.delete(task.descriptor.cacheKey);
      if (this.activeTask === task) {
        this.activeTask = null;
      }
      this.activeCount = Math.max(0, this.activeCount - 1);
    };

    task.descriptor
      .run(task.controller.signal, task.physicalRequestId)
      .then((result) => {
        // CRITICAL FIX (Phase 4.4.3): Release slot state BEFORE firing onPrefetchSuccess
        // so that refill chains triggered inside onPrefetchSuccess see the queue as FREE.
        releaseSlot();

        if (!task.controller.signal.aborted) {
          const taggedResult: RemoteSynthesisResult = {
            ...result,
            physicalRequestId: result.physicalRequestId ?? task.physicalRequestId,
          };
          if (task.descriptor.priority === 'prefetch' && !task.wasPromoted) {
            try {
              task.descriptor.onPrefetchSuccess?.(taggedResult, task.physicalRequestId);
            } catch {
              // Ignore callback errors
            }
          }
          task.resolve(taggedResult);
        } else {
          const abortErr = new Error('Synthèse annulée.');
          abortErr.name = 'AbortError';
          task.reject(abortErr);
        }
      })
      .catch((err) => {
        releaseSlot();
        task.reject(err);
      })
      .finally(() => {
        // Guarantee slot is released even on unexpected synchronous throws
        if (this.activeTask === task) {
          releaseSlot();
        }
        if (this.pendingQueue.length > 0) {
          this.pump();
        } else if (this.activeCount === 0) {
          this.notifyAvailable();
        }
      });
  }

  public invalidatePrefetches(reason: string): void {
    const keep: QueuedTask[] = [];
    for (const task of this.pendingQueue) {
      if (task.descriptor.priority === 'prefetch') {
        this.inFlightByKey.delete(task.descriptor.cacheKey);
        this.markAbandoned(task, reason);
        task.controller.abort();
        const err = new Error('Anticipation annulée.');
        err.name = 'AbortError';
        task.reject(err);
      } else {
        keep.push(task);
      }
    }
    this.pendingQueue = keep;

    if (this.activeTask?.descriptor.priority === 'prefetch') {
      const target = this.activeTask;
      this.inFlightByKey.delete(target.descriptor.cacheKey);
      this.markAbandoned(target, reason);
      target.controller.abort();
    }
  }

  /**
   * Cancels all queued and in-flight requests EXCEPT the one matching `keepCacheKey`,
   * allowing a paragraph transition to adopt an already-running prefetch without wasting a request.
   */
  public cancelExcept(keepCacheKey: string | null, reason: string = 'cancel'): boolean {
    let adopted = false;
    const keep: QueuedTask[] = [];
    for (const task of this.pendingQueue) {
      if (keepCacheKey && task.descriptor.cacheKey === keepCacheKey) {
        if (task.descriptor.priority === 'prefetch') {
          task.descriptor.priority = 'current';
          task.wasPromoted = true;
          try {
            task.descriptor.onPromoted?.(task.descriptor.cacheKey, task.physicalRequestId);
          } catch {
            // ignore
          }
        }
        adopted = true;
        keep.push(task);
      } else {
        this.inFlightByKey.delete(task.descriptor.cacheKey);
        this.markAbandoned(task, reason);
        task.controller.abort();
        const err = new Error('Synthèse annulée.');
        err.name = 'AbortError';
        task.reject(err);
      }
    }
    this.pendingQueue = keep;

    if (
      this.activeTask &&
      (!keepCacheKey || this.activeTask.descriptor.cacheKey !== keepCacheKey)
    ) {
      this.inFlightByKey.delete(this.activeTask.descriptor.cacheKey);
      this.markAbandoned(this.activeTask, reason);
      this.activeTask.controller.abort();
    } else if (
      this.activeTask &&
      keepCacheKey &&
      this.activeTask.descriptor.cacheKey === keepCacheKey
    ) {
      if (this.activeTask.descriptor.priority === 'prefetch') {
        this.activeTask.descriptor.priority = 'current';
        this.activeTask.wasPromoted = true;
        try {
          this.activeTask.descriptor.onPromoted?.(
            this.activeTask.descriptor.cacheKey,
            this.activeTask.physicalRequestId
          );
        } catch {
          // ignore
        }
      }
      adopted = true;
    }

    return adopted;
  }

  public cancelAll(reason: string = 'cancel'): void {
    for (const task of this.pendingQueue) {
      this.inFlightByKey.delete(task.descriptor.cacheKey);
      this.markAbandoned(task, reason);
      task.controller.abort();
      const err = new Error('Synthèse annulée.');
      err.name = 'AbortError';
      task.reject(err);
    }
    this.pendingQueue = [];

    if (this.activeTask) {
      this.inFlightByKey.delete(this.activeTask.descriptor.cacheKey);
      this.markAbandoned(this.activeTask, reason);
      this.activeTask.controller.abort();
    }
  }
}
