import React, { useEffect, useMemo, useState } from 'react';
import { ChevronDown, ChevronUp, Sparkles } from 'lucide-react';
import { isNeuralVoiceEnabled } from '../../utils/tts/local/localConfig';
import {
  getArtifactsForBackend,
  getManifestKnownTotalBytes,
  KOKORO_V1_MANIFEST,
} from '../../utils/tts/local/modelManifest';
import { neuralModelManager } from '../../utils/tts/local/modelManager';
import { kokoroRuntime } from '../../utils/tts/local/kokoroRuntime';
import { LocalAudioPlayer } from '../../utils/tts/local/localAudioPlayer';
import {
  neuralDiagnostics,
  registerNeuralDiagnosticsHooks,
} from '../../utils/tts/local/localDiagnostics';
import { triggerBrowserBlobDownload } from '../../utils/tts/local/wavEncoder';
import type {
  DownloadProgressInfo,
  NeuralBackend,
  NeuralBenchmarkSummary,
  NeuralErrorInfo,
  NeuralInstallationDiagnosticReport,
  NeuralOfflineStatus,
  NeuralSynthesisResult,
} from '../../utils/tts/local/localTypes';
import type { VoiceOption } from '../../types';
import { DeviceCompatibilityCard } from './DeviceCompatibilityCard';
import { ModelConsentModal } from './ModelConsentModal';
import { ModelDownloadCard } from './ModelDownloadCard';
import { LocalVoicePreview } from './LocalVoicePreview';

interface NeuralVoicePanelProps {
  selectedBrowserVoice: VoiceOption;
  selectedBrowserVoiceIsLocal?: boolean;
  onStopExternalSpeech: () => void;
  onFallbackToStandardVoices: () => void;
  onConsentModalOpenChange?: (isOpen: boolean) => void;
  playerRefOut?: React.MutableRefObject<LocalAudioPlayer | null>;
}

export const NeuralVoicePanel: React.FC<NeuralVoicePanelProps> = ({
  selectedBrowserVoice,
  selectedBrowserVoiceIsLocal = false,
  onStopExternalSpeech,
  onFallbackToStandardVoices,
  onConsentModalOpenChange,
  playerRefOut,
}) => {
  const enabled = isNeuralVoiceEnabled();
  const [isExpanded, setIsExpanded] = useState(false);
  const [isConsentOpen, setIsConsentOpen] = useState(false);
  const [isCheckingCaps, setIsCheckingCaps] = useState(false);
  const [isVerifyingOffline, setIsVerifyingOffline] = useState(false);

  const [runtimeSnap, setRuntimeSnap] = useState(() => kokoroRuntime.getSnapshot());
  const [offlineStatus, setOfflineStatus] = useState<NeuralOfflineStatus>(
    () => neuralDiagnostics.getStatus().offlineStatus
  );
  const [forcedBackend, setForcedBackend] = useState<'wasm' | null>(null);
  const [downloadedBytes, setDownloadedBytes] = useState<number | null>(null);
  const [remainingBytes, setRemainingBytes] = useState<number | null>(null);
  const [validArtifactsCount, setValidArtifactsCount] = useState(0);
  const [repairArtifactsCount, setRepairArtifactsCount] = useState(0);
  const [downloadProgress, setDownloadProgress] = useState<DownloadProgressInfo | null>(null);
  const [isDownloading, setIsDownloading] = useState(false);
  const [localError, setLocalError] = useState<NeuralErrorInfo | null>(null);
  const [installDiagnostic, setInstallDiagnostic] =
    useState<NeuralInstallationDiagnosticReport | null>(() =>
      neuralDiagnostics.getInstallDiagnostic()
    );
  const [lastResult, setLastResult] = useState<NeuralSynthesisResult | null>(null);
  const [benchmarkSummary, setBenchmarkSummary] = useState<NeuralBenchmarkSummary | null>(null);

  const [localPlayer] = useState(() => new LocalAudioPlayer(undefined, onStopExternalSpeech));
  const [playerSnap, setPlayerSnap] = useState(() => localPlayer.getSnapshot());

  useEffect(() => {
    onConsentModalOpenChange?.(isConsentOpen);
    return () => {
      if (isConsentOpen) {
        onConsentModalOpenChange?.(false);
      }
    };
  }, [isConsentOpen, onConsentModalOpenChange]);

  useEffect(() => {
    registerNeuralDiagnosticsHooks();
    if (playerRefOut) {
      playerRefOut.current = localPlayer;
    }
    localPlayer.setBeforePlayHook(onStopExternalSpeech);

    const unsubRuntime = kokoroRuntime.subscribe((snap) => {
      setRuntimeSnap(snap);
    });
    const unsubPlayer = localPlayer.subscribe((snap) => {
      setPlayerSnap(snap);
    });

    return () => {
      unsubRuntime();
      unsubPlayer();
      if (playerRefOut) {
        playerRefOut.current = null;
      }
      void localPlayer.dispose();
    };
  }, [localPlayer, onStopExternalSpeech, playerRefOut]);

  const applyInspectionState = (
    inspection: Awaited<ReturnType<typeof neuralModelManager.inspectStoredModel>>
  ) => {
    setOfflineStatus(inspection.offlineStatus);
    setDownloadedBytes(inspection.totalCachedBytes || null);
    setRemainingBytes(inspection.remainingBytes);
    setValidArtifactsCount(inspection.presentArtifactIds.length);
    setRepairArtifactsCount(inspection.missingArtifactIds.length);
    if (inspection.metadata?.backend === 'wasm') {
      setForcedBackend('wasm');
    }
    setInstallDiagnostic(neuralDiagnostics.getInstallDiagnostic());
  };

  useEffect(() => {
    if (!enabled || !isExpanded) return;

    let cancelled = false;
    setIsCheckingCaps(true);
    void (async () => {
      try {
        const caps = await kokoroRuntime.refreshCapabilities();
        const inspectBackend =
          forcedBackend ||
          (caps.recommendedBackend === 'unavailable' ? 'wasm' : caps.recommendedBackend);
        let inspection = await neuralModelManager.inspectStoredModel(inspectBackend);
        if (
          inspection.status !== 'downloaded' &&
          inspectBackend === 'webgpu' &&
          inspection.metadata?.backend === 'wasm'
        ) {
          inspection = await neuralModelManager.inspectStoredModel('wasm');
        }
        if (!cancelled) {
          applyInspectionState(inspection);
        }
      } finally {
        if (!cancelled) {
          setIsCheckingCaps(false);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [enabled, isExpanded, forcedBackend]);

  const detectedBackend = runtimeSnap.capabilities?.recommendedBackend ?? 'wasm';
  const targetBackend: NeuralBackend =
    forcedBackend && detectedBackend !== 'unavailable' ? forcedBackend : detectedBackend;
  const effectiveBackendForManifest = targetBackend === 'unavailable' ? 'wasm' : targetBackend;

  const totalKnownBytes = useMemo(
    () => getManifestKnownTotalBytes(effectiveBackendForManifest),
    [effectiveBackendForManifest]
  );

  if (!enabled) {
    return null;
  }

  const effectiveStatus = isDownloading ? 'downloading' : runtimeSnap.modelStatus;
  const effectiveError = localError || runtimeSnap.lastError;
  const isModelAvailable =
    effectiveStatus === 'downloaded' ||
    effectiveStatus === 'loading' ||
    effectiveStatus === 'ready';

  const handleRefreshCaps = async () => {
    setIsCheckingCaps(true);
    try {
      const caps = await kokoroRuntime.refreshCapabilities();
      const backendToInspect =
        forcedBackend ||
        (caps.recommendedBackend === 'unavailable' ? 'wasm' : caps.recommendedBackend);
      let inspection = await neuralModelManager.inspectStoredModel(backendToInspect);
      if (
        inspection.status !== 'downloaded' &&
        backendToInspect === 'webgpu' &&
        inspection.metadata?.backend === 'wasm'
      ) {
        inspection = await neuralModelManager.inspectStoredModel('wasm');
      }
      applyInspectionState(inspection);
    } finally {
      setIsCheckingCaps(false);
    }
  };

  const runInstallFlow = async (mode: 'fresh' | 'repair' | 'wasm-fallback') => {
    setIsConsentOpen(false);
    setLocalError(null);
    setIsDownloading(true);

    const runBackend: 'webgpu' | 'wasm' =
      mode === 'wasm-fallback'
        ? 'wasm'
        : effectiveBackendForManifest === 'webgpu'
        ? 'webgpu'
        : 'wasm';
    const backendArtifacts = getArtifactsForBackend(runBackend, KOKORO_V1_MANIFEST);
    const backendKnownBytes = getManifestKnownTotalBytes(runBackend);

    setDownloadProgress({
      phase: 'downloading',
      stage: 'prepare',
      stageLabel: 'Préparation',
      loadedBytes: 0,
      totalBytes: backendKnownBytes,
      percent: 0,
      currentArtifactId: null,
      currentArtifactLabel: 'Préparation…',
      completedArtifacts: 0,
      totalArtifacts: backendArtifacts.length,
    });

    try {
      const res =
        mode === 'wasm-fallback'
          ? await neuralModelManager.switchToWasmFallback({
              consentGranted: true,
              onProgress: (p) => setDownloadProgress(p),
            })
          : mode === 'repair'
          ? await neuralModelManager.repairModel({
              consentGranted: true,
              backend: runBackend,
              onProgress: (p) => setDownloadProgress(p),
            })
          : await neuralModelManager.downloadModel({
              consentGranted: true,
              backend: runBackend,
              onProgress: (p) => setDownloadProgress(p),
            });

      if (res.ok) {
        if (runBackend === 'wasm') {
          setForcedBackend('wasm');
        }
        setDownloadedBytes(res.metadata.totalDownloadedBytes);
        setRemainingBytes(0);
        setValidArtifactsCount(backendArtifacts.length);
        setRepairArtifactsCount(0);
        setOfflineStatus('downloaded-unverified');
        setInstallDiagnostic(neuralDiagnostics.getInstallDiagnostic());
        await kokoroRuntime.refreshCapabilities();
      } else {
        setLocalError(res.error);
        const inspection = await neuralModelManager.inspectStoredModel(runBackend);
        applyInspectionState(inspection);
        await kokoroRuntime.refreshCapabilities();
      }
    } finally {
      setIsDownloading(false);
    }
  };

  const handleConfirmDownload = async () => {
    await runInstallFlow('fresh');
  };

  const handleRepairInstallation = async () => {
    await runInstallFlow('repair');
  };

  const handleFallbackToWasm = async () => {
    await runInstallFlow('wasm-fallback');
  };

  const handleDownloadInstallDiagnostic = async () => {
    let report = neuralDiagnostics.getInstallDiagnostic();
    if (!report || report.artifacts.length === 0) {
      const inspection = await neuralModelManager.inspectStoredModel(effectiveBackendForManifest);
      report = neuralDiagnostics.buildInstallationDiagnosticReport({
        backend: effectiveBackendForManifest,
        validArtifactIds: inspection.presentArtifactIds,
        missingOrInvalidArtifactIds: inspection.missingArtifactIds,
        totalRequiredBytes: inspection.totalRequiredBytes,
        verifiedBytes: inspection.totalCachedBytes,
        remainingBytes: inspection.remainingBytes,
        artifacts: inspection.entries,
      });
      neuralDiagnostics.setInstallDiagnostic(report);
      setInstallDiagnostic(report);
    } else {
      report = neuralDiagnostics.buildInstallationDiagnosticReport();
    }

    const blob = new Blob([JSON.stringify(report, null, 2)], {
      type: 'application/json',
    });
    triggerBrowserBlobDownload(blob, 'Holpdf_Neural_Installation_Diagnostic.json');
  };

  const handleCancelDownload = () => {
    neuralModelManager.cancelDownload();
  };

  const handleVerifyOffline = async () => {
    setIsVerifyingOffline(true);
    setLocalError(null);
    try {
      const check = await neuralModelManager.verifyOfflineReadiness(effectiveBackendForManifest);
      setOfflineStatus(check.status);
    } finally {
      setIsVerifyingOffline(false);
    }
  };

  const handleDeleteModel = async () => {
    localPlayer.stop();
    setLastResult(null);
    setLocalError(null);
    setDownloadProgress(null);
    setForcedBackend(null);
    setValidArtifactsCount(0);
    setRepairArtifactsCount(0);
    setRemainingBytes(null);
    setInstallDiagnostic(null);
    await kokoroRuntime.deleteDownloadedModel();
    setDownloadedBytes(null);
    setOfflineStatus('online-only');
  };

  const handleGenerateAndPlay = async (params: { text: string; extractLabel: string }) => {
    setLocalError(null);
    onStopExternalSpeech();
    try {
      const result = await kokoroRuntime.generate({
        text: params.text,
        extractLabel: params.extractLabel,
        speed: 1.0,
      });
      setLastResult(result);
      await localPlayer.play(result.samples, result.sampleRate, {
        volume: playerSnap.volume,
      });
    } catch (err: unknown) {
      if (err && typeof err === 'object' && 'code' in err) {
        setLocalError(err as NeuralErrorInfo);
      }
    }
  };

  return (
    <section
      aria-label="Holpdf Neural Voice"
      className="rounded-2xl bg-[#0e1322]/90 border border-slate-800/80 overflow-hidden"
    >
      <button
        type="button"
        onClick={() => setIsExpanded((prev) => !prev)}
        className="w-full p-3.5 flex items-center justify-between gap-3 text-left hover:bg-slate-800/35 transition-colors cursor-pointer"
      >
        <div className="flex items-start gap-3 min-w-0 flex-1">
          <div className="w-9 h-9 rounded-xl bg-purple-500/15 border border-purple-500/30 text-purple-300 flex items-center justify-center shrink-0 mt-0.5">
            <Sparkles size={16} />
          </div>
          <div className="min-w-0 flex-1 space-y-0.5">
            <div className="flex items-center gap-2 flex-wrap">
              <h3 className="text-xs font-bold text-slate-100 leading-snug">
                Holpdf Neural Voice
              </h3>
              <span className="px-1.5 py-0.5 rounded-md bg-slate-800 border border-slate-700 text-[10px] font-semibold text-slate-300">
                Expérimental
              </span>
            </div>
            <p className="text-[11px] text-slate-300 leading-snug break-words">
              Une voix naturelle, directement sur votre appareil.
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {effectiveStatus === 'ready' && (
            <span className="text-[11px] font-medium text-emerald-300">
              {runtimeSnap.isGenerating ? 'Génération en cours' : lastResult ? 'Audio disponible' : 'Prêt'}
            </span>
          )}
          {isExpanded ? (
            <ChevronUp size={16} className="text-slate-400" />
          ) : (
            <ChevronDown size={16} className="text-slate-400" />
          )}
        </div>
      </button>

      {isExpanded && (
        <div className="px-3.5 pb-3.5 pt-2 border-t border-slate-800/70 space-y-3">
          <DeviceCompatibilityCard
            capabilities={runtimeSnap.capabilities}
            activeBackend={runtimeSnap.activeBackend ?? forcedBackend}
            isChecking={isCheckingCaps}
            onRefresh={() => {
              void handleRefreshCaps();
            }}
          />

          <ModelDownloadCard
            manifest={KOKORO_V1_MANIFEST}
            targetBackend={targetBackend}
            modelStatus={effectiveStatus}
            offlineStatus={offlineStatus}
            totalKnownBytes={totalKnownBytes}
            downloadedBytes={downloadedBytes}
            remainingBytes={remainingBytes}
            validArtifactsCount={validArtifactsCount}
            repairArtifactsCount={repairArtifactsCount}
            downloadProgress={downloadProgress}
            error={effectiveError}
            installDiagnostic={installDiagnostic}
            isVerifyingOffline={isVerifyingOffline}
            hasAudioReady={Boolean(lastResult)}
            isGenerating={runtimeSnap.isGenerating}
            onRequestDownload={() => setIsConsentOpen(true)}
            onRepairInstallation={() => {
              void handleRepairInstallation();
            }}
            onFallbackToWasm={() => {
              void handleFallbackToWasm();
            }}
            onDownloadInstallDiagnostic={() => {
              void handleDownloadInstallDiagnostic();
            }}
            onCancelDownload={handleCancelDownload}
            onVerifyOffline={() => {
              void handleVerifyOffline();
            }}
            onDeleteModel={() => {
              void handleDeleteModel();
            }}
          />

          {isModelAvailable && (
            <LocalVoicePreview
              isModelAvailable={isModelAvailable}
              isGenerating={runtimeSnap.isGenerating}
              playerSnapshot={playerSnap}
              lastResult={lastResult}
              error={effectiveError}
              selectedBrowserVoice={selectedBrowserVoice}
              selectedBrowserVoiceIsLocal={selectedBrowserVoiceIsLocal}
              onGenerateAndPlay={handleGenerateAndPlay}
              onCancelGeneration={() => kokoroRuntime.cancelActiveGeneration()}
              onPauseAudio={() => localPlayer.pause()}
              onResumeAudio={async () => {
                await localPlayer.resume();
              }}
              onStopAudio={() => localPlayer.stop()}
              onReplayAudio={async () => {
                await localPlayer.replay();
              }}
              onChangeVolume={(v) => localPlayer.setVolume(v)}
              onStopExternalSpeech={onStopExternalSpeech}
              onFallbackToStandardVoices={onFallbackToStandardVoices}
              onBenchmarkComplete={(summary) => setBenchmarkSummary(summary)}
              benchmarkSummary={benchmarkSummary}
            />
          )}
        </div>
      )}

      <ModelConsentModal
        isOpen={isConsentOpen}
        modelName={KOKORO_V1_MANIFEST.displayName}
        voiceLabel={KOKORO_V1_MANIFEST.voice.displayName}
        languageLabel="Français (fr-FR)"
        totalBytes={totalKnownBytes}
        capabilities={runtimeSnap.capabilities}
        targetBackend={targetBackend}
        onConfirmDownload={() => {
          void handleConfirmDownload();
        }}
        onCancel={() => setIsConsentOpen(false)}
      />
    </section>
  );
};

