import React, { useState } from 'react';
import { ShieldCheck, Info, ChevronDown, ChevronUp, X } from 'lucide-react';
import { REMOTE_CONSENT_TEXT } from '../../utils/tts/remote/RemoteProviderConfig';
import type { RemoteProviderDescriptor } from '../../utils/tts/remote/RemoteTypes';

interface RemoteConsentModalProps {
  isOpen: boolean;
  providerDescriptor: RemoteProviderDescriptor | null;
  documentTitle?: string;
  onAuthorize: () => void;
  onCancel: () => void;
}

/**
 * Mobile-first remote TTS privacy consent modal matching HolPdf's exact palette:
 *   bg: #040612, card: #0f172a, border: #1e293b, secondary: #94a3b8,
 *   accent: #dc2626 / #e11d48 / #f87171.
 */
export const RemoteConsentModal: React.FC<RemoteConsentModalProps> = ({
  isOpen,
  providerDescriptor,
  documentTitle,
  onAuthorize,
  onCancel,
}) => {
  const [showDetails, setShowDetails] = useState(false);

  if (!isOpen) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="remote-consent-title"
      className="fixed inset-0 z-[100] flex items-end sm:items-center justify-center bg-[#040612]/85 backdrop-blur-sm p-3 sm:p-4"
    >
      <div className="w-full max-w-md rounded-2xl bg-[#0f172a] border border-[#1e293b] shadow-2xl overflow-hidden max-h-[90vh] flex flex-col">
        {/* Header */}
        <div className="px-4 py-3.5 border-b border-[#1e293b] flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-9 h-9 rounded-xl bg-[#dc2626]/15 border border-[#e11d48]/40 flex items-center justify-center text-[#f87171] shrink-0">
              <ShieldCheck size={18} />
            </div>
            <div className="min-w-0">
              <h2
                id="remote-consent-title"
                className="text-sm font-bold text-white leading-tight truncate"
              >
                Autorisation de lecture en ligne
              </h2>
              {documentTitle && (
                <p className="text-[11px] text-[#94a3b8] truncate mt-0.5">{documentTitle}</p>
              )}
            </div>
          </div>
          <button
            type="button"
            onClick={onCancel}
            aria-label="Fermer"
            className="min-w-[44px] min-h-[44px] flex items-center justify-center rounded-xl text-[#94a3b8] hover:text-white hover:bg-[#1e293b] transition-colors cursor-pointer shrink-0"
          >
            <X size={18} />
          </button>
        </div>

        {/* Body */}
        <div className="p-4 space-y-3 overflow-y-auto text-xs leading-relaxed text-slate-200">
          <p>{REMOTE_CONSENT_TEXT}</p>

          {/* Expandable real provider identity */}
          <div className="rounded-xl bg-[#040612]/70 border border-[#1e293b] overflow-hidden">
            <button
              type="button"
              onClick={() => setShowDetails((prev) => !prev)}
              className="w-full min-h-[44px] px-3 py-2 flex items-center justify-between gap-2 text-left text-[11px] font-semibold text-[#94a3b8] hover:text-white cursor-pointer"
            >
              <span className="flex items-center gap-1.5 min-w-0">
                <Info size={14} className="text-[#f87171] shrink-0" />
                <span className="truncate">Identité du service vocal</span>
              </span>
              {showDetails ? (
                <ChevronUp size={15} className="shrink-0" />
              ) : (
                <ChevronDown size={15} className="shrink-0" />
              )}
            </button>

            {showDetails && (
              <div className="px-3 pb-3 pt-1 border-t border-[#1e293b] space-y-1.5 text-[11px] text-[#94a3b8]">
                <p className="break-words">
                  <span className="text-slate-200 font-semibold">Service : </span>
                  {providerDescriptor?.name || 'Service vocal en ligne'}
                </p>
                <p className="break-words">
                  <span className="text-slate-200 font-semibold">Destination : </span>
                  {providerDescriptor?.targetLabel || 'Service configuré'}
                </p>
                {providerDescriptor?.privacyNotice && (
                  <p className="pt-0.5 leading-snug">{providerDescriptor.privacyNotice}</p>
                )}
                <p className="pt-1 text-slate-300">
                  Ne sont jamais transmis : votre fichier PDF complet, votre adresse e-mail, vos
                  identifiants de compte, vos mots de passe ni vos autres documents.
                </p>
              </div>
            )}
          </div>
        </div>

        {/* Actions (44px+ accessible touch targets) */}
        <div className="p-4 pt-2 border-t border-[#1e293b] flex flex-col sm:flex-row gap-2.5 bg-[#040612]/40">
          <button
            type="button"
            onClick={onCancel}
            className="w-full sm:w-auto sm:flex-1 min-h-[44px] px-4 py-2.5 rounded-xl bg-[#1e293b] hover:bg-slate-700 text-slate-200 text-xs font-semibold transition-colors cursor-pointer"
          >
            Annuler
          </button>
          <button
            type="button"
            onClick={onAuthorize}
            className="w-full sm:w-auto sm:flex-1 min-h-[44px] px-4 py-2.5 rounded-xl bg-[#dc2626] hover:bg-[#e11d48] text-white text-xs font-bold shadow-[0_4px_16px_rgba(220,38,38,0.35)] transition-colors cursor-pointer"
          >
            Autoriser la lecture en ligne
          </button>
        </div>
      </div>
    </div>
  );
};
