import React, { useState } from 'react';
import {
  ChevronLeft,
  Shield,
  User,
  Layers,
  Cpu,
  CreditCard,
  ChevronRight,
  ChevronDown,
  Mail,
  Check,
  MessageSquare,
} from 'lucide-react';
import { PREMIUM_ENABLED, PRIVACY_EMAIL } from '../../config';

interface PrivacyPolicyViewProps {
  onBack: () => void;
}

export const PrivacyPolicyView: React.FC<PrivacyPolicyViewProps> = ({ onBack }) => {
  const [activeItem, setActiveItem] = useState<string | null>(null);
  const [copiedPrivacyEmail, setCopiedPrivacyEmail] = useState(false);
  const [showRightsModal, setShowRightsModal] = useState(false);

  const subItems = [
    {
      id: 'account',
      title: 'Informations de compte',
      subtitle: 'Nom, e-mail, photo de profil...',
      icon: User,
      iconColor: 'bg-blue-600',
      details:
        "Adresse e-mail, nom et mot de passe, utilisés pour créer et sécuriser votre compte. Votre mot de passe est géré par notre service d'authentification et n'est pas stocké en clair. Si vous choisissez de vous connecter avec Google, nous recevons votre nom, votre adresse e-mail et votre photo de profil Google. Nous ne recevons pas votre mot de passe Google.",
    },
    {
      id: 'usage',
      title: "Informations d'utilisation",
      subtitle: 'Documents consultés, progression...',
      icon: Layers,
      iconColor: 'bg-blue-600',
      details:
        "Pour chaque document : titre, nombre de pages, page de lecture, progression, favori et date de dernière lecture, enregistrés dans votre espace privé. Le contenu de vos PDF (pages et texte) reste enregistré sur votre appareil et n'est pas envoyé à nos serveurs, sauf pour la fonction « Ask the Book » décrite ci-dessous. Nous comptons aussi le nombre de questions posées chaque jour à « Ask the Book » afin d'appliquer la limite quotidienne. Nous enregistrons aussi les annonces de l'équipe que vous avez lues, pour ne plus vous les présenter comme nouvelles.",
    },
    {
      id: 'ask_book',
      title: 'Questions à « Ask the Book »',
      subtitle: 'Envoyées à Google Gemini pour générer la réponse',
      icon: MessageSquare,
      iconColor: 'bg-purple-600',
      details:
        "Lorsque vous posez une question, celle-ci et des extraits du document nécessaires pour répondre sont envoyés à notre serveur, puis à l'API Gemini de Google qui génère la réponse. HolPdf n'enregistre ni vos questions ni ces extraits dans sa base de données. Google traite ces données selon ses propres conditions.",
    },
    {
      id: 'remote_tts',
      title: 'Synthèse vocale en ligne',
      subtitle: 'Extraits lus transmis uniquement après votre autorisation',
      icon: Cpu,
      iconColor: 'bg-red-600',
      details:
        "Pour proposer une voix naturelle sans surcharger la mémoire de votre appareil, HolPdf peut transmettre uniquement les extraits de texte à lire à un service de synthèse vocale en ligne après votre autorisation explicite liée au document et au fournisseur actif. Votre fichier PDF complet, vos identifiants Supabase, votre adresse e-mail, vos mots de passe et vos autres documents ne sont jamais envoyés. Vous pouvez interrompre ou changer de fournisseur ; tout changement de service invalide automatiquement l'autorisation précédente.",
    },
    {
      id: 'tech',
      title: 'Informations techniques',
      subtitle: "Appareil, système d'exploitation...",
      icon: Cpu,
      iconColor: 'bg-emerald-500',
      details:
        "Utilisées pour adapter l'affichage (mode sombre, taille d'écran). Pour afficher le bouton « Se connecter avec Google », l'app charge un script fourni par Google sur l'écran de connexion.",
    },
    {
      id: 'contact',
      title: 'Messages de contact',
      subtitle: 'Nom, e-mail et message du formulaire',
      icon: Mail,
      iconColor: 'bg-blue-600',
      details:
        'Si vous nous écrivez avec le formulaire de contact, nous recevons votre nom (facultatif), votre adresse e-mail et votre message, uniquement pour vous répondre.',
    },
    ...(PREMIUM_ENABLED
      ? [
          {
            id: 'payment',
            title: 'Informations de paiement',
            subtitle: 'Traitées par nos prestataires de paiement.',
            icon: CreditCard,
            iconColor: 'bg-amber-500',
            details:
              "HolPDF ne stocke jamais vos numéros complets de carte bancaire. Les transactions sont gérées par des prestataires de paiement certifiés conformes PCI-DSS.",
          },
        ]
      : []),
  ];

  const handleCopyEmail = () => {
    navigator.clipboard.writeText(PRIVACY_EMAIL);
    setCopiedPrivacyEmail(true);
    setTimeout(() => setCopiedPrivacyEmail(false), 2200);
  };

  return (
    <div className="relative w-full h-full flex flex-col justify-between bg-[#040612] text-white select-none overflow-hidden">
      {/* Top Header */}
      <div className="px-4 py-3 flex items-center gap-3 border-b border-slate-800/80 bg-[#060919]/95 backdrop-blur-md z-20">
        <button
          onClick={onBack}
          aria-label="Retour aux paramètres"
          className="p-1.5 -ml-1 rounded-lg text-slate-300 hover:text-white hover:bg-slate-800/60 transition-colors cursor-pointer"
        >
          <ChevronLeft size={22} />
        </button>
        <h2 className="text-base font-bold text-white">Politique de confidentialité</h2>
      </div>

      {/* Main Content Area */}
      <div className="flex-1 overflow-y-auto px-4 py-4 space-y-4 no-scrollbar text-xs leading-relaxed">
        <div className="max-w-md mx-auto space-y-4">
          {/* Top Card */}
          <div className="p-3.5 rounded-2xl bg-[#090e1f] border border-blue-900/30 flex items-center gap-3 shadow-xs">
            <div className="w-12 h-12 rounded-xl bg-purple-950/90 border border-purple-800/60 flex items-center justify-center text-purple-300 flex-shrink-0">
              <Shield size={22} />
            </div>
            <div>
              <h1 className="text-sm font-bold text-white leading-snug">
                Politique de confidentialité
              </h1>
              <p className="text-[11px] text-slate-400 mt-0.5">
                Dernière mise à jour : 13 décembre 2026
              </p>
            </div>
          </div>

          {/* Intro Paragraph */}
          <p className="text-[12px] text-slate-300 leading-relaxed pt-1">
            La confidentialité de nos utilisateurs est importante pour nous. Cette politique explique quelles informations HolPDF peut collecter, pourquoi elles sont utilisées et comment elles sont protégées.
          </p>

          {/* Section 1: Informations que nous pouvons collecter */}
          <div className="space-y-2 pt-1">
            <div className="flex items-center gap-3">
              <div className="w-6 h-6 rounded-full bg-purple-600 text-white font-bold flex items-center justify-center text-[11px] flex-shrink-0 shadow-sm">
                1
              </div>
              <h2 className="text-xs font-bold text-white">
                Informations que nous pouvons collecter
              </h2>
            </div>
            <p className="text-[11px] text-slate-400 pl-9">
              Selon votre utilisation de HolPDF, nous pouvons collecter :
            </p>

            {/* 4 Clickable Sub-cards */}
            <div className="space-y-2 pl-9 pt-1">
              {subItems.map((item) => {
                const IconComponent = item.icon;
                const isOpened = activeItem === item.id;

                return (
                  <div
                    key={item.id}
                    className="rounded-2xl bg-[#090e1f] border border-blue-900/30 overflow-hidden transition-all shadow-xs"
                  >
                    <div
                      onClick={() => setActiveItem(isOpened ? null : item.id)}
                      className="p-3 flex items-center justify-between cursor-pointer hover:bg-slate-800/30 transition-colors"
                    >
                      <div className="flex items-center gap-3 min-w-0">
                        <div
                          className={`w-9 h-9 rounded-xl ${item.iconColor} flex items-center justify-center text-white flex-shrink-0 shadow-xs`}
                        >
                          <IconComponent size={18} />
                        </div>
                        <div className="min-w-0">
                          <h3 className="text-xs font-bold text-white truncate">{item.title}</h3>
                          <p className="text-[11px] text-slate-400 truncate">{item.subtitle}</p>
                        </div>
                      </div>

                      <div className="text-slate-400 pl-2">
                        {isOpened ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
                      </div>
                    </div>

                    {isOpened && (
                      <div className="px-3.5 pb-3 pt-0 text-[11px] text-slate-300 leading-relaxed border-t border-slate-800/60 bg-[#060a16]">
                        <p className="pt-2">{item.details}</p>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>

          {/* Section 2: Pourquoi utilisons-nous ces informations ? */}
          <div className="flex items-start gap-3 pt-1">
            <div className="w-6 h-6 rounded-full bg-purple-600 text-white font-bold flex items-center justify-center text-[11px] flex-shrink-0 mt-0.5 shadow-sm">
              2
            </div>
            <div className="space-y-1">
              <h2 className="text-xs font-bold text-white">
                Pourquoi utilisons-nous ces informations ?
              </h2>
              <p className="text-[11px] text-slate-400 leading-relaxed">
                {PREMIUM_ENABLED
                  ? 'Pour fournir les fonctionnalités (compte, bibliothèque, lecture, Ask the Book), assurer la sécurité du service, limiter les abus et traiter les paiements.'
                  : 'Pour fournir les fonctionnalités (compte, bibliothèque, lecture, Ask the Book), assurer la sécurité du service et limiter les abus.'}
              </p>
            </div>
          </div>

          {/* Section 3: Partage des informations */}
          <div className="flex items-start gap-3">
            <div className="w-6 h-6 rounded-full bg-purple-600 text-white font-bold flex items-center justify-center text-[11px] flex-shrink-0 mt-0.5 shadow-sm">
              3
            </div>
            <div className="space-y-1">
              <h2 className="text-xs font-bold text-white">Partage des informations</h2>
              <p className="text-[11px] text-slate-400 leading-relaxed">
                Nous ne vendons pas vos informations personnelles. Pour faire fonctionner le service, nous faisons appel à : Supabase (comptes et base de données), Vercel (hébergement du site et du serveur), Google (connexion avec Google si vous la choisissez, et Gemini pour répondre à vos questions dans « Ask the Book ») et FormSubmit (transmission des messages du formulaire de contact)
                {PREMIUM_ENABLED ? ', ainsi qu’à des prestataires de paiement.' : '.'}{' '}
                Certains de ces prestataires peuvent traiter des données hors de votre pays.
              </p>
            </div>
          </div>

          {/* Section 4: Sécurité */}
          <div className="flex items-start gap-3">
            <div className="w-6 h-6 rounded-full bg-purple-600 text-white font-bold flex items-center justify-center text-[11px] flex-shrink-0 mt-0.5 shadow-sm">
              4
            </div>
            <div className="space-y-1">
              <h2 className="text-xs font-bold text-white">Sécurité</h2>
              <p className="text-[11px] text-slate-400 leading-relaxed">
                Nous mettons en place des mesures techniques et organisationnelles pour protéger vos données. Cependant, aucune connexion Internet n'est totalement sécurisée.
              </p>
            </div>
          </div>

          {/* Section 5: Conservation des données */}
          <div className="flex items-start gap-3">
            <div className="w-6 h-6 rounded-full bg-purple-600 text-white font-bold flex items-center justify-center text-[11px] flex-shrink-0 mt-0.5 shadow-sm">
              5
            </div>
            <div className="space-y-1">
              <h2 className="text-xs font-bold text-white">Conservation des données</h2>
              <p className="text-[11px] text-slate-400 leading-relaxed">
                Votre compte et vos données enregistrées sont conservés jusqu'à la suppression de votre compte. Vous pouvez la faire à tout moment depuis Profil → Supprimer mon compte : le compte, les documents enregistrés et les compteurs sont alors effacés, ainsi que les documents stockés sur l'appareil utilisé pour la suppression.
              </p>
            </div>
          </div>

          {/* Section 6: Vos droits */}
          <div className="flex items-start gap-3">
            <div className="w-6 h-6 rounded-full bg-purple-600 text-white font-bold flex items-center justify-center text-[11px] flex-shrink-0 mt-0.5 shadow-sm">
              6
            </div>
            <div className="space-y-2 flex-1 min-w-0">
              <h2 className="text-xs font-bold text-white">Vos droits</h2>
              <p className="text-[11px] text-slate-400 leading-relaxed">
                Vous pouvez demander l'accès, la correction ou la suppression de vos données. La suppression du compte est disponible directement dans l'app (Profil → Supprimer mon compte). Pour toute autre demande, contactez-nous.
              </p>

              {/* Action row with "Exercer mes droits" and privacy contact */}
              <div className="flex items-center gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => setShowRightsModal(true)}
                  className="px-3.5 py-2 rounded-xl bg-[#090e1f] border border-blue-900/40 hover:border-purple-600 text-xs font-medium text-slate-200 hover:text-white transition-all cursor-pointer shadow-xs"
                >
                  Exercer mes droits
                </button>

                <button
                  type="button"
                  onClick={handleCopyEmail}
                  className="flex-1 px-3 py-2 rounded-xl bg-[#090e1f] border border-blue-900/40 hover:border-purple-600 font-mono text-[11px] text-purple-300 hover:text-purple-200 flex items-center justify-center gap-1.5 transition-all cursor-pointer shadow-xs"
                >
                  {copiedPrivacyEmail ? (
                    <span className="text-emerald-400 font-sans flex items-center gap-1 font-semibold">
                      <Check size={12} /> E-mail copié !
                    </span>
                  ) : (
                    <span>{PRIVACY_EMAIL}</span>
                  )}
                </button>
              </div>
            </div>
          </div>

          {/* Section 7: Stockage sur votre appareil */}
          <div className="flex items-start gap-3">
            <div className="w-6 h-6 rounded-full bg-purple-600 text-white font-bold flex items-center justify-center text-[11px] flex-shrink-0 mt-0.5 shadow-sm">
              7
            </div>
            <div className="space-y-1">
              <h2 className="text-xs font-bold text-white">Stockage sur votre appareil</h2>
              <p className="text-[11px] text-slate-400 leading-relaxed">
                HolPdf utilise le stockage de votre navigateur pour garder votre session, vos documents et vos préférences, séparément pour chaque compte. À ce jour, HolPdf n'affiche pas de publicité et n'utilise pas d'outil de suivi publicitaire.
              </p>
            </div>
          </div>

          {/* Section 8: Modifications */}
          <div className="flex items-start gap-3 pb-6">
            <div className="w-6 h-6 rounded-full bg-purple-600 text-white font-bold flex items-center justify-center text-[11px] flex-shrink-0 mt-0.5 shadow-sm">
              8
            </div>
            <div className="space-y-1">
              <h2 className="text-xs font-bold text-white">Modifications</h2>
              <p className="text-[11px] text-slate-400 leading-relaxed">
                Cette politique peut être mise à jour. La date de dernière modification sera indiquée en haut de cette page.
              </p>
            </div>
          </div>
        </div>
      </div>

      {/* Modal: Exercer mes droits */}
      {showRightsModal && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm animate-fadeIn"
          onClick={(e) => {
            if (e.target === e.currentTarget) setShowRightsModal(false);
          }}
        >
          <div className="w-full max-w-sm rounded-2xl bg-[#0d1428] border border-purple-800/60 p-4 text-xs space-y-3 shadow-2xl">
            <div className="flex items-center justify-between pb-2 border-b border-slate-800">
              <h3 className="font-bold text-white text-sm">Exercer vos droits</h3>
              <button
                onClick={() => setShowRightsModal(false)}
                className="text-slate-400 hover:text-white text-base"
              >
                ✕
              </button>
            </div>

            <p className="text-[11px] text-slate-300 leading-relaxed">
              Pour demander l'exportation ou la suppression de vos données, écrivez-nous à :
            </p>

            <div className="p-2.5 rounded-xl bg-slate-900 border border-slate-800 font-mono text-xs text-purple-300 text-center select-all">
              {PRIVACY_EMAIL}
            </div>

            <p className="text-[10px] text-slate-400 leading-relaxed">
              Vous pouvez aussi supprimer votre compte directement depuis Profil → Supprimer mon compte. Nous répondrons dans les meilleurs délais.
            </p>

            <button
              type="button"
              onClick={() => setShowRightsModal(false)}
              className="w-full py-2 rounded-xl bg-purple-600 hover:bg-purple-500 font-bold text-white text-xs cursor-pointer shadow-md"
            >
              Compris
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
