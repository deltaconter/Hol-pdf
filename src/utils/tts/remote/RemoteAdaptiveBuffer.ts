import type {
  RemoteAdaptiveMode,
  RemoteBufferConfig,
  RemoteStartupStrategy,
} from './RemoteTypes';

/**
 * Default experimental adaptive buffer limits for Phase 4.4.3.
 * All durations are expressed in playback-adjusted seconds (real audio duration / playbackSpeed).
 */
export const DEFAULT_REMOTE_BUFFER_CONFIG: RemoteBufferConfig = {
  autoPreparationEnabled: true,
  minBufferSec: 8,
  targetBufferSec: 20,
  maxBufferSec: 30,
  maxPrefetchFragments: 4,
  maxMemoryBytes: 24 * 1024 * 1024,
  minReliableSamples: 3,
  hysteresisMargin: 0.08,
  modeCooldownSamples: 2,
  startupAdditionalWaitMaxMs: 5000,
  autoPrepareTargetFragments: 2,
  autoPrepareTargetSec: 12,
  statsRetentionMs: 7 * 24 * 60 * 60 * 1000,
};

export interface AdaptiveEvaluationInput {
  validSampleCount: number;
  medianEffectiveRtf: number | null;
  rtfStdDev: number | null;
  /** Number of recent network/quota/timeout/5xx errors in the sliding window */
  recentErrorCount: number;
  /** Number of recent observations recorded (errors + valid syntheses) */
  observationCount: number;
}

export interface AdaptiveEvaluationResult {
  mode: RemoteAdaptiveMode;
  startupStrategy: RemoteStartupStrategy;
  startupTargetFragments: number;
  startupTargetSec: number;
  startupAdditionalWaitMaxMs: number;
  targetBufferSec: number;
  resumeBufferThresholdSec: number;
  preferredFragmentScale: 'normal' | 'longer';
  unstableNetwork: boolean;
}

export interface ShouldPrefetchInput {
  /** Remaining playback-adjusted seconds of the currently playing fragment */
  currentFragmentRemainingSec: number;
  /** Playback-adjusted seconds of consecutive READY upcoming fragments (strictly excludes current & in-flight) */
  futureReadyAudioSec: number;
  /** Optional combined playable seconds (defaults to currentFragmentRemainingSec + futureReadyAudioSec) */
  availableBufferSec?: number;
  bufferedFragmentCount: number;
  memoryUsedBytes: number;
  hasMoreCandidates: boolean;
  currentlyPausedByReserve: boolean;
  targetBufferSec: number;
  resumeBufferThresholdSec: number;
}

export function normalizeBufferConfig(
  overrides?: Partial<RemoteBufferConfig>
): RemoteBufferConfig {
  const autoPreparationEnabled =
    overrides?.autoPreparationEnabled ?? DEFAULT_REMOTE_BUFFER_CONFIG.autoPreparationEnabled;
  const minBufferSec = Math.max(
    1,
    Math.min(60, overrides?.minBufferSec ?? DEFAULT_REMOTE_BUFFER_CONFIG.minBufferSec)
  );
  const maxBufferSec = Math.max(
    minBufferSec,
    Math.min(90, overrides?.maxBufferSec ?? DEFAULT_REMOTE_BUFFER_CONFIG.maxBufferSec)
  );
  const targetBufferSec = Math.max(
    minBufferSec,
    Math.min(maxBufferSec, overrides?.targetBufferSec ?? DEFAULT_REMOTE_BUFFER_CONFIG.targetBufferSec)
  );
  const maxPrefetchFragments = Math.max(
    0,
    Math.min(
      4,
      Math.trunc(overrides?.maxPrefetchFragments ?? DEFAULT_REMOTE_BUFFER_CONFIG.maxPrefetchFragments)
    )
  );
  const maxMemoryBytes = Math.max(
    64 * 1024,
    Math.trunc(overrides?.maxMemoryBytes ?? DEFAULT_REMOTE_BUFFER_CONFIG.maxMemoryBytes)
  );
  const minReliableSamples = Math.max(
    1,
    Math.min(
      15,
      Math.trunc(overrides?.minReliableSamples ?? DEFAULT_REMOTE_BUFFER_CONFIG.minReliableSamples)
    )
  );
  const hysteresisMargin = Math.max(
    0.02,
    Math.min(0.3, overrides?.hysteresisMargin ?? DEFAULT_REMOTE_BUFFER_CONFIG.hysteresisMargin)
  );
  const modeCooldownSamples = Math.max(
    0,
    Math.min(
      10,
      Math.trunc(overrides?.modeCooldownSamples ?? DEFAULT_REMOTE_BUFFER_CONFIG.modeCooldownSamples)
    )
  );
  const startupAdditionalWaitMaxMs = Math.max(
    0,
    Math.min(
      10_000,
      Math.trunc(
        overrides?.startupAdditionalWaitMaxMs ??
          DEFAULT_REMOTE_BUFFER_CONFIG.startupAdditionalWaitMaxMs
      )
    )
  );
  const autoPrepareTargetFragments = Math.max(
    1,
    Math.min(
      4,
      Math.trunc(
        overrides?.autoPrepareTargetFragments ??
          DEFAULT_REMOTE_BUFFER_CONFIG.autoPrepareTargetFragments
      )
    )
  );
  const autoPrepareTargetSec = Math.max(
    4,
    Math.min(
      maxBufferSec,
      overrides?.autoPrepareTargetSec ?? DEFAULT_REMOTE_BUFFER_CONFIG.autoPrepareTargetSec
    )
  );
  const statsRetentionMs = Math.max(
    60_000,
    Math.trunc(overrides?.statsRetentionMs ?? DEFAULT_REMOTE_BUFFER_CONFIG.statsRetentionMs)
  );

  return {
    autoPreparationEnabled,
    minBufferSec,
    targetBufferSec,
    maxBufferSec,
    maxPrefetchFragments,
    maxMemoryBytes,
    minReliableSamples,
    hysteresisMargin,
    modeCooldownSamples,
    startupAdditionalWaitMaxMs,
    autoPrepareTargetFragments,
    autoPrepareTargetSec,
    statsRetentionMs,
  };
}

/**
 * Autonomous adaptive buffer controller driven by rolling median effective RTF and network stability.
 *
 * Implements 3 stabilized modes & startup strategies with minimum sample gating, hysteresis, and cooldown:
 * - 'fluid' / 'fluid':          effective RTF durably < 0.8 and stable → start immediately on 1st fragment.
 * - 'cautious' / 'balanced':    effective RTF 0.8..1.0 or unstable → bounded startup cushion (max 2.5s extra) + enlarged reserve.
 * - 'prepare' / 'auto-prepare': effective RTF durably > 1.0 → autonomous prep targeting 2 fragments or 10–15s (max 5s extra, never 30s wait).
 */
export class RemoteAdaptiveController {
  private config: RemoteBufferConfig;
  private mode: RemoteAdaptiveMode = 'fluid';
  private lastModeChangeAtObs = 0;

  constructor(overrides?: Partial<RemoteBufferConfig>) {
    this.config = normalizeBufferConfig(overrides);
  }

  public getConfig(): RemoteBufferConfig {
    return { ...this.config };
  }

  public setConfig(overrides?: Partial<RemoteBufferConfig>): void {
    this.config = normalizeBufferConfig({ ...this.config, ...overrides });
  }

  public getMode(): RemoteAdaptiveMode {
    return this.mode;
  }

  public reset(): void {
    this.mode = 'fluid';
    this.lastModeChangeAtObs = 0;
  }

  public evaluate(input: AdaptiveEvaluationInput): AdaptiveEvaluationResult {
    const {
      validSampleCount,
      medianEffectiveRtf,
      rtfStdDev,
      recentErrorCount,
      observationCount,
    } = input;

    const unstableNetwork =
      recentErrorCount >= 1 ||
      (rtfStdDev !== null && Number.isFinite(rtfStdDev) && rtfStdDev >= 0.25);

    const hasReliableSamples = validSampleCount >= this.config.minReliableSamples;
    const canSwitchMode =
      observationCount - this.lastModeChangeAtObs >= this.config.modeCooldownSamples ||
      this.lastModeChangeAtObs === 0;

    let desiredMode: RemoteAdaptiveMode = this.mode;

    if (!hasReliableSamples) {
      // Wait for minimum reliable measurements before shifting behavior aggressively.
      // Only raise to 'cautious' immediately if errors already occurred on the network.
      desiredMode = recentErrorCount >= 1 ? 'cautious' : 'fluid';
    } else if (medianEffectiveRtf !== null) {
      const h = this.config.hysteresisMargin;
      const enterPrepare = 1.0 + h; // e.g. > 1.08
      const exitPrepare = 1.0;
      const enterCautious = 0.8;
      const exitCautious = 0.8 - h; // e.g. < 0.72

      if (this.mode === 'prepare') {
        if (medianEffectiveRtf <= exitPrepare && !unstableNetwork) {
          desiredMode = medianEffectiveRtf < exitCautious ? 'fluid' : 'cautious';
        } else if (medianEffectiveRtf <= exitPrepare && unstableNetwork) {
          desiredMode = 'cautious';
        } else {
          desiredMode = 'prepare';
        }
      } else if (this.mode === 'cautious') {
        if (medianEffectiveRtf > enterPrepare) {
          desiredMode = 'prepare';
        } else if (medianEffectiveRtf < exitCautious && !unstableNetwork) {
          desiredMode = 'fluid';
        } else {
          desiredMode = 'cautious';
        }
      } else {
        // currently 'fluid'
        if (medianEffectiveRtf > enterPrepare) {
          desiredMode = 'prepare';
        } else if (medianEffectiveRtf >= enterCautious || unstableNetwork) {
          desiredMode = 'cautious';
        } else {
          desiredMode = 'fluid';
        }
      }
    }

    if (desiredMode !== this.mode && (canSwitchMode || !hasReliableSamples)) {
      this.mode = desiredMode;
      this.lastModeChangeAtObs = observationCount;
    }

    let targetBufferSec = this.config.targetBufferSec;
    let preferredFragmentScale: 'normal' | 'longer' = 'normal';
    let startupStrategy: RemoteStartupStrategy = 'fluid';
    let startupTargetFragments = 1;
    let startupTargetSec = 0;
    let startupAdditionalWaitMaxMs = 0;

    if (this.mode === 'fluid') {
      startupStrategy = 'fluid';
      startupTargetFragments = 1;
      startupTargetSec = 0;
      startupAdditionalWaitMaxMs = 0;
      targetBufferSec = Math.max(
        this.config.minBufferSec,
        Math.min(this.config.targetBufferSec, this.config.maxBufferSec, 14)
      );
      if (medianEffectiveRtf !== null && medianEffectiveRtf >= 0.55) {
        targetBufferSec = Math.max(
          this.config.minBufferSec,
          Math.min(this.config.targetBufferSec, this.config.maxBufferSec)
        );
      }
      preferredFragmentScale = 'normal';
    } else if (this.mode === 'cautious') {
      startupStrategy = 'balanced';
      startupTargetFragments = Math.min(2, this.config.autoPrepareTargetFragments);
      startupTargetSec = Math.min(10, this.config.autoPrepareTargetSec);
      startupAdditionalWaitMaxMs = Math.min(2500, this.config.startupAdditionalWaitMaxMs);
      const base = Math.max(this.config.targetBufferSec, 22);
      const instabilityBoost = unstableNetwork ? 6 : 0;
      const rtfBoost =
        medianEffectiveRtf !== null ? Math.max(0, Math.round((medianEffectiveRtf - 0.8) * 20)) : 0;
      targetBufferSec = Math.min(this.config.maxBufferSec, base + instabilityBoost + rtfBoost);
      preferredFragmentScale = 'longer';
    } else {
      // 'prepare' mode: synthesis is durably slower than playback speed → autonomous prep.
      startupStrategy = 'auto-prepare';
      startupTargetFragments = Math.max(2, this.config.autoPrepareTargetFragments);
      startupTargetSec = Math.max(10, Math.min(15, this.config.autoPrepareTargetSec));
      startupAdditionalWaitMaxMs = this.config.startupAdditionalWaitMaxMs;
      targetBufferSec = this.config.maxBufferSec;
      preferredFragmentScale = 'longer';
    }

    const resumeBufferThresholdSec = Math.max(
      this.config.minBufferSec,
      Math.min(targetBufferSec - 2, targetBufferSec * 0.7)
    );

    return {
      mode: this.mode,
      startupStrategy,
      startupTargetFragments,
      startupTargetSec: Math.round(startupTargetSec * 100) / 100,
      startupAdditionalWaitMaxMs,
      targetBufferSec: Math.round(targetBufferSec * 100) / 100,
      resumeBufferThresholdSec: Math.round(resumeBufferThresholdSec * 100) / 100,
      preferredFragmentScale,
      unstableNetwork,
    };
  }

  /**
   * Decides whether to start or pause lookahead synthesis based strictly on:
   * - Real upcoming audio seconds (`futureReadyAudioSec`) — a long 30s active fragment
   *   MUST NEVER block prefetching the next fragment when `futureReadyAudioSec === 0`!
   * - Total playable buffer cap (`currentFragmentRemainingSec + futureReadyAudioSec`),
   * - Fragment count cap (max 4), and memory cap.
   */
  public shouldPrefetchMore(input: ShouldPrefetchInput): {
    shouldFetch: boolean;
    pausedByReserve: boolean;
    reason:
      | 'disabled'
      | 'no-candidates'
      | 'memory-limit'
      | 'fragment-limit'
      | 'reserve-full'
      | 'ok';
  } {
    if (this.config.maxPrefetchFragments <= 0) {
      return { shouldFetch: false, pausedByReserve: false, reason: 'disabled' };
    }
    if (!input.hasMoreCandidates) {
      return { shouldFetch: false, pausedByReserve: false, reason: 'no-candidates' };
    }
    if (input.memoryUsedBytes >= this.config.maxMemoryBytes) {
      return { shouldFetch: false, pausedByReserve: true, reason: 'memory-limit' };
    }
    if (input.bufferedFragmentCount >= this.config.maxPrefetchFragments) {
      return { shouldFetch: false, pausedByReserve: true, reason: 'fragment-limit' };
    }

    const futureSec = Math.max(0, input.futureReadyAudioSec);
    const totalSec =
      input.availableBufferSec !== undefined
        ? Math.max(0, input.availableBufferSec)
        : Math.max(0, input.currentFragmentRemainingSec) + futureSec;

    // Critical Phase 4.4.3 rule: if there are ZERO seconds of ready future audio,
    // NEVER let a long active fragment block fetching at least the next fragment.
    if (futureSec <= 0 || input.bufferedFragmentCount === 0) {
      return { shouldFetch: true, pausedByReserve: false, reason: 'ok' };
    }

    // Check against future reserve ceilings as well as total playable reserve
    if (futureSec >= this.config.maxBufferSec) {
      return { shouldFetch: false, pausedByReserve: true, reason: 'reserve-full' };
    }

    if (input.currentlyPausedByReserve) {
      if (futureSec > input.resumeBufferThresholdSec && totalSec > input.resumeBufferThresholdSec) {
        return { shouldFetch: false, pausedByReserve: true, reason: 'reserve-full' };
      }
    } else if (futureSec >= input.targetBufferSec) {
      return { shouldFetch: false, pausedByReserve: true, reason: 'reserve-full' };
    }

    return { shouldFetch: true, pausedByReserve: false, reason: 'ok' };
  }
}
