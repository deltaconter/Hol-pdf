import { get as idbGet, set as idbSet, del as idbDel } from 'idb-keyval';
import {
  isNeuralVoiceEnabled,
  NEURAL_ACTIVE_VOICE_ID,
  NEURAL_CACHE_NAME,
  NEURAL_METADATA_STORAGE_KEY,
} from './localConfig';
import { readStorageEstimate } from './deviceCapabilities';
import {
  getArtifactsForBackend,
  getManifestKnownTotalBytes,
  KOKORO_V1_MANIFEST,
} from './modelManifest';
import { neuralDiagnostics } from './localDiagnostics';
import type {
  DownloadProgressInfo,
  ModelArtifactDescriptor,
  ModelManifest,
  NeuralBackend,
  NeuralErrorInfo,
  NeuralModelStatus,
  NeuralOfflineStatus,
  StoredModelMetadata,
} from './localTypes';

export interface NeuralCacheLike {
  match(key: string): Promise<Response | undefined>;
  put(key: string, response: Response): Promise<void>;
  delete?(key: string): Promise<boolean>;
  keys?(): Promise<readonly Request[]>;
}

export interface NeuralStorageEnvironment {
  openCache?: (name: string) => Promise<NeuralCacheLike | null>;
  deleteCache?: (name: string) => Promise<boolean>;
  readMeta?: () => Promise<StoredModelMetadata | null>;
  writeMeta?: (meta: StoredModelMetadata) => Promise<void>;
  deleteMeta?: () => Promise<void>;
  fetchFn?: typeof fetch;
  estimateStorage?: typeof readStorageEstimate;
  isOnline?: () => boolean;
  computeSha256?: (data: ArrayBuffer) => Promise<string | null>;
}

const memoryMetaFallback = new Map<string, StoredModelMetadata>();

async function defaultOpenCache(name: string): Promise<NeuralCacheLike | null> {
  if (typeof caches === 'undefined') return null;
  try {
    return await caches.open(name);
  } catch {
    return null;
  }
}

async function defaultDeleteCache(name: string): Promise<boolean> {
  if (typeof caches === 'undefined') return false;
  try {
    return await caches.delete(name);
  } catch {
    return false;
  }
}

async function defaultReadMeta(): Promise<StoredModelMetadata | null> {
  if (typeof globalThis.indexedDB !== 'undefined') {
    try {
      const val = await idbGet<StoredModelMetadata>(NEURAL_METADATA_STORAGE_KEY);
      if (val && typeof val === 'object') return val;
    } catch {
      // Fallback below
    }
  }
  return memoryMetaFallback.get(NEURAL_METADATA_STORAGE_KEY) || null;
}

async function defaultWriteMeta(meta: StoredModelMetadata): Promise<void> {
  memoryMetaFallback.set(NEURAL_METADATA_STORAGE_KEY, meta);
  if (typeof globalThis.indexedDB !== 'undefined') {
    try {
      await idbSet(NEURAL_METADATA_STORAGE_KEY, meta);
    } catch {
      // Keep memory copy
    }
  }
}

async function defaultDeleteMeta(): Promise<void> {
  memoryMetaFallback.delete(NEURAL_METADATA_STORAGE_KEY);
  if (typeof globalThis.indexedDB !== 'undefined') {
    try {
      await idbDel(NEURAL_METADATA_STORAGE_KEY);
    } catch {
      // Ignore
    }
  }
}

async function defaultComputeSha256(data: ArrayBuffer): Promise<string | null> {
  if (
    typeof crypto === 'undefined' ||
    !crypto.subtle ||
    typeof crypto.subtle.digest !== 'function'
  ) {
    return null;
  }
  try {
    const hashBuffer = await crypto.subtle.digest('SHA-256', data);
    const bytes = new Uint8Array(hashBuffer);
    return Array.from(bytes)
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  } catch {
    return null;
  }
}

export function createNeuralError(
  code: NeuralErrorInfo['code'],
  message: string,
  options?: Partial<Omit<NeuralErrorInfo, 'code' | 'message'>>
): NeuralErrorInfo {
  return {
    code,
    message,
    recoverable: options?.recoverable ?? true,
    canRetry: options?.canRetry ?? true,
    canDeleteModel: options?.canDeleteModel ?? false,
    canFallbackToStandard: options?.canFallbackToStandard ?? true,
    cause: options?.cause,
  };
}

export interface ModelInspectionResult {
  status: NeuralModelStatus;
  offlineStatus: NeuralOfflineStatus;
  metadata: StoredModelMetadata | null;
  presentArtifactIds: string[];
  missingArtifactIds: string[];
  totalCachedBytes: number;
  revisionMismatch: boolean;
}

export class NeuralModelManager {
  private env: Required<NeuralStorageEnvironment>;
  private activeAbortController: AbortController | null = null;
  private isDownloadingFlag = false;

  constructor(
    env: NeuralStorageEnvironment = {},
    private manifest: ModelManifest = KOKORO_V1_MANIFEST
  ) {
    this.env = {
      openCache: env.openCache ?? defaultOpenCache,
      deleteCache: env.deleteCache ?? defaultDeleteCache,
      readMeta: env.readMeta ?? defaultReadMeta,
      writeMeta: env.writeMeta ?? defaultWriteMeta,
      deleteMeta: env.deleteMeta ?? defaultDeleteMeta,
      fetchFn: env.fetchFn ?? ((input, init) => fetch(input, init)),
      estimateStorage: env.estimateStorage ?? readStorageEstimate,
      isOnline:
        env.isOnline ??
        (() => (typeof navigator === 'undefined' ? true : navigator.onLine !== false)),
      computeSha256: env.computeSha256 ?? defaultComputeSha256,
    };
  }

  public getManifest(): ModelManifest {
    return this.manifest;
  }

  public isDownloading(): boolean {
    return this.isDownloadingFlag;
  }

  public cancelDownload(): boolean {
    if (!this.activeAbortController) return false;
    this.activeAbortController.abort();
    neuralDiagnostics.recordCancellation();
    return true;
  }

  public async inspectStoredModel(
    backend: NeuralBackend = 'wasm'
  ): Promise<ModelInspectionResult> {
    const targetBackend = backend === 'unavailable' ? 'wasm' : backend;
    const requiredArtifacts = getArtifactsForBackend(targetBackend, this.manifest);
    const meta = await this.env.readMeta();
    const cache = await this.env.openCache(NEURAL_CACHE_NAME);

    if (!cache) {
      return {
        status: 'not-downloaded',
        offlineStatus: 'online-only',
        metadata: null,
        presentArtifactIds: [],
        missingArtifactIds: requiredArtifacts.map((a) => a.id),
        totalCachedBytes: 0,
        revisionMismatch: false,
      };
    }

    const presentArtifactIds: string[] = [];
    const missingArtifactIds: string[] = [];
    let totalCachedBytes = 0;

    for (const artifact of requiredArtifacts) {
      const resp = await cache.match(artifact.cacheKey);
      if (!resp) {
        missingArtifactIds.push(artifact.id);
        continue;
      }
      let sizeOk = true;
      let actualSize = 0;
      try {
        const buf = await resp.clone().arrayBuffer();
        actualSize = buf.byteLength;
        if (actualSize === 0) {
          sizeOk = false;
        } else if (artifact.sizeBytes !== null && actualSize !== artifact.sizeBytes) {
          sizeOk = false;
        }
      } catch {
        sizeOk = false;
      }

      if (sizeOk) {
        presentArtifactIds.push(artifact.id);
        totalCachedBytes += actualSize;
      } else {
        missingArtifactIds.push(artifact.id);
      }
    }

    const revisionMismatch = Boolean(
      meta &&
        (meta.modelId !== this.manifest.id ||
          meta.revision !== this.manifest.revision ||
          meta.quantization !== this.manifest.quantization)
    );

    if (presentArtifactIds.length === 0) {
      neuralDiagnostics.setModelState({
        status: 'not-downloaded',
        offlineStatus: 'online-only',
        downloadedBytes: 0,
        integrityVerified: false,
        offlineVerifiedAtMs: null,
      });
      return {
        status: 'not-downloaded',
        offlineStatus: 'online-only',
        metadata: meta,
        presentArtifactIds,
        missingArtifactIds,
        totalCachedBytes: 0,
        revisionMismatch,
      };
    }

    if (missingArtifactIds.length > 0 || revisionMismatch || !meta?.integrityVerified) {
      neuralDiagnostics.setModelState({
        status: 'incomplete',
        offlineStatus: 'online-only',
        downloadedBytes: totalCachedBytes,
        integrityVerified: false,
        offlineVerifiedAtMs: null,
      });
      return {
        status: 'incomplete',
        offlineStatus: 'online-only',
        metadata: meta,
        presentArtifactIds,
        missingArtifactIds,
        totalCachedBytes,
        revisionMismatch,
      };
    }

    const offlineStatus: NeuralOfflineStatus = meta.offlineVerifiedAtMs
      ? 'offline-verified'
      : 'downloaded-unverified';

    neuralDiagnostics.setModelState({
      status: 'downloaded',
      offlineStatus,
      downloadedBytes: totalCachedBytes,
      integrityVerified: true,
      offlineVerifiedAtMs: meta.offlineVerifiedAtMs,
    });

    return {
      status: 'downloaded',
      offlineStatus,
      metadata: meta,
      presentArtifactIds,
      missingArtifactIds: [],
      totalCachedBytes,
      revisionMismatch: false,
    };
  }

  public async downloadModel(options: {
    consentGranted: boolean;
    backend?: NeuralBackend;
    onProgress?: (progress: DownloadProgressInfo) => void;
  }): Promise<
    | { ok: true; metadata: StoredModelMetadata }
    | { ok: false; error: NeuralErrorInfo }
  > {
    if (!isNeuralVoiceEnabled()) {
      return {
        ok: false,
        error: createNeuralError(
          'disabled',
          'Holpdf Neural Voice est actuellement désactivé dans la configuration.'
        ),
      };
    }

    if (!options.consentGranted) {
      return {
        ok: false,
        error: createNeuralError(
          'init-failed',
          'Consentement utilisateur requis avant le téléchargement du modèle neuronal.',
          { canRetry: true }
        ),
      };
    }

    if (this.isDownloadingFlag) {
      return {
        ok: false,
        error: createNeuralError(
          'download-interrupted',
          'Un téléchargement du modèle est déjà en cours.'
        ),
      };
    }

    const targetBackend: NeuralBackend =
      options.backend === 'webgpu' ? 'webgpu' : 'wasm';
    const artifacts = getArtifactsForBackend(targetBackend, this.manifest);
    const totalKnownBytes = getManifestKnownTotalBytes(targetBackend, this.manifest);

    if (!this.env.isOnline()) {
      const err = createNeuralError(
        'download-interrupted',
        'Aucune connexion Internet détectée. Connectez-vous pour télécharger le modèle vocal local.'
      );
      neuralDiagnostics.recordError(err, 'init');
      return { ok: false, error: err };
    }

    const estimate = await this.env.estimateStorage();
    if (
      estimate.availableBytes !== null &&
      totalKnownBytes !== null &&
      estimate.availableBytes < Math.ceil(totalKnownBytes * 1.05)
    ) {
      const err = createNeuralError(
        'insufficient-storage',
        "Espace de stockage local insuffisant pour enregistrer le modèle vocal.",
        { canDeleteModel: true }
      );
      neuralDiagnostics.recordError(err, 'init');
      return { ok: false, error: err };
    }

    const cache = await this.env.openCache(NEURAL_CACHE_NAME);
    if (!cache) {
      const err = createNeuralError(
        'incompatible-device',
        'Le stockage Cache Storage est indisponible dans ce navigateur.'
      );
      neuralDiagnostics.recordError(err, 'init');
      return { ok: false, error: err };
    }

    this.isDownloadingFlag = true;
    const controller = new AbortController();
    this.activeAbortController = controller;
    const downloadStartMs = Date.now();
    let loadedBytes = 0;

    neuralDiagnostics.setModelState({
      status: 'downloading',
      offlineStatus: 'online-only',
      backend: targetBackend,
      integrityVerified: false,
    });

    try {
      for (let idx = 0; idx < artifacts.length; idx += 1) {
        const artifact = artifacts[idx];
        if (controller.signal.aborted) {
          throw new DOMException('Aborted', 'AbortError');
        }

        // Reuse already verified artifact in cache if version matches cleanly
        const existingResp = await cache.match(artifact.cacheKey);
        if (existingResp) {
          const existingBuf = await existingResp.clone().arrayBuffer();
          const validExisting = await this.verifyArtifactBytes(artifact, existingBuf);
          if (validExisting) {
            loadedBytes += existingBuf.byteLength;
            options.onProgress?.({
              phase: 'downloading',
              loadedBytes,
              totalBytes: totalKnownBytes,
              percent:
                totalKnownBytes && totalKnownBytes > 0
                  ? Math.min(99, Math.round((loadedBytes / totalKnownBytes) * 100))
                  : null,
              currentArtifactId: artifact.id,
              currentArtifactLabel: artifact.label,
              completedArtifacts: idx + 1,
              totalArtifacts: artifacts.length,
            });
            continue;
          }
        }

        const response = await this.env.fetchFn(artifact.url, {
          signal: controller.signal,
          mode: 'cors',
          credentials: 'omit',
        });

        if (!response.ok) {
          throw new Error(`HTTP_${response.status}:${artifact.id}`);
        }

        const buffer = await this.readResponseWithProgress(
          response,
          controller.signal,
          (chunkBytes) => {
            loadedBytes += chunkBytes;
            options.onProgress?.({
              phase: 'downloading',
              loadedBytes,
              totalBytes: totalKnownBytes,
              percent:
                totalKnownBytes && totalKnownBytes > 0
                  ? Math.min(99, Math.round((loadedBytes / totalKnownBytes) * 100))
                  : null,
              currentArtifactId: artifact.id,
              currentArtifactLabel: artifact.label,
              completedArtifacts: idx,
              totalArtifacts: artifacts.length,
            });
          }
        );

        options.onProgress?.({
          phase: 'verifying',
          loadedBytes,
          totalBytes: totalKnownBytes,
          percent:
            totalKnownBytes && totalKnownBytes > 0
              ? Math.min(99, Math.round((loadedBytes / totalKnownBytes) * 100))
              : null,
          currentArtifactId: artifact.id,
          currentArtifactLabel: artifact.label,
          completedArtifacts: idx,
          totalArtifacts: artifacts.length,
        });

        const valid = await this.verifyArtifactBytes(artifact, buffer);
        if (!valid) {
          throw new Error(`INTEGRITY_FAILED:${artifact.id}`);
        }

        const headers = new Headers();
        headers.set(
          'Content-Type',
          response.headers.get('Content-Type') || 'application/octet-stream'
        );
        headers.set('X-Holpdf-Artifact-Id', artifact.id);
        headers.set('X-Holpdf-Model-Revision', this.manifest.revision);

        await cache.put(
          artifact.cacheKey,
          new Response(buffer, { status: 200, headers })
        );
      }

      const durationMs = Date.now() - downloadStartMs;
      const meta: StoredModelMetadata = {
        modelId: this.manifest.id,
        revision: this.manifest.revision,
        quantization: this.manifest.quantization,
        voiceId: NEURAL_ACTIVE_VOICE_ID,
        backend: targetBackend,
        downloadedAtMs: Date.now(),
        downloadDurationMs: durationMs,
        totalDownloadedBytes: loadedBytes,
        artifactIds: artifacts.map((a) => a.id),
        integrityVerified: true,
        offlineVerifiedAtMs: null,
        supportsOfflineAfterReload: false,
      };

      await this.env.writeMeta(meta);
      neuralDiagnostics.recordDownloadCompleted(durationMs, loadedBytes);

      options.onProgress?.({
        phase: 'completed',
        loadedBytes,
        totalBytes: totalKnownBytes ?? loadedBytes,
        percent: 100,
        currentArtifactId: null,
        currentArtifactLabel: null,
        completedArtifacts: artifacts.length,
        totalArtifacts: artifacts.length,
      });

      return { ok: true, metadata: meta };
    } catch (err: unknown) {
      const errName = (err as { name?: string })?.name || '';
      const errMsg = (err as { message?: string })?.message || String(err);

      if (errName === 'AbortError' || controller.signal.aborted) {
        neuralDiagnostics.setModelState({ status: 'incomplete', offlineStatus: 'online-only' });
        const cancelErr = createNeuralError(
          'download-cancelled',
          'Téléchargement annulé. Vous pouvez relancer le téléchargement ou supprimer les fichiers partiels.',
          { canDeleteModel: true }
        );
        options.onProgress?.({
          phase: 'cancelled',
          loadedBytes,
          totalBytes: totalKnownBytes,
          percent: null,
          currentArtifactId: null,
          currentArtifactLabel: null,
          completedArtifacts: 0,
          totalArtifacts: artifacts.length,
        });
        return { ok: false, error: cancelErr };
      }

      if (errName === 'QuotaExceededError') {
        neuralDiagnostics.setModelState({ status: 'incomplete', offlineStatus: 'online-only' });
        const quotaErr = createNeuralError(
          'insufficient-storage',
          'Espace de stockage saturé pendant le téléchargement.',
          { canDeleteModel: true, cause: errMsg }
        );
        neuralDiagnostics.recordError(quotaErr, 'init');
        return { ok: false, error: quotaErr };
      }

      if (errMsg.startsWith('INTEGRITY_FAILED:')) {
        neuralDiagnostics.setModelState({ status: 'incomplete', offlineStatus: 'online-only' });
        const badErr = createNeuralError(
          'invalid-model',
          'Les fichiers téléchargés sont incomplets ou corrompus. Supprimez le modèle puis réessayez.',
          { canDeleteModel: true, cause: errMsg }
        );
        neuralDiagnostics.recordError(badErr, 'init');
        return { ok: false, error: badErr };
      }

      if (errMsg.startsWith('HTTP_404:') || errMsg.startsWith('HTTP_410:')) {
        neuralDiagnostics.setModelState({ status: 'incomplete', offlineStatus: 'online-only' });
        const missingErr = createNeuralError(
          'missing-resource',
          'Une ressource distante du modèle est introuvable.',
          { canDeleteModel: true, cause: errMsg }
        );
        neuralDiagnostics.recordError(missingErr, 'init');
        return { ok: false, error: missingErr };
      }

      neuralDiagnostics.setModelState({ status: 'incomplete', offlineStatus: 'online-only' });
      const netErr = createNeuralError(
        'download-interrupted',
        'Le téléchargement a été interrompu. Vérifiez votre connexion et réessayez.',
        { canDeleteModel: true, cause: errMsg }
      );
      neuralDiagnostics.recordError(netErr, 'init');
      options.onProgress?.({
        phase: 'error',
        loadedBytes,
        totalBytes: totalKnownBytes,
        percent: null,
        currentArtifactId: null,
        currentArtifactLabel: null,
        completedArtifacts: 0,
        totalArtifacts: artifacts.length,
      });
      return { ok: false, error: netErr };
    } finally {
      this.isDownloadingFlag = false;
      this.activeAbortController = null;
    }
  }

  private async readResponseWithProgress(
    response: Response,
    signal: AbortSignal,
    onBytes: (bytes: number) => void
  ): Promise<ArrayBuffer> {
    if (!response.body || typeof response.body.getReader !== 'function') {
      const buf = await response.arrayBuffer();
      onBytes(buf.byteLength);
      return buf;
    }

    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;

    while (true) {
      if (signal.aborted) {
        try {
          await reader.cancel();
        } catch {
          // ignore
        }
        throw new DOMException('Aborted', 'AbortError');
      }
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        chunks.push(value);
        total += value.byteLength;
        onBytes(value.byteLength);
      }
    }

    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return merged.buffer;
  }

  private async verifyArtifactBytes(
    artifact: ModelArtifactDescriptor,
    buffer: ArrayBuffer
  ): Promise<boolean> {
    if (buffer.byteLength <= 0) return false;
    if (artifact.sizeBytes !== null && buffer.byteLength !== artifact.sizeBytes) {
      return false;
    }
    if (artifact.sha256) {
      const digest = await this.env.computeSha256(buffer);
      if (digest && digest.toLowerCase() !== artifact.sha256.toLowerCase()) {
        return false;
      }
    }
    return true;
  }

  public async readCachedArtifacts(
    backend: NeuralBackend = 'wasm'
  ): Promise<
    | { ok: true; buffers: Record<string, ArrayBuffer>; metadata: StoredModelMetadata }
    | { ok: false; error: NeuralErrorInfo }
  > {
    const inspection = await this.inspectStoredModel(backend);
    if (inspection.status === 'not-downloaded') {
      return {
        ok: false,
        error: createNeuralError(
          'missing-resource',
          "Le modèle neuronal n'est pas encore téléchargé sur cet appareil."
        ),
      };
    }

    if (inspection.status === 'incomplete' || !inspection.metadata) {
      return {
        ok: false,
        error: createNeuralError(
          'invalid-model',
          'Les ressources locales du modèle sont incomplètes ou obsolètes. Supprimez puis téléchargez à nouveau le modèle.',
          { canDeleteModel: true }
        ),
      };
    }

    const cache = await this.env.openCache(NEURAL_CACHE_NAME);
    if (!cache) {
      return {
        ok: false,
        error: createNeuralError('incompatible-device', 'Cache Storage indisponible.'),
      };
    }

    const artifacts = getArtifactsForBackend(backend, this.manifest);
    const buffers: Record<string, ArrayBuffer> = {};

    for (const artifact of artifacts) {
      const resp = await cache.match(artifact.cacheKey);
      if (!resp) {
        return {
          ok: false,
          error: createNeuralError(
            'missing-resource',
            `Ressource manquante hors connexion : ${artifact.label}`,
            { canDeleteModel: true }
          ),
        };
      }
      buffers[artifact.id] = await resp.arrayBuffer();
    }

    return {
      ok: true,
      buffers,
      metadata: inspection.metadata,
    };
  }

  public async verifyOfflineReadiness(
    backend: NeuralBackend = 'wasm'
  ): Promise<{ verified: boolean; status: NeuralOfflineStatus; missingIds: string[] }> {
    const inspection = await this.inspectStoredModel(backend);
    if (inspection.status !== 'downloaded' || !inspection.metadata) {
      return {
        verified: false,
        status: 'online-only',
        missingIds: inspection.missingArtifactIds,
      };
    }

    const verifiedAt = Date.now();
    const updatedMeta: StoredModelMetadata = {
      ...inspection.metadata,
      offlineVerifiedAtMs: verifiedAt,
      supportsOfflineAfterReload: true,
    };
    await this.env.writeMeta(updatedMeta);
    neuralDiagnostics.setModelState({
      offlineStatus: 'offline-verified',
      offlineVerifiedAtMs: verifiedAt,
    });
    return {
      verified: true,
      status: 'offline-verified',
      missingIds: [],
    };
  }

  public async deleteModel(): Promise<void> {
    this.cancelDownload();
    await this.env.deleteCache(NEURAL_CACHE_NAME);
    await this.env.deleteCache('holpdf-neural-runtime-v1');
    await this.env.deleteMeta();
    neuralDiagnostics.setModelState({
      status: 'not-downloaded',
      offlineStatus: 'online-only',
      activeBackend: null,
      downloadedBytes: 0,
      integrityVerified: false,
      offlineVerifiedAtMs: null,
    } as Parameters<typeof neuralDiagnostics.setModelState>[0]);
  }
}

export const neuralModelManager = new NeuralModelManager();
