import React, { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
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
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!isOpen || typeof document === 'undefined') return;

    previousFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;

    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    const rootEl = document.getElementById('root') as (HTMLElement & { inert?: boolean }) | null;
    const prevInert = rootEl ? Boolean(rootEl.inert) : false;
    if (rootEl) {
      rootEl.inert = true;
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onCancel();
      }
    };
    window.addEventListener('keydown', handleKeyDown);

    const focusTimer = window.setTimeout(() => {
      closeButtonRef.current?.focus();
    }, 0);

    return () => {
      window.clearTimeout(focusTimer);
      window.removeEventListener('keydown', handleKeyDown);
      document.body.style.overflow = prevOverflow;
      if (rootEl) {
        rootEl.inert = prevInert;
      }
      if (previousFocusRef.current && typeof previousFocusRef.current.focus === 'function') {
        try {
          previousFocusRef.current.focus();
        } catch {
          // Ignore focus restoration error
        }
      }
    };
  }, [isOpen, onCancel]);

  if (!isOpen) return null;

  const availableBytes = capabilities?.storageEstimate?.availableBytes ?? null;
  const backendLabel =
    targetBackend === 'webgpu'
      ? 'WebGPU (avec repli WebAssembly)'
      : targetBackend === 'wasm'
      ? 'WebAssembly local'
      : 'Non compatible';

  const modalContent = (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="neural-consent-title"
      data-testid="neural-consent-modal"
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          onCancel();
        }
      }}
      className="fixed inset-0 z-[9999] bg-[#040612]/92 backdrop-blur-sm flex items-end sm:items-center justify-center px-3 pt-[max(0.75rem,env(safe-area-inset-top))] pb-[max(0.75rem,env(safe-area-inset-bottom))] overscroll-contain"
    >
      <div className="w-full max-w-md min-h-0 max-h-[min(92vh,calc(100dvh-1.5rem))] flex flex-col rounded-2xl bg-[#0b1020] border border-slate-700/80 shadow-2xl overflow-hidden">
        <div className="flex-shrink-0 px-4 py-3 border-b border-slate-800 flex items-center justify-between gap-2">
          <h3
            id="neural-consent-title"
            className="text-sm font-bold text-slate-100 leading-snug break-words"
          >
            Découvrez Holpdf Neural Voice
          </h3>
          <button
            ref={closeButtonRef}
            type="button"
            onClick={onCancel}
            aria-label="Fermer"
            className="min-w-[44px] min-h-[44px] p-2 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 cursor-pointer flex items-center justify-center shrink-0"
          >
            <X size={18} />
          </button>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain p-4 space-y-3 text-xs text-slate-300 leading-relaxed">
          <p className="break-words">
            Téléchargez un moteur vocal neuronal local ({modelName}) pour écouter des extraits
            en français avec une voix naturelle directement sur votre appareil, sans envoyer
            votre texte à un serveur externe.
          </p>

          <div className="p-3 rounded-xl bg-slate-900/80 border border-slate-800 space-y-2 text-[11px]">
            <div className="flex flex-col min-[380px]:flex-row min-[380px]:items-center min-[380px]:justify-between gap-0.5 min-[380px]:gap-2">
              <span className="text-slate-400 shrink-0">Langue &amp; voix</span>
              <span className="font-semibold text-slate-100 break-words min-[380px]:text-right">
                {languageLabel} · {voiceLabel}
              </span>
            </div>
            <div className="flex flex-col min-[380px]:flex-row min-[380px]:items-center min-[380px]:justify-between gap-0.5 min-[380px]:gap-2">
              <span className="text-slate-400 shrink-0">Volume à télécharger</span>
              <span className="font-semibold text-slate-100 min-[380px]:text-right">
                {formatBytesHuman(totalBytes)}
              </span>
            </div>
            <div className="flex flex-col min-[380px]:flex-row min-[380px]:items-center min-[380px]:justify-between gap-0.5 min-[380px]:gap-2">
              <span className="text-slate-400 flex items-center gap-1 shrink-0">
                <HardDrive size={11} />
                <span>Stockage disponible estimé</span>
              </span>
              <span className="font-semibold text-slate-100 min-[380px]:text-right">
                {availableBytes !== null
                  ? formatBytesHuman(availableBytes)
                  : 'Non indiqué par le navigateur'}
              </span>
            </div>
            <div className="flex flex-col min-[380px]:flex-row min-[380px]:items-center min-[380px]:justify-between gap-0.5 min-[380px]:gap-2">
              <span className="text-slate-400 shrink-0">Moteur détecté</span>
              <span className="font-semibold text-slate-100 break-words min-[380px]:text-right">
                {backendLabel}
              </span>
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

        <div className="flex-shrink-0 px-4 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] border-t border-slate-800 bg-[#080d1a] flex flex-col-reverse min-[380px]:flex-row items-stretch min-[380px]:items-center gap-2">
          <button
            type="button"
            onClick={onCancel}
            className="w-full min-[380px]:flex-1 min-h-[44px] px-3 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-medium cursor-pointer"
          >
            Plus tard
          </button>
          <button
            type="button"
            onClick={onConfirmDownload}
            disabled={targetBackend === 'unavailable'}
            className="w-full min-[380px]:flex-1 min-h-[44px] px-3 py-2 rounded-xl bg-purple-600 dark:bg-red-600 hover:opacity-90 disabled:opacity-40 disabled:cursor-not-allowed text-white text-xs font-semibold flex items-center justify-center gap-1.5 cursor-pointer"
          >
            <Download size={14} />
            <span>Télécharger</span>
          </button>
        </div>
      </div>
    </div>
  );

  if (typeof document !== 'undefined' && document.body) {
    return createPortal(modalContent, document.body);
  }

  return modalContent;
};

