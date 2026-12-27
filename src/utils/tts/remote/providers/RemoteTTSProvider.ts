import type {
  ProviderHealth,
  RemoteProviderCapabilities,
  RemoteProviderDescriptor,
  RemoteSynthesisRequest,
  RemoteSynthesisResult,
  RemoteVoice,
} from '../RemoteTypes';

/**
 * Universal contract for any remote text-to-speech provider.
 * Completely independent of Hugging Face, Gradio, Kokoro, or any specific vendor.
 */
export interface RemoteTTSProvider {
  readonly id: string;
  readonly name: string;
  readonly version: string;

  /** Human-facing metadata used for consent screens and diagnostics (no secrets). */
  getDescriptor(): RemoteProviderDescriptor;

  /** Asynchronously prepares the provider connection or client without transmitting user text. */
  initialize(signal?: AbortSignal): Promise<void>;

  /** Declares technical capabilities of this provider. */
  getCapabilities(): RemoteProviderCapabilities;

  /** Returns normalized HolPdf voices supported by this provider. */
  getVoices(signal?: AbortSignal): Promise<RemoteVoice[]>;

  /** Synthesizes a single normalized text excerpt into normalized audio bytes. */
  synthesize(
    request: RemoteSynthesisRequest,
    signal?: AbortSignal
  ): Promise<RemoteSynthesisResult>;

  /** Checks provider health without sending user document text. */
  checkHealth(signal?: AbortSignal): Promise<ProviderHealth>;

  /** Releases active network connections, timers, and listeners. */
  dispose(): void;
}
