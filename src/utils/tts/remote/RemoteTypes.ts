export type RemoteTTSErrorCode =
  | 'provider-unavailable'
  | 'provider-timeout'
  | 'provider-quota-exceeded'
  | 'provider-api-changed'
  | 'network-offline'
  | 'synthesis-failed'
  | 'audio-invalid'
  | 'audio-playback-blocked'
  | 'voice-unavailable'
  | 'language-unavailable'
  | 'consent-required';

export type RemoteAudioFormat = 'wav' | 'mp3' | 'ogg' | 'flac' | 'webm' | 'unknown';

export type RemotePlaybackStage =
  | 'idle'
  | 'connecting'
  | 'preparing'
  | 'prefetching'
  | 'playing'
  | 'paused'
  | 'error'
  | 'stopped';

export interface RemoteProviderCapabilities {
  supportsStreaming: boolean;
  supportsSpeedControl: boolean;
  supportsPitchControl: boolean;
  supportsVoiceListing: boolean;
  supportsHealthCheck: boolean;
  supportsCancellation: boolean;
  requiresAuthentication: boolean;
  supportedLanguages: string[];
  supportedFormats: RemoteAudioFormat[];
  maxTextLength: number | null;
  maxConcurrentRequests: number;
  modelName?: string;
}

export interface RemoteVoice {
  /** Independent HolPdf voice identifier (e.g. holpdf-fr-lucie) */
  id: string;
  /** Visible name in the HolPdf interface (e.g. Lucie) */
  displayName: string;
  /** Normalized BCP-47 language tag (e.g. fr-FR) */
  language: string;
  /** Human-readable language label in French */
  languageLabel: string;
  /** Base language code (e.g. fr) */
  baseLang: string;
  /** Optional region code (e.g. FR, US, GB) */
  region: string | null;
  /** Gender metadata without artificial pitch-shifting */
  gender: 'Femme' | 'Homme' | 'Neutre';
  /** Whether a genuine voice is currently available for playback */
  available: boolean;
  /** Explanation when unavailable (e.g. Thomas pending male French voice) */
  unavailableReason?: string;
  /** Optional technical voice identifier for a specific backend family */
  providerVoiceId?: string;
  /** Optional engine-specific language label (e.g. French) */
  providerLanguage?: string;
  /** Model family identifier (e.g. kokoro-82m-v1.0) */
  modelFamily?: string;
  /** License note */
  license?: string;
  /** Provider ID that confirmed availability */
  providerId?: string;
}

export interface RemoteSynthesisRequest {
  text: string;
  /** Independent HolPdf voice ID (e.g. holpdf-fr-lucie) */
  voiceId: string;
  /** Target BCP-47 language (e.g. fr-FR) */
  language: string;
  /** Requested speed multiplier (provider may ignore if unsupported; player applies locally) */
  speed?: number;
  /** Optional preferred audio format */
  format?: RemoteAudioFormat;
  /** Internal request correlation ID */
  requestId?: string;
}

export interface RemoteSynthesisResult {
  /** Raw normalized audio payload */
  audioData: ArrayBuffer;
  /** Normalized audio format */
  format: RemoteAudioFormat;
  /** MIME type (e.g. audio/wav) */
  mimeType: string;
  /** Audio duration in seconds when known */
  durationSec: number | null;
  /** Audio sample rate in Hz when known */
  sampleRate: number | null;
  /** Independent HolPdf voice identifier */
  voiceId: string;
  /** Provider ID that performed the synthesis */
  providerId: string;
  /** Provider version */
  providerVersion: string;
  /** Total synthesis duration measured in milliseconds (client-observed) */
  generationMs: number;
  /** Optional provider initialization duration in ms */
  providerInitMs?: number | null;
  /** Optional connection duration before request dispatch in ms */
  connectionMs?: number | null;
  /** Optional Gradio schema inspection duration in ms */
  schemaInspectionMs?: number | null;
  /** Optional remote queue wait time in ms (null when not exposed by provider) */
  queueWaitMs?: number | null;
  /** Optional server-only synthesis time in ms (null when not exposed separately by provider) */
  serverSynthesisMs?: number | null;
  /** Optional client-observed remote request round-trip duration in ms */
  totalRequestMs?: number | null;
  /** Optional audio download duration in ms */
  downloadMs?: number | null;
  /** Optional audio decoding duration in ms */
  decodeMs?: number | null;
  /** Whether an existing provider client connection was reused */
  connectionReused?: boolean | null;
  /** Whether a cached API schema was reused */
  schemaReused?: boolean | null;
  /** Number of reconnections performed during this request */
  reconnectCount?: number;
  /** Character length of the text sent to the provider */
  fragmentChars?: number | null;
  /** Unique ID identifying the single physical synthesis request that produced this audio */
  physicalRequestId?: string | null;
  /** Speed factor actually baked into the synthesized audio (1.0 when applied client-side) */
  synthesizedSpeed: number;
}

export type RemoteRtfClassification =
  | 'excellent'
  | 'favorable'
  | 'fragile'
  | 'slower-than-realtime';

export type RemoteAdaptiveMode = 'fluid' | 'cautious' | 'prepare';

export type RemoteStartupStrategy = 'fluid' | 'balanced' | 'auto-prepare';

export interface RemoteBufferConfig {
  /** Whether HolPdf manages startup and lookahead automatically (default: true) */
  autoPreparationEnabled: boolean;
  /** Minimum desired ready audio reserve in playback-adjusted seconds (default: 8s) */
  minBufferSec: number;
  /** Target ready audio reserve in playback-adjusted seconds (default: 20s) */
  targetBufferSec: number;
  /** Hard ceiling for ready audio reserve in playback-adjusted seconds (default: 30s) */
  maxBufferSec: number;
  /** Hard ceiling for prefetched fragments ahead (default: 4) */
  maxPrefetchFragments: number;
  /** Configurable memory ceiling in bytes for buffered remote audio (default: 24 MB) */
  maxMemoryBytes: number;
  /** Minimum valid generation samples before shifting away from default behavior (default: 3) */
  minReliableSamples: number;
  /** Hysteresis margin on effective RTF to avoid mode oscillation (default: 0.08) */
  hysteresisMargin: number;
  /** Minimum additional valid samples before allowing another mode transition (default: 2) */
  modeCooldownSamples: number;
  /** Max extra ms to wait after first fragment is ready in balanced/auto-prepare mode (default: 5000ms) */
  startupAdditionalWaitMaxMs: number;
  /** Target ready fragments (including first) for auto-prepare startup (default: 2) */
  autoPrepareTargetFragments: number;
  /** Target ready seconds (including first) for auto-prepare startup (default: 12s) */
  autoPrepareTargetSec: number;
  /** Max age of persisted anonymous performance stats in ms (default: 7 days) */
  statsRetentionMs: number;
}

export interface RemoteBufferSnapshot {
  /** Whether automatic preparation is enabled */
  autoPreparationEnabled: boolean;
  /** Active startup strategy selected by the adaptive controller */
  startupStrategy: RemoteStartupStrategy;
  /** Initial buffer target in playback-adjusted seconds chosen at session start */
  startupBufferTargetSec: number;
  /** Remaining playback-adjusted seconds of the currently playing fragment */
  currentFragmentRemainingSec: number;
  /** Total playback-adjusted seconds of consecutive READY upcoming fragments (never includes current or in-flight) */
  futureReadyAudioSec: number;
  /** Total playable reserve before underrun (currentFragmentRemainingSec + futureReadyAudioSec) */
  totalPlayableBufferSec: number;
  /** Alias equal to totalPlayableBufferSec for compatibility */
  availableBufferSec: number;
  /** Unadjusted real ready audio duration in seconds */
  rawAvailableAudioSec: number;
  /** Number of ready prefetched fragments ahead of the current fragment */
  bufferedFragmentCount: number;
  /** Estimated duration of an active in-flight synthesis (NEVER counted in availableBufferSec) */
  inFlightEstimatedSec: number | null;
  targetBufferSec: number;
  minBufferSec: number;
  maxBufferSec: number;
  maxPrefetchFragments: number;
  memoryUsedBytes: number;
  memoryLimitBytes: number;
  adaptiveMode: RemoteAdaptiveMode;
  medianEffectiveRtf: number | null;
  rtfStdDev: number | null;
  unstableNetwork: boolean;
  isBufferingAhead: boolean;
  isInitialPreparing: boolean;
  isWaitingForAudio: boolean;
  pausedByReserve: boolean;
  hasMoreToPrefetch: boolean;
}

export interface RemoteBufferSummary {
  autoPreparationEnabled: boolean;
  startupStrategy: RemoteStartupStrategy;
  startupBufferTargetSec: number;
  startupBufferReachedSec: number | null;
  startupAdditionalWaitMs: number | null;
  firstAudioReadyMs: number | null;
  firstAudiblePlaybackMs: number | null;
  currentFragmentRemainingSec: number;
  futureReadyAudioSec: number;
  totalPlayableBufferSec: number;
  currentAvailableBufferSec: number;
  minObservedBufferSec: number | null;
  maxObservedBufferSec: number | null;
  physicalSynthesisRequests: number;
  logicalPlaybackFragments: number;
  promotedPrefetchCount: number;
  bufferUnderrunCount: number;
  seamlessTransitionsCount: number;
  cumulativeInvoluntaryWaitMs: number;
  medianInterruptionMs: number | null;
  p95InterruptionMs: number | null;
  prefetchedFragmentsUsed: number;
  prefetchRefillCount: number;
  prefetchedFragmentsAbandoned: number;
  prefetchAbandonedCount: number;
  requestsAvoidedByCache: number;
  totalUniqueAudioBytesDownloaded: number;
  totalAudioBytesDownloaded: number;
  effectiveRtf: number | null;
  cacheHitRatePercent: number | null;
  activeAdaptiveMode: RemoteAdaptiveMode;
}

export interface ProviderHealth {
  ok: boolean;
  status: 'ready' | 'sleeping' | 'degraded' | 'unavailable' | 'disabled';
  latencyMs: number | null;
  checkedAtMs: number;
  message?: string;
  details?: Record<string, string | number | boolean | null>;
}

export interface RemoteProviderDescriptor {
  id: string;
  name: string;
  version: string;
  kind: 'huggingface-gradio' | 'holpdf-rest' | 'custom';
  isTemporary: boolean;
  targetLabel: string;
  privacyNotice: string;
  enabled: boolean;
}

export interface RemoteConsentRecord {
  userId: string;
  documentId: string;
  providerId: string;
  providerVersion: string;
  providerTarget: string;
  grantedAt: string;
}

export interface RemoteAudioCacheKeyParts {
  userId: string;
  documentId: string;
  providerId: string;
  providerVersion: string;
  modelId: string;
  voiceId: string;
  language: string;
  normalizedTextHash: string;
  paramsSignature: string;
}

export interface RemoteAudioCacheEntry {
  key: string;
  userId: string;
  documentId: string;
  providerId: string;
  providerVersion: string;
  modelId: string;
  voiceId: string;
  language: string;
  normalizedTextHash: string;
  paramsSignature: string;
  result: RemoteSynthesisResult;
  objectUrl: string | null;
  audioBuffer: AudioBuffer | null;
  byteLength: number;
  createdAtMs: number;
  lastAccessedAtMs: number;
}

/**
 * Storage backend abstraction prepared for a future IndexedDB cache
 * without activating persistent remote audio caching in Phase 4.4.2.
 */
export interface RemoteAudioCacheBackend {
  readonly kind: 'memory' | 'indexeddb';
  get(key: string): Promise<RemoteAudioCacheEntry | null> | RemoteAudioCacheEntry | null;
  set(entry: RemoteAudioCacheEntry): Promise<void> | void;
  delete(key: string): Promise<void> | void;
  clear(): Promise<void> | void;
}

export interface RemoteDiagnosticEntry {
  id: number;
  providerId: string;
  providerVersion: string;
  modelName: string | null;
  voiceId: string;
  language: string;
  textPrepMs: number | null;
  providerInitMs: number | null;
  connectionMs: number | null;
  schemaInspectionMs: number | null;
  queueWaitMs: number | null;
  serverSynthesisMs: number | null;
  totalRequestMs: number | null;
  timeToFirstAudioMs: number | null;
  synthesisMs: number | null;
  downloadMs: number | null;
  decodeMs: number | null;
  audioDurationMs: number | null;
  audioBytes: number | null;
  bufferAvailableSec: number | null;
  adaptiveMode: RemoteAdaptiveMode | null;
  rtf: number | null;
  playbackSpeed: number | null;
  effectiveRtf: number | null;
  rtfClassification: RemoteRtfClassification | null;
  interFragmentSilenceMs: number | null;
  plannedPauseMs: number | null;
  involuntarySilenceMs: number | null;
  fragmentChars: number | null;
  connectionReused: boolean | null;
  schemaReused: boolean | null;
  reconnectCount: number;
  cacheHit: boolean;
  prefetched: boolean;
  prefetchedUsed: boolean;
  bufferUnderrun: boolean;
  seamlessTransition: boolean;
  stale: boolean;
  retryCount: number;
  cancelled: boolean;
  physicalRequestId?: string | null;
  logicalFragmentId?: string | null;
  promotedPrefetch?: boolean;
  isInitialSessionStart?: boolean;
  errorCode: RemoteTTSErrorCode | null;
  recordedAt: string;
}

export interface RemotePerformanceSummary {
  windowSize: number;
  validSampleCount: number;
  avgRtf: number | null;
  medianRtf: number | null;
  p95Rtf: number | null;
  rtfStdDev: number | null;
  rtfClassification: RemoteRtfClassification | null;
  avgEffectiveRtf: number | null;
  medianEffectiveRtf: number | null;
  effectiveRtfClassification: RemoteRtfClassification | null;
  medianTimeToFirstAudioMs: number | null;
  p95TimeToFirstAudioMs: number | null;
  avgFragmentChars: number | null;
  medianFragmentChars: number | null;
  maxFragmentChars: number | null;
  avgAudioDurationMs: number | null;
  avgInterFragmentSilenceMs: number | null;
  avgPlannedPauseMs: number | null;
  avgInvoluntarySilenceMs: number | null;
  cacheHitRatePercent: number | null;
}

export interface RemoteProviderVoiceStats {
  providerId: string;
  providerVersion: string;
  voiceId: string;
  totalRequests: number;
  cacheHits: number;
  cacheMisses: number;
  cacheHitRatePercent: number | null;
  prefetchSuccesses: number;
  errorsCount: number;
  retriesCount: number;
  reconnectsCount: number;
  voluntaryCancellations: number;
  avgTextPrepMs: number | null;
  avgProviderInitMs: number | null;
  avgConnectionMs: number | null;
  avgSchemaInspectionMs: number | null;
  avgTotalRequestMs: number | null;
  avgTimeToFirstAudioMs: number | null;
  medianTimeToFirstAudioMs: number | null;
  avgSynthesisMs: number | null;
  avgDownloadMs: number | null;
  avgDecodeMs: number | null;
  avgAudioDurationMs: number | null;
  avgFragmentChars: number | null;
  avgRtf: number | null;
  medianRtf: number | null;
  p95Rtf: number | null;
  rtfClassification: RemoteRtfClassification | null;
  avgEffectiveRtf: number | null;
  avgInterFragmentSilenceMs: number | null;
  avgPlannedPauseMs: number | null;
  avgInvoluntarySilenceMs: number | null;
}

export interface RemoteDiagnosticReport {
  format: 'holpdf-remote-tts-diagnostic-v1';
  holpdfVersion: string;
  generatedAt: string;
  clientEnvironment: {
    platform: string;
    browserFamily: string;
  };
  activeProviderId: string | null;
  activeProviderVersion: string | null;
  activeModelName: string | null;
  activeVoiceId: string | null;
  totals: {
    totalRequests: number;
    cacheHits: number;
    cacheMisses: number;
    cacheHitRatePercent: number | null;
    prefetchSuccesses: number;
    errorsCount: number;
    retriesCount: number;
    reconnectsCount: number;
    voluntaryCancellations: number;
    staleResultsIgnored: number;
  };
  bufferSummary: RemoteBufferSummary;
  rollingWindow: RemotePerformanceSummary;
  byProviderAndVoice: RemoteProviderVoiceStats[];
  recentEntries: RemoteDiagnosticEntry[];
  privacyNote: string;
}

export interface RemoteTTSConfig {
  providerId: string;
  hfSpaceId: string;
  hfKokoroEndpoint: string;
  remoteEnabled: boolean;
  localEnabled: boolean;
  browserEnabled: boolean;
  prefetchCount: number;
  cacheMaxItems: number;
  cacheMaxBytes: number;
  timeoutMs: number;
  holpdfTtsUrl: string;
  holpdfSpaceId: string;
}

export interface RemoteTTSConfigValidationResult {
  valid: boolean;
  config: RemoteTTSConfig;
  errors: string[];
  warnings: string[];
}
