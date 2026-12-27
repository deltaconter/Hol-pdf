import React, { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronUp,
  Crown,
  Headphones,
  Heart,
  Play,
  RotateCcw,
  Search,
  SlidersHorizontal,
  Square,
  Star,
  Volume2,
  X,
} from 'lucide-react';
import { speakChunked, type SpeechChunkHandle } from '../utils/speechText';
import { continuousPlayback } from '../utils/continuousPlayback';
import { speechController } from '../utils/audioSpeech';
import { isNeuralVoiceEnabled } from '../utils/tts/local/localConfig';
import type { LocalAudioPlayer } from '../utils/tts/local/localAudioPlayer';
import { RemoteVoicesSection } from '../components/remote/RemoteVoicesSection';
import { isLocalTTSEnabledByConfig, isRemoteTTSEnabled } from '../utils/tts/remote';

const LazyNeuralVoicePanel = React.lazy(() =>
  import('../components/neural/NeuralVoicePanel').then((mod) => ({
    default: mod.NeuralVoicePanel,
  }))
);
import {
  computeComparisonSelectionSignature,
  ensureSmartVoiceCatalogLoaded,
  filterVoiceCatalog,
  getAllVoicePerformance,
  getSmartVoiceCatalog,
  hasRemoteOrUnknownVoiceInSelection,
  loadVoicePreferences,
  rankVoices,
  setPreferredVoice,
  setVoiceRating,
  subscribeSmartVoiceCatalog,
  subscribeVoicePreferences,
  toggleFavoriteVoice,
  toVoiceOption,
  voiceComparator,
  type ComparisonExcerptType,
  type NormalizedVoice,
  type RankedVoice,
  type SmartVoicePreferencesState,
  type VoiceCatalogFilter,
  type VoiceComparisonSnapshot,
  type VoicePerformanceCategory,
} from '../utils/voices';
import { PREMIUM_ENABLED } from '../config';
import type { UserProfile, VoiceOption } from '../types';

interface VoiceSelectorScreenProps {
  selectedVoice: VoiceOption;
  onSelectVoice: (voice: VoiceOption) => void;
  onBack: () => void;
  userProfile?: UserProfile;
  onOpenPremium?: () => void;
  activeDocumentExcerpt?: string | null;
  targetLanguage?: string | null;
  initialCompareVoiceIds?: string[];
  openComparatorOnMount?: boolean;
  onConsumeComparatorOpen?: () => void;
}

function getPerformanceLabelTone(category: VoicePerformanceCategory): string {
  if (category === 'Rapide') return 'text-emerald-400';
  if (category === 'Correct') return 'text-cyan-300';
  if (category === 'Lent') return 'text-amber-300';
  if (category === 'Latence élevée') return 'text-rose-400';
  return 'text-slate-400';
}

export const VoiceSelectorScreen: React.FC<VoiceSelectorScreenProps> = ({
  selectedVoice,
  onSelectVoice,
  onBack,
  userProfile,
  onOpenPremium,
  activeDocumentExcerpt,
  targetLanguage,
  initialCompareVoiceIds,
  openComparatorOnMount,
  onConsumeComparatorOpen,
}) => {
  const [catalog, setCatalog] = useState<NormalizedVoice[]>(() => getSmartVoiceCatalog());
  const [preferences, setPreferences] = useState<SmartVoicePreferencesState>(() =>
    loadVoicePreferences()
  );
  const [perfTick, setPerfTick] = useState(0);

  const [searchQuery, setSearchQuery] = useState('');
  const [languageFilter, setLanguageFilter] = useState<string>('all');
  const [regionFilter, setRegionFilter] = useState<string>('all');
  const [originFilter, setOriginFilter] = useState<'all' | 'local' | 'remote'>('all');
  const [favoritesOnly, setFavoritesOnly] = useState(false);

  const [isPlayingPreview, setIsPlayingPreview] = useState(false);
  const [playingVoiceId, setPlayingVoiceId] = useState<string | null>(null);
  const [showInstallHelp, setShowInstallHelp] = useState(false);
  const [expandedRatingVoiceId, setExpandedRatingVoiceId] = useState<string | null>(null);

  const [compareIds, setCompareIds] = useState<string[]>(() =>
    Array.isArray(initialCompareVoiceIds) ? initialCompareVoiceIds.slice(0, 3) : []
  );
  const [showComparator, setShowComparator] = useState(Boolean(openComparatorOnMount));
  const [comparisonSnapshot, setComparisonSnapshot] = useState<VoiceComparisonSnapshot>(() =>
    voiceComparator.getSnapshot()
  );
  const [compareSpeed, setCompareSpeed] = useState<number>(1);
  const [compareVolume, setCompareVolume] = useState<number>(0.9);
  const [compareExcerptType, setCompareExcerptType] = useState<ComparisonExcerptType>('default');
  const [consentedSelectionKey, setConsentedSelectionKey] = useState<string | null>(null);
  const [isNeuralConsentModalOpen, setIsNeuralConsentModalOpen] = useState(false);

  const previewGenRef = useRef<number>(0);
  const previewHandleRef = useRef<SpeechChunkHandle | null>(null);
  const neuralPlayerRef = useRef<LocalAudioPlayer | null>(null);
  const catalogStartRef = useRef<HTMLElement | null>(null);

  const stopPreviewAudio = useCallback(() => {
    previewGenRef.current += 1;
    previewHandleRef.current?.cancel('user-stop');
    previewHandleRef.current = null;
    setIsPlayingPreview(false);
    setPlayingVoiceId(null);
  }, []);

  const stopExternalAudioForNeural = useCallback(() => {
    stopPreviewAudio();
    voiceComparator.stop();
    speechController.stop();
    const mainPlaybackState = continuousPlayback.getState();
    if (mainPlaybackState.status === 'playing' || mainPlaybackState.status === 'loading') {
      continuousPlayback.pause();
    }
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      try {
        window.speechSynthesis.cancel();
      } catch {
        // Ignore browser cancel errors
      }
    }
  }, [stopPreviewAudio]);

  useEffect(() => {
    void ensureSmartVoiceCatalogLoaded().then((loaded) => {
      setCatalog(loaded);
    });
    const unsubCatalog = subscribeSmartVoiceCatalog((updated) => {
      setCatalog(updated);
    });
    const unsubPrefs = subscribeVoicePreferences((updated) => {
      setPreferences(updated);
    });
    const unsubComparator = voiceComparator.subscribe((snap) => {
      setComparisonSnapshot(snap);
    });

    return () => {
      unsubCatalog();
      unsubPrefs();
      unsubComparator();
      stopPreviewAudio();
      neuralPlayerRef.current?.stop();
      voiceComparator.close({ restoreMainPlayback: false });
    };
  }, [stopPreviewAudio]);

  useEffect(() => {
    if (openComparatorOnMount) {
      if (initialCompareVoiceIds && initialCompareVoiceIds.length >= 2) {
        setCompareIds(initialCompareVoiceIds.slice(0, 3));
      }
      setShowComparator(true);
      onConsumeComparatorOpen?.();
    }
  }, [openComparatorOnMount, initialCompareVoiceIds, onConsumeComparatorOpen]);

  const handleListenSample = (voiceOption: VoiceOption) => {
    if (isPlayingPreview && playingVoiceId === voiceOption.id) {
      stopPreviewAudio();
      return;
    }

    neuralPlayerRef.current?.stop();
    voiceComparator.stop();
    stopPreviewAudio();

    const mainPlaybackState = continuousPlayback.getState();
    if (mainPlaybackState.status === 'playing' || mainPlaybackState.status === 'loading') {
      continuousPlayback.pause();
    }

    const currentGen = previewGenRef.current;
    setIsPlayingPreview(true);
    setPlayingVoiceId(voiceOption.id);

    const samplePhrase = 'Bonjour, voici un aperçu de cette voix.';
    previewHandleRef.current = speakChunked({
      text: samplePhrase,
      voiceId: voiceOption.id,
      voice: voiceOption,
      speed: 1,
      volume: 0.9,
      playbackSource: 'preview',
      sessionId: `preview-${currentGen}`,
      fragmentId: `preview-${voiceOption.id}`,
      onEnd: () => {
        if (currentGen === previewGenRef.current) {
          previewHandleRef.current = null;
          setIsPlayingPreview(false);
          setPlayingVoiceId(null);
          setPerfTick((t) => t + 1);
        }
      },
      onError: () => {
        if (currentGen === previewGenRef.current) {
          previewHandleRef.current = null;
          setIsPlayingPreview(false);
          setPlayingVoiceId(null);
        }
      },
    });
  };

  const performanceMap = useMemo(() => getAllVoicePerformance(), [perfTick, catalog]);

  const rankedVoices = useMemo(() => {
    return rankVoices({
      catalog,
      performanceByVoiceId: performanceMap,
      preferences,
      targetLanguage: targetLanguage || selectedVoice.language || 'fr-FR',
    });
  }, [catalog, performanceMap, preferences, targetLanguage, selectedVoice.language]);

  const availableLanguages = useMemo(() => {
    const map = new Map<string, string>();
    catalog.forEach((v) => {
      if (v.baseLang !== 'und' && !map.has(v.baseLang)) {
        map.set(v.baseLang, v.languageLabel);
      }
    });
    return Array.from(map.entries()).map(([code, label]) => ({ code, label }));
  }, [catalog]);

  const availableRegions = useMemo(() => {
    const map = new Map<string, string>();
    catalog.forEach((v) => {
      if (
        v.region &&
        (languageFilter === 'all' || v.baseLang === languageFilter) &&
        !map.has(v.region)
      ) {
        map.set(v.region, v.regionLabel || v.region);
      }
    });
    return Array.from(map.entries()).map(([code, label]) => ({ code, label }));
  }, [catalog, languageFilter]);

  const filterState: VoiceCatalogFilter = useMemo(
    () => ({
      searchQuery,
      language: languageFilter,
      region: regionFilter,
      origin: originFilter,
      favoritesOnly,
    }),
    [searchQuery, languageFilter, regionFilter, originFilter, favoritesOnly]
  );

  const hasActiveFilter =
    Boolean(searchQuery.trim()) ||
    languageFilter !== 'all' ||
    regionFilter !== 'all' ||
    originFilter !== 'all' ||
    favoritesOnly;

  const filteredVoices = useMemo(
    () => filterVoiceCatalog(rankedVoices, filterState, preferences),
    [rankedVoices, filterState, preferences]
  );

  const currentVoiceEntry = useMemo(
    () =>
      rankedVoices.find(
        (r) =>
          r.voice.id === selectedVoice.id ||
          r.voice.voiceURI === selectedVoice.id ||
          r.voice.rawName === selectedVoice.id
      ) || null,
    [rankedVoices, selectedVoice.id]
  );

  const isSavedVoiceMissing =
    catalog.length > 0 &&
    Boolean(selectedVoice.id) &&
    selectedVoice.id !== 'default' &&
    !currentVoiceEntry;

  const recommendedEntries = useMemo(() => {
    if (hasActiveFilter) return [];
    return rankedVoices
      .filter((r) => r.voice.id !== selectedVoice.id)
      .filter(
        (r) =>
          r.languageMatchTier <= 1 &&
          (r.performance.category === 'Rapide' ||
            r.performance.category === 'Correct' ||
            r.voice.localService === true ||
            r.isFavorite)
      )
      .slice(0, 3);
  }, [rankedVoices, selectedVoice.id, hasActiveFilter]);

  const favoriteEntries = useMemo(() => {
    if (hasActiveFilter) return [];
    return rankedVoices.filter((r) => r.isFavorite);
  }, [rankedVoices, hasActiveFilter]);

  const selectedCompareVoices = useMemo(() => {
    return compareIds
      .map((id) => catalog.find((v) => v.id === id))
      .filter((v): v is NormalizedVoice => Boolean(v));
  }, [compareIds, catalog]);

  const handleToggleCompareVoice = (voiceId: string) => {
    setCompareIds((prev) => {
      if (prev.includes(voiceId)) {
        return prev.filter((id) => id !== voiceId);
      }
      if (prev.length >= 3) {
        return [...prev.slice(1), voiceId];
      }
      return [...prev, voiceId];
    });
  };

  const handleSelectCatalogVoice = (voice: NormalizedVoice) => {
    const option = toVoiceOption(voice);
    setPreferredVoice(voice.id, voice.lang !== 'und' ? voice.lang : undefined);
    onSelectVoice(option);
  };

  const handleOpenComparator = () => {
    neuralPlayerRef.current?.stop();
    stopPreviewAudio();
    if (selectedCompareVoices.length < 2) {
      const seed: string[] = [];
      if (currentVoiceEntry) seed.push(currentVoiceEntry.voice.id);
      for (const candidate of rankedVoices) {
        if (!seed.includes(candidate.voice.id)) {
          seed.push(candidate.voice.id);
        }
        if (seed.length >= 2) break;
      }
      setCompareIds(seed);
    }
    setShowComparator(true);
  };

  const selectionSignature = useMemo(
    () => computeComparisonSelectionSignature(selectedCompareVoices),
    [selectedCompareVoices]
  );

  const needsRemoteConsent =
    compareExcerptType === 'document' &&
    Boolean(activeDocumentExcerpt?.trim()) &&
    hasRemoteOrUnknownVoiceInSelection(selectedCompareVoices);

  const currentConsentKey = `${selectionSignature}|${compareExcerptType}`;
  const isPrivacyConsentGranted =
    !needsRemoteConsent || consentedSelectionKey === currentConsentKey;

  const handleStartComparison = () => {
    neuralPlayerRef.current?.stop();
    stopPreviewAudio();
    voiceComparator.startComparison({
      voices: selectedCompareVoices,
      excerptType: compareExcerptType,
      documentExcerpt: activeDocumentExcerpt,
      speed: compareSpeed,
      volume: compareVolume,
      privacyConsentGranted: isPrivacyConsentGranted,
    });
  };

  const renderVoiceCard = (entry: RankedVoice, sectionKey: string) => {
    const { voice, performance, isFavorite, userRating, userRatingLabel } = entry;
    const isSelected =
      voice.id === selectedVoice.id ||
      voice.voiceURI === selectedVoice.id ||
      voice.rawName === selectedVoice.id;
    const isComparingThis = compareIds.includes(voice.id);
    const isPreviewingThis = isPlayingPreview && playingVoiceId === voice.id;
    const isRatingOpen = expandedRatingVoiceId === `${sectionKey}-${voice.id}`;

    const metaParts = [
      voice.regionLabel ? `${voice.languageLabel} · ${voice.regionLabel}` : voice.languageLabel,
      voice.classification.originLabel,
    ];

    const perfSummary =
      performance.hasEnoughData && performance.medianStartupMs !== null
        ? `${performance.category} (~${Math.round(performance.medianStartupMs)} ms)`
        : performance.category;

    return (
      <div
        key={`${sectionKey}-${voice.id}`}
        onClick={() => handleSelectCatalogVoice(voice)}
        className={`p-3 rounded-2xl border transition-all cursor-pointer space-y-2 ${
          isSelected
            ? 'bg-purple-950/40 border-purple-500 shadow-[0_0_15px_rgba(147,51,234,0.2)] ring-1 ring-purple-500/40'
            : 'bg-[#0e1322]/90 border-slate-800/80 hover:border-slate-700'
        }`}
      >
        <div className="flex flex-col min-[400px]:flex-row min-[400px]:items-start justify-between gap-2.5">
          <div className="flex items-start gap-3 min-w-0 flex-1">
            <div className="relative w-10 h-10 rounded-full p-[1.5px] flex-shrink-0 bg-gradient-to-tr from-purple-500 to-cyan-400 dark:from-red-600 dark:to-rose-500">
              <div className="w-full h-full rounded-full bg-[#090e1f] flex items-center justify-center text-purple-300">
                <Volume2 size={16} />
              </div>
              {isSelected && (
                <span className="absolute -bottom-0.5 -right-0.5 w-3.5 h-3.5 bg-purple-500 rounded-full border-2 border-[#040612] flex items-center justify-center">
                  <Check size={8} className="text-white" />
                </span>
              )}
            </div>

            <div className="min-w-0 flex-1 space-y-0.5">
              <div className="flex items-center gap-2 flex-wrap">
                <h3 className="text-xs font-semibold text-slate-100 leading-snug break-words">
                  {voice.displayName}
                </h3>
              </div>
              <p className="text-[11px] text-slate-300 leading-snug break-words">
                {metaParts.join(' · ')}
              </p>
              <div className="flex items-center gap-2 flex-wrap text-[11px]">
                <span className={`font-medium ${getPerformanceLabelTone(performance.category)}`}>
                  {perfSummary}
                </span>
                {userRatingLabel && (
                  <span className="text-slate-400">
                    · Avis : {userRatingLabel}
                  </span>
                )}
              </div>
            </div>
          </div>

          {/* Card Controls */}
          <div
            className="flex items-center justify-end gap-1.5 flex-shrink-0"
            onClick={(e) => e.stopPropagation()}
          >
            <button
              type="button"
              onClick={() => handleListenSample(toVoiceOption(voice))}
              title={isPreviewingThis ? 'Arrêter l’extrait' : 'Écouter un extrait'}
              aria-label={`Écouter ${voice.displayName}`}
              className={`min-w-[40px] min-h-[40px] p-2 rounded-xl transition-colors cursor-pointer flex items-center justify-center ${
                isPreviewingThis
                  ? 'bg-emerald-500/20 text-emerald-300'
                  : 'text-slate-400 hover:text-emerald-300 hover:bg-slate-800'
              }`}
            >
              {isPreviewingThis ? <Square size={14} fill="currentColor" /> : <Play size={14} />}
            </button>

            <button
              type="button"
              onClick={() => {
                toggleFavoriteVoice(voice.id);
              }}
              title={isFavorite ? 'Retirer des favoris' : 'Ajouter aux favoris'}
              aria-label={`Favori ${voice.displayName}`}
              className={`min-w-[36px] min-h-[36px] p-2 rounded-xl transition-colors cursor-pointer flex items-center justify-center ${
                isFavorite
                  ? 'text-rose-400 bg-rose-500/10'
                  : 'text-slate-400 hover:text-rose-300 hover:bg-slate-800'
              }`}
            >
              <Heart size={14} fill={isFavorite ? 'currentColor' : 'none'} />
            </button>

            <button
              type="button"
              onClick={() => handleToggleCompareVoice(voice.id)}
              title="Sélectionner pour comparer"
              aria-label={`Comparer ${voice.displayName}`}
              className={`min-w-[36px] min-h-[36px] px-2 rounded-xl text-[10px] font-semibold border transition-colors cursor-pointer flex items-center justify-center ${
                isComparingThis
                  ? 'bg-purple-600/30 border-purple-400 text-purple-200'
                  : 'border-slate-700/80 text-slate-400 hover:text-slate-200 hover:border-slate-600'
              }`}
            >
              {isComparingThis ? 'Comparée' : 'Comparer'}
            </button>
          </div>
        </div>

        {/* Discrete Personal Rating Row */}
        <div
          className="pt-1 border-t border-slate-800/60 flex items-center justify-between text-[10px]"
          onClick={(e) => e.stopPropagation()}
        >
          <button
            type="button"
            onClick={() =>
              setExpandedRatingVoiceId(isRatingOpen ? null : `${sectionKey}-${voice.id}`)
            }
            className="text-slate-400 hover:text-slate-200 transition-colors cursor-pointer inline-flex items-center gap-1"
          >
            <Star
              size={11}
              className={userRating ? 'text-amber-400' : 'text-slate-500'}
              fill={userRating ? 'currentColor' : 'none'}
            />
            <span>
              {userRating ? `Note personnelle : ${userRating}/5` : 'Noter cette voix'}
            </span>
          </button>

          {isRatingOpen && (
            <div className="flex items-center gap-1">
              {[1, 2, 3, 4, 5].map((star) => (
                <button
                  key={star}
                  type="button"
                  onClick={() => {
                    setVoiceRating(voice.id, userRating === star ? null : star);
                  }}
                  aria-label={`${star} étoiles`}
                  className="p-1 text-amber-400 hover:scale-110 transition-transform cursor-pointer"
                >
                  <Star
                    size={13}
                    fill={(userRating ?? 0) >= star ? 'currentColor' : 'none'}
                  />
                </button>
              ))}
            </div>
          )}
        </div>
      </div>
    );
  };

  return (
    <div className="relative w-full h-full flex flex-col justify-between bg-[#040612] text-white overflow-hidden select-none">
      {/* Header */}
      <div className="px-4 py-2.5 flex items-center justify-between border-b border-slate-800/80 bg-[#080d1a]/95 backdrop-blur-md z-20">
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={() => {
              stopPreviewAudio();
              neuralPlayerRef.current?.stop();
              voiceComparator.close({ restoreMainPlayback: false });
              onBack();
            }}
            aria-label="Retour"
            className="min-w-[40px] min-h-[40px] p-2 rounded-lg text-slate-300 hover:text-white hover:bg-slate-800/80 transition-colors cursor-pointer flex items-center justify-center"
          >
            <ChevronLeft size={20} />
          </button>
          <div>
            <h2 className="text-sm font-bold text-slate-100">Catalogue des Voix</h2>
            <p className="text-[10px] text-slate-400">
              {catalog.length} voix détectées sur cet appareil
            </p>
          </div>
        </div>

        {catalog.length >= 2 && (
          <button
            type="button"
            onClick={handleOpenComparator}
            className="min-h-[36px] px-2.5 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 text-[11px] font-semibold inline-flex items-center gap-1.5 cursor-pointer transition-colors"
          >
            <SlidersHorizontal size={13} />
            <span>
              Comparer{selectedCompareVoices.length > 0 ? ` (${selectedCompareVoices.length})` : ''}
            </span>
          </button>
        )}
      </div>

      {/* Search & Filters */}
      <div className="px-4 py-2.5 border-b border-slate-800/70 bg-[#070b16] space-y-2 z-10">
        <div className="relative">
          <Search
            size={14}
            className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none"
          />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Rechercher par nom, langue ou région..."
            className="w-full pl-8 pr-8 py-2 rounded-xl bg-[#0e1322] border border-slate-800 focus:border-purple-500/60 focus:outline-none text-xs text-slate-100 placeholder:text-slate-500"
          />
          {searchQuery && (
            <button
              type="button"
              onClick={() => setSearchQuery('')}
              aria-label="Effacer la recherche"
              className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-white cursor-pointer"
            >
              <X size={14} />
            </button>
          )}
        </div>

        <div
          data-testid="voice-catalog-filters"
          className="grid grid-cols-2 sm:flex sm:flex-wrap items-stretch sm:items-center gap-1.5"
        >
          <select
            aria-label="Filtrer par langue"
            value={languageFilter}
            onChange={(e) => {
              setLanguageFilter(e.target.value);
              setRegionFilter('all');
            }}
            className="w-full sm:w-auto min-w-0 min-h-[40px] px-2.5 py-1.5 rounded-lg bg-[#0e1322] border border-slate-800 text-[11px] text-slate-200 focus:outline-none cursor-pointer"
          >
            <option value="all">Toutes langues</option>
            {availableLanguages.map((lang) => (
              <option key={lang.code} value={lang.code}>
                {lang.label}
              </option>
            ))}
          </select>

          {availableRegions.length > 1 && (
            <select
              aria-label="Filtrer par région"
              value={regionFilter}
              onChange={(e) => setRegionFilter(e.target.value)}
              className="w-full sm:w-auto min-w-0 min-h-[40px] px-2.5 py-1.5 rounded-lg bg-[#0e1322] border border-slate-800 text-[11px] text-slate-200 focus:outline-none cursor-pointer"
            >
              <option value="all">Tous accents</option>
              {availableRegions.map((reg) => (
                <option key={reg.code} value={reg.code}>
                  {reg.label}
                </option>
              ))}
            </select>
          )}

          <button
            type="button"
            onClick={() =>
              setOriginFilter((prev) =>
                prev === 'all' ? 'local' : prev === 'local' ? 'remote' : 'all'
              )
            }
            className={`w-full sm:w-auto min-w-0 min-h-[40px] px-2.5 py-1.5 rounded-lg border text-[11px] font-medium whitespace-normal text-center leading-tight cursor-pointer transition-colors ${
              originFilter !== 'all'
                ? 'bg-purple-600/20 border-purple-500/50 text-purple-200'
                : 'bg-[#0e1322] border-slate-800 text-slate-300'
            }`}
          >
            {originFilter === 'all'
              ? 'Origine : Toutes'
              : originFilter === 'local'
              ? 'Locales uniquement'
              : 'En ligne uniquement'}
          </button>

          <button
            type="button"
            onClick={() => setFavoritesOnly((prev) => !prev)}
            className={`w-full sm:w-auto min-w-0 min-h-[40px] px-2.5 py-1.5 rounded-lg border text-[11px] font-medium whitespace-normal inline-flex items-center justify-center gap-1.5 cursor-pointer transition-colors ${
              favoritesOnly
                ? 'bg-rose-500/20 border-rose-500/50 text-rose-200'
                : 'bg-[#0e1322] border-slate-800 text-slate-300'
            }`}
          >
            <Heart size={12} fill={favoritesOnly ? 'currentColor' : 'none'} className="shrink-0" />
            <span>Favoris</span>
          </button>
        </div>
      </div>

      {/* Main Scrollable Catalog */}
      <div className="flex-1 overflow-y-auto px-4 py-3.5 space-y-4 no-scrollbar z-10">
        <div className="max-w-2xl mx-auto space-y-4">
          {/* Preserved Studio HD Quota Information Banner (inactive in Phase 3) */}
          {PREMIUM_ENABLED && userProfile && (
            <div className="p-3 rounded-2xl bg-gradient-to-r from-purple-950/60 to-slate-900 border border-purple-500/30 flex items-center justify-between text-xs shadow-xs">
              <div className="flex items-center gap-2.5 min-w-0">
                <div className="w-8 h-8 rounded-xl bg-purple-500/20 text-purple-300 flex items-center justify-center flex-shrink-0">
                  <Headphones size={16} />
                </div>
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5">
                    <span className="font-bold text-white text-[11px]">
                      {userProfile.isPremium ? 'Pack 20h Studio HD' : 'Essai Studio HD (30 min)'}
                    </span>
                    {userProfile.isPremium && (
                      <span className="px-1.5 py-0.2 rounded text-[9px] font-bold bg-amber-400/20 text-amber-300 border border-amber-400/30">
                        PREMIUM
                      </span>
                    )}
                  </div>
                  <p className="text-[10px] text-slate-300 truncate">
                    {Math.max(0, userProfile.studioHdMinutesTotal - userProfile.studioHdMinutesUsed)} min restantes ce mois-ci
                  </p>
                </div>
              </div>

              {onOpenPremium && !userProfile.isPremium && (
                <button
                  type="button"
                  onClick={onOpenPremium}
                  className="px-2.5 py-1 rounded-lg bg-gradient-to-r from-amber-500 to-purple-600 dark:from-red-600 dark:to-rose-600 hover:opacity-95 text-white font-bold text-[10px] flex items-center gap-1 flex-shrink-0 cursor-pointer shadow-xs"
                >
                  <Crown size={11} />
                  <span>Passer à 20h</span>
                </button>
              )}
            </div>
          )}

          {/* Independent HolPdf Online Voices (Phase 4.3.1) */}
          {isRemoteTTSEnabled() && (
            <RemoteVoicesSection
              selectedVoice={selectedVoice}
              onSelectVoice={onSelectVoice}
              searchQuery={searchQuery}
            />
          )}

          {/* Missing Saved Voice Notice */}
          {isSavedVoiceMissing && selectedVoice.engine !== 'remote' && (
            <div className="p-3 rounded-xl bg-amber-950/40 border border-amber-500/35 text-[11px] text-amber-200 flex items-start gap-2">
              <AlertCircle size={15} className="text-amber-400 shrink-0 mt-0.5" />
              <span>
                La voix enregistrée précédemment ({selectedVoice.name}) n&apos;est plus disponible sur cet appareil. Sélectionnez une voix ci-dessous.
              </span>
            </div>
          )}

          {/* Experimental Holpdf Neural Voice (lazy-loaded & isolated; disabled when VITE_LOCAL_TTS_ENABLED=false) */}
          {isNeuralVoiceEnabled() && isLocalTTSEnabledByConfig() && !hasActiveFilter && (
            <Suspense fallback={null}>
              <LazyNeuralVoicePanel
                selectedBrowserVoice={selectedVoice}
                selectedBrowserVoiceIsLocal={currentVoiceEntry?.voice.localService === true}
                onStopExternalSpeech={stopExternalAudioForNeural}
                onFallbackToStandardVoices={() => {
                  catalogStartRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
                }}
                onConsentModalOpenChange={setIsNeuralConsentModalOpen}
                playerRefOut={neuralPlayerRef}
              />
            </Suspense>
          )}

          {/* Section 1: Voix actuelle */}
          {currentVoiceEntry && !hasActiveFilter && (
            <section className="space-y-2">
              <h3 className="text-[11px] font-bold uppercase tracking-wider text-slate-400 px-1">
                Voix actuelle
              </h3>
              {renderVoiceCard(currentVoiceEntry, 'current')}
            </section>
          )}

          {/* Section 2: Recommandées pour vous */}
          {recommendedEntries.length > 0 && (
            <section className="space-y-2">
              <h3 className="text-[11px] font-bold uppercase tracking-wider text-slate-400 px-1">
                Recommandées pour vous
              </h3>
              <div className="space-y-2">
                {recommendedEntries.map((entry) => renderVoiceCard(entry, 'rec'))}
              </div>
            </section>
          )}

          {/* Section 3: Favoris */}
          {favoriteEntries.length > 0 && (
            <section className="space-y-2">
              <h3 className="text-[11px] font-bold uppercase tracking-wider text-slate-400 px-1">
                Favoris
              </h3>
              <div className="space-y-2">
                {favoriteEntries.map((entry) => renderVoiceCard(entry, 'fav'))}
              </div>
            </section>
          )}

          {/* Section 4: Toutes les voix */}
          <section ref={catalogStartRef} className="space-y-2">
            <div className="flex items-center justify-between px-1">
              <h3 className="text-[11px] font-bold uppercase tracking-wider text-slate-400">
                {hasActiveFilter ? `Résultats (${filteredVoices.length})` : 'Toutes les voix'}
              </h3>
              {hasActiveFilter && (
                <button
                  type="button"
                  onClick={() => {
                    setSearchQuery('');
                    setLanguageFilter('all');
                    setRegionFilter('all');
                    setOriginFilter('all');
                    setFavoritesOnly(false);
                  }}
                  className="text-[11px] text-purple-300 hover:underline cursor-pointer"
                >
                  Réinitialiser
                </button>
              )}
            </div>

            {catalog.length === 0 ? (
              <div className="p-4 rounded-2xl bg-[#0e1322]/80 border border-slate-800/80 text-xs text-slate-300 leading-relaxed">
                Aucune voix détectée sur cet appareil. La lecture utilisera la voix par défaut du navigateur.
              </div>
            ) : filteredVoices.length === 0 ? (
              <div className="p-4 rounded-2xl bg-[#0e1322]/80 border border-slate-800/80 text-xs text-slate-400 text-center">
                Aucune voix ne correspond aux filtres sélectionnés.
              </div>
            ) : (
              <div className="space-y-2">
                {filteredVoices.map((entry) => renderVoiceCard(entry, 'all'))}
              </div>
            )}
          </section>

          {/* Collapsible help box when 0 or 1 voice detected */}
          {catalog.length <= 1 && (
            <div className="rounded-2xl bg-[#0e1322]/80 border border-slate-800/80 overflow-hidden">
              <button
                type="button"
                onClick={() => setShowInstallHelp((prev) => !prev)}
                className="w-full p-3 flex items-center justify-between text-left text-xs font-semibold text-slate-200 hover:bg-slate-800/40 transition-colors cursor-pointer"
              >
                <span>Comment ajouter d&apos;autres voix ?</span>
                {showInstallHelp ? (
                  <ChevronUp size={16} className="text-slate-400 flex-shrink-0" />
                ) : (
                  <ChevronDown size={16} className="text-slate-400 flex-shrink-0" />
                )}
              </button>
              {showInstallHelp && (
                <div className="px-3 pb-3 pt-1 text-[11px] text-slate-400 leading-relaxed border-t border-slate-800/60">
                  Android : Paramètres, Langue et saisie, Synthèse vocale, moteur Google, Installer les données vocales. iPhone : Réglages, Accessibilité, Contenu énoncé, Voix, téléchargez une voix « Améliorée » ou « Premium ». Ordinateur : Microsoft Edge propose des voix naturelles en ligne.
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Bottom Action Bar — hidden when consent modal or comparator is open so it never masks modal actions */}
      {!isNeuralConsentModalOpen && !showComparator && (
        <div
          data-testid="voice-selector-bottom-bar"
          className="p-3.5 pb-[max(0.875rem,env(safe-area-inset-bottom))] bg-[#080d1a]/95 border-t border-slate-800/80 z-20"
        >
          <div className="max-w-2xl mx-auto flex flex-col min-[380px]:flex-row items-stretch min-[380px]:items-center gap-2">
            <button
              type="button"
              onClick={() => handleListenSample(selectedVoice)}
              className="flex-1 min-h-[44px] py-2.5 px-4 rounded-xl bg-gradient-to-r from-teal-600 via-emerald-600 to-cyan-600 hover:from-teal-500 hover:to-cyan-500 text-white text-xs font-semibold tracking-wide flex items-center justify-center gap-2 shadow-[0_4px_20px_rgba(16,185,129,0.35)] active:scale-[0.98] transition-all cursor-pointer min-w-0"
            >
              {isPlayingPreview ? (
                <Square size={14} fill="currentColor" className="shrink-0" />
              ) : (
                <Play size={15} fill="currentColor" className="shrink-0" />
              )}
              <span className="truncate">
                {isPlayingPreview ? 'Arrêter l’extrait' : `Écouter "${selectedVoice.name}"`}
              </span>
            </button>

            {selectedCompareVoices.length >= 2 && (
              <button
                type="button"
                onClick={handleOpenComparator}
                className="min-h-[44px] px-3.5 py-2.5 rounded-xl bg-purple-600 dark:bg-red-600 hover:opacity-90 text-white text-xs font-semibold flex items-center justify-center gap-1.5 cursor-pointer transition-opacity shrink-0"
              >
                <SlidersHorizontal size={14} />
                <span>Comparer ({selectedCompareVoices.length})</span>
              </button>
            )}
          </div>
        </div>
      )}

      {/* Sequential Voice Comparator Sheet */}
      {showComparator && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Comparateur de voix"
          className="fixed inset-0 z-[9990] bg-[#040612]/90 backdrop-blur-sm flex flex-col justify-end sm:justify-center px-3 pt-[max(0.75rem,env(safe-area-inset-top))] pb-[max(0.75rem,env(safe-area-inset-bottom))] overscroll-contain"
        >
          <div className="w-full max-w-lg mx-auto rounded-2xl bg-[#0b1020] border border-slate-700/80 shadow-2xl overflow-hidden flex flex-col min-h-0 max-h-[min(90vh,calc(100dvh-1.5rem))]">
            <div className="flex-shrink-0 px-4 py-3 border-b border-slate-800 flex items-center justify-between gap-2">
              <div>
                <h3 className="text-sm font-bold text-slate-100">Comparateur de voix</h3>
                <p className="text-[11px] text-slate-400">
                  Même extrait, même vitesse ({compareSpeed}x) et même volume
                </p>
              </div>
              <button
                type="button"
                onClick={() => {
                  voiceComparator.close({ restoreMainPlayback: true });
                  setShowComparator(false);
                }}
                aria-label="Fermer le comparateur"
                className="min-w-[44px] min-h-[44px] p-2 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 cursor-pointer flex items-center justify-center shrink-0"
              >
                <X size={18} />
              </button>
            </div>

            <div className="flex-1 min-h-0 p-4 space-y-4 overflow-y-auto overscroll-contain no-scrollbar">
              {/* Selected voices to compare */}
              <div className="space-y-2">
                <div className="flex items-center justify-between text-[11px] text-slate-400">
                  <span>Voix sélectionnées ({selectedCompareVoices.length}/3)</span>
                  <span>2 à 3 voix requises</span>
                </div>

                {selectedCompareVoices.length < 2 ? (
                  <p className="p-3 rounded-xl bg-slate-900/70 border border-slate-800 text-xs text-slate-300">
                    Cochez 2 ou 3 voix dans le catalogue pour lancer la comparaison séquentielle.
                  </p>
                ) : (
                  <div className="space-y-2">
                    {selectedCompareVoices.map((voice, idx) => {
                      const isPlayingNow =
                        comparisonSnapshot.status === 'playing' &&
                        comparisonSnapshot.activeVoiceId === voice.id;
                      const isDone = comparisonSnapshot.completedVoiceIds.includes(voice.id);
                      return (
                        <div
                          key={voice.id}
                          className={`p-2.5 rounded-xl border flex items-center justify-between gap-2 ${
                            isPlayingNow
                              ? 'bg-emerald-950/35 border-emerald-500/60'
                              : 'bg-slate-900/60 border-slate-800'
                          }`}
                        >
                          <div className="min-w-0 flex-1">
                            <p className="text-xs font-semibold text-slate-100 truncate">
                              {idx + 1}. {voice.displayName}
                            </p>
                            <p className="text-[10px] text-slate-400">
                              {voice.classification.originLabel}
                              {isPlayingNow
                                ? ' · En cours'
                                : isDone
                                ? ' · Écoutée'
                                : ''}
                            </p>
                          </div>

                          <div className="flex items-center gap-1.5 flex-shrink-0">
                            <button
                              type="button"
                              onClick={() => {
                                handleSelectCatalogVoice(voice);
                                voiceComparator.close({ restoreMainPlayback: false });
                                setShowComparator(false);
                              }}
                              className="min-h-[34px] px-2.5 py-1 rounded-lg bg-purple-600/25 hover:bg-purple-600/40 border border-purple-500/40 text-purple-200 text-[11px] font-semibold cursor-pointer"
                            >
                              Choisir
                            </button>
                            <button
                              type="button"
                              onClick={() => handleToggleCompareVoice(voice.id)}
                              aria-label={`Retirer ${voice.displayName}`}
                              className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 cursor-pointer"
                            >
                              <X size={14} />
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Speed & Excerpt settings */}
              <div className="grid grid-cols-2 gap-2 text-xs">
                <label className="space-y-1">
                  <span className="text-[10px] text-slate-400 block">Vitesse identique</span>
                  <select
                    value={compareSpeed}
                    onChange={(e) => setCompareSpeed(Number(e.target.value))}
                    className="w-full min-h-[38px] px-2.5 rounded-xl bg-slate-900 border border-slate-800 text-slate-200 text-xs"
                  >
                    <option value={0.85}>0.85x</option>
                    <option value={1}>1.0x</option>
                    <option value={1.15}>1.15x</option>
                    <option value={1.25}>1.25x</option>
                    <option value={1.5}>1.5x</option>
                  </select>
                </label>

                <label className="space-y-1">
                  <span className="text-[10px] text-slate-400 block">Volume identique</span>
                  <select
                    value={compareVolume}
                    onChange={(e) => setCompareVolume(Number(e.target.value))}
                    className="w-full min-h-[38px] px-2.5 rounded-xl bg-slate-900 border border-slate-800 text-slate-200 text-xs"
                  >
                    <option value={0.6}>60%</option>
                    <option value={0.8}>80%</option>
                    <option value={0.9}>90%</option>
                    <option value={1}>100%</option>
                  </select>
                </label>
              </div>

              {/* Excerpt Source Selector */}
              <div className="space-y-2">
                <span className="text-[10px] text-slate-400 block">Texte de comparaison</span>
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      setCompareExcerptType('default');
                      setConsentedSelectionKey(null);
                    }}
                    className={`flex-1 min-h-[38px] px-2.5 py-1.5 rounded-xl border text-[11px] font-medium cursor-pointer ${
                      compareExcerptType === 'default'
                        ? 'bg-purple-600/25 border-purple-500 text-purple-200'
                        : 'bg-slate-900 border-slate-800 text-slate-300'
                    }`}
                  >
                    Extrait standard
                  </button>
                  <button
                    type="button"
                    disabled={!activeDocumentExcerpt?.trim()}
                    onClick={() => {
                      setCompareExcerptType('document');
                    }}
                    className={`flex-1 min-h-[38px] px-2.5 py-1.5 rounded-xl border text-[11px] font-medium cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${
                      compareExcerptType === 'document'
                        ? 'bg-purple-600/25 border-purple-500 text-purple-200'
                        : 'bg-slate-900 border-slate-800 text-slate-300'
                    }`}
                  >
                    Document ouvert
                  </button>
                </div>

                {needsRemoteConsent && (
                  <label className="flex items-start gap-2 p-2.5 rounded-xl bg-amber-950/35 border border-amber-500/40 text-[11px] text-amber-200 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={consentedSelectionKey === currentConsentKey}
                      onChange={(e) =>
                        setConsentedSelectionKey(e.target.checked ? currentConsentKey : null)
                      }
                      className="mt-0.5 accent-amber-500"
                    />
                    <span>
                      Au moins une voix en ligne ou d&apos;origine inconnue est sélectionnée : cet extrait de votre document peut être transmis au moteur vocal du navigateur.
                    </span>
                  </label>
                )}
              </div>

              {comparisonSnapshot.error && (
                <div className="p-2.5 rounded-xl bg-rose-950/60 border border-rose-500/40 text-[11px] text-rose-200">
                  {comparisonSnapshot.error}
                </div>
              )}
            </div>

            <div className="flex-shrink-0 px-4 py-3 border-t border-slate-800 bg-[#080d1a] flex flex-wrap items-center gap-2">
              {comparisonSnapshot.status === 'playing' ? (
                <button
                  type="button"
                  onClick={() => voiceComparator.stop()}
                  className="flex-1 min-h-[44px] px-3 py-2 rounded-xl bg-rose-600 hover:bg-rose-500 text-white text-xs font-semibold flex items-center justify-center gap-1.5 cursor-pointer"
                >
                  <Square size={14} fill="currentColor" />
                  <span>Arrêter</span>
                </button>
              ) : (
                <button
                  type="button"
                  disabled={
                    selectedCompareVoices.length < 2 ||
                    !isPrivacyConsentGranted
                  }
                  onClick={handleStartComparison}
                  className="flex-1 min-h-[44px] px-3 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 disabled:cursor-not-allowed text-white text-xs font-semibold flex items-center justify-center gap-1.5 cursor-pointer"
                >
                  <Play size={14} fill="currentColor" />
                  <span>Lancer la comparaison</span>
                </button>
              )}

              {(comparisonSnapshot.status === 'completed' ||
                comparisonSnapshot.status === 'stopped') && (
                <button
                  type="button"
                  onClick={() => voiceComparator.restart()}
                  className="min-h-[44px] px-3 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
                >
                  <RotateCcw size={13} />
                  <span>Relancer</span>
                </button>
              )}

              <button
                type="button"
                onClick={() => {
                  voiceComparator.close({ restoreMainPlayback: true });
                  setShowComparator(false);
                }}
                className="min-h-[44px] px-3 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-medium cursor-pointer"
              >
                Fermer
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
