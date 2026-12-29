import { DEFAULT_REMOTE_TTS_CONFIG } from './RemoteProviderConfig';
import type {
  RemoteAudioCacheBackend,
  RemoteAudioCacheEntry,
  RemoteAudioCacheKeyParts,
  RemoteSynthesisResult,
} from './RemoteTypes';

/**
 * Normalizes text consistently for cache key hashing without storing full text in keys.
 */
export function normalizeTextForCacheKey(text: string): string {
  return (text || '').trim().replace(/\s+/g, ' ');
}

/**
 * Deterministic 64-bit-style hex digest (two independent FNV-1a lanes).
 * Safe in both browser and Node without async WebCrypto overhead.
 */
export function hashTextForCacheKey(text: string): string {
  const normalized = normalizeTextForCacheKey(text);
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < normalized.length; i += 1) {
    const c = normalized.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= c + ((i << 5) & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  const hex1 = (h1 >>> 0).toString(16).padStart(8, '0');
  const hex2 = (h2 >>> 0).toString(16).padStart(8, '0');
  return `${hex1}${hex2}-${normalized.length}`;
}

export function buildRemoteCacheKey(parts: RemoteAudioCacheKeyParts): string {
  return [
    `u:${parts.userId || 'anon'}`,
    `d:${parts.documentId || 'none'}`,
    `p:${parts.providerId}`,
    `pv:${parts.providerVersion}`,
    `m:${parts.modelId}`,
    `v:${parts.voiceId}`,
    `l:${parts.language}`,
    `t:${parts.normalizedTextHash}`,
    `s:${parts.paramsSignature}`,
  ].join('|');
}

function revokeEntryResources(entry: RemoteAudioCacheEntry): void {
  if (entry.objectUrl && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
    try {
      URL.revokeObjectURL(entry.objectUrl);
    } catch {
      // Ignore revoke errors
    }
  }
  entry.objectUrl = null;
  entry.audioBuffer = null;
}

/**
 * Bounded LRU in-memory cache for synthesized remote audio segments.
 *
 * - Default limit: 8 excerpts / 24 MB.
 * - Strict user & document isolation.
 * - Releases ObjectURLs and AudioBuffers upon eviction or invalidation.
 * - Exposes a storage backend hook prepared for a future IndexedDB adapter
 *   (inactive by default in Phase 4.3.1).
 */
export class RemoteAudioCache {
  private entries = new Map<string, RemoteAudioCacheEntry>();
  private maxItems: number;
  private maxBytes: number;
  private currentBytes = 0;
  private hits = 0;
  private misses = 0;
  private evictions = 0;
  private externalBackend: RemoteAudioCacheBackend | null = null;

  constructor(options?: { maxItems?: number; maxBytes?: number }) {
    this.maxItems = Math.max(1, options?.maxItems ?? DEFAULT_REMOTE_TTS_CONFIG.cacheMaxItems);
    this.maxBytes = Math.max(
      1024,
      options?.maxBytes ?? DEFAULT_REMOTE_TTS_CONFIG.cacheMaxBytes
    );
  }

  /**
   * Registers an optional storage backend (e.g., future IndexedDB backend).
   * Not activated automatically in Phase 4.3.1.
   */
  public setStorageBackend(backend: RemoteAudioCacheBackend | null): void {
    this.externalBackend = backend;
  }

  public getLimits(): { maxItems: number; maxBytes: number } {
    return { maxItems: this.maxItems, maxBytes: this.maxBytes };
  }

  public setLimits(limits: { maxItems?: number; maxBytes?: number }): void {
    if (typeof limits.maxItems === 'number' && Number.isFinite(limits.maxItems)) {
      this.maxItems = Math.max(1, Math.trunc(limits.maxItems));
    }
    if (typeof limits.maxBytes === 'number' && Number.isFinite(limits.maxBytes)) {
      this.maxBytes = Math.max(1024, Math.trunc(limits.maxBytes));
    }
    this.enforceLimits();
  }

  public getStats(): {
    hits: number;
    misses: number;
    evictions: number;
    currentItems: number;
    currentBytes: number;
    maxItems: number;
    maxBytes: number;
  } {
    return {
      hits: this.hits,
      misses: this.misses,
      evictions: this.evictions,
      currentItems: this.entries.size,
      currentBytes: this.currentBytes,
      maxItems: this.maxItems,
      maxBytes: this.maxBytes,
    };
  }

  public resetStats(): void {
    this.hits = 0;
    this.misses = 0;
    this.evictions = 0;
  }

  public get(key: string): RemoteAudioCacheEntry | null {
    const entry = this.entries.get(key);
    if (!entry) {
      this.misses += 1;
      return null;
    }
    // Refresh LRU order
    entry.lastAccessedAtMs = Date.now();
    this.entries.delete(key);
    this.entries.set(key, entry);
    this.hits += 1;
    return entry;
  }

  /**
   * Non-mutating lookup for buffer reserve calculations (does not alter hit/miss counters or LRU order).
   */
  public peek(key: string): RemoteAudioCacheEntry | null {
    return this.entries.get(key) ?? null;
  }

  public has(key: string): boolean {
    return this.entries.has(key);
  }

  public set(
    parts: RemoteAudioCacheKeyParts,
    result: RemoteSynthesisResult,
    extras?: { objectUrl?: string | null; audioBuffer?: AudioBuffer | null }
  ): RemoteAudioCacheEntry {
    const key = buildRemoteCacheKey(parts);
    const existing = this.entries.get(key);
    if (existing) {
      this.currentBytes = Math.max(0, this.currentBytes - existing.byteLength);
      revokeEntryResources(existing);
      this.entries.delete(key);
    }

    const byteLength = result.audioData.byteLength;
    const now = Date.now();
    const entry: RemoteAudioCacheEntry = {
      key,
      userId: parts.userId || 'anon',
      documentId: parts.documentId || 'none',
      providerId: parts.providerId,
      providerVersion: parts.providerVersion,
      modelId: parts.modelId,
      voiceId: parts.voiceId,
      language: parts.language,
      normalizedTextHash: parts.normalizedTextHash,
      paramsSignature: parts.paramsSignature,
      result,
      objectUrl: extras?.objectUrl ?? null,
      audioBuffer: extras?.audioBuffer ?? null,
      byteLength,
      createdAtMs: now,
      lastAccessedAtMs: now,
    };

    this.entries.set(key, entry);
    this.currentBytes += byteLength;
    this.enforceLimits();

    if (this.externalBackend) {
      try {
        void Promise.resolve(this.externalBackend.set(entry)).catch(() => {});
      } catch {
        // Ignore optional backend errors
      }
    }

    return entry;
  }

  private enforceLimits(): void {
    while (
      this.entries.size > this.maxItems ||
      (this.entries.size > 1 && this.currentBytes > this.maxBytes)
    ) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.entries.get(oldestKey);
      if (oldest) {
        this.currentBytes = Math.max(0, this.currentBytes - oldest.byteLength);
        revokeEntryResources(oldest);
      }
      this.entries.delete(oldestKey);
      this.evictions += 1;
    }
  }

  public delete(key: string): boolean {
    const entry = this.entries.get(key);
    if (!entry) return false;
    this.currentBytes = Math.max(0, this.currentBytes - entry.byteLength);
    revokeEntryResources(entry);
    this.entries.delete(key);
    if (this.externalBackend) {
      try {
        void Promise.resolve(this.externalBackend.delete(key)).catch(() => {});
      } catch {
        // Ignore optional backend errors
      }
    }
    return true;
  }

  public clearForDocument(documentId: string): number {
    let removed = 0;
    for (const [key, entry] of Array.from(this.entries.entries())) {
      if (entry.documentId === documentId) {
        this.currentBytes = Math.max(0, this.currentBytes - entry.byteLength);
        revokeEntryResources(entry);
        this.entries.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  public clearForUser(userId: string): number {
    const target = userId || 'anon';
    let removed = 0;
    for (const [key, entry] of Array.from(this.entries.entries())) {
      if (entry.userId === target) {
        this.currentBytes = Math.max(0, this.currentBytes - entry.byteLength);
        revokeEntryResources(entry);
        this.entries.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  public clearForProvider(providerId: string): number {
    let removed = 0;
    for (const [key, entry] of Array.from(this.entries.entries())) {
      if (entry.providerId === providerId) {
        this.currentBytes = Math.max(0, this.currentBytes - entry.byteLength);
        revokeEntryResources(entry);
        this.entries.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  public clearAll(): void {
    for (const entry of this.entries.values()) {
      revokeEntryResources(entry);
    }
    this.entries.clear();
    this.currentBytes = 0;
    if (this.externalBackend) {
      try {
        void Promise.resolve(this.externalBackend.clear()).catch(() => {});
      } catch {
        // Ignore optional backend errors
      }
    }
  }
}

export const remoteAudioCache = new RemoteAudioCache();
