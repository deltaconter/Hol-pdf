import React, { useState, useRef, useEffect } from 'react';
import {
  ChevronLeft,
  Play,
  Volume2,
  Headphones,
  Crown,
  ChevronDown,
  ChevronUp,
} from 'lucide-react';
import {
  getVoiceOptions,
  ensureVoicesLoaded,
  subscribeToVoices,
} from '../utils/browserVoices';
import { speakChunked, SpeechChunkHandle } from '../utils/speechText';
import { continuousPlayback } from '../utils/continuousPlayback';
import { VoiceOption, UserProfile } from '../types';
import { PREMIUM_ENABLED } from '../config';

interface VoiceSelectorScreenProps {
  selectedVoice: VoiceOption;
  onSelectVoice: (voice: VoiceOption) => void;
  onBack: () => void;
  userProfile?: UserProfile;
  onOpenPremium?: () => void;
}

export const VoiceSelectorScreen: React.FC<VoiceSelectorScreenProps> = ({
  selectedVoice,
  onSelectVoice,
  onBack,
  userProfile,
  onOpenPremium,
}) => {
  const [voices, setVoices] = useState<VoiceOption[]>(() => getVoiceOptions());
  const [isPlayingPreview, setIsPlayingPreview] = useState(false);
  const [playingVoiceId, setPlayingVoiceId] = useState<string | null>(null);
  const [showInstallHelp, setShowInstallHelp] = useState(false);
  const previewGenRef = useRef<number>(0);
  const previewHandleRef = useRef<SpeechChunkHandle | null>(null);

  useEffect(() => {
    const refresh = () => {
      setVoices(getVoiceOptions());
    };
    void ensureVoicesLoaded().then(refresh);
    const unsubscribe = subscribeToVoices(refresh);

    return () => {
      unsubscribe();
      previewGenRef.current++;
      previewHandleRef.current?.cancel();
      previewHandleRef.current = null;
    };
  }, []);

  const stopAllAudio = () => {
    previewGenRef.current++;
    previewHandleRef.current?.cancel();
    previewHandleRef.current = null;
    setIsPlayingPreview(false);
    setPlayingVoiceId(null);
  };

  const handleListenSample = (voice: VoiceOption) => {
    // If clicking on the currently playing preview voice, toggle it off
    if (isPlayingPreview && playingVoiceId === voice.id) {
      stopAllAudio();
      return;
    }

    stopAllAudio();

    const mainPlaybackState = continuousPlayback.getState();
    if (mainPlaybackState.status === 'playing' || mainPlaybackState.status === 'loading') {
      continuousPlayback.pause();
    }

    const currentGen = previewGenRef.current;
    setIsPlayingPreview(true);
    setPlayingVoiceId(voice.id);

    const samplePhrase = 'Bonjour, voici un aperçu de cette voix.';
    previewHandleRef.current = speakChunked({
      text: samplePhrase,
      voice,
      speed: 1,
      volume: 0.9,
      onEnd: () => {
        if (currentGen === previewGenRef.current) {
          previewHandleRef.current = null;
          setIsPlayingPreview(false);
          setPlayingVoiceId(null);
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

  const handleVoiceClick = (voice: VoiceOption) => {
    onSelectVoice(voice);
  };

  const getQualityBadgeClass = (tone: string) => {
    if (tone === 'Naturelle') {
      return 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300';
    }
    if (tone === 'Bonne') {
      return 'bg-cyan-500/15 border-cyan-500/40 text-cyan-300';
    }
    return 'bg-slate-700/60 border-slate-600/50 text-slate-300';
  };

  return (
    <div className="relative w-full h-full flex flex-col justify-between bg-[#040612] text-white overflow-hidden select-none">
      {/* Header */}
      <div className="px-4 py-2 flex items-center justify-between border-b border-slate-800/80 bg-[#080d1a]/95 backdrop-blur-md z-20">
        <div className="flex items-center gap-3">
          <button
            onClick={() => {
              stopAllAudio();
              onBack();
            }}
            aria-label="Retour"
            className="p-1.5 rounded-lg text-slate-300 hover:text-white hover:bg-slate-800/80 transition-colors cursor-pointer"
          >
            <ChevronLeft size={20} />
          </button>
          <div>
            <h2 className="text-sm font-bold text-slate-100">Catalogue des Voix</h2>
            <p className="text-[10px] text-slate-400">
              Choisissez votre voix de lecture préférée
            </p>
          </div>
        </div>
      </div>

      {/* Subtle detected voices count line */}
      <div className="px-4 py-2 border-b border-slate-800/60 bg-[#070b16] z-10">
        <p className="text-[11px] text-slate-400">
          Voix françaises détectées sur cet appareil :{' '}
          <span className="text-slate-200 font-semibold">{voices.length}</span>
        </p>
      </div>

      {/* Voice List */}
      <div className="flex-1 overflow-y-auto px-4 py-4 space-y-2.5 no-scrollbar z-10">
        <div className="max-w-2xl mx-auto space-y-2.5">
          {/* Quota Information Banner */}
          {PREMIUM_ENABLED && userProfile && (
            <div className="p-3 rounded-2xl bg-gradient-to-r from-purple-950/60 to-slate-900 border border-purple-500/30 flex items-center justify-between text-xs shadow-xs mb-1">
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

          {voices.length === 0 ? (
            <div className="p-4 rounded-2xl bg-[#0e1322]/80 border border-slate-800/80 text-xs text-slate-300 leading-relaxed">
              Aucune voix française trouvée sur cet appareil. La lecture utilisera la voix par défaut.
            </div>
          ) : (
            voices.map((voice) => {
              const isSelected = voice.id === selectedVoice.id;

              return (
                <div
                  key={voice.id}
                  onClick={() => handleVoiceClick(voice)}
                  className={`p-3 rounded-2xl border transition-all cursor-pointer flex items-center justify-between gap-3 ${
                    isSelected
                      ? 'bg-purple-950/40 border-purple-500 shadow-[0_0_15px_rgba(147,51,234,0.25)] ring-1 ring-purple-500/40'
                      : 'bg-[#0e1322]/80 border-slate-800/80 hover:border-slate-700/80'
                  }`}
                >
                  {/* Left Speaker Icon & Info */}
                  <div className="flex items-center gap-3 min-w-0 flex-1">
                    <div className="relative w-11 h-11 rounded-full p-[1.5px] flex-shrink-0 bg-gradient-to-tr from-purple-500 to-cyan-400 dark:from-red-600 dark:to-rose-500">
                      <div className="w-full h-full rounded-full bg-[#090e1f] flex items-center justify-center text-purple-300">
                        <Volume2 size={18} />
                      </div>
                      {isSelected && (
                        <span className="absolute -bottom-0.5 -right-0.5 w-4 h-4 bg-purple-500 rounded-full border-2 border-[#040612] flex items-center justify-center">
                          <span className="w-1.5 h-1.5 bg-white rounded-full"></span>
                        </span>
                      )}
                    </div>

                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2 flex-wrap">
                        <h3 className="text-xs font-semibold text-slate-100 truncate">
                          {voice.name}
                        </h3>
                        <span
                          className={`px-1.5 py-0.5 rounded border font-medium text-[9px] ${getQualityBadgeClass(
                            voice.tone
                          )}`}
                        >
                          {voice.tone}
                        </span>
                      </div>
                      <p className="text-[10px] text-slate-400 mt-0.5">
                        {voice.language}
                      </p>
                    </div>
                  </div>

                  {/* Listen & Select Action */}
                  <div className="flex items-center gap-2">
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        handleListenSample(voice);
                      }}
                      title="Écouter un extrait de cette voix"
                      className="p-2 rounded-xl text-slate-400 hover:text-emerald-300 hover:bg-slate-800 transition-colors cursor-pointer"
                    >
                      <Volume2 size={16} />
                    </button>

                    <div
                      className={`w-5 h-5 rounded-full border flex items-center justify-center transition-all ${
                        isSelected
                          ? 'border-purple-500 bg-purple-600 shadow-[0_0_8px_var(--color-purple-500)]'
                          : 'border-slate-600 bg-transparent'
                      }`}
                    >
                      {isSelected && (
                        <div className="w-1.5 h-1.5 rounded-full bg-white"></div>
                      )}
                    </div>
                  </div>
                </div>
              );
            })
          )}

          {/* Collapsible help box when 0 or 1 French voice detected */}
          {voices.length <= 1 && (
            <div className="rounded-2xl bg-[#0e1322]/80 border border-slate-800/80 overflow-hidden">
              <button
                type="button"
                onClick={() => setShowInstallHelp((prev) => !prev)}
                className="w-full p-3 flex items-center justify-between text-left text-xs font-semibold text-slate-200 hover:bg-slate-800/40 transition-colors cursor-pointer"
              >
                <span>Comment ajouter d'autres voix ?</span>
                {showInstallHelp ? (
                  <ChevronUp size={16} className="text-slate-400 flex-shrink-0" />
                ) : (
                  <ChevronDown size={16} className="text-slate-400 flex-shrink-0" />
                )}
              </button>
              {showInstallHelp && (
                <div className="px-3 pb-3 pt-1 text-[11px] text-slate-400 leading-relaxed border-t border-slate-800/60">
                  Android : Paramètres, puis Langue et saisie (ou Gestion globale), puis Synthèse vocale, moteur Google, Installer les données vocales, Français. iPhone : Réglages, Accessibilité, Contenu énoncé, Voix, Français, puis téléchargez une voix « Améliorée » ou « Premium ». Ordinateur : Microsoft Edge propose des voix françaises naturelles en ligne. Les menus varient selon l'appareil.
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Floating Bottom Button: "▶ Écouter un extrait" */}
      <div className="p-4 bg-[#080d1a]/95 border-t border-slate-800/80 z-20">
        <div className="max-w-2xl mx-auto flex items-center gap-3">
          <button
            onClick={() => handleListenSample(selectedVoice)}
            className="flex-1 py-3 px-4 rounded-xl bg-gradient-to-r from-teal-600 via-emerald-600 to-cyan-600 hover:from-teal-500 hover:to-cyan-500 text-white text-xs font-semibold tracking-wide flex items-center justify-center gap-2 shadow-[0_4px_20px_rgba(16,185,129,0.4)] active:scale-[0.98] transition-all cursor-pointer"
          >
            <Play size={15} fill="currentColor" />
            <span>
              {isPlayingPreview ? 'Lecture en cours...' : `Écouter "${selectedVoice.name}"`}
            </span>
          </button>
        </div>
      </div>
    </div>
  );
};
