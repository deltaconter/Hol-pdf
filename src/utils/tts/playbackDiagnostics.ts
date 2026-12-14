import type { LatencyThresholdsConfig } from '../reading/readingTypes';

export type VoiceLocality = 'local' | 'remote' | 'unknown';
export type StartupLatencyClass = 'fast' | 'moderate' | 'slow' | 'critical';

export interface PlaybackDiagnosticEntry {
  id: number;
  sessionId: number | string;
  fragmentId: string;
  fragmentIndex: number;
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
  dispatchDelayMs: number | null;
  engineStartupMs: number | null;
  totalEventGapMs: number | null;
  latencyClass: StartupLatencyClass | null;
  errorCode: string | null;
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
  disclaimer: string;
}

const MAX_DIAGNOSTIC_ENTRIES = 200;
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
  private entrySeq = 0;
  private lastOnEndAtMs: number | null = null;
  private lastSessionId: number | string | null = null;
  private devLogsEnabled: boolean;
  private thresholds: LatencyThresholdsConfig = {
    fastMs: 500,
    moderateMs: 1500,
    slowMs: 3000,
  };

  constructor() {
    let isDev = false;
    try {
      isDev = Boolean((import.meta as unknown as { env?: { DEV?: boolean } })?.env?.DEV);
    } catch {
      isDev = false;
    }
    // Keep console quiet by default under node:test unless explicitly enabled
    const isTestRunner =
      typeof process !== 'undefined' &&
      Array.isArray(process.argv) &&
      process.argv.some((a) => a.includes('--test'));
    this.devLogsEnabled = isDev && !isTestRunner;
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

  public recordSpeakSubmitted(input: {
    sessionId: number | string;
    fragmentId: string;
    fragmentIndex: number;
    voiceName: string;
    language: string;
    voiceLocality: VoiceLocality;
    characters: number;
    words: number;
    prepDurationMs: number;
    plannedPauseMs: number;
    submittedAtMs?: number;
  }): PlaybackDiagnosticEntry {
    const submittedAt = input.submittedAtMs ?? nowMs();
    const sameSession = this.lastSessionId !== null && this.lastSessionId === input.sessionId;
    const dispatchDelayMs =
      sameSession && this.lastOnEndAtMs !== null
        ? Math.max(0, roundMs(submittedAt - this.lastOnEndAtMs))
        : null;

    this.entrySeq += 1;
    const entry: PlaybackDiagnosticEntry = {
      id: this.entrySeq,
      sessionId: input.sessionId,
      fragmentId: input.fragmentId,
      fragmentIndex: input.fragmentIndex,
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
      dispatchDelayMs,
      engineStartupMs: null,
      totalEventGapMs: null,
      latencyClass: null,
      errorCode: null,
      visibilityState: getVisibilityState(),
      timingNote: TIMING_DISCLAIMER,
    };

    this.lastSessionId = input.sessionId;
    this.activeByKey.set(this.keyOf(input.sessionId, input.fragmentId, input.fragmentIndex), entry);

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
    const entry = this.activeByKey.get(this.keyOf(sessionId, fragmentId, fragmentIndex));
    if (!entry) return null;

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
    const endTime = atMs ?? nowMs();
    this.lastOnEndAtMs = endTime;
    this.lastSessionId = sessionId;

    const key = this.keyOf(sessionId, fragmentId, fragmentIndex);
    const entry = this.activeByKey.get(key);
    if (!entry) return null;

    entry.onEndAtMs = roundMs(endTime);
    entry.visibilityState = getVisibilityState();
    this.activeByKey.delete(key);
    return entry;
  }

  public recordOnError(
    sessionId: number | string,
    fragmentId: string,
    fragmentIndex: number,
    errorCode: string
  ): PlaybackDiagnosticEntry | null {
    const key = this.keyOf(sessionId, fragmentId, fragmentIndex);
    const entry = this.activeByKey.get(key);
    if (!entry) return null;

    entry.errorCode = errorCode;
    entry.visibilityState = getVisibilityState();
    this.activeByKey.delete(key);
    this.emitLogIfEnabled(entry);
    return entry;
  }

  public resetTimeline(): void {
    this.lastOnEndAtMs = null;
    this.lastSessionId = null;
    this.activeByKey.clear();
  }

  public clear(): void {
    this.entries = [];
    this.resetTimeline();
  }

  public getEntries(): PlaybackDiagnosticEntry[] {
    return this.entries.map((e) => ({ ...e }));
  }

  public getSummary(): DiagnosticsSummary {
    const startups = this.entries
      .map((e) => e.engineStartupMs)
      .filter((v): v is number => v !== null);
    const dispatches = this.entries
      .map((e) => e.dispatchDelayMs)
      .filter((v): v is number => v !== null);
    const gaps = this.entries
      .map((e) => e.totalEventGapMs)
      .filter((v): v is number => v !== null);

    const avg = (arr: number[]) =>
      arr.length > 0 ? roundMs(arr.reduce((s, x) => s + x, 0) / arr.length) : null;

    return {
      totalRecorded: this.entries.length,
      remoteVoiceCount: this.entries.filter((e) => e.voiceLocality === 'remote').length,
      localVoiceCount: this.entries.filter((e) => e.voiceLocality === 'local').length,
      avgStartupMs: avg(startups),
      maxStartupMs: startups.length > 0 ? Math.max(...startups) : null,
      avgDispatchDelayMs: avg(dispatches),
      avgTotalEventGapMs: avg(gaps),
      slowStartupsCount: this.entries.filter((e) => e.latencyClass === 'slow').length,
      criticalStartupsCount: this.entries.filter((e) => e.latencyClass === 'critical').length,
      errorsCount: this.entries.filter((e) => e.errorCode !== null).length,
      disclaimer: TIMING_DISCLAIMER,
    };
  }

  public formatEntryLog(entry: PlaybackDiagnosticEntry): string {
    return [
      '[Holpdf Audio Diagnostics]',
      `voice: ${entry.voiceName} (${entry.voiceLocality})`,
      `fragment: ${entry.fragmentIndex}`,
      `characters: ${entry.characters}`,
      `words: ${entry.words}`,
      `prepDurationMs: ${entry.prepDurationMs}`,
      `plannedPauseMs: ${entry.plannedPauseMs}`,
      `dispatchDelayMs: ${entry.dispatchDelayMs ?? 'n/a'}`,
      `engineStartupMs: ${entry.engineStartupMs ?? 'n/a'}`,
      `totalEventGapMs: ${entry.totalEventGapMs ?? 'n/a'}`,
      `latencyClass: ${entry.latencyClass ?? 'n/a'}`,
      `visibility: ${entry.visibilityState}`,
      ...(entry.errorCode ? [`errorCode: ${entry.errorCode}`] : []),
    ].join('\n');
  }

  public exportReport(): {
    summary: DiagnosticsSummary;
    entries: PlaybackDiagnosticEntry[];
  } {
    return {
      summary: this.getSummary(),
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
    };
  } catch {
    // Ignore global attachment errors
  }
}
