import {
  classifyRemoteError,
  createRemoteError,
  isBrowserOffline,
  isRemoteTTSError,
} from '../../RemoteErrorHandler';
import {
  DEFAULT_HF_FRENCH_LANGUAGE,
  DEFAULT_HF_FRENCH_VOICE,
  DEFAULT_HF_KOKORO_ENDPOINT,
  DEFAULT_HF_SPACE_ID,
  DEFAULT_REMOTE_PROVIDER_ID,
  isValidEndpointPath,
  isValidHuggingFaceSpaceId,
} from '../../RemoteProviderConfig';
import type {
  ProviderHealth,
  RemoteProviderCapabilities,
  RemoteProviderDescriptor,
  RemoteSynthesisRequest,
  RemoteSynthesisResult,
  RemoteVoice,
} from '../../RemoteTypes';
import {
  getRemoteVoiceCatalog,
  getRemoteVoiceById,
  REMOTE_VOICE_CATALOG,
} from '../../voices/RemoteVoiceCatalog';
import {
  resolveProviderVoiceMapping,
  SUPPORTED_KOKORO_LANGUAGE_TAGS,
} from '../../voices/RemoteVoiceMapper';
import type { RemoteTTSProvider } from '../RemoteTTSProvider';
import {
  GradioConnectionManager,
  type GradioClientFactory,
  withTimeoutAndAbort,
} from './GradioConnectionManager';
import {
  buildKokoroPayload,
  detectAudioFormatFromBytesAndMime,
  extractAudioRefFromGradioResponse,
  inspectKokoroEndpoint,
  looksLikeHtmlOrJsonErrorPayload,
  parseWavMetadata,
  type GradioApiSchema,
  type ParsedKokoroEndpoint,
} from './GradioResponseParser';

export interface GradioKokoroProviderOptions {
  providerId?: string;
  name?: string;
  version?: string;
  spaceId?: string;
  endpoint?: string;
  timeoutMs?: number;
  isTemporary?: boolean;
  clientFactory?: GradioClientFactory;
  fetchImpl?: typeof fetch;
  onStatus?: (message: string) => void;
}

const PROVIDER_DEFAULT_VERSION = 'gradio-kokoro-1.0.0';

function nowMs(): number {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now();
  }
  return Date.now();
}

function roundMs(value: number): number {
  return Math.max(0, Math.round(value * 100) / 100);
}

/**
 * Encapsulates ALL Hugging Face / Gradio / Kokoro specific communication.
 * Works identically for the temporary public Space (DroolingPanda/tts_gallery)
 * and a future personal Hugging Face Space compatible with the same Gradio contract.
 */
export class GradioKokoroProvider implements RemoteTTSProvider {
  public readonly id: string;
  public readonly name: string;
  public readonly version: string;

  private readonly spaceId: string;
  private readonly endpoint: string;
  private readonly timeoutMs: number;
  private readonly isTemporary: boolean;
  private readonly fetchImpl: typeof fetch;
  private readonly connection: GradioConnectionManager;

  private parsedEndpoint: ParsedKokoroEndpoint | null = null;
  private activeRequests = 0;
  private disposed = false;

  constructor(options: GradioKokoroProviderOptions = {}) {
    this.id = (options.providerId || DEFAULT_REMOTE_PROVIDER_ID).trim();
    this.spaceId = (options.spaceId || DEFAULT_HF_SPACE_ID).trim();
    this.endpoint = (options.endpoint || DEFAULT_HF_KOKORO_ENDPOINT).trim();
    this.timeoutMs = options.timeoutMs ?? 120000;
    this.isTemporary = options.isTemporary ?? this.id === DEFAULT_REMOTE_PROVIDER_ID;
    this.name =
      options.name ||
      (this.isTemporary
        ? 'Service vocal en ligne (temporaire · Kokoro-82M)'
        : 'Service vocal HolPdf (Space Hugging Face)');
    this.version = options.version || PROVIDER_DEFAULT_VERSION;
    this.fetchImpl = options.fetchImpl || ((...args) => fetch(...args));

    if (!isValidHuggingFaceSpaceId(this.spaceId)) {
      throw createRemoteError('provider-unavailable', {
        providerId: this.id,
        recoverable: false,
        message: `Identifiant de Space invalide : "${this.spaceId}".`,
      });
    }
    if (!isValidEndpointPath(this.endpoint)) {
      throw createRemoteError('provider-api-changed', {
        providerId: this.id,
        recoverable: false,
        message: `Endpoint Kokoro invalide : "${this.endpoint}".`,
      });
    }

    this.connection = new GradioConnectionManager({
      providerId: this.id,
      spaceId: this.spaceId,
      timeoutMs: this.timeoutMs,
      clientFactory: options.clientFactory,
      onStatus: options.onStatus,
    });
  }

  public getDescriptor(): RemoteProviderDescriptor {
    return {
      id: this.id,
      name: this.name,
      version: this.version,
      kind: 'huggingface-gradio',
      isTemporary: this.isTemporary,
      targetLabel: this.spaceId,
      privacyNotice: this.isTemporary
        ? `Service public temporaire hébergé sur Hugging Face (${this.spaceId}). Seuls les extraits lus sont transmis après autorisation.`
        : `Space personnel Hugging Face (${this.spaceId}). Seuls les extraits lus sont transmis après autorisation.`,
      enabled: !this.disposed,
    };
  }

  public getCapabilities(): RemoteProviderCapabilities {
    return {
      supportsStreaming: false,
      supportsSpeedControl: Boolean(this.parsedEndpoint?.speedParam),
      supportsPitchControl: false,
      supportsVoiceListing: true,
      supportsHealthCheck: true,
      supportsCancellation: true,
      requiresAuthentication: false,
      supportedLanguages: [...SUPPORTED_KOKORO_LANGUAGE_TAGS],
      supportedFormats: ['wav', 'mp3', 'ogg'],
      maxTextLength: null,
      maxConcurrentRequests: 1,
      modelName: 'Kokoro-82M',
    };
  }

  private inspectEndpoint(schema: GradioApiSchema | null | undefined): ParsedKokoroEndpoint {
    const parsed = inspectKokoroEndpoint(schema, this.endpoint, this.id);

    const isDefaultPublicSpace = this.spaceId === DEFAULT_HF_SPACE_ID;
    const isDefaultEndpoint =
      this.endpoint === DEFAULT_HF_KOKORO_ENDPOINT &&
      parsed.endpoint === DEFAULT_HF_KOKORO_ENDPOINT;
    const hasFrenchLanguage = parsed.availableLanguages.some(
      (lang) => lang.trim().toLowerCase() === DEFAULT_HF_FRENCH_LANGUAGE.toLowerCase()
    );
    const hasInitialVoices = parsed.availableVoices.length > 0;
    const allInitialVoicesAreAmerican =
      hasInitialVoices &&
      parsed.availableVoices.every((voice) => {
        const normalized = voice.trim().toLowerCase();
        return normalized.startsWith('af_') || normalized.startsWith('am_');
      });

    if (
      isDefaultPublicSpace &&
      isDefaultEndpoint &&
      hasFrenchLanguage &&
      hasInitialVoices &&
      allInitialVoicesAreAmerican
    ) {
      const alreadyIncluded = parsed.availableVoices.some(
        (voice) => voice.trim().toLowerCase() === DEFAULT_HF_FRENCH_VOICE.toLowerCase()
      );
      if (!alreadyIncluded) {
        return {
          ...parsed,
          availableVoices: [...parsed.availableVoices, DEFAULT_HF_FRENCH_VOICE],
        };
      }
    }

    return parsed;
  }

  public async initialize(signal?: AbortSignal): Promise<void> {
    if (this.disposed) {
      throw createRemoteError('provider-unavailable', {
        providerId: this.id,
        message: 'Le fournisseur vocal a été fermé.',
      });
    }
    await this.connection.connect(signal);
    const schema = await this.connection.getSchema(signal);
    this.parsedEndpoint = this.inspectEndpoint(schema);
  }

  public async getVoices(signal?: AbortSignal): Promise<RemoteVoice[]> {
    // If schema already inspected or reachable, mark exact availability; otherwise return known catalog metadata.
    let availableList: string[] = this.parsedEndpoint?.availableVoices || [];
    if (availableList.length === 0 && this.connection.isConnected()) {
      try {
        const schema = await this.connection.getSchema(signal);
        this.parsedEndpoint = this.inspectEndpoint(schema);
        availableList = this.parsedEndpoint.availableVoices;
      } catch {
        // Keep base catalog without inventing voices
      }
    }

    const baseCatalog = getRemoteVoiceCatalog();
    if (availableList.length === 0) {
      return baseCatalog.map((v) => ({
        ...v,
        providerId: this.id,
      }));
    }

    const allowed = new Set(availableList.map((s) => s.trim().toLowerCase()));
    return baseCatalog.map((v) => {
      if (!v.available || !v.providerVoiceId) {
        return { ...v, providerId: this.id };
      }
      const present = allowed.has(v.providerVoiceId.toLowerCase());
      return {
        ...v,
        available: present,
        unavailableReason: present
          ? undefined
          : 'Voix absente de la configuration actuelle du serveur.',
        providerId: this.id,
      };
    });
  }

  public async checkHealth(signal?: AbortSignal): Promise<ProviderHealth> {
    const start = nowMs();
    if (this.disposed) {
      return {
        ok: false,
        status: 'disabled',
        latencyMs: null,
        checkedAtMs: Date.now(),
        message: 'Fournisseur désactivé.',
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

    try {
      await this.initialize(signal);
      return {
        ok: true,
        status: 'ready',
        latencyMs: roundMs(nowMs() - start),
        checkedAtMs: Date.now(),
        details: {
          providerId: this.id,
          endpoint: this.endpoint,
          hasSpeedParam: Boolean(this.parsedEndpoint?.speedParam),
          advertisedVoicesCount: this.parsedEndpoint?.availableVoices.length ?? 0,
        },
      };
    } catch (err) {
      const classified = classifyRemoteError(err, { providerId: this.id });
      return {
        ok: false,
        status: classified.code === 'provider-timeout' ? 'sleeping' : 'unavailable',
        latencyMs: roundMs(nowMs() - start),
        checkedAtMs: Date.now(),
        message: classified.message,
      };
    }
  }

  private async downloadAudioBytes(
    audioRef: ReturnType<typeof extractAudioRefFromGradioResponse>,
    signal?: AbortSignal
  ): Promise<{ bytes: ArrayBuffer; mimeType: string | null; downloadMs: number }> {
    const dlStart = nowMs();

    if (audioRef.arrayBuffer) {
      return {
        bytes: audioRef.arrayBuffer,
        mimeType: audioRef.mimeType,
        downloadMs: roundMs(nowMs() - dlStart),
      };
    }

    if (audioRef.blob) {
      const bytes = await audioRef.blob.arrayBuffer();
      return {
        bytes,
        mimeType: audioRef.mimeType || audioRef.blob.type || null,
        downloadMs: roundMs(nowMs() - dlStart),
      };
    }

    if (!audioRef.url) {
      throw createRemoteError('audio-invalid', { providerId: this.id });
    }

    const response = await withTimeoutAndAbort(
      this.fetchImpl(audioRef.url, { signal }),
      this.timeoutMs,
      this.id,
      signal
    );

    if (!response.ok) {
      if (response.status === 429) {
        throw createRemoteError('provider-quota-exceeded', {
          providerId: this.id,
          httpStatus: response.status,
        });
      }
      throw createRemoteError('audio-invalid', {
        providerId: this.id,
        httpStatus: response.status,
        message: `Échec du téléchargement audio (HTTP ${response.status}).`,
      });
    }

    const headerMime = response.headers.get('content-type') || audioRef.mimeType;
    const bytes = await response.arrayBuffer();
    return {
      bytes,
      mimeType: headerMime,
      downloadMs: roundMs(nowMs() - dlStart),
    };
  }

  public async synthesize(
    request: RemoteSynthesisRequest,
    signal?: AbortSignal
  ): Promise<RemoteSynthesisResult> {
    if (this.disposed) {
      throw createRemoteError('provider-unavailable', { providerId: this.id });
    }

    if (isBrowserOffline()) {
      throw createRemoteError('network-offline', { providerId: this.id });
    }

    const cleanText = (request.text || '').trim();
    if (!cleanText) {
      throw createRemoteError('synthesis-failed', {
        providerId: this.id,
        message: 'Le texte à lire est vide.',
      });
    }

    if (signal?.aborted) {
      const abortErr = new Error('Synthèse annulée.');
      abortErr.name = 'AbortError';
      throw abortErr;
    }

    // Strict voice & language validation before touching the remote Space
    const requestedVoice = getRemoteVoiceById(request.voiceId, REMOTE_VOICE_CATALOG);
    const mapping = resolveProviderVoiceMapping({
      voiceId: request.voiceId,
      language: request.language,
      providerFamily: 'kokoro',
    });

    if (!mapping.ok) {
      throw createRemoteError(mapping.errorCode, {
        providerId: this.id,
        recoverable: false,
        message: mapping.errorMessage,
      });
    }

    if (this.activeRequests >= 1) {
      throw createRemoteError('provider-quota-exceeded', {
        providerId: this.id,
        message: 'Une synthèse vocale est déjà en cours.',
      });
    }

    this.activeRequests += 1;
    const totalStart = nowMs();
    let connectionMs = 0;
    let schemaInspectionMs: number | null = 0;
    let connectionReused = true;
    let schemaReused = true;
    let reconnectsThisRequest = 0;

    try {
      let retriedOnce = false;
      let rawResponse: { data: unknown };

      while (true) {
        try {
          const conn = await this.connection.connect(signal);
          connectionMs += conn.connectionMs;
          connectionReused = connectionReused && conn.connectionReused;

          if (!this.parsedEndpoint) {
            const schema = await this.connection.getSchema(signal);
            const schemaMetrics = this.connection.getLastSchemaMetrics();
            schemaInspectionMs = schemaMetrics.schemaInspectionMs;
            schemaReused = schemaMetrics.schemaReused;
            this.parsedEndpoint = this.inspectEndpoint(schema);
          }

          if (
            this.parsedEndpoint.availableVoices.length > 0 &&
            !this.parsedEndpoint.availableVoices.some(
              (v) => v.toLowerCase() === mapping.providerVoiceId.toLowerCase()
            )
          ) {
            throw createRemoteError('voice-unavailable', {
              providerId: this.id,
              recoverable: false,
              message: `La voix "${requestedVoice?.displayName || request.voiceId}" n'est pas proposée par le service vocal actif.`,
            });
          }

          const payload = buildKokoroPayload(this.parsedEndpoint, {
            text: cleanText,
            language: mapping.providerLanguage,
            voice: mapping.providerVoiceId,
            speed: request.speed ?? 1.0,
          });

          rawResponse = await withTimeoutAndAbort(
            conn.client.predict(this.parsedEndpoint.endpoint, payload),
            this.timeoutMs,
            this.id,
            signal
          );
          break;
        } catch (err) {
          if (signal?.aborted || (err as { name?: string })?.name === 'AbortError') {
            const abortErr = new Error('Synthèse annulée.');
            abortErr.name = 'AbortError';
            throw abortErr;
          }
          if (isRemoteTTSError(err)) {
            if (
              !retriedOnce &&
              (err.code === 'provider-unavailable')
            ) {
              retriedOnce = true;
              reconnectsThisRequest += 1;
              this.connection.resetConnection(true);
              this.parsedEndpoint = null;
              continue;
            }
            throw err;
          }
          const classified = classifyRemoteError(err, { providerId: this.id });
          if (!retriedOnce && classified.code === 'provider-unavailable') {
            retriedOnce = true;
            reconnectsThisRequest += 1;
            this.connection.resetConnection(true);
            this.parsedEndpoint = null;
            continue;
          }
          throw classified;
        }
      }

      if (signal?.aborted) {
        const abortErr = new Error('Synthèse annulée.');
        abortErr.name = 'AbortError';
        throw abortErr;
      }

      const audioRef = extractAudioRefFromGradioResponse(rawResponse, this.id);
      const { bytes, mimeType, downloadMs } = await this.downloadAudioBytes(audioRef, signal);

      if (signal?.aborted) {
        const abortErr = new Error('Synthèse annulée.');
        abortErr.name = 'AbortError';
        throw abortErr;
      }

      const u8 = new Uint8Array(bytes);
      if (u8.byteLength < 32 || looksLikeHtmlOrJsonErrorPayload(u8)) {
        throw createRemoteError('audio-invalid', {
          providerId: this.id,
          message: "Le fichier audio reçu est vide ou corrompu.",
        });
      }

      const detected = detectAudioFormatFromBytesAndMime(u8, mimeType);
      if (detected.format === 'unknown' && !(mimeType || '').toLowerCase().startsWith('audio/')) {
        throw createRemoteError('audio-invalid', {
          providerId: this.id,
          message: "Le format audio retourné par le service vocal n'est pas reconnu.",
        });
      }

      const wavMeta =
        detected.format === 'wav'
          ? parseWavMetadata(bytes)
          : { sampleRate: null, durationSec: null };

      const synthesizedSpeed =
        this.parsedEndpoint?.speedParam && typeof request.speed === 'number'
          ? Math.max(0.5, Math.min(2.0, request.speed))
          : 1.0;

      const totalRequestMs = roundMs(nowMs() - totalStart);
      const providerInitMs =
        !connectionReused || !schemaReused
          ? roundMs(connectionMs + (schemaInspectionMs ?? 0))
          : 0;

      return {
        audioData: bytes,
        format: detected.format,
        mimeType: detected.mimeType,
        durationSec: wavMeta.durationSec,
        sampleRate: wavMeta.sampleRate,
        voiceId: mapping.holpdfVoiceId,
        providerId: this.id,
        providerVersion: this.version,
        generationMs: totalRequestMs,
        providerInitMs,
        connectionMs: roundMs(connectionMs),
        schemaInspectionMs,
        // Gradio does not expose queue wait or pure server inference separately
        queueWaitMs: null,
        serverSynthesisMs: null,
        totalRequestMs,
        downloadMs,
        decodeMs: null,
        connectionReused,
        schemaReused,
        reconnectCount: reconnectsThisRequest,
        fragmentChars: cleanText.length,
        synthesizedSpeed,
      };
    } finally {
      this.activeRequests = Math.max(0, this.activeRequests - 1);
    }
  }

  public dispose(): void {
    this.disposed = true;
    this.parsedEndpoint = null;
    this.connection.dispose();
  }
}
