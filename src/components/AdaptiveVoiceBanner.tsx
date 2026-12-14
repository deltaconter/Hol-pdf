import React, { useEffect, useMemo, useState } from 'react';
import { SlidersHorizontal, X } from 'lucide-react';
import type { VoiceOption } from '../types';
import {
  DEFAULT_SMART_VOICE_CONFIG,
  dismissAdaptiveSuggestion,
  evaluateAdaptiveVoiceSuggestion,
  getSmartVoiceCatalog,
  markAdaptiveSuggestionShown,
} from '../utils/voices';

interface AdaptiveVoiceBannerProps {
  currentVoice: VoiceOption;
  playbackStatus: string;
  hasActiveError: boolean;
  refreshSignal: number;
  onCompareVoices: (suggestedIds: string[]) => void;
  className?: string;
}

export const AdaptiveVoiceBanner: React.FC<AdaptiveVoiceBannerProps> = ({
  currentVoice,
  playbackStatus,
  hasActiveError,
  refreshSignal,
  onCompareVoices,
  className = '',
}) => {
  const [dismissTick, setDismissTick] = useState(0);

  const recommendation = useMemo(() => {
    const catalog = getSmartVoiceCatalog();
    return evaluateAdaptiveVoiceSuggestion({
      currentVoiceId: currentVoice.id,
      currentVoiceName: currentVoice.name,
      targetLanguage: currentVoice.language,
      catalog,
      isPaused: playbackStatus === 'paused',
      hasActiveError,
    });
  }, [currentVoice.id, currentVoice.name, currentVoice.language, playbackStatus, hasActiveError, refreshSignal, dismissTick]);

  useEffect(() => {
    if (recommendation.shouldSuggest) {
      markAdaptiveSuggestionShown();
    }
  }, [recommendation.shouldSuggest, currentVoice.id]);

  if (!recommendation.shouldSuggest) {
    return null;
  }

  const suggestedIds = [
    currentVoice.id,
    ...recommendation.suggestedAlternatives.slice(0, 2).map((alt) => alt.voice.id),
  ];

  const handleDismiss = () => {
    dismissAdaptiveSuggestion(
      currentVoice.id,
      DEFAULT_SMART_VOICE_CONFIG.adaptive.dismissalDurationMs
    );
    setDismissTick((t) => t + 1);
  };

  return (
    <div
      role="status"
      className={`p-3 rounded-xl bg-[#0e1322] border border-amber-500/35 text-xs text-slate-200 space-y-2.5 shadow-sm ${className}`}
    >
      <div className="flex items-start justify-between gap-2">
        <p className="text-[11px] leading-relaxed text-slate-200">
          {recommendation.message}
        </p>
        <button
          type="button"
          onClick={handleDismiss}
          aria-label="Masquer cette suggestion"
          className="p-1 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 transition-colors cursor-pointer shrink-0"
        >
          <X size={14} />
        </button>
      </div>

      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={() => onCompareVoices(suggestedIds)}
          className="min-h-[36px] px-3 py-1.5 rounded-lg bg-amber-500/20 hover:bg-amber-500/30 border border-amber-500/40 text-amber-200 text-[11px] font-semibold inline-flex items-center gap-1.5 cursor-pointer transition-colors"
        >
          <SlidersHorizontal size={12} />
          <span>Comparer les voix</span>
        </button>
        <button
          type="button"
          onClick={handleDismiss}
          className="min-h-[36px] px-3 py-1.5 rounded-lg bg-slate-800/80 hover:bg-slate-700 text-slate-300 text-[11px] font-medium cursor-pointer transition-colors"
        >
          Plus tard
        </button>
      </div>
    </div>
  );
};
