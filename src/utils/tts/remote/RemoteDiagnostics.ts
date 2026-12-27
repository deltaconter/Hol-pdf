import type {
  RemoteDiagnosticEntry,
  RemoteDiagnosticReport,
  RemoteProviderVoiceStats,
  RemoteTTSErrorCode,
} from './RemoteTypes';

const MAX_REMOTE_DIAGNOSTIC_ENTRIES = 200;
export const REMOTE_DIAGNOSTIC_FILENAME = 'Holpdf_Remote_TTS_Diagnostic.json';

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function avg(values: number[]): number | null {
  if (values.length === 0) return null;
  return round2(values.reduce((sum, v) => sum + v, 0) / values.length);
}

/**
 * Anonymized remote TTS diagnostics collector.
 *
 * Strictly isolated from Web Speech browser voice metrics.
 * NEVER stores PDF content, text excerpts, document titles, user emails, or secrets.
 */
export class RemoteDiagnosticsCollector {
  private entries: RemoteDiagnosticEntry[] = [];
  private seq = 0;
  private activeProviderId: string | null = null;
  private activeProviderVersion: string | null = null;
  private lastPlaybackEndAtMs: number | null = null;

  public setActiveProvider(id: string | null, version: string | null): void {
    this.activeProviderId = id;
    this.activeProviderVersion = version;
  }

  public recordPlaybackEnded(atMs?: number): void {
    const now =
      atMs ??
      (typeof performance !== 'undefined' && typeof performance.now === 'function'
        ? performance.now()
        : Date.now());
    this.lastPlaybackEndAtMs = now;
  }

  public consumeInterFragmentSilenceMs(startedAtMs?: number): number | null {
    if (this.lastPlaybackEndAtMs === null) return null;
    const now =
      startedAtMs ??
      (typeof performance !== 'undefined' && typeof performance.now === 'function'
        ? performance.now()
        : Date.now());
    const delta = Math.max(0, round2(now - this.lastPlaybackEndAtMs));
    this.lastPlaybackEndAtMs = null;
    return delta;
  }

  public resetTimeline(): void {
    this.lastPlaybackEndAtMs = null;
  }

  public record(input: {
    providerId: string;
    providerVersion: string;
    voiceId: string;
    language: string;
    connectionMs?: number | null;
    timeToFirstAudioMs?: number | null;
    synthesisMs?: number | null;
    downloadMs?: number | null;
    decodeMs?: number | null;
    audioDurationMs?: number | null;
    interFragmentSilenceMs?: number | null;
    cacheHit?: boolean;
    prefetched?: boolean;
    retryCount?: number;
    cancelled?: boolean;
    errorCode?: RemoteTTSErrorCode | null;
  }): RemoteDiagnosticEntry {
    this.seq += 1;

    const synthesisMs =
      typeof input.synthesisMs === 'number' && Number.isFinite(input.synthesisMs)
        ? Math.max(0, round2(input.synthesisMs))
        : null;
    const audioDurationMs =
      typeof input.audioDurationMs === 'number' && Number.isFinite(input.audioDurationMs)
        ? Math.max(0, round2(input.audioDurationMs))
        : null;

    const rtf =
      synthesisMs !== null && audioDurationMs !== null && audioDurationMs > 0
        ? round2(synthesisMs / audioDurationMs)
        : null;

    const entry: RemoteDiagnosticEntry = {
      id: this.seq,
      providerId: input.providerId,
      providerVersion: input.providerVersion,
      voiceId: input.voiceId,
      language: input.language,
      connectionMs:
        typeof input.connectionMs === 'number' && Number.isFinite(input.connectionMs)
          ? Math.max(0, round2(input.connectionMs))
          : null,
      timeToFirstAudioMs:
        typeof input.timeToFirstAudioMs === 'number' &&
        Number.isFinite(input.timeToFirstAudioMs)
          ? Math.max(0, round2(input.timeToFirstAudioMs))
          : null,
      synthesisMs,
      downloadMs:
        typeof input.downloadMs === 'number' && Number.isFinite(input.downloadMs)
          ? Math.max(0, round2(input.downloadMs))
          : null,
      decodeMs:
        typeof input.decodeMs === 'number' && Number.isFinite(input.decodeMs)
          ? Math.max(0, round2(input.decodeMs))
          : null,
      audioDurationMs,
      rtf,
      interFragmentSilenceMs:
        typeof input.interFragmentSilenceMs === 'number' &&
        Number.isFinite(input.interFragmentSilenceMs)
          ? Math.max(0, round2(input.interFragmentSilenceMs))
          : null,
      cacheHit: Boolean(input.cacheHit),
      prefetched: Boolean(input.prefetched),
      retryCount: Math.max(0, Math.trunc(input.retryCount ?? 0)),
      cancelled: Boolean(input.cancelled),
      errorCode: input.errorCode ?? null,
      recordedAt: new Date().toISOString(),
    };

    if (this.entries.length >= MAX_REMOTE_DIAGNOSTIC_ENTRIES) {
      this.entries.shift();
    }
    this.entries.push(entry);
    return entry;
  }

  public getEntries(): RemoteDiagnosticEntry[] {
    return this.entries.map((e) => ({ ...e }));
  }

  public getStatsByProviderAndVoice(): RemoteProviderVoiceStats[] {
    const groups = new Map<string, RemoteDiagnosticEntry[]>();
    for (const entry of this.entries) {
      const key = `${entry.providerId}::${entry.providerVersion}::${entry.voiceId}`;
      const list = groups.get(key);
      if (list) list.push(entry);
      else groups.set(key, [entry]);
    }

    const stats: RemoteProviderVoiceStats[] = [];
    for (const items of groups.values()) {
      const first = items[0];
      const nums = (picker: (e: RemoteDiagnosticEntry) => number | null) =>
        items.map(picker).filter((v): v is number => v !== null);

      stats.push({
        providerId: first.providerId,
        providerVersion: first.providerVersion,
        voiceId: first.voiceId,
        totalRequests: items.length,
        cacheHits: items.filter((e) => e.cacheHit).length,
        cacheMisses: items.filter((e) => !e.cacheHit && !e.prefetched).length,
        prefetchSuccesses: items.filter((e) => e.prefetched && !e.errorCode && !e.cancelled).length,
        errorsCount: items.filter((e) => e.errorCode !== null && !e.cancelled).length,
        retriesCount: items.reduce((s, e) => s + e.retryCount, 0),
        voluntaryCancellations: items.filter((e) => e.cancelled).length,
        avgConnectionMs: avg(nums((e) => e.connectionMs)),
        avgTimeToFirstAudioMs: avg(nums((e) => e.timeToFirstAudioMs)),
        avgSynthesisMs: avg(nums((e) => e.synthesisMs)),
        avgDownloadMs: avg(nums((e) => e.downloadMs)),
        avgDecodeMs: avg(nums((e) => e.decodeMs)),
        avgAudioDurationMs: avg(nums((e) => e.audioDurationMs)),
        avgRtf: avg(nums((e) => e.rtf)),
        avgInterFragmentSilenceMs: avg(nums((e) => e.interFragmentSilenceMs)),
      });
    }

    return stats;
  }

  public exportReport(): RemoteDiagnosticReport {
    const totals = {
      totalRequests: this.entries.length,
      cacheHits: this.entries.filter((e) => e.cacheHit).length,
      cacheMisses: this.entries.filter((e) => !e.cacheHit && !e.prefetched).length,
      prefetchSuccesses: this.entries.filter((e) => e.prefetched && !e.errorCode && !e.cancelled)
        .length,
      errorsCount: this.entries.filter((e) => e.errorCode !== null && !e.cancelled).length,
      retriesCount: this.entries.reduce((s, e) => s + e.retryCount, 0),
      voluntaryCancellations: this.entries.filter((e) => e.cancelled).length,
    };

    return {
      format: 'holpdf-remote-tts-diagnostic-v1',
      generatedAt: new Date().toISOString(),
      activeProviderId: this.activeProviderId,
      activeProviderVersion: this.activeProviderVersion,
      totals,
      byProviderAndVoice: this.getStatsByProviderAndVoice(),
      recentEntries: this.getEntries(),
      privacyNote:
        'Rapport anonymisé : aucun contenu de PDF, aucun extrait, aucun nom de document, aucun identifiant de compte et aucun secret ne sont inclus.',
    };
  }

  public downloadReportJson(): boolean {
    if (typeof document === 'undefined' || typeof Blob === 'undefined' || typeof URL === 'undefined') {
      return false;
    }
    try {
      const json = JSON.stringify(this.exportReport(), null, 2);
      const blob = new Blob([json], { type: 'application/json;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = REMOTE_DIAGNOSTIC_FILENAME;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => {
        try {
          URL.revokeObjectURL(url);
        } catch {
          // ignore
        }
      }, 1000);
      return true;
    } catch {
      return false;
    }
  }

  public clear(): void {
    this.entries = [];
    this.lastPlaybackEndAtMs = null;
  }
}

export const remoteDiagnostics = new RemoteDiagnosticsCollector();

if (typeof globalThis !== 'undefined') {
  try {
    (globalThis as Record<string, unknown>).__HOLPDF_REMOTE_TTS_DIAGNOSTICS__ = {
      exportReport: () => remoteDiagnostics.exportReport(),
      downloadReportJson: () => remoteDiagnostics.downloadReportJson(),
      getStats: () => remoteDiagnostics.getStatsByProviderAndVoice(),
      getEntries: () => remoteDiagnostics.getEntries(),
      clear: () => remoteDiagnostics.clear(),
    };
  } catch {
    // Ignore global attachment errors
  }
}
