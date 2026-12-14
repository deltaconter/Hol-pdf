import React from 'react';
import { AlertTriangle, Download, HardDrive, ShieldCheck, X } from 'lucide-react';
import { formatBytesHuman } from '../../utils/tts/local/modelManifest';
import type { DeviceCapabilitiesReport, NeuralBackend } from '../../utils/tts/local/localTypes';

interface ModelConsentModalProps {
  isOpen: boolean;
  modelName: string;
  voiceLabel: string;
  languageLabel: string;
  totalBytes: number | null;
  capabilities: DeviceCapabilitiesReport | null;
  targetBackend: NeuralBackend;
  onConfirmDownload: () => void;
  onCancel: () => void;
}

export const ModelConsentModal: React.FC<ModelConsentModalProps> = ({
  isOpen,
  modelName,
  voiceLabel,
  languageLabel,
  totalBytes,
  capabilities,
  targetBackend,
  onConfirmDownload,
  onCancel,
}) => {
  if (!isOpen) return null;

  const availableBytes = capabilities?.storageEstimate?.availableBytes ?? null;
  const backendLabel =
    targetBackend === 'webgpu'
      ? 'WebGPU (avec repli WebAssembly)'
      : targetBackend === 'wasm'
      ? 'WebAssembly local'
      : 'Non compatible';

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="neural-consent-title"
      className="fixed inset-0 z-50 bg-[#040612]/90 backdrop-blur-sm flex items-end sm:items-center justify-center p-3"
    >
      <div className="w-full max-w-md rounded-2xl bg-[#0b1020] border border-slate-700/80 shadow-2xl overflow-hidden">
        <div className="px-4 py-3 border-b border-slate-800 flex items-center justify-between gap-2">
          <h3 id="neural-consent-title" className="text-sm font-bold text-slate-100">
            Découvrez Holpdf Neural Voice
          </h3>
          <button
            type="button"
            onClick={onCancel}
            aria-label="Fermer"
            className="min-w-[36px] min-h-[36px] p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 cursor-pointer flex items-center justify-center"
          >
            <X size={18} />
          </button>
        </div>

        <div className="p-4 space-y-3 text-xs text-slate-300 leading-relaxed">
          <p>
            Téléchargez un moteur vocal neuronal local ({modelName}) pour écouter des extraits
            en français avec une voix naturelle directement sur votre appareil, sans envoyer
            votre texte à un serveur externe.
          </p>

          <div className="p-3 rounded-xl bg-slate-900/80 border border-slate-800 space-y-1.5 text-[11px]">
            <div className="flex items-center justify-between gap-2">
              <span className="text-slate-400">Langue &amp; voix</span>
              <span className="font-semibold text-slate-100">
                {languageLabel} · {voiceLabel}
              </span>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-slate-400">Volume à télécharger</span>
              <span className="font-semibold text-slate-100">
                {formatBytesHuman(totalBytes)}
              </span>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-slate-400 flex items-center gap-1">
                <HardDrive size={11} />
                <span>Stockage disponible estimé</span>
              </span>
              <span className="font-semibold text-slate-100">
                {availableBytes !== null
                  ? formatBytesHuman(availableBytes)
                  : 'Non indiqué par le navigateur'}
              </span>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-slate-400">Moteur détecté</span>
              <span className="font-semibold text-slate-100">{backendLabel}</span>
            </div>
          </div>

          <div className="p-2.5 rounded-xl bg-amber-950/35 border border-amber-500/35 text-[11px] text-amber-200 flex items-start gap-2">
            <AlertTriangle size={14} className="text-amber-400 shrink-0 mt-0.5" />
            <span>
              Téléchargement recommandé en Wi-Fi si vous utilisez une connexion mobile. Vous
              pourrez supprimer le modèle à tout moment pour libérer l&apos;espace local.
            </span>
          </div>

          <div className="p-2.5 rounded-xl bg-slate-900/60 border border-slate-800/80 text-[11px] text-slate-400 flex items-start gap-2">
            <ShieldCheck size={14} className="text-emerald-400 shrink-0 mt-0.5" />
            <span>
              Vos PDF, préférences, progression de lecture et voix actuelles restent intacts et
              inchangés.
            </span>
          </div>
        </div>

        <div className="px-4 py-3 border-t border-slate-800 bg-[#080d1a] flex items-center gap-2">
          <button
            type="button"
            onClick={onCancel}
            className="flex-1 min-h-[44px] px-3 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-medium cursor-pointer"
          >
            Plus tard
          </button>
          <button
            type="button"
            onClick={onConfirmDownload}
            disabled={targetBackend === 'unavailable'}
            className="flex-1 min-h-[44px] px-3 py-2 rounded-xl bg-purple-600 dark:bg-red-600 hover:opacity-90 disabled:opacity-40 disabled:cursor-not-allowed text-white text-xs font-semibold flex items-center justify-center gap-1.5 cursor-pointer"
          >
            <Download size={14} />
            <span>Télécharger</span>
          </button>
        </div>
      </div>
    </div>
  );
};
