import {
  assessRtf,
  getRtfRecommendationLabel,
  NEURAL_DEMO_EXTRACTS,
  type NeuralDemoExtract,
} from './localConfig';
import { computeMedian, neuralDiagnostics } from './localDiagnostics';
import type {
  NeuralBackend,
  NeuralBenchmarkSample,
  NeuralBenchmarkSummary,
  NeuralCancellationReason,
  NeuralSynthesisResult,
  RtfRecommendationLabel,
} from './localTypes';

export interface NeuralBenchmarkRunner {
  generate: (params: {
    text: string;
    extractLabel: string;
    speed?: number;
    preferredBackend?: NeuralBackend;
    forceBackendReload?: boolean;
  }) => Promise<NeuralSynthesisResult>;
  cancelActiveGeneration?: (reason?: NeuralCancellationReason, origin?: string) => boolean;
}

export interface LocalNeuralBenchmarkResult {
  samples: NeuralBenchmarkSample[];
  summary: NeuralBenchmarkSummary;
  cancelled: boolean;
  medianRtf: number | null;
  rtfRecommendation: RtfRecommendationLabel | null;
  coldLoadMs: number | null;
  warmAvgGenerationMs: number | null;
}

export async function runLocalNeuralBenchmark(
  runtime: NeuralBenchmarkRunner,
  options?: {
    speed?: number;
    extracts?: NeuralDemoExtract[];
    preferredBackend?: NeuralBackend;
    forceBackendReloadFirst?: boolean;
    onProgress?: (completed: number, total: number, latest: NeuralBenchmarkSample) => void;
    signal?: AbortSignal;
  }
): Promise<LocalNeuralBenchmarkResult> {
  const speed = options?.speed ?? 1.0;
  const extracts = options?.extracts?.length ? options.extracts : NEURAL_DEMO_EXTRACTS;
  const collected: NeuralBenchmarkSample[] = [];
  let cancelled = false;

  const onAbort = () => {
    cancelled = true;
    runtime.cancelActiveGeneration?.('benchmark-cancel', 'localBenchmark.onAbort');
  };

  if (options?.signal) {
    if (options.signal.aborted) {
      cancelled = true;
    } else {
      options.signal.addEventListener('abort', onAbort, { once: true });
    }
  }

  try {
    for (let i = 0; i < extracts.length; i += 1) {
      if (options?.signal?.aborted || cancelled) {
        cancelled = true;
        break;
      }

      const extract = extracts[i];
      try {
        const result = await runtime.generate({
          text: extract.text,
          extractLabel: extract.label,
          speed,
          preferredBackend: options?.preferredBackend,
          forceBackendReload: i === 0 ? Boolean(options?.forceBackendReloadFirst) : false,
        });

        if (options?.signal?.aborted || cancelled) {
          cancelled = true;
          break;
        }

        const recent = neuralDiagnostics.exportReport().recentSamples;
        const fromDiagnostics = recent.length > 0 ? recent[recent.length - 1] : null;
        const latest: NeuralBenchmarkSample =
          fromDiagnostics && fromDiagnostics.extractLabel === extract.label
            ? fromDiagnostics
            : {
                id: `bench-${i + 1}`,
                timestampMs: Date.now(),
                extractLabel: extract.label,
                voiceId: result.voiceId,
                backend: result.backend,
                isFirstGenerationAfterLoad: i === 0,
                generationMs: Math.round(result.generationMs),
                phonemizationMs: Math.round(result.phonemizationMs),
                inferenceMs: Math.round(result.inferenceMs),
                audioDurationMs: Math.round(result.durationSec * 1000),
                timeToFirstSoundMs: Math.round(result.generationMs),
                rtf: result.rtf,
                rtfCategory: assessRtf(result.rtf),
                rtfRecommendation: getRtfRecommendationLabel(result.rtf),
                tokenCount: result.tokenCount,
                charCount: result.charCount ?? extract.text.length,
                fragmentCount: result.fragmentCount ?? 1,
                threadCount: result.threadCount ?? 1,
                wasmSimd: result.wasmSimd ?? true,
                sampleRate: result.sampleRate,
                error: null,
              };

        collected.push(latest);
        options?.onProgress?.(i + 1, extracts.length, latest);
      } catch (err: unknown) {
        const errCode =
          err && typeof err === 'object' && 'code' in err
            ? String((err as { code?: unknown }).code)
            : 'generation-failed';
        if (options?.signal?.aborted || errCode === 'download-cancelled') {
          cancelled = true;
          break;
        }
        const errMsg =
          err && typeof err === 'object' && 'message' in err
            ? String((err as { message?: unknown }).message)
            : String(err);

        const failedSample: NeuralBenchmarkSample = {
          id: `bench-err-${i + 1}`,
          timestampMs: Date.now(),
          extractLabel: extract.label,
          voiceId: 'ff_siwis',
          backend: options?.preferredBackend || 'wasm',
          isFirstGenerationAfterLoad: i === 0,
          generationMs: 0,
          phonemizationMs: 0,
          inferenceMs: 0,
          audioDurationMs: 0,
          timeToFirstSoundMs: null,
          rtf: 999,
          rtfCategory: 'Risque d’interruptions',
          rtfRecommendation: 'Préparation audio recommandée',
          tokenCount: 0,
          charCount: extract.text.length,
          fragmentCount: 0,
          sampleRate: 24000,
          error: errMsg,
        };
        collected.push(failedSample);
        options?.onProgress?.(i + 1, extracts.length, failedSample);
      }
    }
  } finally {
    options?.signal?.removeEventListener('abort', onAbort);
  }

  const summary = neuralDiagnostics.getBenchmarkResults();
  const validRtfs = collected.filter((s) => !s.error).map((s) => s.rtf);
  const localMedianRtf = computeMedian(validRtfs) ?? summary.medianRtf;
  const referenceRtf = localMedianRtf ?? summary.avgRtf;

  return {
    samples: collected,
    summary,
    cancelled,
    medianRtf: localMedianRtf,
    rtfRecommendation:
      referenceRtf !== null ? getRtfRecommendationLabel(referenceRtf) : summary.rtfRecommendation,
    coldLoadMs: summary.modelLoadMs,
    warmAvgGenerationMs: summary.subsequentAvgGenerationMs,
  };
}
