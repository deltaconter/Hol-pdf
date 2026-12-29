import type { RemoteTTSConfig, RemoteTTSConfigValidationResult } from './RemoteTypes';

export const DEFAULT_REMOTE_PROVIDER_ID = 'hf-public-kokoro';
export const DEFAULT_HF_SPACE_ID = 'DroolingPanda/tts_gallery';
export const DEFAULT_HF_KOKORO_ENDPOINT = '/tts_kokoro';
export const DEFAULT_HF_FRENCH_LANGUAGE = 'French';
export const DEFAULT_HF_FRENCH_VOICE = 'ff_siwis';
export const DEFAULT_HOLPDF_FRENCH_VOICE_ID = 'holpdf-fr-lucie';

export const REMOTE_CONSENT_TEXT =
  'Pour vous offrir une voix naturelle, HolPdf doit transmettre les extraits à lire à un service de synthèse vocale en ligne. Votre fichier PDF complet n’est pas envoyé.';

export const DEFAULT_REMOTE_TTS_CONFIG: RemoteTTSConfig = {
  providerId: DEFAULT_REMOTE_PROVIDER_ID,
  hfSpaceId: DEFAULT_HF_SPACE_ID,
  hfKokoroEndpoint: DEFAULT_HF_KOKORO_ENDPOINT,
  remoteEnabled: true,
  localEnabled: false,
  browserEnabled: false,
  prefetchCount: 4,
  cacheMaxItems: 8,
  cacheMaxBytes: 24 * 1024 * 1024,
  timeoutMs: 120000,
  holpdfTtsUrl: '',
  holpdfSpaceId: '',
};

const KNOWN_PROVIDER_IDS = new Set([
  'hf-public-kokoro',
  'holpdf-hf-space',
  'holpdf-rest',
]);

let runtimeConfigOverride: Partial<RemoteTTSConfig> | null = null;

function readEnvRecord(): Record<string, string | undefined> {
  try {
    const metaEnv = (import.meta as unknown as { env?: Record<string, string | undefined> })?.env;
    if (metaEnv && typeof metaEnv === 'object') {
      return metaEnv;
    }
  } catch {
    // Ignore when import.meta.env is unavailable
  }
  if (typeof process !== 'undefined' && process.env) {
    return process.env;
  }
  return {};
}

function parseBooleanEnv(raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined || raw.trim() === '') return fallback;
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1' || normalized === 'yes') return true;
  if (normalized === 'false' || normalized === '0' || normalized === 'no') return false;
  return fallback;
}

function parseIntegerEnv(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = Number(raw.trim());
  if (!Number.isFinite(parsed)) return Number.NaN;
  return Math.trunc(parsed);
}

export function isValidHuggingFaceSpaceId(spaceId: string): boolean {
  const clean = spaceId.trim();
  if (!clean) return false;
  if (clean.includes('://') || clean.includes('@') || clean.includes('?')) return false;
  return /^[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+$/.test(clean);
}

export function isValidEndpointPath(endpoint: string): boolean {
  const clean = endpoint.trim();
  if (!clean) return false;
  if (!clean.startsWith('/')) return false;
  if (clean.includes('://') || clean.includes('..') || /\s/.test(clean)) return false;
  return /^\/[a-zA-Z0-9._/-]+$/.test(clean);
}

export function isValidHttpUrl(rawUrl: string): boolean {
  const clean = rawUrl.trim();
  if (!clean) return false;
  try {
    const parsed = new URL(clean);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
    if (parsed.username || parsed.password) return false;
    return true;
  } catch {
    return false;
  }
}

export function hasPotentialSecretInEnvValue(value: string): boolean {
  const clean = value.trim();
  if (!clean) return false;
  if (/^hf_[a-zA-Z0-9]{12,}/.test(clean)) return true;
  if (/^AIza[0-9A-Za-z_-]{20,}/.test(clean)) return true;
  if (/^sk-[a-zA-Z0-9]{16,}/.test(clean)) return true;
  return false;
}

export function readRawRemoteTTSConfigFromEnv(
  env: Record<string, string | undefined> = readEnvRecord()
): RemoteTTSConfig {
  const rawProvider = (env.VITE_TTS_PROVIDER ?? DEFAULT_REMOTE_TTS_CONFIG.providerId).trim();
  const rawSpace = (env.VITE_HF_SPACE_ID ?? DEFAULT_REMOTE_TTS_CONFIG.hfSpaceId).trim();
  const rawEndpoint = (
    env.VITE_HF_KOKORO_ENDPOINT ?? DEFAULT_REMOTE_TTS_CONFIG.hfKokoroEndpoint
  ).trim();
  const rawHolpdfUrl = (env.VITE_HOLPDF_TTS_URL ?? '').trim();
  const rawHolpdfSpace = (env.VITE_HOLPDF_SPACE_ID ?? '').trim();

  return {
    providerId: rawProvider || DEFAULT_REMOTE_TTS_CONFIG.providerId,
    hfSpaceId: rawSpace,
    hfKokoroEndpoint: rawEndpoint,
    remoteEnabled: parseBooleanEnv(
      env.VITE_REMOTE_TTS_ENABLED,
      DEFAULT_REMOTE_TTS_CONFIG.remoteEnabled
    ),
    localEnabled: parseBooleanEnv(
      env.VITE_LOCAL_TTS_ENABLED,
      DEFAULT_REMOTE_TTS_CONFIG.localEnabled
    ),
    browserEnabled: parseBooleanEnv(
      env.VITE_BROWSER_TTS_ENABLED,
      DEFAULT_REMOTE_TTS_CONFIG.browserEnabled
    ),
    prefetchCount: parseIntegerEnv(
      env.VITE_TTS_PREFETCH_COUNT,
      DEFAULT_REMOTE_TTS_CONFIG.prefetchCount
    ),
    cacheMaxItems: parseIntegerEnv(
      env.VITE_TTS_CACHE_MAX_ITEMS,
      DEFAULT_REMOTE_TTS_CONFIG.cacheMaxItems
    ),
    cacheMaxBytes: DEFAULT_REMOTE_TTS_CONFIG.cacheMaxBytes,
    timeoutMs: parseIntegerEnv(
      env.VITE_TTS_TIMEOUT_MS,
      DEFAULT_REMOTE_TTS_CONFIG.timeoutMs
    ),
    holpdfTtsUrl: rawHolpdfUrl,
    holpdfSpaceId: rawHolpdfSpace,
  };
}

export function validateRemoteTTSConfig(
  config: RemoteTTSConfig,
  options?: { allowCustomProviderIds?: string[] }
): RemoteTTSConfigValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  const allowedIds = new Set(KNOWN_PROVIDER_IDS);
  if (options?.allowCustomProviderIds) {
    for (const id of options.allowCustomProviderIds) {
      if (id.trim()) allowedIds.add(id.trim());
    }
  }

  if (!config.providerId || !config.providerId.trim()) {
    errors.push('VITE_TTS_PROVIDER est manquant ou vide.');
  } else if (!allowedIds.has(config.providerId)) {
    warnings.push(
      `Fournisseur personnalisé détecté : "${config.providerId}". Vérifiez qu’il est bien enregistré dans RemoteProviderRegistry.`
    );
  }

  const secretCandidates = [
    config.providerId,
    config.hfSpaceId,
    config.hfKokoroEndpoint,
    config.holpdfTtsUrl,
    config.holpdfSpaceId,
  ];
  if (secretCandidates.some((val) => hasPotentialSecretInEnvValue(val))) {
    errors.push(
      'Un jeton ou secret privé semble présent dans une variable publique VITE_. Retirez-le immédiatement.'
    );
  }

  if (config.providerId === 'hf-public-kokoro') {
    if (!isValidHuggingFaceSpaceId(config.hfSpaceId)) {
      errors.push(
        `VITE_HF_SPACE_ID invalide ("${config.hfSpaceId}"). Format attendu : proprietaire/nom-du-space.`
      );
    }
    if (!isValidEndpointPath(config.hfKokoroEndpoint)) {
      errors.push(
        `VITE_HF_KOKORO_ENDPOINT invalide ("${config.hfKokoroEndpoint}"). Il doit commencer par "/".`
      );
    }
  }

  if (config.providerId === 'holpdf-hf-space') {
    if (!isValidHuggingFaceSpaceId(config.holpdfSpaceId)) {
      errors.push(
        `VITE_HOLPDF_SPACE_ID invalide ("${config.holpdfSpaceId}"). Format attendu : proprietaire/nom-du-space.`
      );
    }
    if (!isValidEndpointPath(config.hfKokoroEndpoint)) {
      errors.push(
        `VITE_HF_KOKORO_ENDPOINT invalide ("${config.hfKokoroEndpoint}"). Il doit commencer par "/".`
      );
    }
  } else if (config.holpdfSpaceId && !isValidHuggingFaceSpaceId(config.holpdfSpaceId)) {
    errors.push(`VITE_HOLPDF_SPACE_ID invalide ("${config.holpdfSpaceId}").`);
  }

  if (config.providerId === 'holpdf-rest') {
    if (!config.holpdfTtsUrl) {
      errors.push(
        'VITE_HOLPDF_TTS_URL est requis pour activer le fournisseur holpdf-rest.'
      );
    } else if (!isValidHttpUrl(config.holpdfTtsUrl)) {
      errors.push(`VITE_HOLPDF_TTS_URL invalide ("${config.holpdfTtsUrl}").`);
    }
  } else if (config.holpdfTtsUrl && !isValidHttpUrl(config.holpdfTtsUrl)) {
    errors.push(`VITE_HOLPDF_TTS_URL invalide ("${config.holpdfTtsUrl}").`);
  }

  if (
    !Number.isInteger(config.prefetchCount) ||
    config.prefetchCount < 0 ||
    config.prefetchCount > 4
  ) {
    errors.push('VITE_TTS_PREFETCH_COUNT doit être un entier compris entre 0 et 4.');
  }

  if (
    !Number.isInteger(config.cacheMaxItems) ||
    config.cacheMaxItems < 1 ||
    config.cacheMaxItems > 64
  ) {
    errors.push('VITE_TTS_CACHE_MAX_ITEMS doit être un entier compris entre 1 et 64.');
  }

  if (
    !Number.isInteger(config.timeoutMs) ||
    config.timeoutMs < 1000 ||
    config.timeoutMs > 300000
  ) {
    errors.push('VITE_TTS_TIMEOUT_MS doit être compris entre 1000 ms et 300000 ms.');
  }

  return {
    valid: errors.length === 0,
    config,
    errors,
    warnings,
  };
}

export function getRemoteTTSConfig(): RemoteTTSConfig {
  const envConfig = readRawRemoteTTSConfigFromEnv();
  if (!runtimeConfigOverride) return envConfig;
  return {
    ...envConfig,
    ...runtimeConfigOverride,
  };
}

export function getValidatedRemoteTTSConfig(options?: {
  allowCustomProviderIds?: string[];
}): RemoteTTSConfigValidationResult {
  return validateRemoteTTSConfig(getRemoteTTSConfig(), options);
}

export function setRemoteTTSConfigOverride(override: Partial<RemoteTTSConfig> | null): void {
  runtimeConfigOverride = override ? { ...override } : null;
}

export function resetRemoteTTSConfigOverride(): void {
  runtimeConfigOverride = null;
}

export function isRemoteTTSEnabled(): boolean {
  const cfg = getRemoteTTSConfig();
  return Boolean(cfg.remoteEnabled);
}

export function isLocalTTSEnabledByConfig(): boolean {
  const cfg = getRemoteTTSConfig();
  return Boolean(cfg.localEnabled);
}

export function isBrowserTTSEnabledByConfig(): boolean {
  const cfg = getRemoteTTSConfig();
  return Boolean(cfg.browserEnabled);
}

/**
 * Returns the active Hugging Face Space target when using a Gradio provider.
 * Strictly isolated inside remote configuration — UI components never import URLs.
 */
export function getActiveGradioSpaceTarget(config: RemoteTTSConfig = getRemoteTTSConfig()): string {
  if (config.providerId === 'holpdf-hf-space' && config.holpdfSpaceId) {
    return config.holpdfSpaceId;
  }
  return config.hfSpaceId;
}
