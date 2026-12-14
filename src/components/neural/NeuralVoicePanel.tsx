import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronUp, Sparkles } from 'lucide-react';
import { isNeuralVoiceEnabled } from '../../utils/tts/local/localConfig';
import { KOKORO_V1_MANIFEST, getManifestKnownTotalBytes } from '../../utils/tts/local/modelManifest';
import { neuralModelManager } from '../../utils/tts/local/modelManager';
import { kokoroRuntime } from '../../utils/tts/local/kokoroRuntime';
import { LocalAudioPlayer } from '../../utils/tts/local/localAudioPlayer';
import { neuralDiagnostics, registerNeuralDiagnosticsHooks } from '../../utils/tts/local/localDiagnostics';
import type {
  DownloadProgressInfo,
  NeuralBenchmarkSummary,
  NeuralErrorInfo,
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
  playerRefOut?: React.MutableRefObject<LocalAudioPlayer | null>;
}

export const NeuralVoicePanel: React.FC<NeuralVoicePanelProps> = ({
  selectedBrowserVoice,
  selectedBrowserVoiceIsLocal = false,
  onStopExternalSpeech,
  onFallbackToStandardVoices,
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
  const [downloadedBytes, setDownloadedBytes] = useState<number | null>(null);
  const [downloadProgress, setDownloadProgress] = useState<DownloadProgressInfo | null>(null);
  const [isDownloading, setIsDownloading] = useState(false);
  const [localError, setLocalError] = useState<NeuralErrorInfo | null>(null);
  const [lastResult, setLastResult] = useState<NeuralSynthesisResult | null>(null);
  const [benchmarkSummary, setBenchmarkSummary] = useState<NeuralBenchmarkSummary | null>(null);

  const [localPlayer] = useState(() => new LocalAudioPlayer(undefined, onStopExternalSpeech));
  const [playerSnap, setPlayerSnap] = useState(() => localPlayer.getSnapshot());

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

  useEffect(() => {
    if (!enabled || !isExpanded) return;

    let cancelled = false;
    setIsCheckingCaps(true);
    void (async () => {
      try {
        const caps = await kokoroRuntime.refreshCapabilities();
        const inspectBackend =
          caps.recommendedBackend === 'unavailable' ? 'wasm' : caps.recommendedBackend;
        const inspection = await neuralModelManager.inspectStoredModel(inspectBackend);
        if (!cancelled) {
          setOfflineStatus(inspection.offlineStatus);
          setDownloadedBytes(inspection.totalCachedBytes || null);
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
  }, [enabled, isExpanded]);

  const targetBackend = runtimeSnap.capabilities?.recommendedBackend ?? 'wasm';
  const totalKnownBytes = useMemo(
    () => getManifestKnownTotalBytes(targetBackend === 'unavailable' ? 'wasm' : targetBackend),
    [targetBackend]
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
      const inspection = await neuralModelManager.inspectStoredModel(
        caps.recommendedBackend === 'unavailable' ? 'wasm' : caps.recommendedBackend
      );
      setOfflineStatus(inspection.offlineStatus);
      setDownloadedBytes(inspection.totalCachedBytes || null);
    } finally {
      setIsCheckingCaps(false);
    }
  };

  const handleConfirmDownload = async () => {
    setIsConsentOpen(false);
    setLocalError(null);
    setIsDownloading(true);
    setDownloadProgress({
      phase: 'downloading',
      loadedBytes: 0,
      totalBytes: totalKnownBytes,
      percent: 0,
      currentArtifactId: null,
      currentArtifactLabel: 'Préparation…',
      completedArtifacts: 0,
      totalArtifacts: 8,
    });

    const backend = targetBackend === 'webgpu' ? 'webgpu' : 'wasm';
    try {
      const res = await neuralModelManager.downloadModel({
        consentGranted: true,
        backend,
        onProgress: (p) => setDownloadProgress(p),
      });

      if (res.ok) {
        setDownloadedBytes(res.metadata.totalDownloadedBytes);
        setOfflineStatus('downloaded-unverified');
        await kokoroRuntime.refreshCapabilities();
      } else {
        setLocalError(res.error);
        const inspection = await neuralModelManager.inspectStoredModel(backend);
        setDownloadedBytes(inspection.totalCachedBytes || null);
        await kokoroRuntime.refreshCapabilities();
      }
    } finally {
      setIsDownloading(false);
    }
  };

  const handleCancelDownload = () => {
    neuralModelManager.cancelDownload();
  };

  const handleVerifyOffline = async () => {
    setIsVerifyingOffline(true);
    setLocalError(null);
    try {
      const backend = targetBackend === 'webgpu' ? 'webgpu' : 'wasm';
      const check = await neuralModelManager.verifyOfflineReadiness(backend);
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
        <div className="flex items-center gap-3 min-w-0">
          <div className="w-9 h-9 rounded-xl bg-purple-500/15 border border-purple-500/30 text-purple-300 flex items-center justify-center shrink-0">
            <Sparkles size={16} />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <h3 className="text-xs font-bold text-slate-100">Holpdf Neural Voice</h3>
              <span className="px-1.5 py-0.5 rounded-md bg-slate-800 border border-slate-700 text-[9px] font-semibold text-slate-300">
                Expérimental
              </span>
            </div>
            <p className="text-[11px] text-slate-400 truncate">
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
            activeBackend={runtimeSnap.activeBackend}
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
            downloadProgress={downloadProgress}
            error={effectiveError}
            isVerifyingOffline={isVerifyingOffline}
            hasAudioReady={Boolean(lastResult)}
            isGenerating={runtimeSnap.isGenerating}
            onRequestDownload={() => setIsConsentOpen(true)}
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
