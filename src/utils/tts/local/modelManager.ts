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
  getCommonArtifacts,
  getManifestKnownTotalBytes,
  KOKORO_V1_MANIFEST,
  NEURAL_ENGINE_VERSION_LABEL,
} from './modelManifest';
import { neuralDiagnostics } from './localDiagnostics';
import type {
  ArtifactAnomalyKind,
  ArtifactInspectionEntry,
  DownloadProgressInfo,
  DownloadStage,
  ModelArtifactDescriptor,
  ModelManifest,
  NeuralBackend,
  NeuralErrorInfo,
  NeuralInstallationDiagnosticReport,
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
const MAX_PROGRESSIVE_CHUNK_BYTES = 200 * 1024 * 1024;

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

export function sanitizeDiagnosticUrl(rawUrl: string | null | undefined): string | null {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('/')) {
    const qIdx = trimmed.indexOf('?');
    return qIdx >= 0 ? trimmed.slice(0, qIdx) : trimmed;
  }
  try {
    const parsed = new URL(trimmed);
    // Strip query parameters and hash to never expose signed URLs or tokens
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    const qIdx = trimmed.indexOf('?');
    return qIdx >= 0 ? trimmed.slice(0, qIdx) : trimmed;
  }
}

function isArtifactLocal(artifact: ModelArtifactDescriptor): boolean {
  return artifact.url.startsWith('/');
}

function getStageForArtifact(artifact: ModelArtifactDescriptor): {
  stage: DownloadStage;
  stageLabel: string;
} {
  if (artifact.kind === 'model') {
    return { stage: 'download-model', stageLabel: 'Téléchargement du modèle' };
  }
  if (artifact.kind === 'voice') {
    return { stage: 'download-voice', stageLabel: 'Téléchargement de la voix française' };
  }
  return { stage: 'download-runtime', stageLabel: 'Téléchargement du moteur' };
}

function detectHtmlResponse(buffer: ArrayBuffer, mimeType: string | null): boolean {
  const mimeLower = (mimeType || '').toLowerCase();
  if (mimeLower.includes('text/html') || mimeLower.includes('application/xhtml+xml')) {
    return true;
  }
  const probeLen = Math.min(256, buffer.byteLength);
  if (probeLen === 0) return false;
  let head = '';
  try {
    head = new TextDecoder('utf-8', { fatal: false }).decode(
      new Uint8Array(buffer, 0, probeLen)
    );
  } catch {
    return false;
  }
  const normalized = head.replace(/^\uFEFF/, '').trimStart().toLowerCase();
  return (
    normalized.startsWith('<!doctype') ||
    normalized.startsWith('<html') ||
    normalized.startsWith('<head') ||
    normalized.startsWith('<meta') ||
    normalized.startsWith('<title')
  );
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
    canRepair: options?.canRepair,
    canFallbackToWasm: options?.canFallbackToWasm,
    canTryLowMemory: options?.canTryLowMemory,
    allocationRequestedBytes: options?.allocationRequestedBytes,
    failureStage: options?.failureStage,
    failedArtifactId: options?.failedArtifactId,
    anomaly: options?.anomaly,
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
  totalRequiredBytes: number | null;
  remainingBytes: number | null;
  commonArtifactsAllValid: boolean;
  revisionMismatch: boolean;
  entries: ArtifactInspectionEntry[];
}

interface ArtifactVerifyOutcome {
  valid: boolean;
  anomaly: ArtifactAnomalyKind;
  receivedBytes: number;
  receivedSha256: string | null;
  reason?: string;
}

class ArtifactFetchFailure extends Error {
  constructor(
    public readonly artifact: ModelArtifactDescriptor,
    public readonly stage: DownloadStage,
    public readonly anomaly: ArtifactAnomalyKind,
    public readonly code: NeuralErrorInfo['code'],
    message: string,
    public readonly details: {
      requestedUrl: string;
      finalUrl: string | null;
      httpStatus: number | null;
      mimeType: string | null;
      receivedBytes: number | null;
      receivedSha256: string | null;
      cacheStatus?: NeuralInstallationDiagnosticReport['cacheStatus'];
    }
  ) {
    super(message);
    this.name = 'ArtifactFetchFailure';
  }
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

  private async measureCachedResponseBytes(resp: Response): Promise<number | null> {
    const taggedSize = resp.headers.get('X-Holpdf-Artifact-Size');
    if (taggedSize) {
      const parsed = Number(taggedSize);
      if (Number.isFinite(parsed) && parsed >= 0) {
        return parsed;
      }
    }
    if (typeof resp.blob === 'function') {
      try {
        const blob = await resp.clone().blob();
        if (blob && typeof blob.size === 'number') {
          return blob.size;
        }
      } catch {
        // Fallback below
      }
    }
    try {
      const buf = await resp.clone().arrayBuffer();
      return buf.byteLength;
    } catch {
      return null;
    }
  }

  public async inspectStoredModel(
    backend: NeuralBackend = 'wasm',
    options?: { deepVerify?: boolean; silent?: boolean }
  ): Promise<ModelInspectionResult> {
    const targetBackend = backend === 'unavailable' ? 'wasm' : backend;
    const requiredArtifacts = getArtifactsForBackend(targetBackend, this.manifest);
    const totalRequiredBytes = getManifestKnownTotalBytes(targetBackend, this.manifest);
    const meta = await this.env.readMeta();
    const cache = await this.env.openCache(NEURAL_CACHE_NAME);

    if (!cache) {
      const missingIds = requiredArtifacts.map((a) => a.id);
      const entries: ArtifactInspectionEntry[] = requiredArtifacts.map((a) => ({
        id: a.id,
        label: a.label,
        kind: a.kind,
        source: isArtifactLocal(a) ? 'local' : 'remote',
        requestedUrl: a.url,
        finalUrl: null,
        httpStatus: null,
        mimeType: null,
        expectedBytes: a.sizeBytes,
        receivedBytes: null,
        expectedSha256: a.sha256,
        receivedSha256: null,
        cached: false,
        expectedRevision: this.manifest.revision,
        runtimeVersion: NEURAL_ENGINE_VERSION_LABEL,
        status: 'missing',
        anomaly: 'missing-resource',
      }));
      return {
        status: 'not-downloaded',
        offlineStatus: 'online-only',
        metadata: null,
        presentArtifactIds: [],
        missingArtifactIds: missingIds,
        totalCachedBytes: 0,
        totalRequiredBytes,
        remainingBytes: totalRequiredBytes,
        commonArtifactsAllValid: false,
        revisionMismatch: false,
        entries,
      };
    }

    const presentArtifactIds: string[] = [];
    const missingArtifactIds: string[] = [];
    const entries: ArtifactInspectionEntry[] = [];
    let totalCachedBytes = 0;

    for (const artifact of requiredArtifacts) {
      const resp = await cache.match(artifact.cacheKey);
      if (!resp) {
        missingArtifactIds.push(artifact.id);
        entries.push({
          id: artifact.id,
          label: artifact.label,
          kind: artifact.kind,
          source: isArtifactLocal(artifact) ? 'local' : 'remote',
          requestedUrl: artifact.url,
          finalUrl: null,
          httpStatus: null,
          mimeType: null,
          expectedBytes: artifact.sizeBytes,
          receivedBytes: null,
          expectedSha256: artifact.sha256,
          receivedSha256: null,
          cached: false,
          expectedRevision: this.manifest.revision,
          runtimeVersion: NEURAL_ENGINE_VERSION_LABEL,
          status: 'missing',
          anomaly: 'missing-resource',
        });
        continue;
      }

      const mimeType = resp.headers.get('Content-Type') || null;
      const taggedSha = resp.headers.get('X-Holpdf-Artifact-Sha256') || null;
      let actualSize = 0;
      let actualSha: string | null = taggedSha;
      let anomaly: ArtifactAnomalyKind = 'none';
      let isOk = true;

      if (options?.deepVerify) {
        try {
          const buf = await resp.clone().arrayBuffer();
          const verified = await this.verifyArtifactBytes(artifact, buf, mimeType);
          actualSize = verified.receivedBytes;
          actualSha = verified.receivedSha256;
          anomaly = verified.anomaly;
          isOk = verified.valid;
        } catch {
          isOk = false;
          anomaly = 'cache-write-error';
        }
      } else {
        const measured = await this.measureCachedResponseBytes(resp);
        if (measured === null || measured === 0) {
          isOk = false;
          anomaly = 'size-mismatch';
        } else {
          actualSize = measured;
          if (artifact.sizeBytes !== null && actualSize !== artifact.sizeBytes) {
            isOk = false;
            anomaly = 'size-mismatch';
          } else if (
            artifact.sha256 &&
            taggedSha &&
            taggedSha.toLowerCase() !== artifact.sha256.toLowerCase()
          ) {
            isOk = false;
            anomaly = 'sha256-mismatch';
          } else if (mimeType && mimeType.toLowerCase().includes('text/html')) {
            isOk = false;
            anomaly = 'html-instead-of-binary';
          }
        }
      }

      if (isOk) {
        presentArtifactIds.push(artifact.id);
        totalCachedBytes += actualSize;
        entries.push({
          id: artifact.id,
          label: artifact.label,
          kind: artifact.kind,
          source: isArtifactLocal(artifact) ? 'local' : 'remote',
          requestedUrl: artifact.url,
          finalUrl: sanitizeDiagnosticUrl(resp.url || artifact.url),
          httpStatus: resp.status || 200,
          mimeType,
          expectedBytes: artifact.sizeBytes,
          receivedBytes: actualSize,
          expectedSha256: artifact.sha256,
          receivedSha256: actualSha,
          cached: true,
          expectedRevision: this.manifest.revision,
          runtimeVersion: NEURAL_ENGINE_VERSION_LABEL,
          status: 'valid',
          anomaly: 'none',
        });
      } else {
        missingArtifactIds.push(artifact.id);
        entries.push({
          id: artifact.id,
          label: artifact.label,
          kind: artifact.kind,
          source: isArtifactLocal(artifact) ? 'local' : 'remote',
          requestedUrl: artifact.url,
          finalUrl: sanitizeDiagnosticUrl(resp.url || artifact.url),
          httpStatus: resp.status || 200,
          mimeType,
          expectedBytes: artifact.sizeBytes,
          receivedBytes: actualSize,
          expectedSha256: artifact.sha256,
          receivedSha256: actualSha,
          cached: true,
          expectedRevision: this.manifest.revision,
          runtimeVersion: NEURAL_ENGINE_VERSION_LABEL,
          status: 'corrupt',
          anomaly,
        });
      }
    }

    const commonIds = new Set(getCommonArtifacts(this.manifest).map((a) => a.id));
    const commonArtifactsAllValid = Array.from(commonIds).every((id) =>
      presentArtifactIds.includes(id)
    );

    const remainingBytes =
      totalRequiredBytes !== null
        ? Math.max(0, totalRequiredBytes - totalCachedBytes)
        : null;

    const revisionMismatch = Boolean(
      meta &&
        (meta.modelId !== this.manifest.id ||
          meta.revision !== this.manifest.revision ||
          meta.quantization !== this.manifest.quantization)
    );

    if (presentArtifactIds.length === 0) {
      if (!options?.silent) {
        neuralDiagnostics.setModelState({
          status: 'not-downloaded',
          offlineStatus: 'online-only',
          downloadedBytes: 0,
          integrityVerified: false,
          offlineVerifiedAtMs: null,
        });
      }
      return {
        status: 'not-downloaded',
        offlineStatus: 'online-only',
        metadata: meta,
        presentArtifactIds,
        missingArtifactIds,
        totalCachedBytes: 0,
        totalRequiredBytes,
        remainingBytes: totalRequiredBytes,
        commonArtifactsAllValid: false,
        revisionMismatch,
        entries,
      };
    }

    if (missingArtifactIds.length > 0 || revisionMismatch || !meta?.integrityVerified) {
      if (!options?.silent) {
        neuralDiagnostics.setModelState({
          status: 'incomplete',
          offlineStatus: 'online-only',
          downloadedBytes: totalCachedBytes,
          integrityVerified: false,
          offlineVerifiedAtMs: null,
        });
      }
      return {
        status: 'incomplete',
        offlineStatus: 'online-only',
        metadata: meta,
        presentArtifactIds,
        missingArtifactIds,
        totalCachedBytes,
        totalRequiredBytes,
        remainingBytes,
        commonArtifactsAllValid,
        revisionMismatch,
        entries,
      };
    }

    const offlineStatus: NeuralOfflineStatus = meta.offlineVerifiedAtMs
      ? 'offline-verified'
      : 'downloaded-unverified';

    if (!options?.silent) {
      neuralDiagnostics.setModelState({
        status: 'downloaded',
        offlineStatus,
        downloadedBytes: totalCachedBytes,
        integrityVerified: true,
        offlineVerifiedAtMs: meta.offlineVerifiedAtMs,
      });
    }

    return {
      status: 'downloaded',
      offlineStatus,
      metadata: meta,
      presentArtifactIds,
      missingArtifactIds: [],
      totalCachedBytes,
      totalRequiredBytes,
      remainingBytes: 0,
      commonArtifactsAllValid,
      revisionMismatch: false,
      entries,
    };
  }

  public async downloadModel(options: {
    consentGranted: boolean;
    backend?: NeuralBackend;
    repairMode?: boolean;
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
    const estimate = await this.env.estimateStorage();

    if (!this.env.isOnline()) {
      const err = createNeuralError(
        'download-interrupted',
        'Aucune connexion Internet détectée. Connectez-vous pour télécharger le modèle vocal local.'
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
      neuralDiagnostics.setInstallDiagnostic(
        neuralDiagnostics.buildInstallationDiagnosticReport({
          backend: targetBackend,
          failedStage: 'prepare',
          cacheStatus: 'unavailable',
          technicalErrorCode: err.code,
          technicalCause: err.message,
          storageEstimate: estimate,
        })
      );
      return { ok: false, error: err };
    }

    this.isDownloadingFlag = true;
    const controller = new AbortController();
    this.activeAbortController = controller;
    const downloadStartMs = Date.now();
    let loadedBytes = 0;
    let verifiedBytes = 0;
    const diagnosticEntries: ArtifactInspectionEntry[] = [];
    const validArtifactIds: string[] = [];

    neuralDiagnostics.setModelState({
      status: 'downloading',
      offlineStatus: 'online-only',
      backend: targetBackend,
      integrityVerified: false,
    });

    options.onProgress?.({
      phase: 'downloading',
      stage: 'prepare',
      stageLabel: 'Préparation…',
      loadedBytes: 0,
      totalBytes: totalKnownBytes,
      percent: 0,
      currentArtifactId: null,
      currentArtifactLabel: 'Préparation…',
      completedArtifacts: 0,
      totalArtifacts: artifacts.length,
      verifiedBytes: 0,
      remainingBytes: totalKnownBytes,
    });

    try {
      // First pass: check cache sequentially (one buffer at a time for low RAM peaks)
      const reusableArtifactIds = new Set<string>();
      for (const artifact of artifacts) {
        if (controller.signal.aborted) {
          throw new DOMException('Aborted', 'AbortError');
        }
        const existingResp = await cache.match(artifact.cacheKey);
        if (!existingResp) continue;
        try {
          const existingBuf = await existingResp.clone().arrayBuffer();
          const check = await this.verifyArtifactBytes(
            artifact,
            existingBuf,
            existingResp.headers.get('Content-Type')
          );
          if (check.valid) {
            reusableArtifactIds.add(artifact.id);
            verifiedBytes += check.receivedBytes;
            validArtifactIds.push(artifact.id);
            diagnosticEntries.push({
              id: artifact.id,
              label: artifact.label,
              kind: artifact.kind,
              source: isArtifactLocal(artifact) ? 'local' : 'remote',
              requestedUrl: artifact.url,
              finalUrl: sanitizeDiagnosticUrl(existingResp.url || artifact.url),
              httpStatus: existingResp.status || 200,
              mimeType: existingResp.headers.get('Content-Type') || null,
              expectedBytes: artifact.sizeBytes,
              receivedBytes: check.receivedBytes,
              expectedSha256: artifact.sha256,
              receivedSha256: check.receivedSha256,
              cached: true,
              expectedRevision: this.manifest.revision,
              runtimeVersion: NEURAL_ENGINE_VERSION_LABEL,
              status: 'valid',
              anomaly: 'none',
            });
          } else if (typeof cache.delete === 'function') {
            await cache.delete(artifact.cacheKey);
          }
        } catch {
          if (typeof cache.delete === 'function') {
            await cache.delete(artifact.cacheKey);
          }
        }
      }

      const bytesRemainingToDownload =
        totalKnownBytes !== null ? Math.max(0, totalKnownBytes - verifiedBytes) : null;
      const missingArtifactsCount = artifacts.length - reusableArtifactIds.size;

      // Only require free storage for the bytes still remaining to download!
      if (
        estimate.availableBytes !== null &&
        bytesRemainingToDownload !== null &&
        bytesRemainingToDownload > 0 &&
        estimate.availableBytes < Math.ceil(bytesRemainingToDownload * 1.05)
      ) {
        const storageErr = createNeuralError(
          'insufficient-storage',
          'Espace de stockage local insuffisant pour enregistrer les fichiers restants.',
          { canDeleteModel: true, anomaly: 'storage-error' }
        );
        neuralDiagnostics.recordError(storageErr, 'init');
        neuralDiagnostics.setInstallDiagnostic(
          neuralDiagnostics.buildInstallationDiagnosticReport({
            backend: targetBackend,
            failedStage: 'prepare',
            anomaly: 'storage-error',
            validArtifactIds,
            missingOrInvalidArtifactIds: artifacts
              .filter((a) => !reusableArtifactIds.has(a.id))
              .map((a) => a.id),
            totalRequiredBytes: totalKnownBytes,
            verifiedBytes,
            remainingBytes: bytesRemainingToDownload,
            storageEstimate: estimate,
            cacheStatus: 'quota-exceeded',
            technicalErrorCode: storageErr.code,
            technicalCause: storageErr.message,
            artifacts: diagnosticEntries,
          })
        );
        return { ok: false, error: storageErr };
      }

      loadedBytes = verifiedBytes;
      let swRuntimeCache: NeuralCacheLike | null = null;

      for (let idx = 0; idx < artifacts.length; idx += 1) {
        const artifact = artifacts[idx];
        if (controller.signal.aborted) {
          throw new DOMException('Aborted', 'AbortError');
        }

        const stageInfo = getStageForArtifact(artifact);

        if (reusableArtifactIds.has(artifact.id)) {
          options.onProgress?.({
            phase: 'downloading',
            stage: stageInfo.stage,
            stageLabel: `${stageInfo.stageLabel} (conservé)`,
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
            validArtifactsCount: reusableArtifactIds.size,
            repairArtifactsCount: missingArtifactsCount,
            verifiedBytes,
            remainingBytes:
              totalKnownBytes !== null ? Math.max(0, totalKnownBytes - loadedBytes) : null,
          });
          continue;
        }

        // Fetch with progressive retry (max 2 attempts for failed resource only, bypassing stale caches)
        const maxAttempts = 2;
        let downloadedBuffer: ArrayBuffer | null = null;
        let finalMimeType: string | null = null;
        let finalStatus = 200;
        let finalUrlSanitized: string | null = sanitizeDiagnosticUrl(artifact.url);
        let verifiedSha: string | null = null;
        let lastFailure: ArtifactFetchFailure | null = null;

        for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
          if (controller.signal.aborted) {
            throw new DOMException('Aborted', 'AbortError');
          }

          const attemptStartLoaded = loadedBytes;
          const isRetry = attempt > 1 || Boolean(options.repairMode);
          if (isRetry && isArtifactLocal(artifact)) {
            if (!swRuntimeCache) {
              swRuntimeCache = await this.env.openCache('holpdf-neural-runtime-v1');
            }
            if (swRuntimeCache && typeof swRuntimeCache.delete === 'function') {
              await swRuntimeCache.delete(artifact.cacheKey);
              if (artifact.url !== artifact.cacheKey) {
                await swRuntimeCache.delete(artifact.url);
              }
            }
          }

          let response: Response;
          try {
            const fetchInit: RequestInit = {
              signal: controller.signal,
              mode: 'cors',
              credentials: 'omit',
            };
            if (isRetry) {
              fetchInit.cache = 'no-store';
            }
            response = await this.env.fetchFn(artifact.url, fetchInit);
          } catch (netErr: unknown) {
            if ((netErr as { name?: string })?.name === 'AbortError' || controller.signal.aborted) {
              throw new DOMException('Aborted', 'AbortError');
            }
            lastFailure = new ArtifactFetchFailure(
              artifact,
              stageInfo.stage,
              'download-error',
              'download-interrupted',
              `Échec du téléchargement de ${artifact.label}.`,
              {
                requestedUrl: artifact.url,
                finalUrl: finalUrlSanitized,
                httpStatus: null,
                mimeType: null,
                receivedBytes: null,
                receivedSha256: null,
              }
            );
            loadedBytes = attemptStartLoaded;
            continue;
          }

          finalStatus = response.status;
          finalMimeType = response.headers.get('Content-Type') || null;
          finalUrlSanitized = sanitizeDiagnosticUrl(response.url || artifact.url);

          if (!response.ok) {
            const anomaly: ArtifactAnomalyKind =
              response.status === 404 || response.status === 410
                ? 'missing-resource'
                : 'download-error';
            lastFailure = new ArtifactFetchFailure(
              artifact,
              stageInfo.stage,
              anomaly,
              anomaly === 'missing-resource' ? 'missing-resource' : 'download-interrupted',
              `Ressource indisponible (HTTP ${response.status}) : ${artifact.label}`,
              {
                requestedUrl: artifact.url,
                finalUrl: finalUrlSanitized,
                httpStatus: response.status,
                mimeType: finalMimeType,
                receivedBytes: null,
                receivedSha256: null,
              }
            );
            loadedBytes = attemptStartLoaded;
            if (response.status === 404 || response.status === 410) {
              break;
            }
            continue;
          }

          const contentLenHeader = response.headers.get('Content-Length');
          const contentLenHint =
            contentLenHeader && /^\d+$/.test(contentLenHeader.trim())
              ? Number(contentLenHeader.trim())
              : null;

          let buffer: ArrayBuffer;
          try {
            buffer = await this.readResponseWithProgress(
              response,
              controller.signal,
              (chunkBytes) => {
                loadedBytes += chunkBytes;
                options.onProgress?.({
                  phase: 'downloading',
                  stage: stageInfo.stage,
                  stageLabel: stageInfo.stageLabel,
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
                  validArtifactsCount: validArtifactIds.length,
                  repairArtifactsCount: missingArtifactsCount,
                  verifiedBytes,
                  remainingBytes:
                    totalKnownBytes !== null ? Math.max(0, totalKnownBytes - loadedBytes) : null,
                });
              },
              contentLenHint
            );
          } catch (readErr: unknown) {
            if ((readErr as { name?: string })?.name === 'AbortError' || controller.signal.aborted) {
              throw new DOMException('Aborted', 'AbortError');
            }
            loadedBytes = attemptStartLoaded;
            lastFailure = new ArtifactFetchFailure(
              artifact,
              stageInfo.stage,
              'download-error',
              'download-interrupted',
              `Flux interrompu pour ${artifact.label}.`,
              {
                requestedUrl: artifact.url,
                finalUrl: finalUrlSanitized,
                httpStatus: finalStatus,
                mimeType: finalMimeType,
                receivedBytes: null,
                receivedSha256: null,
              }
            );
            continue;
          }

          options.onProgress?.({
            phase: 'verifying',
            stage: 'verify-integrity',
            stageLabel: 'Vérification des fichiers…',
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
            validArtifactsCount: validArtifactIds.length,
            repairArtifactsCount: missingArtifactsCount,
            verifiedBytes,
            remainingBytes:
              totalKnownBytes !== null ? Math.max(0, totalKnownBytes - loadedBytes) : null,
          });

          const check = await this.verifyArtifactBytes(artifact, buffer, finalMimeType);
          if (check.valid) {
            downloadedBuffer = buffer;
            verifiedSha = check.receivedSha256;
            lastFailure = null;
            break;
          }

          loadedBytes = attemptStartLoaded;
          const failureMessage =
            check.anomaly === 'html-instead-of-binary'
              ? `Réponse HTML inattendue reçue à la place de ${artifact.label}.`
              : check.anomaly === 'size-mismatch'
              ? `Taille incorrecte pour ${artifact.label} (${check.receivedBytes} o au lieu de ${artifact.sizeBytes ?? '?'} o).`
              : `Empreinte SHA-256 incorrecte pour ${artifact.label}.`;

          lastFailure = new ArtifactFetchFailure(
            artifact,
            'verify-integrity',
            check.anomaly,
            'invalid-model',
            failureMessage,
            {
              requestedUrl: artifact.url,
              finalUrl: finalUrlSanitized,
              httpStatus: finalStatus,
              mimeType: finalMimeType,
              receivedBytes: check.receivedBytes,
              receivedSha256: check.receivedSha256,
            }
          );
        }

        if (!downloadedBuffer || lastFailure) {
          throw (
            lastFailure ||
            new ArtifactFetchFailure(
              artifact,
              'verify-integrity',
              'download-error',
              'download-interrupted',
              `Échec du téléchargement de ${artifact.label}.`,
              {
                requestedUrl: artifact.url,
                finalUrl: finalUrlSanitized,
                httpStatus: finalStatus,
                mimeType: finalMimeType,
                receivedBytes: null,
                receivedSha256: null,
              }
            )
          );
        }

        // Write validated artifact to CacheStorage
        const headers = new Headers();
        headers.set('Content-Type', finalMimeType || 'application/octet-stream');
        headers.set('X-Holpdf-Artifact-Id', artifact.id);
        headers.set('X-Holpdf-Model-Revision', this.manifest.revision);
        headers.set('X-Holpdf-Artifact-Size', String(downloadedBuffer.byteLength));
        if (verifiedSha) {
          headers.set('X-Holpdf-Artifact-Sha256', verifiedSha);
        }

        try {
          await cache.put(
            artifact.cacheKey,
            new Response(downloadedBuffer, { status: 200, headers })
          );
        } catch (cacheErr: unknown) {
          const isQuota = (cacheErr as { name?: string })?.name === 'QuotaExceededError';
          throw new ArtifactFetchFailure(
            artifact,
            'save-local',
            isQuota ? 'storage-error' : 'cache-write-error',
            isQuota ? 'insufficient-storage' : 'init-failed',
            isQuota
              ? 'Espace de stockage saturé pendant l’enregistrement local.'
              : `Erreur d'écriture en cache pour ${artifact.label}.`,
            {
              requestedUrl: artifact.url,
              finalUrl: finalUrlSanitized,
              httpStatus: finalStatus,
              mimeType: finalMimeType,
              receivedBytes: downloadedBuffer.byteLength,
              receivedSha256: verifiedSha,
              cacheStatus: isQuota ? 'quota-exceeded' : 'write-failed',
            }
          );
        }

        verifiedBytes += downloadedBuffer.byteLength;
        validArtifactIds.push(artifact.id);
        diagnosticEntries.push({
          id: artifact.id,
          label: artifact.label,
          kind: artifact.kind,
          source: isArtifactLocal(artifact) ? 'local' : 'remote',
          requestedUrl: artifact.url,
          finalUrl: finalUrlSanitized,
          httpStatus: finalStatus,
          mimeType: finalMimeType,
          expectedBytes: artifact.sizeBytes,
          receivedBytes: downloadedBuffer.byteLength,
          expectedSha256: artifact.sha256,
          receivedSha256: verifiedSha,
          cached: true,
          expectedRevision: this.manifest.revision,
          runtimeVersion: NEURAL_ENGINE_VERSION_LABEL,
          status: 'valid',
          anomaly: 'none',
        });
      }

      options.onProgress?.({
        phase: 'verifying',
        stage: 'save-local',
        stageLabel: 'Enregistrement local…',
        loadedBytes,
        totalBytes: totalKnownBytes ?? loadedBytes,
        percent: 99,
        currentArtifactId: null,
        currentArtifactLabel: 'Enregistrement local…',
        completedArtifacts: artifacts.length,
        totalArtifacts: artifacts.length,
        validArtifactsCount: validArtifactIds.length,
        repairArtifactsCount: 0,
        verifiedBytes,
        remainingBytes: 0,
      });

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

      try {
        await this.env.writeMeta(meta);
      } catch (metaErr: unknown) {
        const err = createNeuralError(
          'init-failed',
          "Erreur lors de l'enregistrement des métadonnées locales du modèle.",
          {
            canDeleteModel: true,
            canRepair: true,
            anomaly: 'metadata-error',
            cause: metaErr instanceof Error ? metaErr.message : String(metaErr),
          }
        );
        neuralDiagnostics.recordError(err, 'init');
        neuralDiagnostics.setInstallDiagnostic(
          neuralDiagnostics.buildInstallationDiagnosticReport({
            backend: targetBackend,
            failedStage: 'save-local',
            anomaly: 'metadata-error',
            validArtifactIds,
            missingOrInvalidArtifactIds: [],
            totalRequiredBytes: totalKnownBytes,
            verifiedBytes,
            remainingBytes: 0,
            storageEstimate: estimate,
            cacheStatus: 'available',
            technicalErrorCode: err.code,
            technicalCause: err.cause || err.message,
            artifacts: diagnosticEntries,
          })
        );
        return { ok: false, error: err };
      }

      neuralDiagnostics.recordDownloadCompleted(durationMs, loadedBytes);
      neuralDiagnostics.setModelState({ backend: targetBackend });
      neuralDiagnostics.setInstallDiagnostic(
        neuralDiagnostics.buildInstallationDiagnosticReport({
          backend: targetBackend,
          failedArtifactId: null,
          failedStage: 'completed',
          anomaly: 'none',
          validArtifactIds,
          missingOrInvalidArtifactIds: [],
          totalRequiredBytes: totalKnownBytes,
          verifiedBytes,
          remainingBytes: 0,
          storageEstimate: estimate,
          cacheStatus: 'available',
          technicalErrorCode: null,
          technicalCause: null,
          artifacts: diagnosticEntries,
        })
      );

      options.onProgress?.({
        phase: 'completed',
        stage: 'completed',
        stageLabel: 'Installation terminée',
        loadedBytes,
        totalBytes: totalKnownBytes ?? loadedBytes,
        percent: 100,
        currentArtifactId: null,
        currentArtifactLabel: 'Installation terminée',
        completedArtifacts: artifacts.length,
        totalArtifacts: artifacts.length,
        validArtifactsCount: artifacts.length,
        repairArtifactsCount: 0,
        verifiedBytes,
        remainingBytes: 0,
      });

      return { ok: true, metadata: meta };
    } catch (err: unknown) {
      const errName = (err as { name?: string })?.name || '';
      const errMsg = (err as { message?: string })?.message || String(err);

      if (errName === 'AbortError' || controller.signal.aborted) {
        neuralDiagnostics.setModelState({
          status: validArtifactIds.length > 0 ? 'incomplete' : 'not-downloaded',
          offlineStatus: 'online-only',
          downloadedBytes: verifiedBytes,
          integrityVerified: false,
        });
        const cancelErr = createNeuralError(
          'download-cancelled',
          'Téléchargement annulé. Les fichiers déjà validés sont conservés.',
          { canDeleteModel: true, canRepair: validArtifactIds.length > 0 }
        );
        neuralDiagnostics.setInstallDiagnostic(
          neuralDiagnostics.buildInstallationDiagnosticReport({
            backend: targetBackend,
            failedStage: 'cancelled',
            anomaly: 'none',
            validArtifactIds,
            missingOrInvalidArtifactIds: artifacts
              .filter((a) => !validArtifactIds.includes(a.id))
              .map((a) => a.id),
            totalRequiredBytes: totalKnownBytes,
            verifiedBytes,
            remainingBytes:
              totalKnownBytes !== null ? Math.max(0, totalKnownBytes - verifiedBytes) : null,
            storageEstimate: estimate,
            cacheStatus: 'available',
            technicalErrorCode: cancelErr.code,
            technicalCause: cancelErr.message,
            artifacts: diagnosticEntries,
          })
        );
        options.onProgress?.({
          phase: 'cancelled',
          stage: 'cancelled',
          stageLabel: 'Téléchargement annulé',
          loadedBytes,
          totalBytes: totalKnownBytes,
          percent: null,
          currentArtifactId: null,
          currentArtifactLabel: null,
          completedArtifacts: validArtifactIds.length,
          totalArtifacts: artifacts.length,
          validArtifactsCount: validArtifactIds.length,
          repairArtifactsCount: artifacts.length - validArtifactIds.length,
          verifiedBytes,
          remainingBytes:
            totalKnownBytes !== null ? Math.max(0, totalKnownBytes - verifiedBytes) : null,
        });
        return { ok: false, error: cancelErr };
      }

      if (err instanceof ArtifactFetchFailure) {
        const failedArt = err.artifact;
        const missingIds = artifacts
          .filter((a) => !validArtifactIds.includes(a.id))
          .map((a) => a.id);
        const remainingBytes =
          totalKnownBytes !== null ? Math.max(0, totalKnownBytes - verifiedBytes) : null;

        const failedEntry: ArtifactInspectionEntry = {
          id: failedArt.id,
          label: failedArt.label,
          kind: failedArt.kind,
          source: isArtifactLocal(failedArt) ? 'local' : 'remote',
          requestedUrl: err.details.requestedUrl,
          finalUrl: err.details.finalUrl,
          httpStatus: err.details.httpStatus,
          mimeType: err.details.mimeType,
          expectedBytes: failedArt.sizeBytes,
          receivedBytes: err.details.receivedBytes,
          expectedSha256: failedArt.sha256,
          receivedSha256: err.details.receivedSha256,
          cached: false,
          expectedRevision: this.manifest.revision,
          runtimeVersion: NEURAL_ENGINE_VERSION_LABEL,
          status: err.anomaly === 'missing-resource' ? 'missing' : 'corrupt',
          anomaly: err.anomaly,
          errorMessage: err.message,
        };
        const fullEntries = [...diagnosticEntries, failedEntry];

        const isWebGpuSpecificFailure =
          targetBackend === 'webgpu' && failedArt.backend === 'webgpu';
        const userMessage = isWebGpuSpecificFailure
          ? "Une ressource du moteur WebGPU n'a pas pu être vérifiée. Vos fichiers valides sont conservés."
          : validArtifactIds.length > 0
          ? `La ressource « ${failedArt.label} » n'a pas pu être vérifiée. Vos fichiers valides sont conservés.`
          : err.message;

        const richErr = createNeuralError(err.code, userMessage, {
          canDeleteModel: true,
          canRepair: true,
          canFallbackToWasm: targetBackend === 'webgpu',
          failedArtifactId: failedArt.id,
          anomaly: err.anomaly,
          cause: `${err.anomaly}:${failedArt.id}:${err.message}`,
        });

        neuralDiagnostics.setModelState({
          status: validArtifactIds.length > 0 ? 'incomplete' : 'error',
          offlineStatus: 'online-only',
          downloadedBytes: verifiedBytes,
          integrityVerified: false,
        });
        neuralDiagnostics.recordError(richErr, 'init');
        neuralDiagnostics.setInstallDiagnostic(
          neuralDiagnostics.buildInstallationDiagnosticReport({
            backend: targetBackend,
            failedArtifactId: failedArt.id,
            failedStage: err.stage,
            expectedBytes: failedArt.sizeBytes,
            receivedBytes: err.details.receivedBytes,
            expectedSha256: failedArt.sha256,
            receivedSha256: err.details.receivedSha256,
            httpStatus: err.details.httpStatus,
            mimeType: err.details.mimeType,
            anomaly: err.anomaly,
            validArtifactIds,
            missingOrInvalidArtifactIds: missingIds,
            totalRequiredBytes: totalKnownBytes,
            verifiedBytes,
            remainingBytes,
            storageEstimate: estimate,
            cacheStatus: err.details.cacheStatus || 'available',
            technicalErrorCode: richErr.code,
            technicalCause: richErr.cause || err.message,
            artifacts: fullEntries,
          })
        );
        options.onProgress?.({
          phase: 'error',
          stage: 'error',
          stageLabel: 'Erreur de vérification',
          loadedBytes,
          totalBytes: totalKnownBytes,
          percent: null,
          currentArtifactId: failedArt.id,
          currentArtifactLabel: failedArt.label,
          completedArtifacts: validArtifactIds.length,
          totalArtifacts: artifacts.length,
          validArtifactsCount: validArtifactIds.length,
          repairArtifactsCount: missingIds.length,
          verifiedBytes,
          remainingBytes,
        });
        return { ok: false, error: richErr };
      }

      if (errName === 'QuotaExceededError') {
        neuralDiagnostics.setModelState({
          status: 'incomplete',
          offlineStatus: 'online-only',
          downloadedBytes: verifiedBytes,
        });
        const quotaErr = createNeuralError(
          'insufficient-storage',
          'Espace de stockage saturé pendant le téléchargement.',
          { canDeleteModel: true, canRepair: true, anomaly: 'storage-error', cause: errMsg }
        );
        neuralDiagnostics.recordError(quotaErr, 'init');
        return { ok: false, error: quotaErr };
      }

      neuralDiagnostics.setModelState({
        status: validArtifactIds.length > 0 ? 'incomplete' : 'error',
        offlineStatus: 'online-only',
        downloadedBytes: verifiedBytes,
      });
      const netErr = createNeuralError(
        'download-interrupted',
        'Le téléchargement a été interrompu. Vos fichiers valides sont conservés.',
        {
          canDeleteModel: true,
          canRepair: true,
          canFallbackToWasm: targetBackend === 'webgpu',
          anomaly: 'download-error',
          cause: errMsg,
        }
      );
      neuralDiagnostics.recordError(netErr, 'init');
      options.onProgress?.({
        phase: 'error',
        stage: 'error',
        stageLabel: 'Erreur réseau',
        loadedBytes,
        totalBytes: totalKnownBytes,
        percent: null,
        currentArtifactId: null,
        currentArtifactLabel: null,
        completedArtifacts: validArtifactIds.length,
        totalArtifacts: artifacts.length,
        validArtifactsCount: validArtifactIds.length,
        repairArtifactsCount: artifacts.length - validArtifactIds.length,
        verifiedBytes,
      });
      return { ok: false, error: netErr };
    } finally {
      this.isDownloadingFlag = false;
      this.activeAbortController = null;
    }
  }

  public async repairModel(options: {
    consentGranted: boolean;
    backend?: NeuralBackend;
    onProgress?: (progress: DownloadProgressInfo) => void;
  }): Promise<
    | { ok: true; metadata: StoredModelMetadata }
    | { ok: false; error: NeuralErrorInfo }
  > {
    return this.downloadModel({
      consentGranted: options.consentGranted,
      backend: options.backend,
      repairMode: true,
      onProgress: options.onProgress,
    });
  }

  public async switchToWasmFallback(options: {
    consentGranted: boolean;
    onProgress?: (progress: DownloadProgressInfo) => void;
  }): Promise<
    | { ok: true; metadata: StoredModelMetadata; reusedCommonCount: number }
    | { ok: false; error: NeuralErrorInfo }
  > {
    const commonInspection = await this.inspectStoredModel('wasm');
    const commonIds = new Set(getCommonArtifacts(this.manifest).map((a) => a.id));
    const reusedCommonCount = commonInspection.presentArtifactIds.filter((id) =>
      commonIds.has(id)
    ).length;

    const result = await this.downloadModel({
      consentGranted: options.consentGranted,
      backend: 'wasm',
      repairMode: true,
      onProgress: options.onProgress,
    });

    if (!result.ok) {
      return result;
    }

    return {
      ok: true,
      metadata: result.metadata,
      reusedCommonCount,
    };
  }

  private async readResponseWithProgress(
    response: Response,
    signal: AbortSignal,
    onBytes: (bytes: number) => void,
    contentLengthHint: number | null = null
  ): Promise<ArrayBuffer> {
    if (!response.body || typeof response.body.getReader !== 'function') {
      const buf = await response.arrayBuffer();
      onBytes(buf.byteLength);
      return buf;
    }

    const reader = response.body.getReader();
    const usePreallocated =
      contentLengthHint !== null &&
      Number.isInteger(contentLengthHint) &&
      contentLengthHint > 0 &&
      contentLengthHint <= MAX_PROGRESSIVE_CHUNK_BYTES;

    let preallocated = usePreallocated ? new Uint8Array(contentLengthHint!) : null;
    let preallocOffset = 0;
    const overflowChunks: Uint8Array[] = [];
    let overflowTotal = 0;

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
      if (!value || value.byteLength === 0) continue;

      onBytes(value.byteLength);

      if (preallocated) {
        if (preallocOffset + value.byteLength <= preallocated.byteLength) {
          preallocated.set(value, preallocOffset);
          preallocOffset += value.byteLength;
        } else {
          // Stream exceeded Content-Length header; fall back safely without losing bytes
          overflowChunks.push(preallocated.subarray(0, preallocOffset));
          overflowTotal += preallocOffset;
          preallocated = null;
          overflowChunks.push(value);
          overflowTotal += value.byteLength;
        }
      } else {
        overflowChunks.push(value);
        overflowTotal += value.byteLength;
      }
    }

    if (preallocated) {
      if (preallocOffset === preallocated.byteLength) {
        return preallocated.buffer;
      }
      // Exact slice if server closed early or sent fewer bytes than Content-Length
      return preallocated.slice(0, preallocOffset).buffer;
    }

    const merged = new Uint8Array(overflowTotal);
    let offset = 0;
    for (let i = 0; i < overflowChunks.length; i += 1) {
      merged.set(overflowChunks[i], offset);
      offset += overflowChunks[i].byteLength;
    }
    overflowChunks.length = 0;
    return merged.buffer;
  }

  private async verifyArtifactBytes(
    artifact: ModelArtifactDescriptor,
    buffer: ArrayBuffer,
    mimeType: string | null = null
  ): Promise<ArtifactVerifyOutcome> {
    const receivedBytes = buffer.byteLength;
    if (receivedBytes <= 0) {
      return {
        valid: false,
        anomaly: 'size-mismatch',
        receivedBytes,
        receivedSha256: null,
        reason: 'EMPTY_BUFFER',
      };
    }

    if (detectHtmlResponse(buffer, mimeType)) {
      const digest =
        receivedBytes <= 2 * 1024 * 1024 ? await this.env.computeSha256(buffer) : null;
      return {
        valid: false,
        anomaly: 'html-instead-of-binary',
        receivedBytes,
        receivedSha256: digest,
        reason: 'HTML_RESPONSE_RECEIVED',
      };
    }

    if (artifact.sizeBytes !== null && receivedBytes !== artifact.sizeBytes) {
      const digest =
        receivedBytes <= 2 * 1024 * 1024 ? await this.env.computeSha256(buffer) : null;
      return {
        valid: false,
        anomaly: 'size-mismatch',
        receivedBytes,
        receivedSha256: digest,
        reason: `SIZE_MISMATCH:${receivedBytes}!=${artifact.sizeBytes}`,
      };
    }

    let digest: string | null = null;
    if (artifact.sha256) {
      digest = await this.env.computeSha256(buffer);
      if (digest && digest.toLowerCase() !== artifact.sha256.toLowerCase()) {
        return {
          valid: false,
          anomaly: 'sha256-mismatch',
          receivedBytes,
          receivedSha256: digest,
          reason: `SHA256_MISMATCH:${digest}!=${artifact.sha256}`,
        };
      }
    }

    return {
      valid: true,
      anomaly: 'none',
      receivedBytes,
      receivedSha256: digest,
    };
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
          'Les ressources locales du modèle sont incomplètes ou obsolètes. Vous pouvez réparer l’installation sans supprimer les fichiers valides.',
          { canDeleteModel: true, canRepair: true, canFallbackToWasm: backend === 'webgpu' }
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
            { canDeleteModel: true, canRepair: true, failedArtifactId: artifact.id }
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
    neuralDiagnostics.setInstallDiagnostic(null);
  }
}

export const neuralModelManager = new NeuralModelManager();
