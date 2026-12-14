import { continuousPlayback } from '../continuousPlayback';
import { speakChunked, type SpeechChunkHandle } from '../speechText';
import { DEFAULT_COMPARISON_EXCERPT } from './voiceConfig';
import {
  getSmartVoiceCatalog,
  subscribeSmartVoiceCatalog,
  toVoiceOption,
} from './voiceCatalog';
import type {
  ComparisonExcerptType,
  NormalizedVoice,
  VoiceComparisonSnapshot,
} from './voiceTypes';

export interface StartVoiceComparisonOptions {
  voices: NormalizedVoice[];
  excerptType?: ComparisonExcerptType;
  documentExcerpt?: string | null;
  speed?: number;
  volume?: number;
  privacyConsentGranted?: boolean;
  onVoiceChange?: (voice: NormalizedVoice, index: number) => void;
  onComplete?: (snapshot: VoiceComparisonSnapshot) => void;
  onError?: (message: string) => void;
}

export function voiceRequiresPrivacyConsent(voice: NormalizedVoice): boolean {
  return (
    voice.classification.locality === 'remote' ||
    voice.classification.locality === 'unknown'
  );
}

export function hasRemoteVoiceInSelection(voices: NormalizedVoice[]): boolean {
  return voices.some((v) => v.classification.locality === 'remote');
}

export function hasRemoteOrUnknownVoiceInSelection(
  voices: NormalizedVoice[]
): boolean {
  return voices.some(voiceRequiresPrivacyConsent);
}

export function computeComparisonSelectionSignature(
  voices: NormalizedVoice[]
): string {
  return voices.map((v) => `${v.id}:${v.classification.locality}`).join('|');
}

export function buildComparisonExcerpt(
  excerptType: ComparisonExcerptType,
  documentExcerpt?: string | null
): { text: string; usedType: ComparisonExcerptType } {
  if (excerptType === 'document' && documentExcerpt && documentExcerpt.trim().length > 0) {
    const cleaned = documentExcerpt.replace(/\s+/g, ' ').trim();
    const clipped =
      cleaned.length > 420 ? `${cleaned.slice(0, 417).trim()}...` : cleaned;
    return {
      text: clipped,
      usedType: 'document',
    };
  }
  return {
    text: DEFAULT_COMPARISON_EXCERPT,
    usedType: 'default',
  };
}

function hasSpeechSynthesisEnv(): boolean {
  return (
    typeof window !== 'undefined' &&
    'speechSynthesis' in window &&
    typeof window.speechSynthesis?.getVoices === 'function'
  );
}

export class VoiceComparatorController {
  private snapshot: VoiceComparisonSnapshot = {
    status: 'idle',
    voiceIds: [],
    activeIndex: -1,
    activeVoiceId: null,
    excerptType: 'default',
    speed: 1,
    volume: 0.9,
    error: null,
    requiresPrivacyConsent: false,
    selectionSignature: '',
    startedAtMs: null,
    completedVoiceIds: [],
  };

  private comparisonSeq = 0;
  private activeHandle: SpeechChunkHandle | null = null;
  private catalogUnsub: (() => void) | null = null;
  private suspendedMainPlayback = false;
  private listeners = new Set<(snapshot: VoiceComparisonSnapshot) => void>();
  private currentOptions: StartVoiceComparisonOptions | null = null;

  public subscribe(listener: (snapshot: VoiceComparisonSnapshot) => void): () => void {
    this.listeners.add(listener);
    listener(this.getSnapshot());
    return () => {
      this.listeners.delete(listener);
    };
  }

  public getSnapshot(): VoiceComparisonSnapshot {
    return {
      ...this.snapshot,
      voiceIds: [...this.snapshot.voiceIds],
      completedVoiceIds: [...this.snapshot.completedVoiceIds],
    };
  }

  private notify(): void {
    const snap = this.getSnapshot();
    this.listeners.forEach((fn) => {
      try {
        fn(snap);
      } catch {
        // Ignore listener errors
      }
    });
  }

  private clearActiveHandle(): void {
    if (this.activeHandle) {
      this.activeHandle.cancel('user-stop');
      this.activeHandle = null;
    }
  }

  private clearCatalogWatch(): void {
    if (this.catalogUnsub) {
      this.catalogUnsub();
      this.catalogUnsub = null;
    }
  }

  private failComparison(
    message: string,
    options?: StartVoiceComparisonOptions,
    extra?: { requiresPrivacyConsent?: boolean }
  ): void {
    this.comparisonSeq += 1;
    this.clearActiveHandle();
    this.clearCatalogWatch();
    this.snapshot = {
      ...this.snapshot,
      status: 'error',
      activeIndex: -1,
      activeVoiceId: null,
      error: message,
      requiresPrivacyConsent: Boolean(extra?.requiresPrivacyConsent),
    };
    this.notify();
    options?.onError?.(message);
  }

  private validateLiveVoice(
    voice: NormalizedVoice,
    excerptType: ComparisonExcerptType,
    privacyConsentGranted: boolean
  ):
    | { ok: true; liveVoice: NormalizedVoice }
    | { ok: false; message: string; requiresPrivacyConsent?: boolean } {
    if (!hasSpeechSynthesisEnv()) {
      return { ok: true, liveVoice: voice };
    }

    const liveCatalog = getSmartVoiceCatalog();
    const liveVoice =
      liveCatalog.find(
        (v) =>
          v.id === voice.id ||
          (voice.voiceURI && v.voiceURI === voice.voiceURI) ||
          v.rawName === voice.rawName
      ) || null;

    if (!liveVoice) {
      return {
        ok: false,
        message: `La voix « ${voice.displayName} » n'est plus disponible sur votre appareil. La comparaison a été suspendue.`,
      };
    }

    if (excerptType === 'document' && voiceRequiresPrivacyConsent(liveVoice)) {
      if (!privacyConsentGranted || liveVoice.classification.locality !== voice.classification.locality) {
        return {
          ok: false,
          requiresPrivacyConsent: true,
          message:
            "Autorisation requise : cette voix en ligne ou d'origine inconnue nécessite votre accord pour lire un extrait de votre document.",
        };
      }
    }

    return { ok: true, liveVoice };
  }

  public startComparison(options: StartVoiceComparisonOptions): boolean {
    const uniqueVoices: NormalizedVoice[] = [];
    const seenIds = new Set<string>();
    for (const v of options.voices) {
      if (!seenIds.has(v.id)) {
        seenIds.add(v.id);
        uniqueVoices.push(v);
      }
    }

    if (uniqueVoices.length < 2 || uniqueVoices.length > 3) {
      const msg = 'Sélectionnez entre 2 et 3 voix à comparer.';
      this.failComparison(msg, options);
      return false;
    }

    const excerpt = buildComparisonExcerpt(
      options.excerptType || 'default',
      options.documentExcerpt
    );
    const consentGranted = options.privacyConsentGranted === true;

    const validatedVoices: NormalizedVoice[] = [];
    for (const candidate of uniqueVoices) {
      const check = this.validateLiveVoice(candidate, excerpt.usedType, consentGranted);
      if (!check.ok) {
        this.failComparison(check.message, options, {
          requiresPrivacyConsent: check.requiresPrivacyConsent,
        });
        return false;
      }
      validatedVoices.push(check.liveVoice);
    }

    if (
      excerpt.usedType === 'document' &&
      hasRemoteOrUnknownVoiceInSelection(validatedVoices) &&
      !consentGranted
    ) {
      this.failComparison(
        "Autorisation requise pour lire un extrait de votre document avec une voix en ligne ou d'origine inconnue.",
        options,
        { requiresPrivacyConsent: true }
      );
      return false;
    }

    this.clearActiveHandle();
    this.clearCatalogWatch();
    this.comparisonSeq += 1;
    const mySeq = this.comparisonSeq;

    // Suspend main continuous playback without altering book/page/paragraph progress
    const mainState = continuousPlayback.getState();
    if (mainState.status === 'playing' || mainState.status === 'loading') {
      continuousPlayback.pause();
      this.suspendedMainPlayback = true;
    }

    const normalizedSpeed = Math.max(
      0.5,
      Math.min(2, Number.isFinite(options.speed) ? (options.speed as number) : 1)
    );
    const normalizedVolume = Math.max(
      0,
      Math.min(1, Number.isFinite(options.volume) ? (options.volume as number) : 0.9)
    );

    const selectionSignature = computeComparisonSelectionSignature(validatedVoices);

    this.currentOptions = {
      ...options,
      voices: validatedVoices,
      excerptType: excerpt.usedType,
      speed: normalizedSpeed,
      volume: normalizedVolume,
      privacyConsentGranted: consentGranted,
    };

    this.snapshot = {
      status: 'playing',
      voiceIds: validatedVoices.map((v) => v.id),
      activeIndex: 0,
      activeVoiceId: validatedVoices[0].id,
      excerptType: excerpt.usedType,
      speed: normalizedSpeed,
      volume: normalizedVolume,
      error: null,
      requiresPrivacyConsent: false,
      selectionSignature,
      startedAtMs: Date.now(),
      completedVoiceIds: [],
    };
    this.notify();

    if (hasSpeechSynthesisEnv()) {
      this.catalogUnsub = subscribeSmartVoiceCatalog(() => {
        if (mySeq !== this.comparisonSeq || this.snapshot.status !== 'playing') {
          return;
        }
        const activeId = this.snapshot.activeVoiceId;
        const activeCandidate = validatedVoices.find((v) => v.id === activeId);
        if (!activeCandidate) return;
        const liveCheck = this.validateLiveVoice(
          activeCandidate,
          excerpt.usedType,
          consentGranted
        );
        if (!liveCheck.ok) {
          this.failComparison(liveCheck.message, options, {
            requiresPrivacyConsent: liveCheck.requiresPrivacyConsent,
          });
        }
      });
    }

    const playVoiceAtIndex = (index: number) => {
      if (mySeq !== this.comparisonSeq) return;
      if (index >= validatedVoices.length) {
        this.activeHandle = null;
        this.clearCatalogWatch();
        this.snapshot = {
          ...this.snapshot,
          status: 'completed',
          activeIndex: -1,
          activeVoiceId: null,
        };
        this.notify();
        options.onComplete?.(this.getSnapshot());
        return;
      }

      const targetVoice = validatedVoices[index];
      const liveCheck = this.validateLiveVoice(
        targetVoice,
        excerpt.usedType,
        consentGranted
      );
      if (!liveCheck.ok) {
        this.failComparison(liveCheck.message, options, {
          requiresPrivacyConsent: liveCheck.requiresPrivacyConsent,
        });
        return;
      }

      const liveVoice = liveCheck.liveVoice;
      this.snapshot = {
        ...this.snapshot,
        status: 'playing',
        activeIndex: index,
        activeVoiceId: liveVoice.id,
        error: null,
        requiresPrivacyConsent: false,
      };
      this.notify();
      options.onVoiceChange?.(liveVoice, index);

      this.clearActiveHandle();
      const option = toVoiceOption(liveVoice);
      this.activeHandle = speakChunked({
        text: excerpt.text,
        voiceId: liveVoice.id,
        voice: option,
        targetLanguage: liveVoice.lang,
        selectionMode: 'explicit',
        allowRemoteVoice: true,
        allowUnknownOrigin: true,
        remoteConsentGranted:
          excerpt.usedType === 'document' && voiceRequiresPrivacyConsent(liveVoice)
            ? consentGranted
            : true,
        speed: normalizedSpeed,
        volume: normalizedVolume,
        naturalReading: true,
        playbackSource: 'comparison',
        sessionId: `cmp-${mySeq}`,
        fragmentId: `cmp-${mySeq}-v${index}`,
        onEnd: () => {
          if (mySeq !== this.comparisonSeq) return;
          this.activeHandle = null;
          this.snapshot = {
            ...this.snapshot,
            completedVoiceIds: [...this.snapshot.completedVoiceIds, liveVoice.id],
          };
          playVoiceAtIndex(index + 1);
        },
        onError: (err) => {
          if (mySeq !== this.comparisonSeq) return;
          this.activeHandle = null;
          this.clearCatalogWatch();
          const msg = err.message || 'Impossible de lire l’extrait pour cette voix.';
          this.snapshot = {
            ...this.snapshot,
            status: 'error',
            error: msg,
          };
          this.notify();
          options.onError?.(msg);
        },
      });
    };

    playVoiceAtIndex(0);
    return true;
  }

  public restart(): boolean {
    if (!this.currentOptions) return false;
    return this.startComparison(this.currentOptions);
  }

  public stop(): void {
    this.comparisonSeq += 1;
    this.clearActiveHandle();
    this.clearCatalogWatch();
    if (this.snapshot.status === 'playing') {
      this.snapshot = {
        ...this.snapshot,
        status: 'stopped',
        activeIndex: -1,
        activeVoiceId: null,
      };
      this.notify();
    }
  }

  public close(options?: { restoreMainPlayback?: boolean }): void {
    this.stop();
    const shouldRestore = Boolean(options?.restoreMainPlayback && this.suspendedMainPlayback);
    this.suspendedMainPlayback = false;
    this.currentOptions = null;
    this.snapshot = {
      status: 'idle',
      voiceIds: [],
      activeIndex: -1,
      activeVoiceId: null,
      excerptType: 'default',
      speed: 1,
      volume: 0.9,
      error: null,
      requiresPrivacyConsent: false,
      selectionSignature: '',
      startedAtMs: null,
      completedVoiceIds: [],
    };
    this.notify();

    if (shouldRestore) {
      const mainState = continuousPlayback.getState();
      if (mainState.status === 'paused') {
        continuousPlayback.resume();
      }
    }
  }

  public reset(): void {
    this.suspendedMainPlayback = false;
    this.close({ restoreMainPlayback: false });
  }
}

export const voiceComparator = new VoiceComparatorController();

