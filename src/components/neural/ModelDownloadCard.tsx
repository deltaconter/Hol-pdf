import React, { useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Cpu,
  Download,
  FileJson,
  Loader2,
  Trash2,
  WifiOff,
  Wrench,
  XCircle,
} from 'lucide-react';
import { formatBytesHuman } from '../../utils/tts/local/modelManifest';
import type {
  DownloadProgressInfo,
  ModelManifest,
  NeuralBackend,
  NeuralErrorInfo,
  NeuralInstallationDiagnosticReport,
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
  remainingBytes?: number | null;
  validArtifactsCount?: number;
  repairArtifactsCount?: number;
  downloadProgress: DownloadProgressInfo | null;
  error: NeuralErrorInfo | null;
  installDiagnostic?: NeuralInstallationDiagnosticReport | null;
  isVerifyingOffline: boolean;
  hasAudioReady?: boolean;
  isGenerating?: boolean;
  onRequestDownload: () => void;
  onRepairInstallation?: () => void;
  onFallbackToWasm?: () => void;
  onDownloadInstallDiagnostic?: () => void;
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

function resolveProgressLabel(progress: DownloadProgressInfo): string {
  if (progress.stage === 'verify-integrity' || progress.phase === 'verifying') {
    return progress.stageLabel || 'Vérification des fichiers…';
  }
  if (progress.stage === 'save-local') {
    return progress.stageLabel || 'Enregistrement local';
  }
  if (progress.stage === 'completed' || progress.phase === 'completed') {
    return 'Installation terminée';
  }
  if (progress.stageLabel && progress.currentArtifactLabel) {
    return `${progress.stageLabel} · ${progress.currentArtifactLabel}`;
  }
  return progress.stageLabel || progress.currentArtifactLabel || 'Téléchargement en cours…';
}

export const ModelDownloadCard: React.FC<ModelDownloadCardProps> = ({
  manifest,
  targetBackend,
  modelStatus,
  offlineStatus,
  totalKnownBytes,
  downloadedBytes,
  remainingBytes = null,
  validArtifactsCount = 0,
  repairArtifactsCount = 0,
  downloadProgress,
  error,
  installDiagnostic = null,
  isVerifyingOffline,
  hasAudioReady = false,
  isGenerating = false,
  onRequestDownload,
  onRepairInstallation,
  onFallbackToWasm,
  onDownloadInstallDiagnostic,
  onCancelDownload,
  onVerifyOffline,
  onDeleteModel,
}) => {
  const [showTechnicalDetails, setShowTechnicalDetails] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);

  const statusBadge = getStatusBadge(modelStatus, hasAudioReady, isGenerating);
  const offlineBadge = getOfflineBadge(offlineStatus);
  const hasStoredData =
    modelStatus === 'downloaded' ||
    modelStatus === 'loading' ||
    modelStatus === 'ready' ||
    modelStatus === 'incomplete' ||
    Boolean(downloadedBytes && downloadedBytes > 0);

  const progressPercent = downloadProgress?.percent ?? 0;
  const isIncompleteOrFailed = modelStatus === 'incomplete' || modelStatus === 'error' || Boolean(error);
  const canShowRepair =
    isIncompleteOrFailed &&
    targetBackend !== 'unavailable' &&
    Boolean(onRepairInstallation) &&
    (validArtifactsCount > 0 || Boolean(downloadedBytes && downloadedBytes > 0) || error?.canRepair !== false);
  const canShowWasmFallback =
    Boolean(onFallbackToWasm) &&
    isIncompleteOrFailed &&
    (targetBackend === 'webgpu' || error?.canFallbackToWasm === true);

  const failedArtifactLabel =
    installDiagnostic?.failedArtifactId || error?.failedArtifactId || null;

  return (
    <div className="p-3 rounded-xl bg-[#090e1f]/90 border border-slate-800/80 space-y-2.5">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1 space-y-0.5">
          <p className="text-xs font-semibold text-slate-100 leading-snug break-words">
            {manifest.displayName}
          </p>
          <p className="text-[11px] text-slate-300 leading-snug break-words">
            {manifest.voice.displayName} · {manifest.voice.language} ·{' '}
            {formatBytesHuman(totalKnownBytes)}
          </p>
        </div>

        <span
          className={`px-2 py-0.5 rounded-lg border text-[11px] font-semibold shrink-0 ${statusBadge.cls}`}
        >
          {statusBadge.label}
        </span>
      </div>

      {/* Offline & Storage metadata */}
      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
        <span className={`inline-flex items-center gap-1.5 font-medium ${offlineBadge.cls}`}>
          {offlineStatus === 'offline-verified' ? (
            <CheckCircle2 size={12} className="shrink-0" />
          ) : (
            <WifiOff size={12} className="shrink-0" />
          )}
          <span className="break-words">{offlineBadge.label}</span>
        </span>
        {downloadedBytes !== null && downloadedBytes > 0 && (
          <span className="text-slate-300 tabular-nums">
            Déjà vérifié : {formatBytesHuman(downloadedBytes)}
          </span>
        )}
      </div>

      {/* Incomplete / Partial inspection summary */}
      {isIncompleteOrFailed && (validArtifactsCount > 0 || repairArtifactsCount > 0 || remainingBytes !== null) && (
        <div className="p-2.5 rounded-lg bg-slate-900/75 border border-slate-800 grid grid-cols-1 min-[380px]:grid-cols-2 gap-1.5 text-[11px] text-slate-300">
          <div>
            <span className="text-slate-400 block text-[10px]">Fichiers valides conservés</span>
            <span className="font-semibold text-emerald-300 tabular-nums">{validArtifactsCount}</span>
          </div>
          <div>
            <span className="text-slate-400 block text-[10px]">Fichiers à réparer</span>
            <span className="font-semibold text-amber-300 tabular-nums">
              {repairArtifactsCount || (failedArtifactLabel ? 1 : 0)}
            </span>
          </div>
          <div>
            <span className="text-slate-400 block text-[10px]">Total requis</span>
            <span className="font-medium text-slate-100 tabular-nums">
              {formatBytesHuman(totalKnownBytes)}
            </span>
          </div>
          <div>
            <span className="text-slate-400 block text-[10px]">Restant à télécharger</span>
            <span className="font-medium text-slate-100 tabular-nums">
              {remainingBytes !== null ? formatBytesHuman(remainingBytes) : 'À vérifier'}
            </span>
          </div>
        </div>
      )}

      {/* Progress Bar during download */}
      {modelStatus === 'downloading' && downloadProgress && (
        <div className="space-y-1.5 pt-0.5">
          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-200">
            <span className="leading-snug break-words min-w-0 flex-1">
              {resolveProgressLabel(downloadProgress)}
            </span>
            <span className="font-semibold shrink-0 tabular-nums">
              {downloadProgress.percent !== null ? `${progressPercent} %` : '…'}
            </span>
          </div>
          <div className="w-full h-2 rounded-full bg-slate-800 overflow-hidden">
            <div
              className="h-full bg-purple-500 dark:bg-red-500 transition-all duration-150"
              style={{ width: `${Math.max(4, Math.min(100, progressPercent))}%` }}
            />
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 text-[10px] text-slate-400 tabular-nums">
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

      {/* Error Notice + Collapsible Technical Details */}
      {error && (
        <div className="p-2.5 rounded-xl bg-rose-950/50 border border-rose-500/40 space-y-2 text-[11px] text-rose-200">
          <div className="flex items-start gap-2">
            <AlertCircle size={14} className="text-rose-400 shrink-0 mt-0.5" />
            <div className="min-w-0 flex-1 space-y-1">
              <p className="leading-snug break-words">{error.message}</p>
              {failedArtifactLabel && (
                <p className="text-[10px] text-rose-300/90 break-words">
                  Ressource concernée : <span className="font-semibold">{failedArtifactLabel}</span>
                </p>
              )}
            </div>
          </div>

          <button
            type="button"
            onClick={() => setShowTechnicalDetails((prev) => !prev)}
            className="w-full min-h-[36px] px-2 py-1 rounded-lg bg-rose-950/60 hover:bg-rose-900/40 border border-rose-500/25 text-[10px] text-rose-200 flex items-center justify-between cursor-pointer"
          >
            <span>Détails techniques</span>
            {showTechnicalDetails ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
          </button>

          {showTechnicalDetails && (
            <div className="p-2 rounded-lg bg-slate-950/80 border border-rose-500/20 space-y-1 text-[10px] text-slate-300 break-words">
              <div>Code : {installDiagnostic?.technicalErrorCode || error.code}</div>
              <div>Anomalie : {installDiagnostic?.anomaly || error.anomaly || 'non précisée'}</div>
              {failedArtifactLabel && <div>Ressource : {failedArtifactLabel}</div>}
              {installDiagnostic?.httpStatus !== null && installDiagnostic?.httpStatus !== undefined && (
                <div>Statut HTTP : {installDiagnostic.httpStatus}</div>
              )}
              {installDiagnostic?.mimeType && <div>Type MIME : {installDiagnostic.mimeType}</div>}
              {installDiagnostic?.expectedBytes !== null && installDiagnostic?.expectedBytes !== undefined && (
                <div>
                  Taille attendue / reçue : {installDiagnostic.expectedBytes} o /{' '}
                  {installDiagnostic.receivedBytes ?? '?'} o
                </div>
              )}
              {installDiagnostic?.expectedSha256 && (
                <div className="break-all">SHA-256 attendu : {installDiagnostic.expectedSha256}</div>
              )}
              {installDiagnostic?.receivedSha256 && (
                <div className="break-all">SHA-256 reçu : {installDiagnostic.receivedSha256}</div>
              )}
            </div>
          )}
        </div>
      )}

      {/* Action Buttons */}
      <div className="flex flex-col sm:flex-row sm:flex-wrap items-stretch sm:items-center gap-2 pt-0.5">
        {modelStatus === 'downloading' ? (
          <button
            type="button"
            onClick={onCancelDownload}
            className="w-full sm:w-auto min-h-[44px] px-3.5 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 text-xs font-semibold inline-flex items-center justify-center gap-1.5 cursor-pointer"
          >
            <XCircle size={14} />
            <span>Annuler</span>
          </button>
        ) : modelStatus === 'loading' ? (
          <div className="w-full sm:w-auto min-h-[44px] px-3.5 py-2 rounded-xl bg-slate-900 border border-slate-800 text-slate-300 text-xs font-medium inline-flex items-center justify-center gap-1.5">
            <Loader2 size={14} className="animate-spin" />
            <span>Initialisation du moteur local…</span>
          </div>
        ) : (
          <>
            {modelStatus === 'not-downloaded' && (
              <button
                type="button"
                disabled={targetBackend === 'unavailable'}
                onClick={onRequestDownload}
                className="w-full sm:flex-1 min-h-[44px] px-3.5 py-2 rounded-xl bg-purple-600 dark:bg-red-600 hover:opacity-90 disabled:opacity-40 disabled:cursor-not-allowed text-white text-xs font-semibold inline-flex items-center justify-center gap-1.5 cursor-pointer"
              >
                <Download size={14} />
                <span>Télécharger le modèle</span>
              </button>
            )}

            {canShowRepair && (
              <button
                type="button"
                onClick={onRepairInstallation}
                className="w-full sm:flex-1 min-h-[44px] px-3.5 py-2 rounded-xl bg-purple-600 dark:bg-red-600 hover:opacity-90 text-white text-xs font-semibold inline-flex items-center justify-center gap-1.5 cursor-pointer"
              >
                <Wrench size={14} />
                <span>Réparer l&apos;installation</span>
              </button>
            )}

            {canShowWasmFallback && (
              <button
                type="button"
                onClick={onFallbackToWasm}
                className="w-full sm:w-auto min-h-[44px] px-3.5 py-2 rounded-xl bg-cyan-950/60 hover:bg-cyan-900/60 border border-cyan-500/40 text-cyan-100 text-xs font-semibold inline-flex items-center justify-center gap-1.5 cursor-pointer"
              >
                <Cpu size={14} />
                <span>Continuer avec WebAssembly</span>
              </button>
            )}

            {isIncompleteOrFailed && !canShowRepair && (
              <button
                type="button"
                disabled={targetBackend === 'unavailable'}
                onClick={onRequestDownload}
                className="w-full sm:flex-1 min-h-[44px] px-3.5 py-2 rounded-xl bg-purple-600 dark:bg-red-600 hover:opacity-90 disabled:opacity-40 disabled:cursor-not-allowed text-white text-xs font-semibold inline-flex items-center justify-center gap-1.5 cursor-pointer"
              >
                <Download size={14} />
                <span>Réessayer le téléchargement</span>
              </button>
            )}

            {(modelStatus === 'downloaded' || modelStatus === 'ready') && (
              <button
                type="button"
                disabled={isVerifyingOffline}
                onClick={onVerifyOffline}
                className="w-full sm:w-auto min-h-[44px] px-3.5 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 text-xs font-medium inline-flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50"
              >
                <CheckCircle2 size={14} className="text-emerald-400" />
                <span>{isVerifyingOffline ? 'Vérification…' : 'Vérifier hors-ligne'}</span>
              </button>
            )}
          </>
        )}

        {onDownloadInstallDiagnostic && (
          <button
            type="button"
            onClick={onDownloadInstallDiagnostic}
            className="w-full sm:w-auto min-h-[44px] px-3.5 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 border border-slate-700 text-slate-200 text-xs font-medium inline-flex items-center justify-center gap-1.5 cursor-pointer"
          >
            <FileJson size={14} />
            <span>Télécharger le diagnostic d&apos;installation</span>
          </button>
        )}

        {hasStoredData && modelStatus !== 'downloading' && modelStatus !== 'loading' && (
          confirmingDelete ? (
            <div className="w-full sm:w-auto flex flex-col min-[380px]:flex-row items-stretch gap-1.5">
              <button
                type="button"
                onClick={() => {
                  setConfirmingDelete(false);
                  onDeleteModel();
                }}
                className="min-h-[44px] px-3 py-2 rounded-xl bg-rose-600 hover:bg-rose-500 text-white text-xs font-semibold inline-flex items-center justify-center gap-1.5 cursor-pointer"
              >
                <Trash2 size={14} />
                <span>Confirmer la suppression</span>
              </button>
              <button
                type="button"
                onClick={() => setConfirmingDelete(false)}
                className="min-h-[44px] px-3 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-medium cursor-pointer"
              >
                Annuler
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => setConfirmingDelete(true)}
              className="w-full sm:w-auto min-h-[44px] px-3.5 py-2 rounded-xl bg-rose-950/40 hover:bg-rose-900/50 border border-rose-500/35 text-rose-200 text-xs font-medium inline-flex items-center justify-center gap-1.5 cursor-pointer"
            >
              <Trash2 size={14} />
              <span>Supprimer le modèle</span>
            </button>
          )
        )}
      </div>

      <p className="text-[11px] text-slate-400 leading-snug break-words">
        Licences : modèle Kokoro-82M (Apache-2.0) · voix ff_siwis (Apache-2.0 / CC BY 4.0 SIWIS) ·
        moteur ONNX / uccharan (MIT / Apache-2.0). Les fichiers validés sont conservés localement et
        vérifiés par SHA-256 avant toute utilisation hors-ligne.
      </p>
    </div>
  );
};

