import type { LatencyThresholdsConfig } from '../reading/readingTypes';

export type VoiceLocality = 'local' | 'remote' | 'unknown';
export type StartupLatencyClass = 'fast' | 'moderate' | 'slow' | 'critical';
export type PlaybackDiagnosticSource = 'main' | 'preview' | 'comparison';
export type CancellationReason =
  | 'user-stop'
  | 'user-pause'
  | 'voice-change'
  | 'speed-change'
  | 'document-change'
  | 'navigation'
  | 'superseded'
  | 'invalid';

export interface PlaybackDiagnosticEntry {
  id: number;
  sessionId: number | string;
  fragmentId: string;
  fragmentIndex: number;
  source: PlaybackDiagnosticSource;
  voiceId: string;
  voiceName: string;
  language: string;
  voiceLocality: VoiceLocality;
  characters: number;
  words: number;
  prepDurationMs: number;
  speakSubmittedAtMs: number;
  onStartAtMs: number | null;
  onEndAtMs: number | null;
  plannedPauseMs: number;
  plannedPauseBeforeMs: number | null;
  dispatchDelayMs: number | null;
  boundaryDeviationMs: number | null;
  engineStartupMs: number | null;
  totalEventGapMs: number | null;
  latencyClass: StartupLatencyClass | null;
  errorCode: string | null;
  cancelled: boolean;
  cancellationReason: CancellationReason | null;
  visibilityState: string;
  timingNote: string;
}

export interface DiagnosticsSummary {
  totalRecorded: number;
  remoteVoiceCount: number;
  localVoiceCount: number;
  avgStartupMs: number | null;
  maxStartupMs: number | null;
  avgDispatchDelayMs: number | null;
  avgTotalEventGapMs: number | null;
  slowStartupsCount: number;
  criticalStartupsCount: number;
  errorsCount: number;
  previewCount: number;
  cancelledCount: number;
  disclaimer: string;
}

export interface VoiceDiagnosticsHooks {
  getVoicePerformance: () => unknown;
  getVoiceRecommendations: () => unknown;
  getVoiceComparison: () => unknown;
  resetVoicePerformance: () => void;
}

const MAX_DIAGNOSTIC_ENTRIES = 200;
const MAX_TRACKED_CANCELLED = 400;
const TIMING_DISCLAIMER =
  'Web Speech event intervals (speak -> onstart / onend -> speak) do not guarantee exact acoustic silence measurement.';

function nowMs(): number {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now();
  }
  return Date.now();
}

function roundMs(value: number): number {
  return Math.round(value * 100) / 100;
}

function getVisibilityState(): string {
  if (typeof document !== 'undefined' && typeof document.visibilityState === 'string') {
    return document.visibilityState;
  }
  return 'unknown';
}

export function classifyStartupLatency(
  startupMs: number,
  thresholds: LatencyThresholdsConfig = { fastMs: 500, moderateMs: 1500, slowMs: 3000 }
): StartupLatencyClass {
  if (startupMs < thresholds.fastMs) return 'fast';
  if (startupMs < thresholds.moderateMs) return 'moderate';
  if (startupMs < thresholds.slowMs) return 'slow';
  return 'critical';
}

export class PlaybackDiagnosticsCollector {
  private entries: PlaybackDiagnosticEntry[] = [];
  private activeByKey = new Map<string, PlaybackDiagnosticEntry>();
  private consumedOrCancelledKeys = new Map<string, CancellationReason | 'completed' | 'errored'>();
  private obsoleteSessions = new Set<number | string>();
  private entrySeq = 0;

  // Strictly for main playback stream (never mutated by previews, duplicates, or cancelled events)
  private lastMainOnEndAtMs: number | null = null;
  private lastMainSessionId: number | string | null = null;
  private lastMainPlannedPauseMs: number | null = null;

  private devLogsEnabled: boolean;
  private thresholds: LatencyThresholdsConfig = {
    fastMs: 500,
    moderateMs: 1500,
    slowMs: 3000,
  };
  private voiceHooks: VoiceDiagnosticsHooks | null = null;
  private performanceResetOffsetId = 0;

  constructor() {
    let isDev = false;
    try {
      isDev = Boolean((import.meta as unknown as { env?: { DEV?: boolean } })?.env?.DEV);
    } catch {
      isDev = false;
    }
    const isTestRunner =
      typeof process !== 'undefined' &&
      Array.isArray(process.argv) &&
      process.argv.some((a) => a.includes('--test'));
    this.devLogsEnabled = isDev && !isTestRunner;
  }

  public registerVoiceHooks(hooks: VoiceDiagnosticsHooks): void {
    this.voiceHooks = hooks;
  }

  public getRegisteredVoiceHooks(): VoiceDiagnosticsHooks | null {
    return this.voiceHooks;
  }

  public getPerformanceResetOffsetId(): number {
    return this.performanceResetOffsetId;
  }

  public resetPerformanceBaseline(): void {
    this.performanceResetOffsetId = this.entrySeq;
  }

  public setDevLogging(enabled: boolean): void {
    this.devLogsEnabled = enabled;
  }

  public setThresholds(thresholds: Partial<LatencyThresholdsConfig>): void {
    this.thresholds = {
      ...this.thresholds,
      ...thresholds,
    };
  }

  private keyOf(sessionId: number | string, fragmentId: string, fragmentIndex: number): string {
    return `${sessionId}::${fragmentId}::${fragmentIndex}`;
  }

  private rememberClosedKey(
    key: string,
    status: CancellationReason | 'completed' | 'errored'
  ): void {
    if (this.consumedOrCancelledKeys.size >= MAX_TRACKED_CANCELLED) {
      const oldest = this.consumedOrCancelledKeys.keys().next().value;
      if (oldest !== undefined) {
        this.consumedOrCancelledKeys.delete(oldest);
      }
    }
    this.consumedOrCancelledKeys.set(key, status);
  }

  private isSessionInvalid(sessionId: number | string): boolean {
    if (this.obsoleteSessions.has(sessionId)) return true;
    if (
      typeof sessionId === 'number' &&
      typeof this.lastMainSessionId === 'number' &&
      sessionId < this.lastMainSessionId
    ) {
      return true;
    }
    return false;
  }

  public markSessionObsolete(
    sessionId: number | string,
    reason: CancellationReason = 'superseded'
  ): void {
    if (this.obsoleteSessions.size >= 200) {
      const oldest = this.obsoleteSessions.values().next().value;
      if (oldest !== undefined) {
        this.obsoleteSessions.delete(oldest);
      }
    }
    this.obsoleteSessions.add(sessionId);

    for (const [key, entry] of Array.from(this.activeByKey.entries())) {
      if (entry.sessionId === sessionId) {
        entry.cancelled = true;
        entry.cancellationReason = reason;
        this.activeByKey.delete(key);
        this.rememberClosedKey(key, reason);
      }
    }
  }

  public markCancelled(
    sessionId: number | string,
    fragmentId: string,
    fragmentIndex: number,
    reason: CancellationReason = 'user-stop'
  ): void {
    const key = this.keyOf(sessionId, fragmentId, fragmentIndex);
    const entry = this.activeByKey.get(key);
    if (entry) {
      entry.cancelled = true;
      entry.cancellationReason = reason;
      this.activeByKey.delete(key);
    }
    this.rememberClosedKey(key, reason);
  }

  public recordSpeakSubmitted(input: {
    sessionId: number | string;
    fragmentId: string;
    fragmentIndex: number;
    source?: PlaybackDiagnosticSource;
    voiceId?: string;
    voiceName: string;
    language: string;
    voiceLocality: VoiceLocality;
    characters: number;
    words: number;
    prepDurationMs: number;
    plannedPauseMs: number;
    plannedPauseBeforeMs?: number | null;
    submittedAtMs?: number;
  }): PlaybackDiagnosticEntry {
    const source: PlaybackDiagnosticSource = input.source ?? 'main';
    const submittedAt = input.submittedAtMs ?? nowMs();
    const isMain = source === 'main';

    const sameMainSession =
      isMain && this.lastMainSessionId !== null && this.lastMainSessionId === input.sessionId;
    const dispatchDelayMs =
      sameMainSession && this.lastMainOnEndAtMs !== null
        ? Math.max(0, roundMs(submittedAt - this.lastMainOnEndAtMs))
        : null;

    const plannedPauseBeforeMs = isMain
      ? input.plannedPauseBeforeMs !== undefined && input.plannedPauseBeforeMs !== null
        ? Math.max(0, Math.round(input.plannedPauseBeforeMs))
        : sameMainSession && this.lastMainPlannedPauseMs !== null
        ? this.lastMainPlannedPauseMs
        : null
      : null;

    const boundaryDeviationMs =
      dispatchDelayMs !== null && plannedPauseBeforeMs !== null
        ? roundMs(dispatchDelayMs - plannedPauseBeforeMs)
        : null;

    this.entrySeq += 1;
    const entry: PlaybackDiagnosticEntry = {
      id: this.entrySeq,
      sessionId: input.sessionId,
      fragmentId: input.fragmentId,
      fragmentIndex: input.fragmentIndex,
      source,
      voiceId: input.voiceId || input.voiceName || 'default',
      voiceName: input.voiceName || 'Unknown',
      language: input.language || 'fr-FR',
      voiceLocality: input.voiceLocality,
      characters: input.characters,
      words: input.words,
      prepDurationMs: roundMs(Math.max(0, input.prepDurationMs)),
      speakSubmittedAtMs: roundMs(submittedAt),
      onStartAtMs: null,
      onEndAtMs: null,
      plannedPauseMs: Math.max(0, Math.round(input.plannedPauseMs)),
      plannedPauseBeforeMs,
      dispatchDelayMs,
      boundaryDeviationMs,
      engineStartupMs: null,
      totalEventGapMs: null,
      latencyClass: null,
      errorCode: null,
      cancelled: false,
      cancellationReason: null,
      visibilityState: getVisibilityState(),
      timingNote: TIMING_DISCLAIMER,
    };

    const key = this.keyOf(input.sessionId, input.fragmentId, input.fragmentIndex);
    this.consumedOrCancelledKeys.delete(key);

    const invalidSession = this.isSessionInvalid(input.sessionId);
    if (invalidSession) {
      entry.cancelled = true;
      entry.cancellationReason = 'superseded';
      this.rememberClosedKey(key, 'superseded');
    } else {
      if (isMain) {
        this.lastMainSessionId = input.sessionId;
      }
      this.activeByKey.set(key, entry);
    }

    if (this.entries.length >= MAX_DIAGNOSTIC_ENTRIES) {
      this.entries.shift();
    }
    this.entries.push(entry);
    return entry;
  }

  public recordOnStart(
    sessionId: number | string,
    fragmentId: string,
    fragmentIndex: number,
    atMs?: number
  ): PlaybackDiagnosticEntry | null {
    const key = this.keyOf(sessionId, fragmentId, fragmentIndex);
    if (this.isSessionInvalid(sessionId) || this.consumedOrCancelledKeys.has(key)) {
      return null;
    }

    const entry = this.activeByKey.get(key);
    if (!entry || entry.cancelled || entry.onStartAtMs !== null || entry.onEndAtMs !== null) {
      return null;
    }

    const startTime = atMs ?? nowMs();
    entry.onStartAtMs = roundMs(startTime);
    entry.engineStartupMs = Math.max(0, roundMs(startTime - entry.speakSubmittedAtMs));
    entry.latencyClass = classifyStartupLatency(entry.engineStartupMs, this.thresholds);
    entry.totalEventGapMs =
      entry.dispatchDelayMs !== null
        ? roundMs(entry.dispatchDelayMs + entry.engineStartupMs)
        : entry.engineStartupMs;
    entry.visibilityState = getVisibilityState();

    this.emitLogIfEnabled(entry);
    return entry;
  }

  public recordOnEnd(
    sessionId: number | string,
    fragmentId: string,
    fragmentIndex: number,
    atMs?: number
  ): PlaybackDiagnosticEntry | null {
    const key = this.keyOf(sessionId, fragmentId, fragmentIndex);
    if (this.isSessionInvalid(sessionId) || this.consumedOrCancelledKeys.has(key)) {
      return null;
    }

    const entry = this.activeByKey.get(key);
    // Validate existence and state BEFORE updating global main timeline references
    if (!entry || entry.cancelled || entry.onEndAtMs !== null || entry.errorCode !== null) {
      return null;
    }

    const endTime = atMs ?? nowMs();
    entry.onEndAtMs = roundMs(endTime);
    entry.visibilityState = getVisibilityState();
    this.activeByKey.delete(key);
    this.rememberClosedKey(key, 'completed');

    if (entry.source === 'main') {
      this.lastMainOnEndAtMs = endTime;
      this.lastMainSessionId = sessionId;
      this.lastMainPlannedPauseMs = entry.plannedPauseMs;
    }

    return entry;
  }

  public recordOnError(
    sessionId: number | string,
    fragmentId: string,
    fragmentIndex: number,
    errorCode: string
  ): PlaybackDiagnosticEntry | null {
    const key = this.keyOf(sessionId, fragmentId, fragmentIndex);
    if (this.isSessionInvalid(sessionId) || this.consumedOrCancelledKeys.has(key)) {
      return null;
    }

    const entry = this.activeByKey.get(key);
    if (!entry || entry.cancelled || entry.onEndAtMs !== null || entry.errorCode !== null) {
      return null;
    }

    entry.errorCode = errorCode;
    entry.visibilityState = getVisibilityState();
    this.activeByKey.delete(key);
    this.rememberClosedKey(key, 'errored');
    this.emitLogIfEnabled(entry);
    return entry;
  }

  public resetTimeline(): void {
    this.lastMainOnEndAtMs = null;
    this.lastMainSessionId = null;
    this.lastMainPlannedPauseMs = null;
    this.activeByKey.clear();
  }

  public clear(): void {
    this.entries = [];
    this.consumedOrCancelledKeys.clear();
    this.obsoleteSessions.clear();
    this.performanceResetOffsetId = 0;
    this.resetTimeline();
  }

  public getEntries(filter?: {
    source?: PlaybackDiagnosticSource;
    includeCancelled?: boolean;
  }): PlaybackDiagnosticEntry[] {
    return this.entries
      .filter((e) => {
        if (filter?.source && e.source !== filter.source) return false;
        if (filter?.includeCancelled === false && e.cancelled) return false;
        return true;
      })
      .map((e) => ({ ...e }));
  }

  public getSummary(sourceFilter: PlaybackDiagnosticSource = 'main'): DiagnosticsSummary {
    const scoped = this.entries.filter((e) => e.source === sourceFilter);
    const startups = scoped
      .map((e) => e.engineStartupMs)
      .filter((v): v is number => v !== null);
    const dispatches = scoped
      .map((e) => e.dispatchDelayMs)
      .filter((v): v is number => v !== null);
    const gaps = scoped
      .map((e) => e.totalEventGapMs)
      .filter((v): v is number => v !== null);

    const avg = (arr: number[]) =>
      arr.length > 0 ? roundMs(arr.reduce((s, x) => s + x, 0) / arr.length) : null;

    return {
      totalRecorded: scoped.length,
      remoteVoiceCount: scoped.filter((e) => e.voiceLocality === 'remote').length,
      localVoiceCount: scoped.filter((e) => e.voiceLocality === 'local').length,
      avgStartupMs: avg(startups),
      maxStartupMs: startups.length > 0 ? Math.max(...startups) : null,
      avgDispatchDelayMs: avg(dispatches),
      avgTotalEventGapMs: avg(gaps),
      slowStartupsCount: scoped.filter((e) => e.latencyClass === 'slow').length,
      criticalStartupsCount: scoped.filter((e) => e.latencyClass === 'critical').length,
      errorsCount: scoped.filter((e) => e.errorCode !== null && !e.cancelled).length,
      previewCount: this.entries.filter((e) => e.source !== 'main').length,
      cancelledCount: scoped.filter((e) => e.cancelled).length,
      disclaimer: TIMING_DISCLAIMER,
    };
  }

  public formatEntryLog(entry: PlaybackDiagnosticEntry): string {
    return [
      '[Holpdf Audio Diagnostics]',
      `source: ${entry.source}`,
      `voice: ${entry.voiceName} (${entry.voiceLocality})`,
      `fragment: ${entry.fragmentIndex}`,
      `characters: ${entry.characters}`,
      `words: ${entry.words}`,
      `prepDurationMs: ${entry.prepDurationMs}`,
      `plannedPauseMs: ${entry.plannedPauseMs}`,
      `plannedPauseBeforeMs: ${entry.plannedPauseBeforeMs ?? 'n/a'}`,
      `dispatchDelayMs: ${entry.dispatchDelayMs ?? 'n/a'}`,
      `boundaryDeviationMs: ${entry.boundaryDeviationMs ?? 'n/a'}`,
      `engineStartupMs: ${entry.engineStartupMs ?? 'n/a'}`,
      `totalEventGapMs: ${entry.totalEventGapMs ?? 'n/a'}`,
      `latencyClass: ${entry.latencyClass ?? 'n/a'}`,
      `visibility: ${entry.visibilityState}`,
      ...(entry.cancelled ? [`cancelled: ${entry.cancellationReason || 'yes'}`] : []),
      ...(entry.errorCode ? [`errorCode: ${entry.errorCode}`] : []),
    ].join('\n');
  }

  public exportReport(): {
    summary: DiagnosticsSummary;
    entries: PlaybackDiagnosticEntry[];
  } {
    return {
      summary: this.getSummary('main'),
      entries: this.getEntries(),
    };
  }

  private emitLogIfEnabled(entry: PlaybackDiagnosticEntry): void {
    if (!this.devLogsEnabled) return;
    console.info(this.formatEntryLog(entry));
  }
}

export const playbackDiagnostics = new PlaybackDiagnosticsCollector();

if (typeof globalThis !== 'undefined') {
  try {
    (globalThis as Record<string, unknown>).__HOLPDF_AUDIO_DIAGNOSTICS__ = {
      getEntries: () => playbackDiagnostics.getEntries(),
      getSummary: () => playbackDiagnostics.getSummary(),
      exportReport: () => playbackDiagnostics.exportReport(),
      setDevLogging: (enabled: boolean) => playbackDiagnostics.setDevLogging(enabled),
      clear: () => playbackDiagnostics.clear(),
      getVoicePerformance: () => playbackDiagnostics.getRegisteredVoiceHooks()?.getVoicePerformance() ?? {},
      getVoiceRecommendations: () => playbackDiagnostics.getRegisteredVoiceHooks()?.getVoiceRecommendations() ?? null,
      getVoiceComparison: () => playbackDiagnostics.getRegisteredVoiceHooks()?.getVoiceComparison() ?? null,
      resetVoicePerformance: () => {
        playbackDiagnostics.getRegisteredVoiceHooks()?.resetVoicePerformance();
      },
    };
  } catch {
    // Ignore global attachment errors
  }
}
