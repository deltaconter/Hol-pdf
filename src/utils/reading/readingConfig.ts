import type {
  EngineFragmentLimits,
  NaturalReadingConfig,
  TTSEngineProfile,
  UtteranceLimits,
  UtteranceProfile,
} from './readingTypes';

export const NATURAL_READING_CONFIG: NaturalReadingConfig = {
  enabled: true,
  enableNormalization: true,
  enableFrenchPronunciation: true,
  enableIntelligentSegmentation: true,
  enableNaturalBreathing: true,
  enableStructureDetection: true,
  enableCrossPageContinuity: true,
  enableHeaderFooterFiltering: true,
  useLegacyTransitionDelay: false,
  legacyTransitionDelayMs: 280,
  nativeBrowserPauseCreditMs: 200,
  utteranceGroupingEnabled: true,
  utteranceProfile: 'balanced',
  utteranceLimits: {
    conservative: {
      softMaxLength: 180,
      hardMaxLength: 220,
    },
    balanced: {
      softMaxLength: 280,
      hardMaxLength: 350,
    },
    extended: {
      softMaxLength: 400,
      hardMaxLength: 500,
    },
  },
  enableIntraParagraphExtraPauses: true,
  extraPauseScale: 1.0,
  enableTextLookahead: true,
  experimentalNativeQueue: false,
  latencyThresholdsMs: {
    fastMs: 500,
    moderateMs: 1500,
    slowMs: 3000,
  },
  engineLimits: {
    browser: {
      maxFragmentLength: 220,
      softTargetLength: 180,
      minFragmentLength: 28,
    },
    local: {
      maxFragmentLength: 360,
      softTargetLength: 280,
      minFragmentLength: 32,
    },
    studio: {
      maxFragmentLength: 600,
      softTargetLength: 460,
      minFragmentLength: 36,
    },
    remote: {
      maxFragmentLength: 420,
      softTargetLength: 320,
      minFragmentLength: 36,
    },
  },
  pauseTargetsMs: {
    comma: 150,
    colon: 250,
    semicolon: 250,
    period: 360,
    question: 420,
    exclamation: 420,
    ellipsis: 540,
    paragraph: 480,
    dialogue: 440,
    listItem: 420,
    subtitle: 720,
    chapter: 960,
    pageChange: 560,
    continuation: 95,
  },
};

let activeConfig: NaturalReadingConfig = cloneConfig(NATURAL_READING_CONFIG);
let configVersion = 1;

function cloneConfig(cfg: NaturalReadingConfig): NaturalReadingConfig {
  return {
    ...cfg,
    utteranceLimits: {
      conservative: { ...cfg.utteranceLimits.conservative },
      balanced: { ...cfg.utteranceLimits.balanced },
      extended: { ...cfg.utteranceLimits.extended },
    },
    latencyThresholdsMs: { ...cfg.latencyThresholdsMs },
    engineLimits: {
      browser: { ...cfg.engineLimits.browser },
      local: { ...cfg.engineLimits.local },
      studio: { ...cfg.engineLimits.studio },
      remote: { ...cfg.engineLimits.remote },
    },
    pauseTargetsMs: { ...cfg.pauseTargetsMs },
  };
}

export function mergeNaturalReadingConfig(
  base: NaturalReadingConfig,
  overrides?: Partial<NaturalReadingConfig>
): NaturalReadingConfig {
  if (!overrides) return cloneConfig(base);
  return {
    ...base,
    ...overrides,
    utteranceLimits: {
      conservative: {
        ...base.utteranceLimits.conservative,
        ...overrides.utteranceLimits?.conservative,
      },
      balanced: {
        ...base.utteranceLimits.balanced,
        ...overrides.utteranceLimits?.balanced,
      },
      extended: {
        ...base.utteranceLimits.extended,
        ...overrides.utteranceLimits?.extended,
      },
    },
    latencyThresholdsMs: {
      ...base.latencyThresholdsMs,
      ...overrides.latencyThresholdsMs,
    },
    engineLimits: {
      browser: {
        ...base.engineLimits.browser,
        ...overrides.engineLimits?.browser,
      },
      local: {
        ...base.engineLimits.local,
        ...overrides.engineLimits?.local,
      },
      studio: {
        ...base.engineLimits.studio,
        ...overrides.engineLimits?.studio,
      },
      remote: {
        ...base.engineLimits.remote,
        ...overrides.engineLimits?.remote,
      },
    },
    pauseTargetsMs: {
      ...base.pauseTargetsMs,
      ...overrides.pauseTargetsMs,
    },
  };
}

export function getNaturalReadingConfig(): NaturalReadingConfig {
  return cloneConfig(activeConfig);
}

export function getNaturalReadingConfigVersion(): number {
  return configVersion;
}

export function updateNaturalReadingConfig(
  overrides: Partial<NaturalReadingConfig>
): NaturalReadingConfig {
  activeConfig = mergeNaturalReadingConfig(activeConfig, overrides);
  configVersion += 1;
  return getNaturalReadingConfig();
}

export function resetNaturalReadingConfig(): NaturalReadingConfig {
  activeConfig = cloneConfig(NATURAL_READING_CONFIG);
  configVersion += 1;
  return getNaturalReadingConfig();
}

export function getEngineFragmentLimits(
  profile: TTSEngineProfile = 'browser',
  config: NaturalReadingConfig = activeConfig
): EngineFragmentLimits {
  return config.engineLimits[profile] || config.engineLimits.browser;
}

export function getUtteranceLimits(
  profile: UtteranceProfile = activeConfig.utteranceProfile,
  config: NaturalReadingConfig = activeConfig
): UtteranceLimits {
  return config.utteranceLimits[profile] || config.utteranceLimits.conservative;
}

