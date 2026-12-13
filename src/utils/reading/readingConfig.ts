import type {
  EngineFragmentLimits,
  NaturalReadingConfig,
  TTSEngineProfile,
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
  },
  pauseTargetsMs: {
    comma: 150,
    colon: 250,
    semicolon: 250,
    period: 360,
    question: 420,
    exclamation: 420,
    ellipsis: 540,
    paragraph: 620,
    dialogue: 500,
    listItem: 460,
    subtitle: 840,
    chapter: 1200,
    pageChange: 680,
    continuation: 95,
  },
};

let activeConfig: NaturalReadingConfig = cloneConfig(NATURAL_READING_CONFIG);
let configVersion = 1;

function cloneConfig(cfg: NaturalReadingConfig): NaturalReadingConfig {
  return {
    ...cfg,
    engineLimits: {
      browser: { ...cfg.engineLimits.browser },
      local: { ...cfg.engineLimits.local },
      studio: { ...cfg.engineLimits.studio },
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
