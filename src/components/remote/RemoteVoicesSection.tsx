import React, { useMemo, useState } from 'react';
import { Globe, Download, Check, Lock } from 'lucide-react';
import {
  getRemoteVoiceCatalog,
  getRemoteVoiceLanguages,
  remoteDiagnostics,
  remoteVoiceToVoiceOption,
} from '../../utils/tts/remote';
import type { VoiceOption } from '../../types';

interface RemoteVoicesSectionProps {
  selectedVoice: VoiceOption;
  onSelectVoice: (voice: VoiceOption) => void;
  searchQuery?: string;
}

/**
 * Displays HolPdf's independent online voice catalog without exposing
 * any vendor URLs, Hugging Face Space IDs, or Gradio implementation details.
 */
export const RemoteVoicesSection: React.FC<RemoteVoicesSectionProps> = ({
  selectedVoice,
  onSelectVoice,
  searchQuery = '',
}) => {
  const [selectedLang, setSelectedLang] = useState<string>('fr-FR');
  const [showAllLanguages, setShowAllLanguages] = useState(false);
  const [exported, setExported] = useState(false);

  const catalog = useMemo(() => getRemoteVoiceCatalog({ includeUnavailable: true }), []);
  const languages = useMemo(() => getRemoteVoiceLanguages(catalog), [catalog]);

  const filteredVoices = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return catalog.filter((voice) => {
      if (!q && selectedLang !== 'all' && voice.language !== selectedLang) {
        return false;
      }
      if (q) {
        return (
          voice.displayName.toLowerCase().includes(q) ||
          voice.languageLabel.toLowerCase().includes(q) ||
          voice.language.toLowerCase().includes(q)
        );
      }
      return true;
    });
  }, [catalog, selectedLang, searchQuery]);

  const handleExportReport = () => {
    const ok = remoteDiagnostics.downloadReportJson();
    if (ok) {
      setExported(true);
      setTimeout(() => setExported(false), 2400);
    }
  };

  return (
    <section className="rounded-2xl bg-[#0f172a] border border-[#1e293b] p-3.5 space-y-3">
      <div className="flex items-start justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <div className="w-8 h-8 rounded-xl bg-[#dc2626]/15 border border-[#e11d48]/40 flex items-center justify-center text-[#f87171] shrink-0">
            <Globe size={16} />
          </div>
          <div className="min-w-0">
            <h3 className="text-xs font-bold text-white leading-tight truncate">
              Voix en ligne HolPdf
            </h3>
            <p className="text-[10px] text-[#94a3b8] truncate">
              {catalog.filter((v) => v.available).length} voix naturelles · {languages.length}{' '}
              variantes linguistiques
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={handleExportReport}
          className="min-h-[36px] px-2.5 py-1.5 rounded-lg bg-[#040612] border border-[#1e293b] hover:border-[#f87171]/40 text-[#94a3b8] hover:text-white text-[10px] font-semibold inline-flex items-center gap-1 cursor-pointer shrink-0 transition-colors"
          title="Exporter le diagnostic anonymisé (JSON)"
        >
          {exported ? <Check size={12} className="text-emerald-400" /> : <Download size={12} />}
          <span>{exported ? 'Exporté' : 'Diagnostic'}</span>
        </button>
      </div>

      {/* Language selector buttons (wrapping layout without horizontal overflow) */}
      <div className="flex flex-wrap items-center gap-1.5">
        {(showAllLanguages ? languages : languages.slice(0, 4)).map((lang) => {
          const active = selectedLang === lang.code;
          return (
            <button
              key={lang.code}
              type="button"
              onClick={() => setSelectedLang(lang.code)}
              className={`min-h-[36px] px-2.5 py-1 rounded-lg text-[11px] font-semibold whitespace-nowrap border transition-colors cursor-pointer shrink-0 ${
                active
                  ? 'bg-[#dc2626] border-[#e11d48] text-white'
                  : 'bg-[#040612] border-[#1e293b] text-[#94a3b8] hover:text-white'
              }`}
            >
              {lang.label}
            </button>
          );
        })}
        {languages.length > 4 && (
          <button
            type="button"
            onClick={() => setShowAllLanguages((prev) => !prev)}
            className="min-h-[36px] px-2.5 py-1 rounded-lg text-[11px] font-medium whitespace-nowrap bg-[#040612] border border-[#1e293b] text-[#f87171] hover:bg-[#1e293b] cursor-pointer shrink-0"
          >
            {showAllLanguages ? 'Moins' : `+${languages.length - 4}`}
          </button>
        )}
      </div>

      {/* Voices list */}
      <div className="space-y-1.5 max-h-60 overflow-y-auto pr-0.5">
        {filteredVoices.map((voice) => {
          const isSelected = selectedVoice.id === voice.id;
          return (
            <button
              key={voice.id}
              type="button"
              disabled={!voice.available}
              onClick={() => {
                if (voice.available) {
                  onSelectVoice(remoteVoiceToVoiceOption(voice));
                }
              }}
              className={`w-full min-h-[44px] px-3 py-2 rounded-xl border text-left flex items-center justify-between gap-2 transition-colors ${
                !voice.available
                  ? 'bg-[#040612]/40 border-[#1e293b]/70 opacity-65 cursor-not-allowed'
                  : isSelected
                  ? 'bg-[#dc2626]/15 border-[#e11d48] text-white cursor-pointer'
                  : 'bg-[#040612]/80 border-[#1e293b] hover:border-[#f87171]/40 text-slate-200 cursor-pointer'
              }`}
            >
              <div className="min-w-0">
                <div className="flex items-center gap-2 min-w-0">
                  <span className="text-xs font-bold truncate">{voice.displayName}</span>
                  <span className="text-[10px] text-[#94a3b8] shrink-0">
                    {voice.languageLabel} · {voice.gender}
                  </span>
                </div>
                {!voice.available && voice.unavailableReason && (
                  <p className="text-[10px] text-[#94a3b8] leading-snug mt-0.5">
                    {voice.unavailableReason}
                  </p>
                )}
              </div>

              <div className="shrink-0">
                {!voice.available ? (
                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-[#1e293b] text-[#94a3b8] text-[10px] font-semibold">
                    <Lock size={10} />
                    Indisponible
                  </span>
                ) : isSelected ? (
                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-[#dc2626] text-white text-[10px] font-bold">
                    <Check size={10} />
                    Active
                  </span>
                ) : (
                  <span className="text-[10px] font-semibold text-[#f87171]">Choisir</span>
                )}
              </div>
            </button>
          );
        })}
      </div>
    </section>
  );
};
