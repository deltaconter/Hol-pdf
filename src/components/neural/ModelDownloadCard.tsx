import React from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Download,
  Loader2,
  Trash2,
  WifiOff,
  XCircle,
} from 'lucide-react';
import { formatBytesHuman } from '../../utils/tts/local/modelManifest';
import type {
  DownloadProgressInfo,
  ModelManifest,
  NeuralBackend,
  NeuralErrorInfo,
  NeuralModelStatus,
  NeuralOfflineStatus,
} from '../../utils/tts/local/localTypes';

interface ModelDownloadCardProps {
  manifest: ModelManifest;
  targetBackend: NeuralBackend;
  modelStatus: NeuralModelStatus;
  offlineStatus: NeuralOfflineStatus;
  totalKnownBytes: number | null;
  downloadedBytes: number | null;
  downloadProgress: DownloadProgressInfo | null;
  error: NeuralErrorInfo | null;
  isVerifyingOffline: boolean;
  onRequestDownload: () => void;
  onCancelDownload: () => void;
  onVerifyOffline: () => void;
  onDeleteModel: () => void;
}

function getStatusBadge(
  status: NeuralModelStatus,
  hasAudioReady?: boolean,
  isGenerating?: boolean
): { label: string; cls: string } {
  if (isGenerating) {
    return { label: 'Génération en cours', cls: 'bg-purple-500/15 border-purple-500/40 text-purple-200' };
  }
  switch (status) {
    case 'ready':
      return hasAudioReady
        ? { label: 'Audio disponible', cls: 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300' }
        : { label: 'Prêt', cls: 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300' };
    case 'downloaded':
      return { label: 'Modèle téléchargé', cls: 'bg-cyan-500/15 border-cyan-500/40 text-cyan-200' };
    case 'downloading':
      return { label: 'Téléchargement en cours', cls: 'bg-purple-500/15 border-purple-500/40 text-purple-200' };
    case 'loading':
      return { label: 'Initialisation', cls: 'bg-purple-500/15 border-purple-500/40 text-purple-200' };
    case 'incomplete':
      return { label: 'Incomplet', cls: 'bg-amber-500/15 border-amber-500/40 text-amber-200' };
    case 'error':
      return { label: 'Erreur', cls: 'bg-rose-500/15 border-rose-500/40 text-rose-200' };
    default:
      return { label: 'Non installé', cls: 'bg-slate-800 border-slate-700 text-slate-300' };
  }
}

function getOfflineBadge(offlineStatus: NeuralOfflineStatus): { label: string; cls: string } {
  if (offlineStatus === 'offline-verified') {
    return {
      label: 'Hors connexion vérifié',
      cls: 'text-emerald-300',
    };
  }
  if (offlineStatus === 'downloaded-unverified') {
    return {
      label: 'Modèle téléchargé (hors-ligne non vérifié)',
      cls: 'text-amber-300',
    };
  }
  return {
    label: 'En ligne requis pour le téléchargement',
    cls: 'text-slate-400',
  };
}

export const ModelDownloadCard: React.FC<ModelDownloadCardProps & {
  hasAudioReady?: boolean;
  isGenerating?: boolean;
}> = ({
  manifest,
  targetBackend,
  modelStatus,
  offlineStatus,
  totalKnownBytes,
  downloadedBytes,
  downloadProgress,
  error,
  isVerifyingOffline,
  hasAudioReady = false,
  isGenerating = false,
  onRequestDownload,
  onCancelDownload,
  onVerifyOffline,
  onDeleteModel,
}) => {
  const statusBadge = getStatusBadge(modelStatus, hasAudioReady, isGenerating);
  const offlineBadge = getOfflineBadge(offlineStatus);
  const hasStoredData =
    modelStatus === 'downloaded' ||
    modelStatus === 'loading' ||
    modelStatus === 'ready' ||
    modelStatus === 'incomplete';

  const progressPercent = downloadProgress?.percent ?? 0;

  return (
    <div className="p-3 rounded-xl bg-[#090e1f]/90 border border-slate-800/80 space-y-2.5">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="text-xs font-semibold text-slate-100 truncate">
            {manifest.displayName}
          </p>
          <p className="text-[11px] text-slate-400">
            {manifest.voice.displayName} · {manifest.voice.language} ·{' '}
            {formatBytesHuman(totalKnownBytes)}
          </p>
        </div>

        <span
          className={`px-2 py-0.5 rounded-lg border text-[10px] font-semibold shrink-0 ${statusBadge.cls}`}
        >
          {statusBadge.label}
        </span>
      </div>

      {/* Offline & Licensing metadata */}
      <div className="flex flex-wrap items-center justify-between gap-2 text-[10px]">
        <span className={`inline-flex items-center gap-1 font-medium ${offlineBadge.cls}`}>
          {offlineStatus === 'offline-verified' ? (
            <CheckCircle2 size={11} />
          ) : (
            <WifiOff size={11} />
          )}
          <span>{offlineBadge.label}</span>
        </span>
        {downloadedBytes !== null && downloadedBytes > 0 && (
          <span className="text-slate-400">
            Stocké : {formatBytesHuman(downloadedBytes)}
          </span>
        )}
      </div>

      {/* Progress Bar during download */}
      {modelStatus === 'downloading' && downloadProgress && (
        <div className="space-y-1.5 pt-0.5">
          <div className="flex items-center justify-between text-[10px] text-slate-300">
            <span className="truncate">
              {downloadProgress.phase === 'verifying'
                ? 'Vérification SHA-256…'
                : downloadProgress.currentArtifactLabel || 'Téléchargement en cours…'}
            </span>
            <span className="font-semibold shrink-0 ml-2">
              {downloadProgress.percent !== null ? `${progressPercent} %` : '…'}
            </span>
          </div>
          <div className="w-full h-2 rounded-full bg-slate-800 overflow-hidden">
            <div
              className="h-full bg-purple-500 dark:bg-red-500 transition-all duration-150"
              style={{ width: `${Math.max(4, Math.min(100, progressPercent))}%` }}
            />
          </div>
          <div className="flex items-center justify-between text-[10px] text-slate-400">
            <span>
              {formatBytesHuman(downloadProgress.loadedBytes)}
              {downloadProgress.totalBytes
                ? ` / ${formatBytesHuman(downloadProgress.totalBytes)}`
                : ''}
            </span>
            <span>
              Ressource {Math.min(downloadProgress.completedArtifacts + 1, downloadProgress.totalArtifacts)}/
              {downloadProgress.totalArtifacts}
            </span>
          </div>
        </div>
      )}

      {/* Error Notice */}
      {error && (
        <div className="p-2.5 rounded-lg bg-rose-950/50 border border-rose-500/40 text-[11px] text-rose-200 flex items-start gap-2">
          <AlertCircle size={14} className="text-rose-400 shrink-0 mt-0.5" />
          <span>{error.message}</span>
        </div>
      )}

      {/* Action Buttons */}
      <div className="flex flex-wrap items-center gap-2 pt-0.5">
        {modelStatus === 'downloading' ? (
          <button
            type="button"
            onClick={onCancelDownload}
            className="min-h-[40px] px-3 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 text-[11px] font-semibold inline-flex items-center gap-1.5 cursor-pointer"
          >
            <XCircle size={13} />
            <span>Annuler</span>
          </button>
        ) : modelStatus === 'loading' ? (
          <div className="min-h-[40px] px-3 py-1.5 rounded-xl bg-slate-900 border border-slate-800 text-slate-300 text-[11px] font-medium inline-flex items-center gap-1.5">
            <Loader2 size={13} className="animate-spin" />
            <span>Initialisation du moteur local…</span>
          </div>
        ) : (
          <>
            {(modelStatus === 'not-downloaded' ||
              modelStatus === 'incomplete' ||
              modelStatus === 'error') && (
              <button
                type="button"
                disabled={targetBackend === 'unavailable'}
                onClick={onRequestDownload}
                className="flex-1 min-h-[44px] px-3 py-2 rounded-xl bg-purple-600 dark:bg-red-600 hover:opacity-90 disabled:opacity-40 disabled:cursor-not-allowed text-white text-xs font-semibold inline-flex items-center justify-center gap-1.5 cursor-pointer"
              >
                <Download size={14} />
                <span>
                  {modelStatus === 'incomplete' || modelStatus === 'error'
                    ? 'Réessayer le téléchargement'
                    : 'Télécharger le modèle'}
                </span>
              </button>
            )}

            {(modelStatus === 'downloaded' || modelStatus === 'ready') && (
              <button
                type="button"
                disabled={isVerifyingOffline}
                onClick={onVerifyOffline}
                className="min-h-[40px] px-3 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 text-[11px] font-medium inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
              >
                <CheckCircle2 size={13} className="text-emerald-400" />
                <span>{isVerifyingOffline ? 'Vérification…' : 'Vérifier hors-ligne'}</span>
              </button>
            )}

            {hasStoredData && (
              <button
                type="button"
                onClick={onDeleteModel}
                className="min-h-[40px] px-3 py-1.5 rounded-xl bg-rose-950/40 hover:bg-rose-900/50 border border-rose-500/35 text-rose-200 text-[11px] font-medium inline-flex items-center gap-1.5 cursor-pointer"
              >
                <Trash2 size={13} />
                <span>Supprimer le modèle</span>
              </button>
            )}
          </>
        )}
      </div>

      <p className="text-[10px] text-slate-500 leading-snug">
        Licences : modèle Kokoro-82M (Apache-2.0) · voix ff_siwis (Apache-2.0 / CC BY 4.0 SIWIS) ·
        moteur ONNX / uccharan (MIT / Apache-2.0). Le navigateur peut purger le Cache Storage si
        l&apos;espace disque devient critique ; sans reprise partielle HTTP Range.
      </p>
    </div>
  );
};
