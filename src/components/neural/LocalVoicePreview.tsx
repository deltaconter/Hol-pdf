import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertCircle,
  ChevronDown,
  ChevronUp,
  Cpu,
  Download,
  FileJson,
  Gauge,
  Loader2,
  Pause,
  Play,
  RotateCcw,
  Square,
  Volume2,
  XCircle,
  Zap,
} from 'lucide-react';
import {
  DEFAULT_LOCAL_VOLUME,
  GENERATION_WAIT_THRESHOLDS_MS,
  MAX_LOCAL_SYNTHESIS_CHARS,
  NEURAL_DEMO_EXTRACTS,
  QUICK_TEST_EXTRACT_ID,
  QUICK_TEST_PHRASE_FR,
  type NeuralDemoExtract,
} from '../../utils/tts/local/localConfig';
import {
  clampNeuralSynthesisText,
  kokoroRuntime,
  type BackendSwitchInspection,
} from '../../utils/tts/local/kokoroRuntime';
import {
  runLocalNeuralBenchmark,
  runWarmPerformanceComparison,
  type LocalNeuralBenchmarkResult,
  type WarmPerformanceComparisonResult,
} from '../../utils/tts/local/localBenchmark';
import {
  getGenerationStageLabel,
  neuralDiagnostics,
} from '../../utils/tts/local/localDiagnostics';
import { formatBytesHuman } from '../../utils/tts/local/modelManifest';
import {
  buildWavDownloadFilenameFromResult,
  encodeFloat32ToWavBlob,
  triggerBrowserBlobDownload,
} from '../../utils/tts/local/wavEncoder';
import type { LocalAudioPlayerSnapshot } from '../../utils/tts/local/localAudioPlayer';
import type {
  GenerationPipelineStage,
  NeuralBackend,
  NeuralBenchmarkSummary,
  NeuralComputeMode,
  NeuralErrorInfo,
  NeuralMemoryMode,
  NeuralSynthesisResult,
} from '../../utils/tts/local/localTypes';
import { speakChunked, type SpeechChunkHandle } from '../../utils/speechText';
import type { VoiceOption } from '../../types';

interface LocalVoicePreviewProps {
  isModelAvailable: boolean;
  isGenerating: boolean;
  isLoadingModel?: boolean;
  isDownloading?: boolean;
  computeMode?: NeuralComputeMode;
  memoryMode?: NeuralMemoryMode;
  activeBackend?: NeuralBackend | null;
  deviceMemoryGb?: number | null;
  currentStage?: GenerationPipelineStage;
  fragmentIndex?: number;
  fragmentCount?: number;
  pendingBackendSwitch?: BackendSwitchInspection | null;
  playerSnapshot: LocalAudioPlayerSnapshot;
  lastResult: NeuralSynthesisResult | null;
  error: NeuralErrorInfo | null;
  selectedBrowserVoice: VoiceOption;
  selectedBrowserVoiceIsLocal?: boolean;
  onGenerateAndPlay: (params: {
    text: string;
    extractId?: string;
    extractLabel: string;
    preferredBackend?: NeuralBackend;
  }) => Promise<void>;
  onCancelGeneration: () => void;
  onSwitchComputeMode?: (mode: NeuralComputeMode) => Promise<void>;
  onSwitchMemoryMode?: (mode: NeuralMemoryMode) => Promise<void>;
  onRetryWithLowMemory?: () => Promise<void>;
  onConfirmDownloadMissingBackend?: (backend: 'webgpu' | 'wasm') => Promise<void>;
  onCancelPendingBackendSwitch?: () => void;
  onTryWithWasm?: () => Promise<void>;
  onPauseAudio: () => void;
  onResumeAudio: () => Promise<void>;
  onStopAudio: () => void;
  onReplayAudio: () => Promise<void>;
  onChangeVolume: (volume: number) => void;
  onStopExternalSpeech: () => void;
  onFallbackToStandardVoices: () => void;
  onBenchmarkComplete: (summary: NeuralBenchmarkSummary) => void;
  benchmarkSummary: NeuralBenchmarkSummary | null;
}

const COMPUTE_MODE_OPTIONS: Array<{
  mode: NeuralComputeMode;
  label: string;
  sublabel: string;
}> = [
  { mode: 'auto', label: 'Automatique (recommandé)', sublabel: 'WebGPU si prêt, repli WASM' },
  { mode: 'webgpu', label: 'WebGPU', sublabel: 'Accélération GPU navigateur' },
  { mode: 'wasm', label: 'WebAssembly', sublabel: 'Moteur CPU stable et portable' },
];

const MEMORY_MODE_OPTIONS: Array<{
  mode: NeuralMemoryMode;
  label: string;
  sublabel: string;
}> = [
  { mode: 'standard', label: 'Standard', sublabel: 'Réutilisation optimale (PC / ≥ 4 Go RAM)' },
  {
    mode: 'low-memory',
    label: 'Mémoire réduite',
    sublabel: 'Chargement progressif (mobile ≤ 2 Go RAM)',
  },
];

export const LocalVoicePreview: React.FC<LocalVoicePreviewProps> = ({
  isModelAvailable,
  isGenerating,
  isLoadingModel = false,
  isDownloading = false,
  computeMode = 'auto',
  memoryMode = 'standard',
  activeBackend = null,
  deviceMemoryGb = null,
  currentStage = 'idle',
  fragmentIndex = 0,
  fragmentCount = 0,
  pendingBackendSwitch = null,
  playerSnapshot,
  lastResult,
  error,
  selectedBrowserVoice,
  selectedBrowserVoiceIsLocal = false,
  onGenerateAndPlay,
  onCancelGeneration,
  onSwitchComputeMode = async () => {},
  onSwitchMemoryMode = async () => {},
  onRetryWithLowMemory = async () => {},
  onConfirmDownloadMissingBackend = async () => {},
  onCancelPendingBackendSwitch = () => {},
  onTryWithWasm = async () => {},
  onPauseAudio,
  onResumeAudio,
  onStopAudio,
  onReplayAudio,
  onChangeVolume,
  onStopExternalSpeech,
  onFallbackToStandardVoices,
  onBenchmarkComplete,
  benchmarkSummary,
}) => {
  const [selectedExtractId, setSelectedExtractId] = useState<NeuralDemoExtract['id'] | 'custom'>(
    'narration'
  );
  const [customText, setCustomText] = useState(
    'Bonjour ! Voici un essai court avec la voix neuronale locale en français : 2025, 3,5 % et 100 €.'
  );
  const [isBenchmarking, setIsBenchmarking] = useState(false);
  const [benchmarkProgress, setBenchmarkProgress] = useState<{
    completed: number;
    total: number;
  } | null>(null);
  const [lastBenchmarkResult, setLastBenchmarkResult] = useState<LocalNeuralBenchmarkResult | null>(
    null
  );
  const [isWarmComparing, setIsWarmComparing] = useState(false);
  const [warmProgress, setWarmProgress] = useState<{
    completed: number;
    total: number;
  } | null>(null);
  const [warmComparisonResult, setWarmComparisonResult] =
    useState<WarmPerformanceComparisonResult | null>(null);
  const [showAdvancedDetails, setShowAdvancedDetails] = useState(false);
  const [lastExportNotice, setLastExportNotice] = useState<string | null>(null);
  const [liveElapsedMs, setLiveElapsedMs] = useState(0);

  const benchmarkAbortRef = useRef<AbortController | null>(null);
  const warmAbortRef = useRef<AbortController | null>(null);
  const advancedSectionRef = useRef<HTMLDivElement | null>(null);

  // Experimental Voice A (browser) vs Voice B (Kokoro local) comparator state
  const [activeAbVoice, setActiveAbVoice] = useState<'A' | 'B' | null>(null);
  const [abRemoteConsent, setAbRemoteConsent] = useState(false);
  const abHandleRef = useRef<SpeechChunkHandle | null>(null);
  const abGenRef = useRef(0);

  const isBusy = isGenerating || isLoadingModel;

  useEffect(() => {
    if (!isBusy) {
      setLiveElapsedMs(0);
      return;
    }
    const updateElapsed = () => {
      const trace = neuralDiagnostics.getGenerationTrace();
      setLiveElapsedMs(trace.elapsedGenerationMs ?? 0);
    };
    updateElapsed();
    const timer = setInterval(updateElapsed, 250);
    return () => clearInterval(timer);
  }, [isBusy]);

  useEffect(() => {
    return () => {
      abGenRef.current += 1;
      abHandleRef.current?.cancel('user-stop');
      abHandleRef.current = null;
      benchmarkAbortRef.current?.abort();
      warmAbortRef.current?.abort();
    };
  }, []);

  const activeTextInfo = useMemo(() => {
    if (selectedExtractId === 'custom') {
      const clamped = clampNeuralSynthesisText(customText, MAX_LOCAL_SYNTHESIS_CHARS);
      return {
        label: 'Personnalisé',
        text: clamped.text,
        wasTruncated: clamped.wasTruncated,
        rawLength: customText.trim().length,
      };
    }
    const found =
      NEURAL_DEMO_EXTRACTS.find((e) => e.id === selectedExtractId) || NEURAL_DEMO_EXTRACTS[0];
    return {
      label: found.label,
      text: found.text,
      wasTruncated: false,
      rawLength: found.text.length,
    };
  }, [selectedExtractId, customText]);

  const stopAbBrowserVoice = () => {
    abGenRef.current += 1;
    abHandleRef.current?.cancel('user-stop');
    abHandleRef.current = null;
    if (activeAbVoice === 'A') {
      setActiveAbVoice(null);
    }
  };

  const handlePlayLocal = async () => {
    if (isBusy || isDownloading || isBenchmarking || isWarmComparing) return;
    stopAbBrowserVoice();
    setActiveAbVoice(null);
    setLastExportNotice(null);
    await onGenerateAndPlay({
      text: activeTextInfo.text,
      extractId: selectedExtractId,
      extractLabel: activeTextInfo.label,
    });
  };

  const handleQuickTest = async () => {
    if (isBusy || isDownloading || isBenchmarking || isWarmComparing) return;
    stopAbBrowserVoice();
    setActiveAbVoice(null);
    setLastExportNotice(null);
    await onGenerateAndPlay({
      text: QUICK_TEST_PHRASE_FR,
      extractId: QUICK_TEST_EXTRACT_ID,
      extractLabel: 'Test rapide',
    });
  };

  const handlePlayCompareVoiceA = () => {
    onStopAudio();
    onCancelGeneration();
    onStopExternalSpeech();
    stopAbBrowserVoice();

    if (!activeTextInfo.text) return;

    const currentGen = abGenRef.current;
    setActiveAbVoice('A');

    abHandleRef.current = speakChunked({
      text: activeTextInfo.text,
      voiceId: selectedBrowserVoice.id,
      voice: selectedBrowserVoice,
      speed: 1.0,
      volume: playerSnapshot.volume ?? DEFAULT_LOCAL_VOLUME,
      playbackSource: 'comparison',
      sessionId: `ab-browser-${currentGen}`,
      fragmentId: `ab-browser-${selectedExtractId}`,
      remoteConsentGranted: abRemoteConsent || selectedExtractId !== 'custom',
      onEnd: () => {
        if (currentGen === abGenRef.current) {
          abHandleRef.current = null;
          setActiveAbVoice(null);
        }
      },
      onError: () => {
        if (currentGen === abGenRef.current) {
          abHandleRef.current = null;
          setActiveAbVoice(null);
        }
      },
    });
  };

  const handlePlayCompareVoiceB = async () => {
    if (isBusy || isDownloading || isBenchmarking || isWarmComparing) return;
    stopAbBrowserVoice();
    setActiveAbVoice('B');
    try {
      await onGenerateAndPlay({
        text: activeTextInfo.text,
        extractId: selectedExtractId,
        extractLabel: `Comparateur (${activeTextInfo.label})`,
      });
    } finally {
      setActiveAbVoice(null);
    }
  };

  const handleRunBenchmark = async () => {
    if (!isModelAvailable || isBenchmarking || isWarmComparing || isBusy || isDownloading) return;
    stopAbBrowserVoice();
    onStopAudio();
    setLastExportNotice(null);

    const controller = new AbortController();
    benchmarkAbortRef.current = controller;
    setIsBenchmarking(true);
    setBenchmarkProgress({ completed: 0, total: NEURAL_DEMO_EXTRACTS.length });

    try {
      const result = await runLocalNeuralBenchmark(kokoroRuntime, {
        speed: 1.0,
        signal: controller.signal,
        onProgress: (completed, total) => {
          setBenchmarkProgress({ completed, total });
        },
      });
      setLastBenchmarkResult(result);
      onBenchmarkComplete(result.summary);
    } catch {
      // Error surfaced via runtime error state
    } finally {
      benchmarkAbortRef.current = null;
      setIsBenchmarking(false);
    }
  };

  const handleCancelBenchmark = () => {
    benchmarkAbortRef.current?.abort();
  };

  const handleRunWarmComparison = async () => {
    if (!isModelAvailable || isBenchmarking || isWarmComparing || isBusy || isDownloading) return;
    stopAbBrowserVoice();
    onStopAudio();
    setLastExportNotice(null);

    const controller = new AbortController();
    warmAbortRef.current = controller;
    setIsWarmComparing(true);
    setWarmProgress({ completed: 0, total: 3 });

    try {
      const result = await runWarmPerformanceComparison(kokoroRuntime, {
        text: QUICK_TEST_PHRASE_FR,
        extractId: QUICK_TEST_EXTRACT_ID,
        extractLabel: 'Test rapide (à chaud)',
        runsCount: 3,
        speed: 1.0,
        signal: controller.signal,
        onRunComplete: (completed, total) => {
          setWarmProgress({ completed, total });
        },
      });
      setWarmComparisonResult(result);
      onBenchmarkComplete(neuralDiagnostics.getBenchmarkResults());
    } catch {
      // Error surfaced via runtime error state
    } finally {
      warmAbortRef.current = null;
      setIsWarmComparing(false);
    }
  };

  const handleCancelWarmComparison = () => {
    warmAbortRef.current?.abort();
  };

  const handleDownloadWav = () => {
    if (!lastResult || lastResult.samples.length === 0) return;
    const wavBlob = encodeFloat32ToWavBlob(lastResult.samples, lastResult.sampleRate, 1);
    const filename = buildWavDownloadFilenameFromResult(lastResult);
    const ok = triggerBrowserBlobDownload(wavBlob, filename);
    if (ok) {
      setLastExportNotice(`Extrait audio exporté : ${filename}`);
    }
  };

  const handleDownloadTechnicalReport = () => {
    const report = neuralDiagnostics.buildAnonymizedTechnicalReport();
    const jsonBlob = new Blob([JSON.stringify(report, null, 2)], {
      type: 'application/json',
    });
    const filename = 'holpdf-neural-rapport-technique.json';
    const ok = triggerBrowserBlobDownload(jsonBlob, filename);
    if (ok) {
      setLastExportNotice(`Rapport technique exporté : ${filename}`);
    }
  };

  const isPlaying = playerSnapshot.status === 'playing';
  const isPaused = playerSnapshot.status === 'paused';
  const needsRemoteConsentForCustom =
    selectedExtractId === 'custom' && !selectedBrowserVoiceIsLocal;
  const technicalSnapshot = showAdvancedDetails
    ? neuralDiagnostics.buildAnonymizedTechnicalReport()
    : null;

  const waitMessage = useMemo(() => {
    if (liveElapsedMs >= GENERATION_WAIT_THRESHOLDS_MS.takingLonger) {
      return 'La première génération ou le backend WebGPU prend plus de temps que prévu.';
    }
    if (liveElapsedMs >= GENERATION_WAIT_THRESHOLDS_MS.preparing) {
      return 'Génération locale en cours…';
    }
    return isLoadingModel ? 'Chargement du modèle en mémoire…' : 'Préparation…';
  }, [isLoadingModel, liveElapsedMs]);

  const showWasmSlowSuggestion =
    isBusy &&
    liveElapsedMs >= GENERATION_WAIT_THRESHOLDS_MS.suggestWasmFallback &&
    (activeBackend === 'webgpu' || computeMode === 'webgpu' || computeMode === 'auto');

  const isAudioBlockedState =
    playerSnapshot.isBlockedByAutoplay ||
    (playerSnapshot.status === 'error' && Boolean(lastResult) && !error);

  return (
    <div className="p-3 rounded-xl bg-[#090e1f]/90 border border-slate-800/80 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <span className="text-xs font-semibold text-slate-100 leading-snug">
          Banc d&apos;essai vocal local
        </span>
        <span className="text-[11px] text-slate-300 leading-snug break-words">
          fr-FR · ff_siwis · 24 kHz · {memoryMode === 'low-memory' ? 'Mémoire réduite' : 'Standard'}
        </span>
      </div>

      {deviceMemoryGb !== null && deviceMemoryGb <= 2 && memoryMode === 'standard' && !error && (
        <div className="p-2 rounded-lg bg-amber-950/35 border border-amber-500/35 flex flex-wrap items-center justify-between gap-2 text-[11px] text-amber-100">
          <span className="min-w-0 flex-1 leading-snug">
            Mémoire estimée à {deviceMemoryGb} Go : le mode « Mémoire réduite » est conseillé pour éviter les erreurs d&apos;allocation sur mobile.
          </span>
          <button
            type="button"
            disabled={isBusy || isDownloading}
            onClick={() => {
              void onSwitchMemoryMode('low-memory');
            }}
            className="min-h-[36px] px-2.5 py-1 rounded-lg bg-amber-600/35 hover:bg-amber-600/50 border border-amber-400/50 text-amber-50 font-semibold cursor-pointer shrink-0"
          >
            Activer mémoire réduite
          </button>
        </div>
      )}

      {/* Extract Selector */}
      <div className="flex flex-wrap gap-1.5">
        {NEURAL_DEMO_EXTRACTS.map((ext) => (
          <button
            key={ext.id}
            type="button"
            disabled={isBusy}
            onClick={() => setSelectedExtractId(ext.id)}
            className={`min-h-[38px] px-2.5 py-1.5 rounded-lg border text-[11px] font-medium cursor-pointer transition-colors disabled:opacity-50 ${
              selectedExtractId === ext.id
                ? 'bg-purple-600/25 border-purple-500 text-purple-200'
                : 'bg-slate-900 border-slate-800 text-slate-300 hover:border-slate-700'
            }`}
          >
            {ext.label}
          </button>
        ))}
        <button
          type="button"
          disabled={isBusy}
          onClick={() => setSelectedExtractId('custom')}
          className={`min-h-[38px] px-2.5 py-1.5 rounded-lg border text-[11px] font-medium cursor-pointer transition-colors disabled:opacity-50 ${
            selectedExtractId === 'custom'
              ? 'bg-purple-600/25 border-purple-500 text-purple-200'
              : 'bg-slate-900 border-slate-800 text-slate-300 hover:border-slate-700'
          }`}
        >
          Texte libre
        </button>
      </div>

      {/* Extract Display or Custom Textarea */}
      {selectedExtractId === 'custom' ? (
        <div className="space-y-1">
          <textarea
            value={customText}
            onChange={(e) => setCustomText(e.target.value)}
            rows={3}
            maxLength={MAX_LOCAL_SYNTHESIS_CHARS + 100}
            placeholder="Saisissez un court texte français (accents, chiffres, ponctuation)…"
            className="w-full p-2.5 rounded-xl bg-slate-900/90 border border-slate-800 focus:border-purple-500/60 focus:outline-none text-xs text-slate-100 placeholder:text-slate-500 resize-none"
          />
          <div className="flex items-center justify-between gap-2 text-[10px] text-slate-400">
            <span>
              {activeTextInfo.wasTruncated
                ? `Essai libre limité à ${MAX_LOCAL_SYNTHESIS_CHARS} caractères dans ce champ.`
                : 'Traitement 100 % local (aucun envoi serveur).'}
            </span>
            <span
              className={
                activeTextInfo.rawLength > MAX_LOCAL_SYNTHESIS_CHARS
                  ? 'text-amber-300 font-medium'
                  : ''
              }
            >
              {Math.min(activeTextInfo.rawLength, MAX_LOCAL_SYNTHESIS_CHARS)} /{' '}
              {MAX_LOCAL_SYNTHESIS_CHARS} car.
            </span>
          </div>
        </div>
      ) : (
        <p className="p-2.5 rounded-xl bg-slate-900/70 border border-slate-800/80 text-[11px] text-slate-300 leading-relaxed">
          « {activeTextInfo.text} »
        </p>
      )}

      {/* Primary Synthesis & Player Controls */}
      <div className="flex flex-col sm:flex-row sm:flex-wrap items-stretch sm:items-center gap-2">
        {isBusy ? (
          <button
            type="button"
            onClick={onCancelGeneration}
            className="w-full sm:w-auto min-h-[44px] px-3.5 py-2 rounded-xl bg-rose-600 hover:bg-rose-500 text-white text-xs font-semibold inline-flex items-center justify-center gap-1.5 cursor-pointer"
          >
            <Loader2 size={14} className="animate-spin shrink-0" />
            <span>Annuler la synthèse</span>
          </button>
        ) : (
          <>
            <button
              type="button"
              disabled={!isModelAvailable || !activeTextInfo.text || isBenchmarking || isWarmComparing || isDownloading}
              onClick={() => {
                void handlePlayLocal();
              }}
              className="w-full sm:w-auto min-h-[44px] px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 disabled:cursor-not-allowed text-white text-xs font-semibold inline-flex items-center justify-center gap-1.5 cursor-pointer"
            >
              <Play size={14} fill="currentColor" />
              <span>Tester la voix</span>
            </button>

            <button
              type="button"
              disabled={!isModelAvailable || isBenchmarking || isWarmComparing || isDownloading}
              onClick={() => {
                void handleQuickTest();
              }}
              className="w-full sm:w-auto min-h-[44px] px-3.5 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 disabled:opacity-40 disabled:cursor-not-allowed border border-slate-700 text-slate-100 text-xs font-medium inline-flex items-center justify-center gap-1.5 cursor-pointer"
            >
              <Zap size={13} className="text-amber-300 shrink-0" />
              <span>Test rapide</span>
            </button>
          </>
        )}

        {isPlaying ? (
          <button
            type="button"
            onClick={onPauseAudio}
            className="w-full sm:w-auto min-h-[44px] px-3 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-100 text-xs font-medium inline-flex items-center justify-center gap-1.5 cursor-pointer"
          >
            <Pause size={14} />
            <span>Pause</span>
          </button>
        ) : isPaused ? (
          <button
            type="button"
            onClick={() => {
              void onResumeAudio();
            }}
            className="w-full sm:w-auto min-h-[44px] px-3 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-100 text-xs font-medium inline-flex items-center justify-center gap-1.5 cursor-pointer"
          >
            <Play size={14} />
            <span>Reprendre</span>
          </button>
        ) : null}

        {(isPlaying || isPaused) && (
          <button
            type="button"
            onClick={onStopAudio}
            className="w-full sm:w-auto min-h-[44px] px-3 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-medium inline-flex items-center justify-center gap-1.5 cursor-pointer"
          >
            <Square size={13} fill="currentColor" />
            <span>Arrêt</span>
          </button>
        )}

        {lastResult && !isBusy && (
          <>
            <button
              type="button"
              onClick={() => {
                void onReplayAudio();
              }}
              className="w-full sm:w-auto min-h-[44px] px-3 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-medium inline-flex items-center justify-center gap-1.5 cursor-pointer"
            >
              <RotateCcw size={13} />
              <span>Réécouter</span>
            </button>

            <button
              type="button"
              onClick={handleDownloadWav}
              className="w-full sm:w-auto min-h-[44px] px-3 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-100 text-xs font-medium inline-flex items-center justify-center gap-1.5 cursor-pointer"
            >
              <Download size={13} />
              <span>Télécharger l&apos;extrait WAV</span>
            </button>
          </>
        )}
      </div>

      {/* Live Wait State (zero fake percentages, real pipeline stage & elapsed time) */}
      {isBusy && (
        <div className="p-2.5 rounded-xl bg-slate-900/90 border border-purple-500/35 space-y-2 text-[11px]">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-semibold text-slate-100">{waitMessage}</span>
            <span className="font-mono text-purple-300 tabular-nums">
              {(liveElapsedMs / 1000).toFixed(1)} s
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[10px] text-slate-300">
            <span>Étape : {getGenerationStageLabel(currentStage)}</span>
            <span>Moteur : {(activeBackend || computeMode).toUpperCase()}</span>
            {fragmentCount > 0 && (
              <span className="tabular-nums">
                Fragment : {Math.max(1, fragmentIndex)} / {fragmentCount}
              </span>
            )}
          </div>
          {showWasmSlowSuggestion && (
            <div className="pt-1 flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  void onTryWithWasm();
                }}
                className="min-h-[40px] px-3 py-1.5 rounded-lg bg-amber-500/20 hover:bg-amber-500/30 border border-amber-400/50 text-amber-100 text-[11px] font-semibold cursor-pointer"
              >
                Essayer avec WebAssembly
              </button>
            </div>
          )}
        </div>
      )}

      {/* AudioContext Autoplay Blocked Recovery Banner */}
      {isAudioBlockedState && lastResult && !isBusy && (
        <div className="p-2.5 rounded-xl bg-amber-950/45 border border-amber-500/45 space-y-2 text-[11px] text-amber-100">
          <div className="flex items-start gap-2">
            <AlertCircle size={14} className="text-amber-300 shrink-0 mt-0.5" />
            <span>
              {playerSnapshot.errorMessage ||
                "Audio généré prêt, mais le navigateur a bloqué la lecture automatique. Touchez « Réessayer la lecture »."}
            </span>
          </div>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => {
                void onReplayAudio();
              }}
              className="min-h-[40px] px-3 py-1.5 rounded-lg bg-amber-600/35 hover:bg-amber-600/50 border border-amber-400/50 text-amber-50 font-semibold cursor-pointer"
            >
              Réessayer la lecture
            </button>
            <button
              type="button"
              onClick={handleDownloadWav}
              className="min-h-[40px] px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-100 font-medium cursor-pointer"
            >
              Télécharger l&apos;extrait WAV
            </button>
          </div>
        </div>
      )}

      {/* Volume Control */}
      <label className="flex items-center gap-2.5 text-[11px] text-slate-300">
        <Volume2 size={14} className="text-slate-400 shrink-0" />
        <span className="shrink-0">Volume local</span>
        <input
          type="range"
          min={0}
          max={1}
          step={0.05}
          value={playerSnapshot.volume}
          onChange={(e) => onChangeVolume(Number(e.target.value))}
          className="flex-1 accent-purple-500 cursor-pointer"
        />
        <span className="w-9 text-right text-slate-400 tabular-nums">
          {Math.round(playerSnapshot.volume * 100)}%
        </span>
      </label>

      {lastExportNotice && (
        <p className="text-[11px] text-emerald-300">{lastExportNotice}</p>
      )}

      {/* Real Synthesis / Memory / WebGPU Error Recovery */}
      {error && (
        <div className="p-2.5 rounded-xl bg-rose-950/50 border border-rose-500/40 space-y-2 text-[11px] text-rose-200">
          <div className="flex items-start gap-2">
            <AlertCircle size={14} className="text-rose-400 shrink-0 mt-0.5" />
            <div className="space-y-0.5 min-w-0">
              <p>{error.message}</p>
              {error.cause && (
                <p className="text-[10px] text-rose-300/80 break-all">Détail : {error.cause}</p>
              )}
              {(error.code === 'memory-allocation-failed' || error.code === 'out-of-memory') && (
                <p className="text-[10px] text-slate-300">
                  Le modèle téléchargé reste intact dans le stockage local (aucun fichier supprimé).
                </p>
              )}
            </div>
          </div>
          <div className="flex flex-wrap gap-2">
            {(error.code === 'memory-allocation-failed' || error.code === 'out-of-memory') && (
              <>
                <button
                  type="button"
                  disabled={isDownloading || isBusy}
                  onClick={() => {
                    void onRetryWithLowMemory();
                  }}
                  className="min-h-[40px] px-3 py-1.5 rounded-lg bg-amber-600/35 hover:bg-amber-600/50 border border-amber-400/50 text-amber-50 font-semibold cursor-pointer disabled:opacity-50"
                >
                  Essayer le mode mémoire réduite
                </button>
                <button
                  type="button"
                  onClick={onFallbackToStandardVoices}
                  className="min-h-[40px] px-3 py-1.5 rounded-lg bg-slate-800 border border-slate-700 text-slate-200 font-medium cursor-pointer"
                >
                  Utiliser les voix standard
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setShowAdvancedDetails(true);
                    setTimeout(() => {
                      advancedSectionRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
                    }, 50);
                  }}
                  className="min-h-[40px] px-3 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 border border-slate-700 text-slate-200 font-medium cursor-pointer"
                >
                  Voir le diagnostic
                </button>
              </>
            )}

            {error.code !== 'memory-allocation-failed' && error.code !== 'out-of-memory' && (
              <>
                {(error.canFallbackToWasm ||
                  error.code === 'webgpu-failed' ||
                  error.code === 'gpu-device-lost' ||
                  error.code === 'worker-timeout') && (
                  <button
                    type="button"
                    disabled={isDownloading || isBusy}
                    onClick={() => {
                      void onTryWithWasm();
                    }}
                    className="min-h-[40px] px-3 py-1.5 rounded-lg bg-amber-600/35 hover:bg-amber-600/50 border border-amber-400/50 text-amber-50 font-semibold cursor-pointer disabled:opacity-50"
                  >
                    Essayer avec WebAssembly (~14,2 Mo max)
                  </button>
                )}
                {error.canRetry !== false && isModelAvailable && (
                  <button
                    type="button"
                    disabled={isDownloading || isBusy}
                    onClick={() => {
                      void handlePlayLocal();
                    }}
                    className="min-h-[40px] px-3 py-1.5 rounded-lg bg-rose-600/30 border border-rose-400/40 text-rose-100 font-medium cursor-pointer disabled:opacity-50"
                  >
                    Réessayer
                  </button>
                )}
                <button
                  type="button"
                  onClick={onFallbackToStandardVoices}
                  className="min-h-[40px] px-3 py-1.5 rounded-lg bg-slate-800 border border-slate-700 text-slate-200 font-medium cursor-pointer"
                >
                  Utiliser les voix standard
                </button>
              </>
            )}
          </div>
        </div>
      )}

      {/* Last Measured Synthesis Summary */}
      {lastResult && (
        <div className="p-2.5 rounded-xl bg-slate-900/75 border border-slate-800/80 grid grid-cols-2 sm:grid-cols-4 gap-2 text-[10px]">
          <div>
            <span className="text-slate-400 block">Durée audio ({lastResult.extractLabel || 'Extrait'})</span>
            <span className="font-semibold text-slate-100 tabular-nums">
              {lastResult.durationSec.toFixed(2)} s
            </span>
          </div>
          <div>
            <span className="text-slate-400 block">Temps de génération</span>
            <span className="font-semibold text-slate-100 tabular-nums">
              {lastResult.generationMs} ms
            </span>
          </div>
          <div>
            <span className="text-slate-400 block">RTF mesuré</span>
            <span className="font-semibold text-slate-100 tabular-nums">
              {lastResult.rtf.toFixed(3)}x
            </span>
          </div>
          <div>
            <span className="text-slate-400 block">Moteur utilisé</span>
            <span className="font-semibold text-slate-100 uppercase">
              {lastResult.backend}
              {lastResult.fallbackAttempted ? ' (repli)' : ''}
            </span>
          </div>
        </div>
      )}

      {/* Experimental A/B Comparator */}
      <div className="pt-2 border-t border-slate-800/80 space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-1.5">
          <span className="text-[11px] font-semibold text-slate-200 flex items-center gap-1.5">
            <Activity size={13} className="text-slate-400 shrink-0" />
            <span>Comparer les voix (1,0x)</span>
          </span>
          <span className="text-[10px] text-slate-400">
            Navigateur vs Kokoro local
          </span>
        </div>

        {needsRemoteConsentForCustom && (
          <label className="flex items-start gap-2 p-2 rounded-lg bg-amber-950/35 border border-amber-500/35 text-[11px] text-amber-200 cursor-pointer">
            <input
              type="checkbox"
              checked={abRemoteConsent}
              onChange={(e) => setAbRemoteConsent(e.target.checked)}
              className="mt-0.5 accent-amber-500"
            />
            <span>
              Voix A ({selectedBrowserVoice.name}) peut utiliser un service vocal du navigateur pour ce
              texte personnalisé. Cochez pour autoriser la lecture de comparaison sur Voix A.
            </span>
          </label>
        )}

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
          {activeAbVoice === 'A' ? (
            <button
              type="button"
              onClick={stopAbBrowserVoice}
              className="min-h-[44px] px-3 py-2 rounded-xl bg-rose-600/25 border border-rose-500/50 text-rose-200 text-xs font-semibold inline-flex items-center justify-center gap-1.5 cursor-pointer text-center"
            >
              <XCircle size={13} className="shrink-0" />
              <span>Arrêter Voix A (Navigateur)</span>
            </button>
          ) : (
            <button
              type="button"
              disabled={!activeTextInfo.text || (needsRemoteConsentForCustom && !abRemoteConsent)}
              onClick={handlePlayCompareVoiceA}
              className="min-h-[44px] px-3 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 disabled:opacity-40 disabled:cursor-not-allowed border border-slate-700 text-slate-200 text-xs font-medium inline-flex items-center justify-center gap-1.5 cursor-pointer text-left"
            >
              <Play size={12} className="shrink-0" />
              <span className="whitespace-normal break-words leading-snug">
                Voix A : {selectedBrowserVoice.name}
              </span>
            </button>
          )}

          <button
            type="button"
            disabled={!isModelAvailable || !activeTextInfo.text || isBusy || isBenchmarking || isWarmComparing || isDownloading}
            onClick={() => {
              void handlePlayCompareVoiceB();
            }}
            className="min-h-[44px] px-3 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 disabled:opacity-40 disabled:cursor-not-allowed border border-slate-700 text-slate-200 text-xs font-medium inline-flex items-center justify-center gap-1.5 cursor-pointer"
          >
            <Play size={12} className="shrink-0" />
            <span>Voix B : Kokoro local (ff_siwis)</span>
          </button>
        </div>
      </div>

      {/* Real Device Benchmark Runner, Warm Comparison & JSON Technical Export */}
      <div className="pt-2 border-t border-slate-800/80 space-y-2">
        <div className="flex flex-col sm:flex-row sm:flex-wrap items-stretch sm:items-center justify-between gap-2">
          {isBenchmarking ? (
            <button
              type="button"
              onClick={handleCancelBenchmark}
              className="w-full sm:w-auto min-h-[44px] px-3 py-2 rounded-xl bg-rose-600/25 border border-rose-500/50 text-rose-200 text-xs font-semibold inline-flex items-center justify-center gap-1.5 cursor-pointer"
            >
              <Loader2 size={13} className="animate-spin shrink-0" />
              <span>
                Test {benchmarkProgress?.completed ?? 0}/{benchmarkProgress?.total ?? 3} (Annuler)
              </span>
            </button>
          ) : (
            <button
              type="button"
              disabled={!isModelAvailable || isBusy || isWarmComparing || isDownloading}
              onClick={() => {
                void handleRunBenchmark();
              }}
              className="w-full sm:w-auto min-h-[44px] px-3 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 disabled:opacity-40 disabled:cursor-not-allowed border border-slate-700 text-slate-100 text-xs font-semibold inline-flex items-center justify-center gap-1.5 cursor-pointer"
            >
              <Gauge size={13} className="shrink-0" />
              <span>Tester les performances de mon appareil</span>
            </button>
          )}

          {isWarmComparing ? (
            <button
              type="button"
              onClick={handleCancelWarmComparison}
              className="w-full sm:w-auto min-h-[44px] px-3 py-2 rounded-xl bg-rose-600/25 border border-rose-500/50 text-rose-200 text-xs font-semibold inline-flex items-center justify-center gap-1.5 cursor-pointer"
            >
              <Loader2 size={13} className="animate-spin shrink-0" />
              <span>
                À chaud {warmProgress?.completed ?? 0}/{warmProgress?.total ?? 3} (Annuler)
              </span>
            </button>
          ) : (
            <button
              type="button"
              disabled={!isModelAvailable || isBusy || isBenchmarking || isDownloading}
              onClick={() => {
                void handleRunWarmComparison();
              }}
              className="w-full sm:w-auto min-h-[44px] px-3 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 disabled:opacity-40 disabled:cursor-not-allowed border border-slate-700 text-slate-100 text-xs font-medium inline-flex items-center justify-center gap-1.5 cursor-pointer"
            >
              <Zap size={13} className="text-purple-300 shrink-0" />
              <span>Comparer les performances à chaud</span>
            </button>
          )}

          <button
            type="button"
            onClick={handleDownloadTechnicalReport}
            className="w-full sm:w-auto min-h-[44px] px-3 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 border border-slate-700 text-slate-200 text-xs font-medium inline-flex items-center justify-center gap-1.5 cursor-pointer"
          >
            <FileJson size={13} className="shrink-0" />
            <span>Télécharger le rapport technique</span>
          </button>
        </div>

        {warmComparisonResult && warmComparisonResult.runs.length > 0 && (
          <div className="p-2.5 rounded-xl bg-slate-900/70 border border-purple-500/30 space-y-1.5 text-[10px] text-slate-300">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-semibold text-slate-100">
                Comparaison à chaud ({warmComparisonResult.runs.length} passes sans rechargement)
              </span>
              <span className="uppercase text-purple-300 font-semibold">
                {warmComparisonResult.backend || activeBackend || 'wasm'}
              </span>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-1.5 tabular-nums">
              {warmComparisonResult.runs.map((r) => (
                <div
                  key={r.runIndex}
                  className="p-1.5 rounded-lg bg-slate-950/60 border border-slate-800/80"
                >
                  <span className="text-slate-400 block">Génération {r.runIndex}</span>
                  <span className="font-semibold text-slate-100">
                    {r.generationMs} ms · RTF {r.rtf.toFixed(3)}x
                  </span>
                </div>
              ))}
            </div>
            <div className="flex flex-wrap gap-x-3 gap-y-1 tabular-nums text-slate-300">
              {warmComparisonResult.averageGenerationMs !== null && (
                <span>Moyenne : {warmComparisonResult.averageGenerationMs} ms</span>
              )}
              {warmComparisonResult.medianGenerationMs !== null && (
                <span>Médiane : {Math.round(warmComparisonResult.medianGenerationMs)} ms</span>
              )}
              {warmComparisonResult.medianRtf !== null && (
                <span>RTF médian : {warmComparisonResult.medianRtf.toFixed(3)}x</span>
              )}
            </div>
          </div>
        )}

        {benchmarkSummary && benchmarkSummary.sampleCount > 0 && (
          <div className="p-2.5 rounded-xl bg-slate-900/60 border border-slate-800 space-y-1.5 text-[10px] text-slate-300">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-semibold text-slate-100">
                {benchmarkSummary.rtfRecommendation || benchmarkSummary.rtfCategory}
              </span>
              <span className="text-slate-400">
                {benchmarkSummary.sampleCount} mesure(s)
                {lastBenchmarkResult?.cancelled ? ' · Interrompu' : ''}
              </span>
            </div>
            <div className="flex flex-wrap gap-x-3 gap-y-1 tabular-nums">
              {benchmarkSummary.modelLoadMs !== null && (
                <span>Chargement à froid : {benchmarkSummary.modelLoadMs} ms</span>
              )}
              {benchmarkSummary.firstGenerationMs !== null && (
                <span>1re synthèse : {benchmarkSummary.firstGenerationMs} ms</span>
              )}
              {benchmarkSummary.subsequentAvgGenerationMs !== null && (
                <span>Moy. suivantes : {benchmarkSummary.subsequentAvgGenerationMs} ms</span>
              )}
              {benchmarkSummary.medianRtf !== null && (
                <span>RTF médian : {benchmarkSummary.medianRtf.toFixed(3)}x</span>
              )}
              {benchmarkSummary.avgRtf !== null && (
                <span>RTF moyen : {benchmarkSummary.avgRtf.toFixed(3)}x</span>
              )}
            </div>
          </div>
        )}

        {/* Collapsible Advanced Technical Details (with Compute Engine & Memory Mode Selectors) */}
        <div ref={advancedSectionRef}>
          <button
            type="button"
            onClick={() => setShowAdvancedDetails((prev) => !prev)}
            className="w-full min-h-[44px] px-2.5 py-1.5 rounded-lg text-[11px] text-slate-400 hover:text-slate-200 hover:bg-slate-900/60 flex items-center justify-between cursor-pointer"
          >
            <span>Détails techniques avancés</span>
            {showAdvancedDetails ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
          </button>

          {showAdvancedDetails && technicalSnapshot && (
            <div className="p-2.5 rounded-xl bg-slate-950/70 border border-slate-800/80 space-y-3 text-[11px] text-slate-300">
              {/* Memory Mode Selector */}
              <div className="space-y-1.5">
                <div className="flex items-center gap-1.5 text-slate-100 font-semibold">
                  <Cpu size={13} className="text-amber-300 shrink-0" />
                  <span>Mode mémoire (ONNX Runtime)</span>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                  {MEMORY_MODE_OPTIONS.map((opt) => {
                    const selected = memoryMode === opt.mode;
                    return (
                      <button
                        key={opt.mode}
                        type="button"
                        disabled={isBusy || isDownloading}
                        onClick={() => {
                          void onSwitchMemoryMode(opt.mode);
                        }}
                        className={`min-h-[44px] px-2.5 py-2 rounded-lg border text-left transition-colors cursor-pointer disabled:opacity-50 ${
                          selected
                            ? 'bg-amber-600/20 border-amber-500 text-amber-100'
                            : 'bg-slate-900/90 border-slate-800 text-slate-300 hover:border-slate-700'
                        }`}
                      >
                        <span className="block text-[11px] font-semibold leading-tight">
                          {opt.label}
                        </span>
                        <span className="block text-[10px] text-slate-400 leading-tight mt-0.5">
                          {opt.sublabel}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Compute Engine Selector */}
              <div className="space-y-1.5 pt-2 border-t border-slate-800/70">
                <div className="flex items-center gap-1.5 text-slate-100 font-semibold">
                  <Cpu size={13} className="text-purple-300 shrink-0" />
                  <span>Moteur de calcul</span>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-1.5">
                  {COMPUTE_MODE_OPTIONS.map((opt) => {
                    const selected = computeMode === opt.mode;
                    return (
                      <button
                        key={opt.mode}
                        type="button"
                        disabled={isBusy || isDownloading}
                        onClick={() => {
                          void onSwitchComputeMode(opt.mode);
                        }}
                        className={`min-h-[44px] px-2.5 py-2 rounded-lg border text-left transition-colors cursor-pointer disabled:opacity-50 ${
                          selected
                            ? 'bg-purple-600/25 border-purple-500 text-purple-100'
                            : 'bg-slate-900/90 border-slate-800 text-slate-300 hover:border-slate-700'
                        }`}
                      >
                        <span className="block text-[11px] font-semibold leading-tight">
                          {opt.label}
                        </span>
                        <span className="block text-[10px] text-slate-400 leading-tight mt-0.5">
                          {opt.sublabel}
                        </span>
                      </button>
                    );
                  })}
                </div>

                {pendingBackendSwitch && !pendingBackendSwitch.readyToUse && (
                  <div className="p-2.5 rounded-lg bg-amber-950/40 border border-amber-500/40 space-y-2 text-[11px] text-amber-100">
                    <p className="leading-snug">
                      Les poids communs du modèle (118,9 Mo) restent conservés. Seuls{' '}
                      {pendingBackendSwitch.missingArtifactIds.length} fichier(s) spécifique(s) à{' '}
                      <strong className="uppercase">{pendingBackendSwitch.targetBackend}</strong> (
                      {formatBytesHuman(pendingBackendSwitch.missingBytes)}) doivent être
                      téléchargés.
                    </p>
                    <div className="flex flex-wrap gap-2">
                      <button
                        type="button"
                        disabled={isDownloading}
                        onClick={() => {
                          const backend =
                            pendingBackendSwitch.targetBackend === 'webgpu' ? 'webgpu' : 'wasm';
                          void onConfirmDownloadMissingBackend(backend);
                        }}
                        className="min-h-[40px] px-3 py-1.5 rounded-lg bg-amber-600/35 hover:bg-amber-600/50 border border-amber-400/50 text-amber-50 font-semibold cursor-pointer disabled:opacity-50"
                      >
                        Télécharger et activer ({formatBytesHuman(pendingBackendSwitch.missingBytes)})
                      </button>
                      <button
                        type="button"
                        onClick={onCancelPendingBackendSwitch}
                        className="min-h-[40px] px-3 py-1.5 rounded-lg bg-slate-800 border border-slate-700 text-slate-200 font-medium cursor-pointer"
                      >
                        Annuler
                      </button>
                    </div>
                  </div>
                )}
              </div>

              <div className="grid grid-cols-1 min-[420px]:grid-cols-2 gap-x-3 gap-y-1 break-words pt-2 border-t border-slate-800/70">
                <span>Modèle : {technicalSnapshot.model.modelId}</span>
                <span>Quantification : {technicalSnapshot.model.quantization}</span>
                <span>Voix : {technicalSnapshot.model.voiceId}</span>
                <span>Backend actif : {technicalSnapshot.backend.activeBackend || 'non chargé'}</span>
                <span>Mode calcul : {technicalSnapshot.computeMode}</span>
                <span>Mode mémoire : {technicalSnapshot.memoryMode}</span>
                <span>Étape init modèle : {technicalSnapshot.modelLoadStage}</span>
                <span>
                  Workers / sessions : {technicalSnapshot.activeWorkerCount} /{' '}
                  {technicalSnapshot.activeSessionCount}
                </span>
                <span>
                  Allocation échouée : {technicalSnapshot.memoryAllocationFailed ? 'oui' : 'non'}
                </span>
                <span>
                  Récupération mémoire :{' '}
                  {technicalSnapshot.recoveryAttempted
                    ? technicalSnapshot.recoverySuccessful === true
                      ? 'réussie'
                      : technicalSnapshot.recoverySuccessful === false
                      ? 'échouée'
                      : 'en cours'
                    : 'non tentée'}
                </span>
                <span>
                  Threads WASM : {technicalSnapshot.backend.threadCount} · SIMD :{' '}
                  {technicalSnapshot.backend.wasmSimd ? 'actif' : 'inactif'}
                </span>
                <span>
                  Cross-origin isolated :{' '}
                  {technicalSnapshot.backend.crossOriginIsolated ? 'oui' : 'non'}
                </span>
                <span>
                  Repli WebGPU : {technicalSnapshot.backend.webGpuFallbackCount}
                </span>
                <span>
                  Étape trace : {technicalSnapshot.lastCompletedStage}
                </span>
                <span>
                  AudioContext : {technicalSnapshot.audioContextState} · {technicalSnapshot.audioOutcome}
                </span>
                <span>
                  Erreurs init/synthèse : {technicalSnapshot.errors.initErrorCount}/
                  {technicalSnapshot.errors.generationErrorCount}
                </span>
                {technicalSnapshot.cancellationReason && (
                  <span>Dernière annulation : {technicalSnapshot.cancellationReason}</span>
                )}
              </div>

              {technicalSnapshot.samples.length > 0 && (
                <div className="pt-1.5 border-t border-slate-800/70 space-y-1.5">
                  <p className="font-semibold text-slate-200">Dernières mesures locales :</p>
                  {technicalSnapshot.samples.slice(-5).map((s) => (
                    <div
                      key={s.id}
                      className="flex flex-col min-[420px]:flex-row min-[420px]:items-center justify-between gap-1 text-[10px] tabular-nums"
                    >
                      <span className="text-slate-300 break-words">
                        {s.extractLabel} ({s.charCount ?? '?'} car · {s.tokenCount} tok)
                      </span>
                      <span className="shrink-0 text-slate-400">
                        {s.generationMs} ms / {(s.audioDurationMs / 1000).toFixed(2)}s · RTF{' '}
                        {s.rtf.toFixed(3)}x
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
