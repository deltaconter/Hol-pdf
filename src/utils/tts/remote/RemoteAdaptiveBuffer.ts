import type { RemoteAdaptiveMode, RemoteBufferConfig } from './RemoteTypes';

/**
 * Default experimental adaptive buffer limits for Phase 4.4.2.
 * All durations are expressed in playback-adjusted seconds (real audio duration / playbackSpeed).
 */
export const DEFAULT_REMOTE_BUFFER_CONFIG: RemoteBufferConfig = {
  minBufferSec: 8,
  targetBufferSec: 20,
  maxBufferSec: 30,
  maxPrefetchFragments: 4,
  maxMemoryBytes: 24 * 1024 * 1024,
  minReliableSamples: 3,
  hysteresisMargin: 0.08,
  modeCooldownSamples: 2,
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
  targetBufferSec: number;
  resumeBufferThresholdSec: number;
  preferredFragmentScale: 'normal' | 'longer';
  unstableNetwork: boolean;
  prebufferRecommended: boolean;
  slowConnectionNotice: string | null;
}

export interface ShouldPrefetchInput {
  availableBufferSec: number;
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
    Math.min(4, Math.trunc(overrides?.maxPrefetchFragments ?? DEFAULT_REMOTE_BUFFER_CONFIG.maxPrefetchFragments))
  );
  const maxMemoryBytes = Math.max(
    64 * 1024,
    Math.trunc(overrides?.maxMemoryBytes ?? DEFAULT_REMOTE_BUFFER_CONFIG.maxMemoryBytes)
  );
  const minReliableSamples = Math.max(
    1,
    Math.min(15, Math.trunc(overrides?.minReliableSamples ?? DEFAULT_REMOTE_BUFFER_CONFIG.minReliableSamples))
  );
  const hysteresisMargin = Math.max(
    0.02,
    Math.min(0.3, overrides?.hysteresisMargin ?? DEFAULT_REMOTE_BUFFER_CONFIG.hysteresisMargin)
  );
  const modeCooldownSamples = Math.max(
    0,
    Math.min(10, Math.trunc(overrides?.modeCooldownSamples ?? DEFAULT_REMOTE_BUFFER_CONFIG.modeCooldownSamples))
  );

  return {
    minBufferSec,
    targetBufferSec,
    maxBufferSec,
    maxPrefetchFragments,
    maxMemoryBytes,
    minReliableSamples,
    hysteresisMargin,
    modeCooldownSamples,
  };
}

/**
 * Adaptive buffer controller driven by rolling median effective RTF and network stability.
 *
 * Implements 3 stabilized modes with minimum sample gating, hysteresis, and cooldown:
 * - 'fluid':   effective RTF durably < 0.8 and stable network → moderate reserve, progressive prep.
 * - 'cautious': effective RTF near 1.0 (0.8..1.05) OR unstable network → enlarged reserve, longer natural fragments.
 * - 'prepare': effective RTF durably > 1.05 → discreet user warning + optional bounded pre-buffering (never full book).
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
      recentErrorCount >= 1 || (rtfStdDev !== null && Number.isFinite(rtfStdDev) && rtfStdDev >= 0.25);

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
    let prebufferRecommended = false;
    let slowConnectionNotice: string | null = null;

    if (this.mode === 'fluid') {
      // Moderate reserve when generation comfortably outpaces playback.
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
      // Progressively enlarge the reserve up to maxBufferSec (30s default) when RTF is near 1 or unstable.
      const base = Math.max(this.config.targetBufferSec, 22);
      const instabilityBoost = unstableNetwork ? 6 : 0;
      const rtfBoost =
        medianEffectiveRtf !== null ? Math.max(0, Math.round((medianEffectiveRtf - 0.8) * 20)) : 0;
      targetBufferSec = Math.min(this.config.maxBufferSec, base + instabilityBoost + rtfBoost);
      preferredFragmentScale = 'longer';
      if (unstableNetwork) {
        slowConnectionNotice = 'Connexion vocale instable : préparation renforcée en cours.';
      }
    } else {
      // 'prepare' mode: synthesis is durably slower than playback speed.
      targetBufferSec = this.config.maxBufferSec;
      preferredFragmentScale = 'longer';
      prebufferRecommended = true;
      slowConnectionNotice =
        'La préparation vocale est plus lente que la lecture. Vous pouvez écouter tout de suite ou préparer quelques extraits d’avance.';
    }

    const resumeBufferThresholdSec = Math.max(
      this.config.minBufferSec,
      Math.min(targetBufferSec - 2, targetBufferSec * 0.7)
    );

    return {
      mode: this.mode,
      targetBufferSec: Math.round(targetBufferSec * 100) / 100,
      resumeBufferThresholdSec: Math.round(resumeBufferThresholdSec * 100) / 100,
      preferredFragmentScale,
      unstableNetwork,
      prebufferRecommended,
      slowConnectionNotice,
    };
  }

  /**
   * Decides whether to start or pause lookahead synthesis based strictly on
   * REAL available audio seconds (never in-flight estimates), fragment cap, and memory cap.
   */
  public shouldPrefetchMore(input: ShouldPrefetchInput): {
    shouldFetch: boolean;
    pausedByReserve: boolean;
    reason: 'disabled' | 'no-candidates' | 'memory-limit' | 'fragment-limit' | 'reserve-full' | 'ok';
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
    if (input.availableBufferSec >= this.config.maxBufferSec) {
      return { shouldFetch: false, pausedByReserve: true, reason: 'reserve-full' };
    }
    if (input.currentlyPausedByReserve) {
      if (input.availableBufferSec > input.resumeBufferThresholdSec) {
        return { shouldFetch: false, pausedByReserve: true, reason: 'reserve-full' };
      }
    } else if (input.availableBufferSec >= input.targetBufferSec) {
      return { shouldFetch: false, pausedByReserve: true, reason: 'reserve-full' };
    }
    return { shouldFetch: true, pausedByReserve: false, reason: 'ok' };
  }
}
