import { classifyRemoteError, createRemoteError, isBrowserOffline } from '../../RemoteErrorHandler';
import type { GradioApiSchema } from './GradioResponseParser';

export interface GradioClientLike {
  view_api(options?: { all_endpoints?: boolean }): Promise<GradioApiSchema>;
  predict(
    endpoint: string,
    data?: Record<string, unknown> | unknown[]
  ): Promise<{ data: unknown }>;
  close?: () => void | Promise<void>;
}

export type GradioClientFactory = (
  spaceId: string,
  options?: {
    events?: string[];
    status_callback?: (status: { stage?: string; message?: string }) => void;
  }
) => Promise<GradioClientLike>;

export interface GradioConnectionOptions {
  providerId: string;
  spaceId: string;
  timeoutMs: number;
  clientFactory?: GradioClientFactory;
  onStatus?: (message: string) => void;
}

async function defaultDynamicGradioConnect(
  spaceId: string,
  options?: {
    events?: string[];
    status_callback?: (status: { stage?: string; message?: string }) => void;
  }
): Promise<GradioClientLike> {
  // Dynamic import ensures @gradio/client is NEVER loaded at HolPdf initial startup.
  const gradioMod = await import('@gradio/client');
  const Client = gradioMod.Client;
  const connected = await Client.connect(spaceId, {
    status_callback: options?.status_callback as never,
  });
  return connected as unknown as GradioClientLike;
}

function createAbortError(): Error {
  const err = new Error('Opération annulée.');
  err.name = 'AbortError';
  return err;
}

export function withTimeoutAndAbort<T>(
  promise: Promise<T>,
  timeoutMs: number,
  providerId: string,
  signal?: AbortSignal
): Promise<T> {
  if (signal?.aborted) {
    return Promise.reject(createAbortError());
  }

  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(createRemoteError('provider-timeout', { providerId }));
    }, Math.max(1000, timeoutMs));

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(createAbortError());
    };

    const cleanup = () => {
      clearTimeout(timer);
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
    };

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      },
      (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      }
    );
  });
}

/**
 * Manages a single reusable Gradio connection with lazy import,
 * wake-up awareness, controlled reconnection, timeout, and abort handling.
 * Never performs keep-alive pings.
 */
export class GradioConnectionManager {
  private readonly providerId: string;
  private readonly spaceId: string;
  private readonly timeoutMs: number;
  private readonly clientFactory: GradioClientFactory;
  private readonly onStatus?: (message: string) => void;

  private client: GradioClientLike | null = null;
  private cachedSchema: GradioApiSchema | null = null;
  private connectPromise: Promise<GradioClientLike> | null = null;
  private disposed = false;
  private lastConnectionMs: number | null = null;
  private lastSchemaInspectionMs: number | null = null;
  private lastSchemaReused = false;
  private reconnectCount = 0;
  private connectionGeneration = 0;

  constructor(options: GradioConnectionOptions) {
    this.providerId = options.providerId;
    this.spaceId = options.spaceId;
    this.timeoutMs = options.timeoutMs;
    this.clientFactory = options.clientFactory || defaultDynamicGradioConnect;
    this.onStatus = options.onStatus;
  }

  public getSpaceId(): string {
    return this.spaceId;
  }

  public getLastConnectionMs(): number | null {
    return this.lastConnectionMs;
  }

  public getLastSchemaMetrics(): {
    schemaInspectionMs: number | null;
    schemaReused: boolean;
    reconnectCount: number;
  } {
    return {
      schemaInspectionMs: this.lastSchemaInspectionMs,
      schemaReused: this.lastSchemaReused,
      reconnectCount: this.reconnectCount,
    };
  }

  public isConnected(): boolean {
    return this.client !== null && !this.disposed;
  }

  public getCachedSchema(): GradioApiSchema | null {
    return this.cachedSchema;
  }

  public async connect(
    signal?: AbortSignal
  ): Promise<{ client: GradioClientLike; connectionMs: number; connectionReused: boolean }> {
    if (this.disposed) {
      throw createRemoteError('provider-unavailable', {
        providerId: this.providerId,
        message: 'Le fournisseur vocal a été fermé.',
      });
    }

    if (isBrowserOffline()) {
      throw createRemoteError('network-offline', { providerId: this.providerId });
    }

    if (this.client) {
      return { client: this.client, connectionMs: 0, connectionReused: true };
    }

    const startMs =
      typeof performance !== 'undefined' && typeof performance.now === 'function'
        ? performance.now()
        : Date.now();

    if (!this.connectPromise) {
      const gen = this.connectionGeneration;
      this.onStatus?.('Connexion au service vocal…');

      this.connectPromise = (async () => {
        try {
          const connected = await this.clientFactory(this.spaceId, {
            status_callback: (status) => {
              if (this.disposed || gen !== this.connectionGeneration) return;
              const stage = (status?.stage || '').toLowerCase();
              if (stage === 'sleeping' || stage === 'building' || stage === 'starting') {
                this.onStatus?.('Réveil du service vocal en cours…');
              } else if (stage === 'error') {
                this.onStatus?.('Service vocal temporairement indisponible.');
              }
            },
          });

          if (this.disposed || gen !== this.connectionGeneration) {
            try {
              await connected.close?.();
            } catch {
              // ignore close error on invalidated connection
            }
            throw createAbortError();
          }

          this.client = connected;
          return connected;
        } finally {
          if (gen === this.connectionGeneration) {
            this.connectPromise = null;
          }
        }
      })();
    }

    try {
      const client = await withTimeoutAndAbort(
        this.connectPromise,
        this.timeoutMs,
        this.providerId,
        signal
      );
      const endMs =
        typeof performance !== 'undefined' && typeof performance.now === 'function'
          ? performance.now()
          : Date.now();
      this.lastConnectionMs = Math.max(0, Math.round((endMs - startMs) * 100) / 100);
      return { client, connectionMs: this.lastConnectionMs, connectionReused: false };
    } catch (err) {
      if ((err as { name?: string })?.name === 'AbortError') {
        throw err;
      }
      throw classifyRemoteError(err, {
        providerId: this.providerId,
        fallbackCode: 'provider-unavailable',
      });
    }
  }

  public async getSchema(signal?: AbortSignal): Promise<GradioApiSchema> {
    if (this.cachedSchema) {
      this.lastSchemaInspectionMs = 0;
      this.lastSchemaReused = true;
      return this.cachedSchema;
    }
    const { client } = await this.connect(signal);
    const schemaStartMs =
      typeof performance !== 'undefined' && typeof performance.now === 'function'
        ? performance.now()
        : Date.now();
    try {
      const schema = await withTimeoutAndAbort(
        client.view_api({ all_endpoints: true }),
        this.timeoutMs,
        this.providerId,
        signal
      );
      const schemaEndMs =
        typeof performance !== 'undefined' && typeof performance.now === 'function'
          ? performance.now()
          : Date.now();
      this.lastSchemaInspectionMs = Math.max(
        0,
        Math.round((schemaEndMs - schemaStartMs) * 100) / 100
      );
      this.lastSchemaReused = false;
      this.cachedSchema = schema;
      return schema;
    } catch (err) {
      if ((err as { name?: string })?.name === 'AbortError') {
        throw err;
      }
      throw classifyRemoteError(err, {
        providerId: this.providerId,
        fallbackCode: 'provider-api-changed',
      });
    }
  }

  /**
   * Resets the current connection so a single controlled reconnect can be attempted.
   */
  public resetConnection(isReconnect: boolean = true): void {
    this.connectionGeneration += 1;
    if (isReconnect && !this.disposed) {
      this.reconnectCount += 1;
    }
    const prev = this.client;
    this.client = null;
    this.cachedSchema = null;
    this.connectPromise = null;
    if (prev?.close) {
      try {
        void Promise.resolve(prev.close()).catch(() => {});
      } catch {
        // Ignore close errors
      }
    }
  }

  public dispose(): void {
    this.disposed = true;
    this.resetConnection(false);
  }
}
