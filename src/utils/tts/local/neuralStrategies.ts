import type { NeuralSynthesisResult } from './localTypes';

export interface NeuralStrategyParagraph {
  id: string;
  text: string;
}

export interface NeuralStrategySynthesizer {
  generate: (params: {
    text: string;
    extractLabel: string;
    speed?: number;
  }) => Promise<NeuralSynthesisResult>;
  cancelActiveGeneration?: () => boolean;
}

export interface ReadyBufferedFragment {
  id: string;
  index: number;
  result: NeuralSynthesisResult;
}

/**
 * Mode A — Lecture continue progressive (préparation Phase 4.2, isolée du lecteur PDF principal).
 * Destinée aux appareils rapides (RTF < 0,8) : génère le fragment courant puis anticipe
 * N fragments suivants dans une file bornée tout en surveillant le RTF en direct.
 */
export class ContinuousNeuralStrategy {
  private bufferQueue = new Map<number, ReadyBufferedFragment>();
  private inFlight = new Map<number, Promise<ReadyBufferedFragment>>();
  private observedRtfs: number[] = [];
  private disposed = false;

  constructor(
    private synthesizer: NeuralStrategySynthesizer,
    private options: {
      lookaheadFragments?: number;
      maxBufferedFragments?: number;
      speed?: number;
      onRtfAlert?: (rtf: number) => void;
    } = {}
  ) {}

  public getObservedRtf(): number | null {
    if (this.observedRtfs.length === 0) return null;
    const sum = this.observedRtfs.reduce((a, b) => a + b, 0);
    return Number((sum / this.observedRtfs.length).toFixed(4));
  }

  public shouldRecommendPreBuffering(): boolean {
    const avg = this.getObservedRtf();
    return avg !== null && avg >= 0.85;
  }

  public getBufferedCount(): number {
    return this.bufferQueue.size;
  }

  private async ensureFragment(
    paragraphs: NeuralStrategyParagraph[],
    index: number
  ): Promise<ReadyBufferedFragment> {
    if (this.disposed) {
      throw new Error('STRATEGY_DISPOSED');
    }

    const existing = this.bufferQueue.get(index);
    if (existing) return existing;

    const pending = this.inFlight.get(index);
    if (pending) return pending;

    const target = paragraphs[index];
    if (!target) {
      throw new Error(`FRAGMENT_OUT_OF_RANGE:${index}`);
    }

    const promise = (async () => {
      const result = await this.synthesizer.generate({
        text: target.text,
        extractLabel: `ModeA-${target.id}`,
        speed: this.options.speed ?? 1.0,
      });

      if (this.disposed) {
        throw new Error('STRATEGY_DISPOSED');
      }

      this.observedRtfs.push(result.rtf);
      if (this.observedRtfs.length > 20) {
        this.observedRtfs.shift();
      }
      if (result.rtf > 0.85) {
        this.options.onRtfAlert?.(result.rtf);
      }

      const entry: ReadyBufferedFragment = {
        id: target.id,
        index,
        result,
      };
      this.bufferQueue.set(index, entry);
      this.trimBuffer(index);
      return entry;
    })().finally(() => {
      this.inFlight.delete(index);
    });

    this.inFlight.set(index, promise);
    return promise;
  }

  private trimBuffer(anchorIndex: number): void {
    const maxBuffered = Math.max(1, this.options.maxBufferedFragments ?? 3);
    // Drop already-played fragments strictly older than anchorIndex
    for (const key of Array.from(this.bufferQueue.keys())) {
      if (key < anchorIndex) {
        this.bufferQueue.delete(key);
      }
    }
    while (this.bufferQueue.size > maxBuffered) {
      const keys = Array.from(this.bufferQueue.keys()).sort((a, b) => b - a);
      this.bufferQueue.delete(keys[0]);
    }
  }

  public async acquireFragmentAndPrefetch(
    paragraphs: NeuralStrategyParagraph[],
    index: number
  ): Promise<ReadyBufferedFragment> {
    const current = await this.ensureFragment(paragraphs, index);

    const lookahead = Math.max(0, Math.min(2, this.options.lookaheadFragments ?? 1));
    const maxBuffered = Math.max(1, this.options.maxBufferedFragments ?? 3);

    // Queue lookahead progressively without overflowing bounded memory buffer
    for (let offset = 1; offset <= lookahead; offset += 1) {
      const nextIdx = index + offset;
      if (
        !this.disposed &&
        nextIdx < paragraphs.length &&
        this.bufferQueue.size + this.inFlight.size < maxBuffered
      ) {
        void this.ensureFragment(paragraphs, nextIdx).catch(() => {
          // Lookahead errors surface on explicit acquire if persistent
        });
      }
    }

    return current;
  }

  public releasePlayedFragment(index: number): void {
    this.bufferQueue.delete(index);
  }

  public dispose(): void {
    this.disposed = true;
    this.bufferQueue.clear();
    this.inFlight.clear();
    this.synthesizer.cancelActiveGeneration?.();
  }
}

export interface PreBufferProgress {
  completedParagraphs: number;
  totalParagraphs: number;
  bufferedAudioSec: number;
  currentRtf: number | null;
  estimatedRemainingMs: number | null;
  canStartPlayback: boolean;
  preBufferWarning: string | null;
}

/**
 * Mode B — Lecture avec préparation audio préalable (préparation Phase 4.2, isolée).
 * Destinée aux appareils où RTF > 1 : prépare volontairement un passage de N paragraphes
 * avec suivi d'avancement, temps estimé honnête et seuil de démarrage anticipé.
 */
export class PreBufferedNeuralStrategy {
  private readyFragments: ReadyBufferedFragment[] = [];
  private disposed = false;

  constructor(private synthesizer: NeuralStrategySynthesizer) {}

  public static estimatePreparationMs(
    totalTextChars: number,
    measuredRtf: number | null
  ): number | null {
    if (!Number.isFinite(totalTextChars) || totalTextChars <= 0) return 0;
    if (measuredRtf === null || !Number.isFinite(measuredRtf) || measuredRtf <= 0) {
      return null;
    }
    // ~14 French characters per second at 1.0x speed
    const estimatedAudioMs = (totalTextChars / 14) * 1000;
    return Math.round(estimatedAudioMs * measuredRtf);
  }

  public static getRtfGuidanceWarning(measuredRtf: number | null): string | null {
    if (measuredRtf !== null && measuredRtf > 1.0) {
      return `Sur cet appareil (RTF ${measuredRtf.toFixed(2)}x > 1), la synthèse est plus lente que l'écoute temps réel. Préparez un passage à l'avance pour éviter toute coupure.`;
    }
    return null;
  }

  public async preparePassage(
    paragraphs: NeuralStrategyParagraph[],
    options?: {
      speed?: number;
      minReadyToStart?: number;
      measuredRtfHint?: number | null;
      signal?: AbortSignal;
      onProgress?: (progress: PreBufferProgress) => void;
    }
  ): Promise<{
    fragments: ReadyBufferedFragment[];
    cancelled: boolean;
    totalAudioSec: number;
    totalGenerationMs: number;
    measuredRtf: number | null;
  }> {
    this.readyFragments = [];
    let cancelled = false;
    let totalAudioSec = 0;
    let totalGenerationMs = 0;

    const minReady = Math.max(1, Math.min(paragraphs.length, options?.minReadyToStart ?? 2));
    const totalChars = paragraphs.reduce((acc, p) => acc + p.text.length, 0);
    let processedChars = 0;

    for (let i = 0; i < paragraphs.length; i += 1) {
      if (this.disposed || options?.signal?.aborted) {
        cancelled = true;
        break;
      }

      const p = paragraphs[i];
      const result = await this.synthesizer.generate({
        text: p.text,
        extractLabel: `ModeB-${p.id}`,
        speed: options?.speed ?? 1.0,
      });

      if (this.disposed || options?.signal?.aborted) {
        cancelled = true;
        break;
      }

      this.readyFragments.push({
        id: p.id,
        index: i,
        result,
      });
      totalAudioSec += result.durationSec;
      totalGenerationMs += result.generationMs;
      processedChars += p.text.length;

      const observedRtf =
        totalAudioSec > 0
          ? Number((totalGenerationMs / (totalAudioSec * 1000)).toFixed(4))
          : options?.measuredRtfHint ?? null;
      const remainingChars = Math.max(0, totalChars - processedChars);
      const estimatedRemainingMs = PreBufferedNeuralStrategy.estimatePreparationMs(
        remainingChars,
        observedRtf
      );

      options?.onProgress?.({
        completedParagraphs: this.readyFragments.length,
        totalParagraphs: paragraphs.length,
        bufferedAudioSec: Number(totalAudioSec.toFixed(2)),
        currentRtf: observedRtf,
        estimatedRemainingMs,
        canStartPlayback: this.readyFragments.length >= minReady,
        preBufferWarning: PreBufferedNeuralStrategy.getRtfGuidanceWarning(observedRtf),
      });
    }

    const finalRtf =
      totalAudioSec > 0
        ? Number((totalGenerationMs / (totalAudioSec * 1000)).toFixed(4))
        : null;

    return {
      fragments: [...this.readyFragments],
      cancelled,
      totalAudioSec: Number(totalAudioSec.toFixed(3)),
      totalGenerationMs: Math.round(totalGenerationMs),
      measuredRtf: finalRtf,
    };
  }

  public getReadyFragments(): ReadyBufferedFragment[] {
    return [...this.readyFragments];
  }

  public dispose(): void {
    this.disposed = true;
    this.readyFragments = [];
    this.synthesizer.cancelActiveGeneration?.();
  }
}
