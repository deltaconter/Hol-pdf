import type { TTSErrorCode } from '../engine';
import type { RemoteTTSErrorCode } from './RemoteTypes';

export const REMOTE_TTS_ERROR_MESSAGES: Record<RemoteTTSErrorCode, string> = {
  'provider-unavailable': 'Service vocal temporairement indisponible.',
  'provider-timeout': 'Le service vocal met trop de temps à répondre. Vous pouvez réessayer.',
  'provider-quota-exceeded':
    "Le service vocal distant a atteint sa limite temporaire d'utilisation.",
  'provider-api-changed':
    'Le service vocal distant a modifié son interface technique. La lecture ne peut pas continuer.',
  'network-offline': 'Connexion interrompue. Vérifiez votre accès Internet.',
  'synthesis-failed': 'La génération vocale a échoué pour cet extrait.',
  'audio-invalid': "L'audio reçu du service vocal est invalide ou incomplet.",
  'audio-playback-blocked':
    'La lecture audio a été bloquée par le navigateur. Appuyez sur Lire pour continuer.',
  'voice-unavailable': "La voix sélectionnée n'est pas disponible avec le service vocal actif.",
  'language-unavailable':
    "La langue demandée n'est pas prise en charge par le service vocal actif.",
  'consent-required':
    'Votre autorisation est nécessaire avant de transmettre un extrait au service vocal en ligne.',
};

export class RemoteTTSError extends Error {
  public readonly code: RemoteTTSErrorCode;
  public readonly recoverable: boolean;
  public readonly cause?: unknown;
  public readonly providerId?: string;
  public readonly httpStatus?: number;

  constructor(
    code: RemoteTTSErrorCode,
    message?: string,
    options?: {
      recoverable?: boolean;
      cause?: unknown;
      providerId?: string;
      httpStatus?: number;
    }
  ) {
    super(message && message.trim() ? message : REMOTE_TTS_ERROR_MESSAGES[code]);
    this.name = 'RemoteTTSError';
    this.code = code;
    this.recoverable =
      options?.recoverable ??
      (code !== 'provider-api-changed' &&
        code !== 'voice-unavailable' &&
        code !== 'language-unavailable');
    this.cause = options?.cause;
    this.providerId = options?.providerId;
    this.httpStatus = options?.httpStatus;
  }
}

export function isRemoteTTSError(value: unknown): value is RemoteTTSError {
  return value instanceof RemoteTTSError;
}

export function isBrowserOffline(): boolean {
  if (typeof navigator !== 'undefined' && typeof navigator.onLine === 'boolean') {
    return navigator.onLine === false;
  }
  return false;
}

export function createRemoteError(
  code: RemoteTTSErrorCode,
  options?: {
    message?: string;
    recoverable?: boolean;
    cause?: unknown;
    providerId?: string;
    httpStatus?: number;
  }
): RemoteTTSError {
  return new RemoteTTSError(code, options?.message, options);
}

/**
 * Classifies unknown transport, Gradio, HTTP, timeout, or audio errors into
 * a normalized, provider-agnostic RemoteTTSError without hardcoding provider quotas.
 */
export function classifyRemoteError(
  rawError: unknown,
  context?: {
    providerId?: string;
    fallbackCode?: RemoteTTSErrorCode;
  }
): RemoteTTSError {
  if (isRemoteTTSError(rawError)) {
    return rawError;
  }

  const errObj = rawError as
    | {
        name?: unknown;
        message?: unknown;
        status?: unknown;
        statusCode?: unknown;
        code?: unknown;
      }
    | null
    | undefined;

  const rawMessage =
    typeof errObj?.message === 'string'
      ? errObj.message
      : typeof rawError === 'string'
      ? rawError
      : '';
  const lower = rawMessage.toLowerCase();
  const status =
    typeof errObj?.status === 'number'
      ? errObj.status
      : typeof errObj?.statusCode === 'number'
      ? errObj.statusCode
      : undefined;

  if (isBrowserOffline()) {
    return createRemoteError('network-offline', {
      cause: rawError,
      providerId: context?.providerId,
      httpStatus: status,
    });
  }

  if (
    errObj?.name === 'AbortError' ||
    lower.includes('timeout') ||
    lower.includes('timed out') ||
    lower.includes('délai')
  ) {
    return createRemoteError('provider-timeout', {
      cause: rawError,
      providerId: context?.providerId,
      httpStatus: status,
    });
  }

  if (
    status === 429 ||
    lower.includes('quota') ||
    lower.includes('rate limit') ||
    lower.includes('too many requests') ||
    lower.includes('exceeded') ||
    lower.includes('limit reached')
  ) {
    return createRemoteError('provider-quota-exceeded', {
      cause: rawError,
      providerId: context?.providerId,
      httpStatus: status ?? 429,
    });
  }

  if (
    lower.includes('endpoint') ||
    lower.includes('api changed') ||
    lower.includes('no matching') ||
    lower.includes('invalid parameter') ||
    lower.includes('fn_index') ||
    lower.includes('unexpected signature')
  ) {
    return createRemoteError('provider-api-changed', {
      cause: rawError,
      providerId: context?.providerId,
      httpStatus: status,
    });
  }

  if (
    lower.includes('failed to fetch') ||
    lower.includes('networkerror') ||
    lower.includes('network request failed') ||
    lower.includes('err_internet_disconnected') ||
    lower.includes('econnrefused') ||
    lower.includes('enotfound')
  ) {
    return createRemoteError('network-offline', {
      cause: rawError,
      providerId: context?.providerId,
      httpStatus: status,
    });
  }

  if (
    status === 502 ||
    status === 503 ||
    status === 504 ||
    lower.includes('sleeping') ||
    lower.includes('unavailable') ||
    lower.includes('building') ||
    lower.includes('space is paused') ||
    lower.includes('runtime error') ||
    lower.includes('connection refused')
  ) {
    return createRemoteError('provider-unavailable', {
      cause: rawError,
      providerId: context?.providerId,
      httpStatus: status,
    });
  }

  if (lower.includes('notallowederror') || lower.includes('autoplay')) {
    return createRemoteError('audio-playback-blocked', {
      cause: rawError,
      providerId: context?.providerId,
      httpStatus: status,
    });
  }

  return createRemoteError(context?.fallbackCode ?? 'synthesis-failed', {
    cause: rawError,
    providerId: context?.providerId,
    httpStatus: status,
  });
}

export function mapRemoteErrorToTTSErrorCode(code: RemoteTTSErrorCode): TTSErrorCode {
  switch (code) {
    case 'network-offline':
      return 'network-offline';
    case 'provider-timeout':
      return 'provider-timeout';
    case 'provider-quota-exceeded':
      return 'provider-quota-exceeded';
    case 'provider-api-changed':
      return 'provider-api-changed';
    case 'provider-unavailable':
      return 'provider-unavailable';
    case 'audio-invalid':
      return 'audio-invalid';
    case 'audio-playback-blocked':
      return 'audio-playback-blocked';
    case 'voice-unavailable':
      return 'voice-unavailable';
    case 'language-unavailable':
      return 'language-unavailable';
    case 'consent-required':
      return 'consent-required';
    case 'synthesis-failed':
    default:
      return 'synthesis-failed';
  }
}

export function isRemoteErrorCode(code: string | null | undefined): code is RemoteTTSErrorCode {
  if (!code) return false;
  return code in REMOTE_TTS_ERROR_MESSAGES;
}
