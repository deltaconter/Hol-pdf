import { createRemoteError } from './RemoteErrorHandler';
import { getValidatedRemoteTTSConfig } from './RemoteProviderConfig';
import type {
  RemoteProviderCapabilities,
  RemoteProviderDescriptor,
  RemoteTTSConfig,
} from './RemoteTypes';
import type { RemoteTTSProvider } from './providers/RemoteTTSProvider';
import { GradioKokoroProvider } from './providers/huggingface/GradioKokoroProvider';
import { HolpdfProvider } from './providers/holpdf/HolpdfProvider';

export type RemoteProviderFactory = (config: RemoteTTSConfig) => RemoteTTSProvider;

/**
 * Central registry controlling which remote TTS provider is active.
 *
 * Guarantees:
 * - UI components never reference vendor URLs, Gradio, or Hugging Face directly.
 * - Switching provider disposes the previous provider and bumps sessionEpoch.
 * - Automatic mid-session provider switching is strictly forbidden.
 */
export class RemoteProviderRegistry {
  private factories = new Map<string, RemoteProviderFactory>();
  private disabledIds = new Set<string>();
  private activeProvider: RemoteTTSProvider | null = null;
  private activeOverrideId: string | null = null;
  private activeSessionLockCount = 0;
  private sessionEpoch = 1;
  private statusListeners = new Set<(message: string) => void>();

  constructor(options?: { registerDefaults?: boolean }) {
    if (options?.registerDefaults !== false) {
      this.registerDefaults();
    }
  }

  private registerDefaults(): void {
    // Temporary public Hugging Face Space (anonymous, no token)
    this.register('hf-public-kokoro', (config) => {
      return new GradioKokoroProvider({
        providerId: 'hf-public-kokoro',
        name: 'Service vocal en ligne (temporaire)',
        spaceId: config.hfSpaceId,
        endpoint: config.hfKokoroEndpoint,
        timeoutMs: config.timeoutMs,
        isTemporary: true,
        onStatus: (msg) => this.emitStatus(msg),
      });
    });

    // Future personal Hugging Face Space compatible with the same Gradio contract
    this.register('holpdf-hf-space', (config) => {
      return new GradioKokoroProvider({
        providerId: 'holpdf-hf-space',
        name: 'Service vocal HolPdf (Space dédié)',
        spaceId: config.holpdfSpaceId,
        endpoint: config.hfKokoroEndpoint,
        timeoutMs: config.timeoutMs,
        isTemporary: false,
        onStatus: (msg) => this.emitStatus(msg),
      });
    });

    // Future self-hosted HolPdf REST API (disabled until VITE_HOLPDF_TTS_URL is configured)
    this.register('holpdf-rest', (config) => {
      return new HolpdfProvider({
        providerId: 'holpdf-rest',
        baseUrl: config.holpdfTtsUrl,
        timeoutMs: config.timeoutMs,
      });
    });
  }

  private emitStatus(message: string): void {
    this.statusListeners.forEach((cb) => {
      try {
        cb(message);
      } catch {
        // Ignore status listener errors
      }
    });
  }

  public onStatus(listener: (message: string) => void): () => void {
    this.statusListeners.add(listener);
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  public getSessionEpoch(): number {
    return this.sessionEpoch;
  }

  public lockSession(): () => void {
    this.activeSessionLockCount += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.activeSessionLockCount = Math.max(0, this.activeSessionLockCount - 1);
    };
  }

  public isSessionLocked(): boolean {
    return this.activeSessionLockCount > 0;
  }

  public register(id: string, factory: RemoteProviderFactory): void {
    const cleanId = id.trim();
    if (!cleanId) {
      throw new Error('Identifiant de fournisseur TTS invalide.');
    }
    this.factories.set(cleanId, factory);
  }

  public listRegisteredIds(): string[] {
    return Array.from(this.factories.keys());
  }

  public disableProvider(id: string): void {
    const cleanId = id.trim();
    this.disabledIds.add(cleanId);
    if (this.activeProvider?.id === cleanId) {
      this.disposeActive();
    }
  }

  public enableProvider(id: string): void {
    this.disabledIds.delete(id.trim());
  }

  public isProviderDisabled(id: string): boolean {
    return this.disabledIds.has(id.trim());
  }

  public resolveActiveProvider(options?: {
    configOverride?: RemoteTTSConfig;
  }): RemoteTTSProvider {
    const validation = options?.configOverride
      ? {
          valid: true,
          config: options.configOverride,
          errors: [] as string[],
        }
      : getValidatedRemoteTTSConfig({
          allowCustomProviderIds: this.listRegisteredIds(),
        });

    if (!validation.valid) {
      throw createRemoteError('provider-unavailable', {
        recoverable: false,
        message: validation.errors.join(' '),
      });
    }

    const cfg = validation.config;
    if (!cfg.remoteEnabled) {
      throw createRemoteError('provider-unavailable', {
        providerId: cfg.providerId,
        recoverable: false,
        message: 'La synthèse vocale en ligne est désactivée par configuration.',
      });
    }

    const targetProviderId = options?.configOverride
      ? cfg.providerId
      : this.activeOverrideId ?? cfg.providerId;

    if (this.activeProvider && this.activeProvider.id === targetProviderId) {
      if (this.disabledIds.has(targetProviderId)) {
        this.disposeActive();
        throw createRemoteError('provider-unavailable', {
          providerId: targetProviderId,
          recoverable: false,
          message: `Le fournisseur "${targetProviderId}" est désactivé.`,
        });
      }
      return this.activeProvider;
    }

    if (this.activeProvider && this.activeProvider.id !== cfg.providerId && this.isSessionLocked()) {
      throw createRemoteError('provider-unavailable', {
        providerId: cfg.providerId,
        message:
          'Impossible de changer de fournisseur vocal pendant une session de lecture active.',
      });
    }

    if (this.disabledIds.has(cfg.providerId)) {
      throw createRemoteError('provider-unavailable', {
        providerId: cfg.providerId,
        recoverable: false,
        message: `Le fournisseur "${cfg.providerId}" est désactivé.`,
      });
    }

    const factory = this.factories.get(cfg.providerId);
    if (!factory) {
      throw createRemoteError('provider-unavailable', {
        providerId: cfg.providerId,
        recoverable: false,
        message: `Aucun adaptateur n'est enregistré pour le fournisseur "${cfg.providerId}".`,
      });
    }

    if (this.activeProvider) {
      this.disposeActive();
    }

    const next = factory(cfg);
    this.activeProvider = next;
    return next;
  }

  public getActiveProvider(): RemoteTTSProvider | null {
    return this.activeProvider;
  }

  public getActiveDescriptor(): RemoteProviderDescriptor | null {
    try {
      const provider = this.activeProvider || this.resolveActiveProvider();
      return provider.getDescriptor();
    } catch {
      return null;
    }
  }

  public getCapabilities(): RemoteProviderCapabilities | null {
    try {
      const provider = this.activeProvider || this.resolveActiveProvider();
      return provider.getCapabilities();
    } catch {
      return null;
    }
  }

  public async initializeActive(signal?: AbortSignal): Promise<RemoteTTSProvider> {
    const provider = this.resolveActiveProvider();
    await provider.initialize(signal);
    return provider;
  }

  /**
   * Explicitly replaces the active provider (only allowed when no playback session is locked).
   * Disposes the previous provider and invalidates stale session epochs.
   */
  public replaceProvider(nextProvider: RemoteTTSProvider): void {
    if (this.isSessionLocked()) {
      throw createRemoteError('provider-unavailable', {
        providerId: nextProvider.id,
        message:
          'Changement de fournisseur interdit pendant une session de lecture active.',
      });
    }
    this.disposeActive();
    this.factories.set(nextProvider.id, () => nextProvider);
    this.disabledIds.delete(nextProvider.id);
    this.activeProvider = nextProvider;
    this.activeOverrideId = nextProvider.id;
    this.sessionEpoch += 1;
  }

  public disposeActive(): void {
    this.sessionEpoch += 1;
    this.activeOverrideId = null;
    if (this.activeProvider) {
      try {
        this.activeProvider.dispose();
      } catch {
        // Ignore dispose errors
      }
      this.activeProvider = null;
    }
  }
}

export const remoteProviderRegistry = new RemoteProviderRegistry();
