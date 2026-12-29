import type { RemoteSynthesisResult } from './RemoteTypes';

export interface PrefetchTaskDescriptor {
  cacheKey: string;
  documentId: string;
  userId: string;
  providerId: string;
  priority: 'current' | 'prefetch';
  run: (signal: AbortSignal) => Promise<RemoteSynthesisResult>;
  onPrefetchSuccess?: (result: RemoteSynthesisResult) => void;
}

interface QueuedTask {
  descriptor: PrefetchTaskDescriptor;
  controller: AbortController;
  promise: Promise<RemoteSynthesisResult>;
  resolve: (result: RemoteSynthesisResult) => void;
  reject: (err: unknown) => void;
}

/**
 * Concurrency-1 synthesis queue with bounded lookahead prefetching.
 *
 * Guarantees:
 * - Strictly 1 remote synthesis request in flight per player.
 * - Deduplicates identical cacheKey requests automatically.
 * - Suspends starting new prefetch jobs when paused.
 * - Cancels obsolete prefetches on navigation, stop, or document change.
 * - Never sends massive book-wide batches to public Spaces.
 */
export class RemotePrefetchQueue {
  private maxPrefetchCount: number;
  private maxConcurrent: number;
  private paused = false;
  private activeDocumentId: string | null = null;
  private activeUserId: string | null = null;

  private activeTask: QueuedTask | null = null;
  private activeCount = 0;
  private pendingQueue: QueuedTask[] = [];
  private inFlightByKey = new Map<string, Promise<RemoteSynthesisResult>>();

  constructor(options?: { maxPrefetchCount?: number; maxConcurrent?: number }) {
    this.maxPrefetchCount = Math.max(0, options?.maxPrefetchCount ?? 1);
    this.maxConcurrent = Math.max(1, options?.maxConcurrent ?? 1);
  }

  public setMaxPrefetchCount(count: number): void {
    this.maxPrefetchCount = Math.max(0, Math.trunc(count));
  }

  public getMaxPrefetchCount(): number {
    return this.maxPrefetchCount;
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
  } {
    return {
      activeCount: this.activeCount,
      pendingPrefetchCount: this.pendingQueue.filter((t) => t.descriptor.priority === 'prefetch').length,
      pendingCurrentCount: this.pendingQueue.filter((t) => t.descriptor.priority === 'current').length,
    };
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
        // Keep only the latest prefetch request without flooding the remote provider.
        const existingInFlight = this.inFlightByKey.get(descriptor.cacheKey);
        if (existingInFlight) return existingInFlight;
        const dropped = this.pendingQueue.find((t) => t.descriptor.priority === 'prefetch');
        if (dropped) {
          this.pendingQueue = this.pendingQueue.filter((t) => t !== dropped);
          this.inFlightByKey.delete(dropped.descriptor.cacheKey);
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
      // Promote queued prefetch to current priority if needed
      if (descriptor.priority === 'current') {
        const queued = this.pendingQueue.find((t) => t.descriptor.cacheKey === descriptor.cacheKey);
        if (queued) {
          queued.descriptor.priority = 'current';
          this.pendingQueue = [queued, ...this.pendingQueue.filter((t) => t !== queued)];
        }
      }
      return existing;
    }

    let resolveFn!: (result: RemoteSynthesisResult) => void;
    let rejectFn!: (err: unknown) => void;
    const promise = new Promise<RemoteSynthesisResult>((resolve, reject) => {
      resolveFn = resolve;
      rejectFn = reject;
    });

    const task: QueuedTask = {
      descriptor,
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

    task.descriptor
      .run(task.controller.signal)
      .then((result) => {
        if (!task.controller.signal.aborted) {
          if (task.descriptor.priority === 'prefetch') {
            task.descriptor.onPrefetchSuccess?.(result);
          }
          task.resolve(result);
        } else {
          const abortErr = new Error('Synthèse annulée.');
          abortErr.name = 'AbortError';
          task.reject(abortErr);
        }
      })
      .catch((err) => {
        task.reject(err);
      })
      .finally(() => {
        this.inFlightByKey.delete(task.descriptor.cacheKey);
        if (this.activeTask === task) {
          this.activeTask = null;
        }
        this.activeCount = Math.max(0, this.activeCount - 1);
        this.pump();
      });
  }

  public invalidatePrefetches(_reason: string): void {
    const keep: QueuedTask[] = [];
    for (const task of this.pendingQueue) {
      if (task.descriptor.priority === 'prefetch') {
        this.inFlightByKey.delete(task.descriptor.cacheKey);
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
      target.controller.abort();
    }
  }

  /**
   * Cancels all queued and in-flight requests EXCEPT the one matching `keepCacheKey`,
   * allowing a paragraph transition to adopt an already-running prefetch without wasting a request.
   */
  public cancelExcept(keepCacheKey: string | null, _reason: string = 'cancel'): void {
    const keep: QueuedTask[] = [];
    for (const task of this.pendingQueue) {
      if (keepCacheKey && task.descriptor.cacheKey === keepCacheKey) {
        task.descriptor.priority = 'current';
        keep.push(task);
      } else {
        this.inFlightByKey.delete(task.descriptor.cacheKey);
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
      this.activeTask.controller.abort();
    } else if (this.activeTask && keepCacheKey && this.activeTask.descriptor.cacheKey === keepCacheKey) {
      this.activeTask.descriptor.priority = 'current';
    }
  }

  public cancelAll(_reason: string = 'cancel'): void {
    for (const task of this.pendingQueue) {
      this.inFlightByKey.delete(task.descriptor.cacheKey);
      task.controller.abort();
      const err = new Error('Synthèse annulée.');
      err.name = 'AbortError';
      task.reject(err);
    }
    this.pendingQueue = [];

    if (this.activeTask) {
      this.inFlightByKey.delete(this.activeTask.descriptor.cacheKey);
      this.activeTask.controller.abort();
    }
  }
}
