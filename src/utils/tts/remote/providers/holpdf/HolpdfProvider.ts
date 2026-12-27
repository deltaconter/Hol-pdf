import {
  classifyRemoteError,
  createRemoteError,
  isBrowserOffline,
} from '../../RemoteErrorHandler';
import { isValidHttpUrl } from '../../RemoteProviderConfig';
import type {
  ProviderHealth,
  RemoteProviderCapabilities,
  RemoteProviderDescriptor,
  RemoteSynthesisRequest,
  RemoteSynthesisResult,
  RemoteVoice,
} from '../../RemoteTypes';
import type { RemoteTTSProvider } from '../RemoteTTSProvider';
import {
  detectAudioFormatFromBytesAndMime,
  looksLikeHtmlOrJsonErrorPayload,
  parseWavMetadata,
} from '../huggingface/GradioResponseParser';

export interface HolpdfProviderOptions {
  baseUrl?: string;
  providerId?: string;
  name?: string;
  version?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

/**
 * Adapter prepared for HolPdf's future dedicated REST TTS API:
 *   - GET  /health
 *   - GET  /voices
 *   - POST /tts
 *
 * Strictly disabled until a real server URL is configured in VITE_HOLPDF_TTS_URL.
 * Never fakes availability, never fabricates responses, never calls placeholder URLs.
 */
export class HolpdfProvider implements RemoteTTSProvider {
  public readonly id: string;
  public readonly name: string;
  public readonly version: string;

  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private disposed = false;

  constructor(options: HolpdfProviderOptions = {}) {
    this.id = (options.providerId || 'holpdf-rest').trim();
    this.name = options.name || 'API Vocale HolPdf';
    this.version = options.version || 'rest-1.0.0';
    this.baseUrl = (options.baseUrl || '').trim().replace(/\/+$/, '');
    this.timeoutMs = options.timeoutMs ?? 60000;
    this.fetchImpl = options.fetchImpl || ((...args) => fetch(...args));
  }

  public isConfigured(): boolean {
    return Boolean(this.baseUrl) && isValidHttpUrl(this.baseUrl);
  }

  private assertReady(): void {
    if (this.disposed) {
      throw createRemoteError('provider-unavailable', {
        providerId: this.id,
        recoverable: false,
        message: 'Le fournisseur HolPdf a été fermé.',
      });
    }
    if (!this.isConfigured()) {
      throw createRemoteError('provider-unavailable', {
        providerId: this.id,
        recoverable: false,
        message:
          "L'API vocale HolPdf dédiée n'est pas encore configurée (VITE_HOLPDF_TTS_URL vide).",
      });
    }
    if (isBrowserOffline()) {
      throw createRemoteError('network-offline', { providerId: this.id });
    }
  }

  public getDescriptor(): RemoteProviderDescriptor {
    return {
      id: this.id,
      name: this.name,
      version: this.version,
      kind: 'holpdf-rest',
      isTemporary: false,
      targetLabel: this.isConfigured() ? this.baseUrl : 'Non configuré',
      privacyNotice:
        "Serveur vocal dédié HolPdf. Seuls les extraits à lire sont transmis après votre autorisation.",
      enabled: this.isConfigured() && !this.disposed,
    };
  }

  public getCapabilities(): RemoteProviderCapabilities {
    return {
      supportsStreaming: false,
      supportsSpeedControl: true,
      supportsPitchControl: false,
      supportsVoiceListing: true,
      supportsHealthCheck: true,
      supportsCancellation: true,
      requiresAuthentication: false,
      supportedLanguages: [],
      supportedFormats: ['wav', 'mp3', 'ogg'],
      maxTextLength: null,
      maxConcurrentRequests: 1,
    };
  }

  public async initialize(signal?: AbortSignal): Promise<void> {
    this.assertReady();
    const health = await this.checkHealth(signal);
    if (!health.ok) {
      throw createRemoteError('provider-unavailable', {
        providerId: this.id,
        message: health.message || 'API vocale HolPdf indisponible.',
      });
    }
  }

  public async checkHealth(signal?: AbortSignal): Promise<ProviderHealth> {
    if (this.disposed || !this.isConfigured()) {
      return {
        ok: false,
        status: 'disabled',
        latencyMs: null,
        checkedAtMs: Date.now(),
        message:
          "L'API vocale HolPdf dédiée est désactivée tant que VITE_HOLPDF_TTS_URL n'est pas renseigné.",
      };
    }

    if (isBrowserOffline()) {
      return {
        ok: false,
        status: 'unavailable',
        latencyMs: null,
        checkedAtMs: Date.now(),
        message: 'Appareil hors connexion.',
      };
    }

    const start = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    const onExternalAbort = () => controller.abort();
    signal?.addEventListener('abort', onExternalAbort, { once: true });

    try {
      const response = await this.fetchImpl(`${this.baseUrl}/health`, {
        method: 'GET',
        signal: controller.signal,
      });
      const latencyMs = Math.max(0, Date.now() - start);
      if (!response.ok) {
        return {
          ok: false,
          status: 'unavailable',
          latencyMs,
          checkedAtMs: Date.now(),
          message: `Réponse HTTP ${response.status} sur /health.`,
        };
      }
      return {
        ok: true,
        status: 'ready',
        latencyMs,
        checkedAtMs: Date.now(),
      };
    } catch (err) {
      const classified = classifyRemoteError(err, {
        providerId: this.id,
        fallbackCode: 'provider-unavailable',
      });
      return {
        ok: false,
        status: 'unavailable',
        latencyMs: Math.max(0, Date.now() - start),
        checkedAtMs: Date.now(),
        message: classified.message,
      };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onExternalAbort);
    }
  }

  public async getVoices(signal?: AbortSignal): Promise<RemoteVoice[]> {
    this.assertReady();
    try {
      const response = await this.fetchImpl(`${this.baseUrl}/voices`, {
        method: 'GET',
        signal,
      });
      if (!response.ok) {
        throw createRemoteError('provider-unavailable', {
          providerId: this.id,
          httpStatus: response.status,
        });
      }
      const json = await response.json();
      const rawList = Array.isArray(json)
        ? json
        : Array.isArray(json?.voices)
        ? json.voices
        : [];
      return rawList
        .filter((item: unknown): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
        .map((v: Record<string, unknown>) => {
          const lang = String(v.language || 'und');
          return {
            id: String(v.id || ''),
            displayName: String(v.displayName || v.name || v.id || ''),
            language: lang,
            languageLabel: String(v.languageLabel || lang),
            baseLang: lang.split('-')[0].toLowerCase(),
            region: lang.includes('-') ? lang.split('-')[1].toUpperCase() : null,
            gender: v.gender === 'Homme' || v.gender === 'Femme' ? v.gender : 'Neutre',
            available: v.available !== false,
            providerVoiceId: typeof v.providerVoiceId === 'string' ? v.providerVoiceId : undefined,
            providerId: this.id,
          };
        })
        .filter((v: RemoteVoice) => Boolean(v.id && v.displayName));
    } catch (err) {
      throw classifyRemoteError(err, {
        providerId: this.id,
        fallbackCode: 'provider-unavailable',
      });
    }
  }

  public async synthesize(
    request: RemoteSynthesisRequest,
    signal?: AbortSignal
  ): Promise<RemoteSynthesisResult> {
    this.assertReady();
    const start = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    const onExternalAbort = () => controller.abort();
    signal?.addEventListener('abort', onExternalAbort, { once: true });

    try {
      const response = await this.fetchImpl(`${this.baseUrl}/tts`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: request.text,
          voiceId: request.voiceId,
          language: request.language,
          speed: request.speed ?? 1.0,
          format: request.format ?? 'wav',
        }),
        signal: controller.signal,
      });

      if (!response.ok) {
        if (response.status === 429) {
          throw createRemoteError('provider-quota-exceeded', {
            providerId: this.id,
            httpStatus: response.status,
          });
        }
        throw createRemoteError('synthesis-failed', {
          providerId: this.id,
          httpStatus: response.status,
        });
      }

      const bytes = await response.arrayBuffer();
      const u8 = new Uint8Array(bytes);
      if (u8.byteLength < 32 || looksLikeHtmlOrJsonErrorPayload(u8)) {
        throw createRemoteError('audio-invalid', { providerId: this.id });
      }
      const detected = detectAudioFormatFromBytesAndMime(
        u8,
        response.headers.get('content-type')
      );
      const wavMeta =
        detected.format === 'wav'
          ? parseWavMetadata(bytes)
          : { sampleRate: null, durationSec: null };

      return {
        audioData: bytes,
        format: detected.format,
        mimeType: detected.mimeType,
        durationSec: wavMeta.durationSec,
        sampleRate: wavMeta.sampleRate,
        voiceId: request.voiceId,
        providerId: this.id,
        providerVersion: this.version,
        generationMs: Math.max(0, Date.now() - start),
        synthesizedSpeed: request.speed ?? 1.0,
      };
    } catch (err) {
      if ((err as { name?: string })?.name === 'AbortError' && signal?.aborted) {
        throw err;
      }
      throw classifyRemoteError(err, { providerId: this.id });
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onExternalAbort);
    }
  }

  public dispose(): void {
    this.disposed = true;
  }
}
