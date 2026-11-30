import React from 'react';
import {
  Crown,
} from 'lucide-react';
import { UserProfile } from '../types';
import { PREMIUM_ENABLED } from '../config';

interface PremiumModalProps {
  isOpen: boolean;
  onClose: () => void;
  userProfile: UserProfile;
  onUpdateUserProfile: (updates: Partial<UserProfile>) => void;
  customTitle?: string;
  customDescription?: string;
}

export const PremiumModal: React.FC<PremiumModalProps> = ({
  isOpen,
  onClose,
  userProfile,
  customTitle,
  customDescription,
}) => {
  if (!PREMIUM_ENABLED || !isOpen) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-5 select-none overflow-y-auto"
      style={{
        background: 'rgba(0, 0, 0, 0.75)',
        backdropFilter: 'blur(12px)',
        WebkitBackdropFilter: 'blur(12px)',
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      {/* Background ambient radial glow */}
      <div
        className="fixed inset-0 pointer-events-none"
        style={{
          background: 'radial-gradient(circle at 50% 20%, rgba(155, 92, 255, 0.16), transparent 55%)',
        }}
      />

      {/* Paywall Modal Card */}
      <div
        className="relative w-full max-w-[440px] my-auto overflow-hidden text-white transition-all"
        style={{
          background: 'linear-gradient(145deg, rgba(30, 30, 30, 0.98), rgba(10, 10, 10, 0.98))',
          border: '1px solid rgba(155, 92, 255, 0.28)',
          borderRadius: '26px',
          padding: '28px 24px',
          boxShadow: '0 30px 100px rgba(0, 0, 0, 0.85), 0 0 60px rgba(155, 92, 255, 0.12)',
        }}
      >
        {/* Close Button */}
        <button
          onClick={onClose}
          aria-label="Fermer"
          className="absolute top-4 right-4 w-9 h-9 rounded-full flex items-center justify-center text-slate-300 hover:text-white transition-all cursor-pointer z-20 group"
          style={{
            border: '1px solid rgba(255, 255, 255, 0.08)',
            background: 'rgba(255, 255, 255, 0.04)',
          }}
        >
          <span className="text-xl leading-none transition-transform duration-200 group-hover:rotate-90">
            ×
          </span>
        </button>

        {/* Header Section */}
        <div className="text-center pt-1">
          {/* Glowing Premium Icon */}
          <div
            className="w-16 h-16 mx-auto mb-4 rounded-[20px] flex items-center justify-center text-2xl"
            style={{
              background: 'linear-gradient(145deg, rgba(155, 92, 255, 0.3), rgba(155, 92, 255, 0.08))',
              border: '1px solid rgba(155, 92, 255, 0.35)',
              boxShadow: '0 0 30px rgba(155, 92, 255, 0.18)',
            }}
          >
            {userProfile.isPremium ? '👑' : '🔐'}
          </div>

          {/* Premium Label */}
          <div
            className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-[11px] font-extrabold uppercase tracking-[1.5px] mb-3"
            style={{
              background: 'rgba(155, 92, 255, 0.12)',
              border: '1px solid rgba(155, 92, 255, 0.25)',
              color: '#bd91ff',
            }}
          >
            <Crown size={12} className="text-[#bd91ff]" />
            HOLPDF PREMIUM
          </div>

          <h2 className="text-xl sm:text-[23px] font-extrabold text-white leading-snug mb-2">
            {customTitle ||
              (userProfile.isPremium
                ? 'Vous êtes membre HolPdf Premium'
                : 'Accédez à l’expérience HolPdf illimitée')}
          </h2>

          <p className="text-xs sm:text-[13px] text-[#999999] leading-relaxed max-w-[360px] mx-auto">
            {customDescription ||
              (userProfile.isPremium
                ? 'Profitez de vos 20h de voix Studio HD et de tous les outils IA en illimité.'
                : 'Déverrouillez la voix neuronale HD, Ask the Book et supprimez 100% des publicités.')}
          </p>
        </div>

        {/* Benefits List matching user specifications */}
        <div className="my-5 grid gap-2">
          {/* Benefit 1 */}
          <div
            className="flex items-center gap-3 p-2.5 rounded-xl text-xs sm:text-[13px] text-slate-200"
            style={{
              background: 'rgba(255, 255, 255, 0.025)',
              border: '1px solid rgba(255, 255, 255, 0.05)',
            }}
          >
            <div
              className="w-6 h-6 rounded-full flex items-center justify-center flex-shrink-0 text-[11px] font-bold"
              style={{
                background: 'rgba(155, 92, 255, 0.15)',
                color: '#bd91ff',
              }}
            >
              ✓
            </div>
            <span>
              <strong>Pack 20h Studio HD / mois</strong> (Google Cloud & Gemini)
            </span>
          </div>

          {/* Benefit 2 */}
          <div
            className="flex items-center gap-3 p-2.5 rounded-xl text-xs sm:text-[13px] text-slate-200"
            style={{
              background: 'rgba(255, 255, 255, 0.025)',
              border: '1px solid rgba(255, 255, 255, 0.05)',
            }}
          >
            <div
              className="w-6 h-6 rounded-full flex items-center justify-center flex-shrink-0 text-[11px] font-bold"
              style={{
                background: 'rgba(155, 92, 255, 0.15)',
                color: '#bd91ff',
              }}
            >
              ✓
            </div>
            <span>
              <strong>💬 IA Conversationnelle Ask the Book illimitée :</strong> Posez n'importe quelle question au livre avec citations directes et réponses sourcées
            </span>
          </div>

          {/* Benefit 3 */}
          <div
            className="flex items-center gap-3 p-2.5 rounded-xl text-xs sm:text-[13px] text-slate-200"
            style={{
              background: 'rgba(255, 255, 255, 0.025)',
              border: '1px solid rgba(255, 255, 255, 0.05)',
            }}
          >
            <div
              className="w-6 h-6 rounded-full flex items-center justify-center flex-shrink-0 text-[11px] font-bold"
              style={{
                background: 'rgba(155, 92, 255, 0.15)',
                color: '#bd91ff',
              }}
            >
              ✓
            </div>
            <span>
              <strong>Ambiances d'immersion :</strong> Pluie, feu, café, vagues
            </span>
          </div>

          {/* Benefit 4 */}
          <div
            className="flex items-center gap-3 p-2.5 rounded-xl text-xs sm:text-[13px] text-slate-200"
            style={{
              background: 'rgba(255, 255, 255, 0.025)',
              border: '1px solid rgba(255, 255, 255, 0.05)',
            }}
          >
            <div
              className="w-6 h-6 rounded-full flex items-center justify-center flex-shrink-0 text-[11px] font-bold"
              style={{
                background: 'rgba(155, 92, 255, 0.15)',
                color: '#bd91ff',
              }}
            >
              ✓
            </div>
            <span>
              <strong>Zéro Publicité</strong> & Lecture continue sans coupure
            </span>
          </div>
        </div>

        {/* Single Monthly Plan Card ($2.99 / mois) */}
        <div
          className="relative p-4 rounded-2xl transition-all duration-200"
          style={{
            border: '1px solid #9b5cff',
            background: 'linear-gradient(145deg, rgba(155, 92, 255, 0.16), rgba(155, 92, 255, 0.05))',
            boxShadow: '0 0 30px rgba(155, 92, 255, 0.12)',
          }}
        >
          <div className="flex items-center justify-between">
            <div>
              <div className="text-[11px] text-purple-300 font-bold uppercase tracking-wider mb-0.5">
                Abonnement Mensuel
              </div>
              <div className="text-2xl sm:text-[26px] font-extrabold text-white leading-tight">
                $2.99 <span className="text-xs text-[#aaa] font-normal">/ mois</span>
              </div>
            </div>
            <div className="text-right">
              <span className="inline-block px-2.5 py-1 rounded-full text-[10px] font-bold bg-purple-500/20 text-purple-200 border border-purple-500/40">
                Sans engagement
              </span>
              <p className="text-[10px] text-[#888] mt-1">Annulable à tout moment</p>
            </div>
          </div>
        </div>

        {/* CTA Status: Bientôt disponible */}
        <div
          className="w-full mt-4 rounded-xl p-3.5 text-slate-300 font-bold text-sm sm:text-[15px] text-center border border-purple-500/30 bg-slate-900/80"
        >
          Bientôt disponible
        </div>

        {/* Secure Checkout Note */}
        <div className="text-center mt-3 text-[10px] text-[#666]">
          🔒 Paiement sécurisé • Annulable à tout moment • HolPdf
        </div>
      </div>
    </div>
  );
};
