import {
  assessRtf,
  getRtfRecommendationLabel,
  isNeuralVoiceEnabled,
  NEURAL_ACTIVE_VOICE_ID,
  NEURAL_SAMPLE_RATE,
} from './localConfig';
import {
  getManifestKnownTotalBytes,
  KOKORO_V1_MANIFEST,
  NEURAL_ENGINE_VERSION_LABEL,
} from './modelManifest';
import type {
  DeviceCapabilitiesReport,
  NeuralBackend,
  NeuralBenchmarkSample,
  NeuralBenchmarkSummary,
  NeuralDiagnosticsSnapshot,
  NeuralErrorInfo,
  NeuralInstallationDiagnosticReport,
  NeuralModelStatus,
  NeuralOfflineStatus,
  NeuralTechnicalReport,
} from './localTypes';

const MAX_RECENT_SAMPLES = 40;

export function computeMedian(values: number[]): number | null {
  const finite = values.filter((v) => Number.isFinite(v));
  if (finite.length === 0) return null;
  const sorted = [...finite].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return Number(sorted[mid].toFixed(4));
  }
  return Number(((sorted[mid - 1] + sorted[mid]) / 2).toFixed(4));
}

export class NeuralDiagnosticsCollector {
  private modelStatus: NeuralModelStatus = 'not-downloaded';
  private offlineStatus: NeuralOfflineStatus = 'online-only';
  private activeBackend: NeuralBackend | null = null;
  private capabilities: DeviceCapabilitiesReport | null = null;
  private downloadedBytes: number | null = null;
  private downloadDurationMs: number | null = null;
  private modelLoadMs: number | null = null;
  private integrityVerified = false;
  private offlineVerifiedAtMs: number | null = null;
  private threadCount = 1;
  private wasmSimd = true;
  private lastError: NeuralErrorInfo | null = null;
  private lastInstallDiagnostic: NeuralInstallationDiagnosticReport | null = null;

  private samples: NeuralBenchmarkSample[] = [];
  private initErrorCount = 0;
  private generationErrorCount = 0;
  private cancellationCount = 0;
  private webGpuFallbackCount = 0;
  private hasGeneratedSinceLoad = false;

  public setInstallDiagnostic(report: NeuralInstallationDiagnosticReport | null): void {
    this.lastInstallDiagnostic = report;
  }

  public getInstallDiagnostic(): NeuralInstallationDiagnosticReport | null {
    return this.lastInstallDiagnostic;
  }

  public setCapabilities(capabilities: DeviceCapabilitiesReport | null): void {
    this.capabilities = capabilities;
  }

  public setModelState(params: {
    status?: NeuralModelStatus;
    offlineStatus?: NeuralOfflineStatus;
    backend?: NeuralBackend | null;
    downloadedBytes?: number | null;
    integrityVerified?: boolean;
    offlineVerifiedAtMs?: number | null;
  }): void {
    if (params.status !== undefined) {
      if (params.status === 'loading' || params.status === 'not-downloaded') {
        this.hasGeneratedSinceLoad = false;
      }
      this.modelStatus = params.status;
    }
    if (params.offlineStatus !== undefined) {
      this.offlineStatus = params.offlineStatus;
    }
    if (params.backend !== undefined) {
      this.activeBackend = params.backend;
    }
    if (params.downloadedBytes !== undefined) {
      this.downloadedBytes = params.downloadedBytes;
    }
    if (params.integrityVerified !== undefined) {
      this.integrityVerified = params.integrityVerified;
    }
    if (params.offlineVerifiedAtMs !== undefined) {
      this.offlineVerifiedAtMs = params.offlineVerifiedAtMs;
    }
  }

  public recordDownloadCompleted(durationMs: number, downloadedBytes: number): void {
    this.downloadDurationMs = Math.max(0, Math.round(durationMs));
    this.downloadedBytes = downloadedBytes;
    this.integrityVerified = true;
    this.modelStatus = 'downloaded';
    this.offlineStatus = 'downloaded-unverified';
    this.lastError = null;
  }

  public recordModelLoaded(
    loadMs: number,
    backend: NeuralBackend,
    runtimeMeta?: { threadCount?: number; wasmSimd?: boolean }
  ): void {
    this.modelLoadMs = Math.max(0, Math.round(loadMs));
    this.activeBackend = backend;
    this.modelStatus = 'ready';
    this.hasGeneratedSinceLoad = false;
    this.lastError = null;
    if (typeof runtimeMeta?.threadCount === 'number' && runtimeMeta.threadCount >= 1) {
      this.threadCount = runtimeMeta.threadCount;
    }
    if (typeof runtimeMeta?.wasmSimd === 'boolean') {
      this.wasmSimd = runtimeMeta.wasmSimd;
    }
  }

  public recordWebGpuFallback(): void {
    this.webGpuFallbackCount += 1;
  }

  public recordGeneration(params: {
    extractLabel: string;
    voiceId: string;
    backend: NeuralBackend;
    generationMs: number;
    phonemizationMs: number;
    inferenceMs: number;
    audioDurationSec: number;
    timeToFirstSoundMs: number | null;
    tokenCount: number;
    charCount?: number;
    fragmentCount?: number;
    threadCount?: number;
    wasmSimd?: boolean;
    sampleRate: number;
    error?: string | null;
  }): NeuralBenchmarkSample {
    const audioDurationMs = Math.max(1, params.audioDurationSec * 1000);
    const generationMs = Math.max(0, params.generationMs);
    const rtf = Number((generationMs / audioDurationMs).toFixed(4));
    const isFirst = !this.hasGeneratedSinceLoad;
    this.hasGeneratedSinceLoad = true;

    if (typeof params.threadCount === 'number' && params.threadCount >= 1) {
      this.threadCount = params.threadCount;
    }
    if (typeof params.wasmSimd === 'boolean') {
      this.wasmSimd = params.wasmSimd;
    }

    const safeLabel = (params.extractLabel || 'Personnalisé').slice(0, 48);

    const sample: NeuralBenchmarkSample = {
      id: `neural-${Date.now()}-${this.samples.length + 1}`,
      timestampMs: Date.now(),
      // Only store a safe extract category label, never personal user text
      extractLabel: safeLabel,
      voiceId: params.voiceId,
      backend: params.backend,
      isFirstGenerationAfterLoad: isFirst,
      generationMs: Math.round(generationMs),
      phonemizationMs: Math.round(params.phonemizationMs),
      inferenceMs: Math.round(params.inferenceMs),
      audioDurationMs: Math.round(audioDurationMs),
      timeToFirstSoundMs:
        params.timeToFirstSoundMs !== null ? Math.round(params.timeToFirstSoundMs) : null,
      rtf,
      rtfCategory: assessRtf(rtf),
      rtfRecommendation: getRtfRecommendationLabel(rtf),
      tokenCount: params.tokenCount,
      charCount: params.charCount,
      fragmentCount: params.fragmentCount,
      threadCount: params.threadCount ?? this.threadCount,
      wasmSimd: params.wasmSimd ?? this.wasmSimd,
      sampleRate: params.sampleRate,
      error: params.error ?? null,
    };

    this.samples.push(sample);
    if (this.samples.length > MAX_RECENT_SAMPLES) {
      this.samples.shift();
    }
    this.lastError = null;
    return sample;
  }

  public recordError(error: NeuralErrorInfo, kind: 'init' | 'generation' = 'generation'): void {
    this.lastError = error;
    if (kind === 'init') {
      this.initErrorCount += 1;
    } else {
      this.generationErrorCount += 1;
    }
  }

  public recordCancellation(): void {
    this.cancellationCount += 1;
  }

  public getStatus(): {
    enabled: boolean;
    modelStatus: NeuralModelStatus;
    offlineStatus: NeuralOfflineStatus;
    activeBackend: NeuralBackend | null;
    lastError: NeuralErrorInfo | null;
  } {
    return {
      enabled: isNeuralVoiceEnabled(),
      modelStatus: this.modelStatus,
      offlineStatus: this.offlineStatus,
      activeBackend: this.activeBackend,
      lastError: this.lastError,
    };
  }

  public getCapabilities(): DeviceCapabilitiesReport | null {
    return this.capabilities;
  }

  public getModelInfo() {
    const backendForManifest = this.activeBackend ?? this.capabilities?.recommendedBackend ?? 'wasm';
    return {
      modelId: KOKORO_V1_MANIFEST.id,
      revision: KOKORO_V1_MANIFEST.revision,
      quantization: KOKORO_V1_MANIFEST.quantization,
      voiceId: NEURAL_ACTIVE_VOICE_ID,
      totalKnownBytes: getManifestKnownTotalBytes(backendForManifest),
      downloadedBytes: this.downloadedBytes,
      integrityVerified: this.integrityVerified,
      offlineVerifiedAtMs: this.offlineVerifiedAtMs,
    };
  }

  public getBenchmarkResults(): NeuralBenchmarkSummary {
    const validSamples = this.samples.filter((s) => !s.error);
    const firstSample =
      validSamples.find((s) => s.isFirstGenerationAfterLoad) || validSamples[0] || null;
    const subsequent = validSamples.filter((s) => s !== firstSample);
    const subsequentAvgGenerationMs =
      subsequent.length > 0
        ? Math.round(subsequent.reduce((acc, s) => acc + s.generationMs, 0) / subsequent.length)
        : null;

    const avgRtf =
      validSamples.length > 0
        ? Number((validSamples.reduce((acc, s) => acc + s.rtf, 0) / validSamples.length).toFixed(4))
        : null;
    const medianRtf = computeMedian(validSamples.map((s) => s.rtf));
    const bestRtf =
      validSamples.length > 0 ? Math.min(...validSamples.map((s) => s.rtf)) : null;
    const worstRtf =
      validSamples.length > 0 ? Math.max(...validSamples.map((s) => s.rtf)) : null;
    const referenceRtf = medianRtf ?? avgRtf;

    return {
      sampleCount: validSamples.length,
      modelLoadMs: this.modelLoadMs,
      downloadDurationMs: this.downloadDurationMs,
      downloadedBytes: this.downloadedBytes,
      backendUsed: this.activeBackend,
      firstGenerationMs: firstSample ? firstSample.generationMs : null,
      subsequentAvgGenerationMs,
      avgRtf,
      medianRtf,
      bestRtf,
      worstRtf,
      rtfCategory: referenceRtf !== null ? assessRtf(referenceRtf) : null,
      rtfRecommendation:
        referenceRtf !== null ? getRtfRecommendationLabel(referenceRtf) : null,
      initErrorCount: this.initErrorCount,
      generationErrorCount: this.generationErrorCount,
      cancellationCount: this.cancellationCount,
      webGpuFallbackCount: this.webGpuFallbackCount,
    };
  }

  public exportReport(): NeuralDiagnosticsSnapshot {
    return {
      enabled: isNeuralVoiceEnabled(),
      modelStatus: this.modelStatus,
      offlineStatus: this.offlineStatus,
      activeBackend: this.activeBackend,
      capabilities: this.capabilities,
      modelInfo: this.getModelInfo(),
      benchmark: this.getBenchmarkResults(),
      recentSamples: [...this.samples],
      lastError: this.lastError ? { ...this.lastError } : null,
    };
  }

  /**
   * Builds a strictly anonymized technical JSON report containing ONLY hardware,
   * model version/quantization, latency, RTF, and error codes — never user text,
   * PDF contents, passwords, API keys, or authentication tokens.
   */
  public buildAnonymizedTechnicalReport(): NeuralTechnicalReport {
    const modelInfo = this.getModelInfo();
    const metrics = this.getBenchmarkResults();
    const sanitizedCapabilities: DeviceCapabilitiesReport | null = this.capabilities
      ? {
          webAssembly: Boolean(this.capabilities.webAssembly),
          webGpu: Boolean(this.capabilities.webGpu),
          webGpuAdapterAvailable: this.capabilities.webGpuAdapterAvailable,
          webWorkers: Boolean(this.capabilities.webWorkers),
          audioContext: Boolean(this.capabilities.audioContext),
          cacheStorage: Boolean(this.capabilities.cacheStorage),
          indexedDB: Boolean(this.capabilities.indexedDB),
          crossOriginIsolated: Boolean(this.capabilities.crossOriginIsolated),
          deviceMemoryGb: this.capabilities.deviceMemoryGb,
          hardwareConcurrency: this.capabilities.hardwareConcurrency,
          storageEstimate: {
            quotaBytes: this.capabilities.storageEstimate?.quotaBytes ?? null,
            usageBytes: this.capabilities.storageEstimate?.usageBytes ?? null,
            availableBytes: this.capabilities.storageEstimate?.availableBytes ?? null,
          },
          recommendedBackend: this.capabilities.recommendedBackend,
          supportsAnyBackend: Boolean(this.capabilities.supportsAnyBackend),
          checkedAtMs: this.capabilities.checkedAtMs,
        }
      : null;

    const sanitizedSamples: NeuralBenchmarkSample[] = this.samples.map((s) => ({
      id: s.id,
      timestampMs: s.timestampMs,
      extractLabel: s.extractLabel,
      voiceId: s.voiceId,
      backend: s.backend,
      isFirstGenerationAfterLoad: s.isFirstGenerationAfterLoad,
      generationMs: s.generationMs,
      phonemizationMs: s.phonemizationMs,
      inferenceMs: s.inferenceMs,
      audioDurationMs: s.audioDurationMs,
      timeToFirstSoundMs: s.timeToFirstSoundMs,
      rtf: s.rtf,
      rtfCategory: s.rtfCategory,
      rtfRecommendation: s.rtfRecommendation,
      tokenCount: s.tokenCount,
      charCount: s.charCount,
      fragmentCount: s.fragmentCount,
      threadCount: s.threadCount,
      wasmSimd: s.wasmSimd,
      sampleRate: s.sampleRate,
      error: s.error ?? null,
    }));

    return {
      schemaVersion: 'holpdf-neural-report-v1',
      generatedAtIso: new Date().toISOString(),
      enabled: isNeuralVoiceEnabled(),
      model: {
        modelId: modelInfo.modelId,
        version: KOKORO_V1_MANIFEST.version,
        revision: modelInfo.revision,
        quantization: modelInfo.quantization,
        voiceId: modelInfo.voiceId,
        sampleRate: NEURAL_SAMPLE_RATE,
        status: this.modelStatus,
        offlineStatus: this.offlineStatus,
        totalKnownBytes: modelInfo.totalKnownBytes,
        downloadedBytes: modelInfo.downloadedBytes,
        integrityVerified: modelInfo.integrityVerified,
      },
      backend: {
        activeBackend: this.activeBackend,
        threadCount: this.threadCount,
        wasmSimd: this.wasmSimd,
        crossOriginIsolated: Boolean(this.capabilities?.crossOriginIsolated),
        webGpuFallbackCount: this.webGpuFallbackCount,
      },
      capabilities: sanitizedCapabilities,
      metrics,
      samples: sanitizedSamples,
      errors: {
        initErrorCount: this.initErrorCount,
        generationErrorCount: this.generationErrorCount,
        cancellationCount: this.cancellationCount,
        lastError: this.lastError
          ? {
              code: this.lastError.code,
              message: this.lastError.message,
              recoverable: this.lastError.recoverable,
            }
          : null,
      },
    };
  }

  public buildInstallationDiagnosticReport(
    override?: Partial<NeuralInstallationDiagnosticReport>
  ): NeuralInstallationDiagnosticReport {
    const base = this.lastInstallDiagnostic;
    const backendForManifest =
      override?.backend ??
      base?.backend ??
      this.activeBackend ??
      this.capabilities?.recommendedBackend ??
      'wasm';

    const report: NeuralInstallationDiagnosticReport = {
      schemaVersion: 'holpdf-neural-install-diag-v1',
      generatedAtIso: new Date().toISOString(),
      failedArtifactId:
        override?.failedArtifactId ??
        base?.failedArtifactId ??
        this.lastError?.failedArtifactId ??
        null,
      failedStage: override?.failedStage ?? base?.failedStage ?? null,
      backend: backendForManifest,
      engineVersion: NEURAL_ENGINE_VERSION_LABEL,
      expectedBytes: override?.expectedBytes ?? base?.expectedBytes ?? null,
      receivedBytes: override?.receivedBytes ?? base?.receivedBytes ?? null,
      expectedSha256: override?.expectedSha256 ?? base?.expectedSha256 ?? null,
      receivedSha256: override?.receivedSha256 ?? base?.receivedSha256 ?? null,
      httpStatus: override?.httpStatus ?? base?.httpStatus ?? null,
      mimeType: override?.mimeType ?? base?.mimeType ?? null,
      anomaly:
        override?.anomaly ??
        base?.anomaly ??
        this.lastError?.anomaly ??
        'none',
      validArtifactIds: override?.validArtifactIds ?? base?.validArtifactIds ?? [],
      missingOrInvalidArtifactIds:
        override?.missingOrInvalidArtifactIds ?? base?.missingOrInvalidArtifactIds ?? [],
      totalRequiredBytes:
        override?.totalRequiredBytes ??
        base?.totalRequiredBytes ??
        getManifestKnownTotalBytes(backendForManifest),
      verifiedBytes: override?.verifiedBytes ?? base?.verifiedBytes ?? this.downloadedBytes ?? 0,
      remainingBytes: override?.remainingBytes ?? base?.remainingBytes ?? null,
      storageEstimate:
        override?.storageEstimate ??
        base?.storageEstimate ??
        (this.capabilities?.storageEstimate
          ? {
              quotaBytes: this.capabilities.storageEstimate.quotaBytes ?? null,
              usageBytes: this.capabilities.storageEstimate.usageBytes ?? null,
              availableBytes: this.capabilities.storageEstimate.availableBytes ?? null,
            }
          : null),
      cacheStatus:
        override?.cacheStatus ??
        base?.cacheStatus ??
        (this.capabilities?.cacheStorage === false ? 'unavailable' : 'available'),
      technicalErrorCode:
        override?.technicalErrorCode ??
        base?.technicalErrorCode ??
        this.lastError?.code ??
        null,
      technicalCause:
        override?.technicalCause ??
        base?.technicalCause ??
        this.lastError?.cause ??
        null,
      artifacts: override?.artifacts ?? base?.artifacts ?? [],
    };
    return report;
  }

  public clear(): void {
    this.samples = [];
    this.initErrorCount = 0;
    this.generationErrorCount = 0;
    this.cancellationCount = 0;
    this.webGpuFallbackCount = 0;
    this.downloadDurationMs = null;
    this.modelLoadMs = null;
    this.hasGeneratedSinceLoad = false;
    this.lastError = null;
    this.lastInstallDiagnostic = null;
  }
}

export const neuralDiagnostics = new NeuralDiagnosticsCollector();

export function registerNeuralDiagnosticsHooks(): void {
  if (typeof globalThis === 'undefined') return;
  const g = globalThis as Record<string, unknown>;
  if (g.__HOLPDF_NEURAL_DIAGNOSTICS__) return;

  g.__HOLPDF_NEURAL_DIAGNOSTICS__ = {
    getStatus: () => neuralDiagnostics.getStatus(),
    getCapabilities: () => neuralDiagnostics.getCapabilities(),
    getModelInfo: () => neuralDiagnostics.getModelInfo(),
    getBenchmarkResults: () => neuralDiagnostics.getBenchmarkResults(),
    exportReport: () => neuralDiagnostics.exportReport(),
    exportTechnicalReport: () => neuralDiagnostics.buildAnonymizedTechnicalReport(),
    exportInstallDiagnostic: () => neuralDiagnostics.buildInstallationDiagnosticReport(),
    clear: () => neuralDiagnostics.clear(),
  };
}
