import React, { useState } from 'react';
import {
  Mail,
  Lock,
  User,
  Eye,
  EyeOff,
  ArrowRight,
  ShieldCheck,
  CheckCircle2,
  Database,
  AlertCircle,
  Send,
  ChevronDown,
  ChevronUp,
} from 'lucide-react';
import { HolPdfLogo } from '../components/HolPdfLogo';
import { UserProfile } from '../types';
import {
  registerWithSupabase,
  loginWithSupabase,
  isSupabaseConfigured,
  resendConfirmationEmail,
} from '../utils/supabaseClient';

interface LoginScreenProps {
  userProfile: UserProfile;
  onLoginSuccess: (email?: string, name?: string) => void;
}

export const LoginScreen: React.FC<LoginScreenProps> = ({
  userProfile,
  onLoginSuccess,
}) => {
  const [authMode, setAuthMode] = useState<'login' | 'register'>('login');
  const [name, setName] = useState(
    userProfile.name && userProfile.name !== 'Utilisateur' && userProfile.name !== 'Invité'
      ? userProfile.name
      : ''
  );
  const [email, setEmail] = useState(userProfile.email || '');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [infoMessage, setInfoMessage] = useState<string | null>(null);

  // Email confirmation help state
  const [isEmailUnconfirmedError, setIsEmailUnconfirmedError] = useState(false);
  const [isResendingEmail, setIsResendingEmail] = useState(false);
  const [resendStatus, setResendStatus] = useState<string | null>(null);
  const [showSupabaseHelp, setShowSupabaseHelp] = useState(false);

  const hasSupabaseKeys = isSupabaseConfigured();

  // Synchronize with userProfile without wiping user typing
  React.useEffect(() => {
    if (!name && userProfile.name && userProfile.name !== 'Utilisateur' && userProfile.name !== 'Invité') {
      setName(userProfile.name);
    }
    if (!email && userProfile.email) {
      setEmail(userProfile.email);
    }
  }, [userProfile.name, userProfile.email]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMessage(null);
    setInfoMessage(null);
    setIsEmailUnconfirmedError(false);
    setResendStatus(null);

    const cleanEmail = email.trim();
    const cleanName = name.trim();

    if (!cleanEmail) {
      setErrorMessage('Veuillez renseigner une adresse e-mail valide.');
      return;
    }

    if (authMode === 'register') {
      if (password.length < 6) {
        setErrorMessage('Le mot de passe doit comporter au moins 6 caractères.');
        return;
      }
      if (password !== confirmPassword) {
        setErrorMessage('Les mots de passe ne correspondent pas.');
        return;
      }

      setIsLoading(true);
      try {
        const result = await registerWithSupabase(cleanEmail, password, cleanName);
        setIsLoading(false);

        if (!result.success) {
          if (result.needsEmailConfirmation) {
            setIsEmailUnconfirmedError(true);
          }
          setErrorMessage(result.error || "Échec de l'inscription avec Supabase.");
          return;
        }

        if (result.needsEmailConfirmation) {
          setIsEmailUnconfirmedError(true);
          setInfoMessage(
            "Inscription réussie ! Un e-mail de confirmation vous a été envoyé par Supabase. Veuillez cliquer sur le lien dans votre boîte de réception pour valider votre compte."
          );
        } else {
          onLoginSuccess(cleanEmail, cleanName || undefined);
        }
      } catch (err: any) {
        setIsLoading(false);
        setErrorMessage(err?.message || "Une erreur inattendue est survenue.");
      }
    } else {
      // Login mode
      setIsLoading(true);
      try {
        const result = await loginWithSupabase(cleanEmail, password);
        setIsLoading(false);

        if (!result.success) {
          const rawErr = result.error || '';
          if (rawErr.toLowerCase().includes('email not confirmed')) {
            setIsEmailUnconfirmedError(true);
            setErrorMessage(
              "Votre adresse e-mail n'a pas encore été confirmée dans Supabase. Veuillez cliquer sur le lien reçu par e-mail."
            );
          } else {
            setErrorMessage(rawErr || 'Identifiants invalides.');
          }
          return;
        }

        const registeredName =
          result.user?.user_metadata?.full_name ||
          result.user?.user_metadata?.name ||
          cleanEmail.split('@')[0];

        onLoginSuccess(cleanEmail, registeredName);
      } catch (err: any) {
        setIsLoading(false);
        setErrorMessage(err?.message || "Une erreur inattendue est survenue.");
      }
    }
  };

  const handleResendEmail = async () => {
    const cleanEmail = email.trim();
    if (!cleanEmail) {
      setErrorMessage("Veuillez renseigner votre e-mail ci-dessous avant de renvoyer l'e-mail.");
      return;
    }

    setIsResendingEmail(true);
    setResendStatus(null);

    const res = await resendConfirmationEmail(cleanEmail);
    setIsResendingEmail(false);

    if (res.success) {
      setResendStatus("E-mail de confirmation renvoyé ! Vérifiez votre boîte de réception et vos courriers indésirables (spams).");
    } else {
      setResendStatus(`Erreur : ${res.error || "Impossible d'envoyer l'e-mail pour le moment."}`);
    }
  };

  return (
    <div className="relative w-full h-full flex flex-col justify-between bg-[#040612] text-white p-5 sm:p-6 overflow-y-auto select-none">
      {/* Subtle ambient lighting matching Splash Screen */}
      <div className="absolute top-0 left-1/2 -translate-x-1/2 w-80 h-80 bg-red-600/12 rounded-full blur-[110px] pointer-events-none" />
      <div className="absolute bottom-0 right-0 w-72 h-72 bg-rose-600/10 rounded-full blur-[100px] pointer-events-none" />

      {/* Top Header */}
      <div className="flex items-center justify-between z-10">
        <HolPdfLogo size="sm" showSubtitle={false} />

        {hasSupabaseKeys && (
          <div
            className="flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-semibold bg-slate-900 border border-red-500/40 text-red-300 shadow-[0_0_10px_rgba(239,68,68,0.2)] select-none"
          >
            <Database size={12} className="text-red-400" />
            <span>Supabase Actif</span>
            <span className="w-1.5 h-1.5 rounded-full bg-red-500 animate-pulse shadow-[0_0_6px_rgba(239,68,68,0.8)]" />
          </div>
        )}
      </div>

      {/* Main Card */}
      <div className="my-auto w-full max-w-sm mx-auto z-10 py-3">
        {/* Title */}
        <div className="text-center mb-4">
          <div className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-red-500/10 border border-red-500/25 text-red-400 text-[10px] font-bold uppercase tracking-wider mb-2.5">
            <Database size={11} className="text-red-400" />
            <span>Authentification HolPdf</span>
          </div>
          <h1 className="text-2xl font-bold tracking-tight text-white mb-1 flex items-center justify-center gap-1.5">
            <span>{authMode === 'register' ? 'Créer un compte' : 'Connexion à'}</span>
            <span className="font-extrabold">
              <span className="text-white">Hol</span>
              <span className="text-red-500">Pdf</span>
            </span>
          </h1>
          <p className="text-xs text-slate-400">
            {authMode === 'register'
              ? 'Inscrivez-vous pour sécuriser et synchroniser vos PDF et livres audio.'
              : 'Accédez à votre bibliothèque et vos préférences de lecture audio.'}
          </p>
        </div>

        {/* Tab Switcher: Inscription / Connexion in HolPdf Red Ambiance */}
        <div className="flex p-1 bg-slate-900/90 border border-slate-800 rounded-xl mb-4 text-xs font-medium">
          <button
            type="button"
            onClick={() => {
              setAuthMode('login');
              setErrorMessage(null);
              setInfoMessage(null);
              setIsEmailUnconfirmedError(false);
              setResendStatus(null);
            }}
            className={`flex-1 py-1.5 rounded-lg transition-all cursor-pointer text-center ${
              authMode === 'login'
                ? 'bg-gradient-to-r from-red-600 to-rose-600 text-white font-semibold shadow-[0_2px_12px_rgba(239,68,68,0.3)]'
                : 'text-slate-400 hover:text-white'
            }`}
          >
            Connexion
          </button>
          <button
            type="button"
            onClick={() => {
              setAuthMode('register');
              setErrorMessage(null);
              setInfoMessage(null);
              setIsEmailUnconfirmedError(false);
              setResendStatus(null);
            }}
            className={`flex-1 py-1.5 rounded-lg transition-all cursor-pointer text-center ${
              authMode === 'register'
                ? 'bg-gradient-to-r from-red-600 to-rose-600 text-white font-semibold shadow-[0_2px_12px_rgba(239,68,68,0.3)]'
                : 'text-slate-400 hover:text-white'
            }`}
          >
            Inscription
          </button>
        </div>

        {/* Info Message (e.g. Email Confirmation Sent) */}
        {infoMessage && (
          <div className="mb-3.5 p-3 rounded-xl bg-red-950/40 border border-red-500/40 text-rose-200 text-xs flex items-start gap-2 animate-fadeIn text-left">
            <CheckCircle2 size={16} className="text-red-400 flex-shrink-0 mt-0.5" />
            <span>{infoMessage}</span>
          </div>
        )}

        {/* Error message */}
        {errorMessage && (
          <div className="mb-3.5 p-3 rounded-xl bg-red-950/70 border border-red-800/80 text-red-200 text-xs flex flex-col gap-2 animate-fadeIn text-left">
            <div className="flex items-start gap-2">
              <AlertCircle size={16} className="text-red-400 flex-shrink-0 mt-0.5" />
              <div className="flex-1">
                <span>{errorMessage}</span>
              </div>
            </div>

            <div className="flex items-center justify-start pt-1 border-t border-red-900/50 text-[11px]">
              <button
                type="button"
                onClick={() => setAuthMode(authMode === 'register' ? 'login' : 'register')}
                className="text-red-300 hover:text-white underline cursor-pointer"
              >
                {authMode === 'register' ? 'Passer à la Connexion' : "Créer un compte"}
              </button>
            </div>
          </div>
        )}

        {/* Dedicated "Email Not Confirmed" Action Box */}
        {isEmailUnconfirmedError && (
          <div className="mb-3.5 p-3.5 rounded-xl bg-amber-950/40 border border-amber-500/40 text-amber-200 text-xs space-y-2.5 animate-fadeIn text-left">
            <div className="flex items-center justify-between font-semibold text-amber-300">
              <span className="flex items-center gap-1.5">
                <Mail size={14} className="text-amber-400" />
                Validation de l'e-mail requise
              </span>
              <button
                type="button"
                onClick={() => setShowSupabaseHelp(!showSupabaseHelp)}
                className="text-[11px] text-amber-400 hover:underline flex items-center gap-1 cursor-pointer"
              >
                <span>Aide</span>
                {showSupabaseHelp ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
              </button>
            </div>

            <p className="text-[11px] text-amber-300/90 leading-relaxed">
              Un lien de confirmation a été envoyé à <strong className="text-white">{email || 'votre adresse'}</strong>. Vérifiez votre boîte de réception et vos spams.
            </p>

            <div className="flex items-center gap-2 pt-0.5">
              <button
                type="button"
                onClick={handleResendEmail}
                disabled={isResendingEmail}
                className="flex-1 py-1.5 px-3 rounded-lg bg-red-600 hover:bg-red-500 text-white font-bold text-[11px] flex items-center justify-center gap-1.5 transition-all cursor-pointer shadow-xs disabled:opacity-50"
              >
                {isResendingEmail ? (
                  <span className="w-3.5 h-3.5 border-2 border-white border-t-transparent rounded-full animate-spin" />
                ) : (
                  <>
                    <Send size={12} />
                    <span>Renvoyer l'e-mail</span>
                  </>
                )}
              </button>
            </div>

            {resendStatus && (
              <p className="text-[10px] text-amber-200 bg-amber-900/40 p-2 rounded-lg border border-amber-700/50">
                {resendStatus}
              </p>
            )}

            {showSupabaseHelp && (
              <div className="pt-2 border-t border-amber-500/20 text-[11px] text-slate-300 space-y-1 text-left">
                <p className="text-[10px] text-slate-300">
                  Cliquez sur le lien reçu par e-mail pour activer votre compte, puis reconnectez-vous.
                </p>
              </div>
            )}
          </div>
        )}

        {/* Form */}
        <form onSubmit={handleSubmit} className="space-y-3">
          {/* Name field (Inscription only) */}
          {authMode === 'register' && (
            <div className="space-y-1 text-left">
              <label className="block text-xs font-medium text-slate-300">
                Nom complet
              </label>
              <div className="relative flex items-center">
                <div className="absolute left-3 text-slate-400 pointer-events-none">
                  <User size={15} />
                </div>
                <input
                  type="text"
                  required
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="Jean Dupont"
                  className="w-full pl-9 pr-3 py-2 bg-slate-900/90 border border-slate-700/80 rounded-xl text-xs text-white placeholder-slate-500 focus:outline-none focus:border-red-500 focus:ring-1 focus:ring-red-500 transition-all"
                />
              </div>
            </div>
          )}

          {/* Email field */}
          <div className="space-y-1 text-left">
            <label className="block text-xs font-medium text-slate-300">
              Adresse e-mail
            </label>
            <div className="relative flex items-center">
              <div className="absolute left-3 text-slate-400 pointer-events-none">
                <Mail size={15} />
              </div>
              <input
                type="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="votre.email@exemple.com"
                className="w-full pl-9 pr-3 py-2 bg-slate-900/90 border border-slate-700/80 rounded-xl text-xs text-white placeholder-slate-500 focus:outline-none focus:border-red-500 focus:ring-1 focus:ring-red-500 transition-all"
              />
            </div>
          </div>

          {/* Password field */}
          <div className="space-y-1 text-left">
            <div className="flex items-center justify-between">
              <label className="block text-xs font-medium text-slate-300">
                Mot de passe {authMode === 'register' && '(min. 6 caractères)'}
              </label>
            </div>
            <div className="relative flex items-center">
              <div className="absolute left-3 text-slate-400 pointer-events-none">
                <Lock size={15} />
              </div>
              <input
                type={showPassword ? 'text' : 'password'}
                required
                minLength={6}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="••••••••"
                className="w-full pl-9 pr-10 py-2 bg-slate-900/90 border border-slate-700/80 rounded-xl text-xs text-white placeholder-slate-500 focus:outline-none focus:border-red-500 focus:ring-1 focus:ring-red-500 transition-all"
              />
              <button
                type="button"
                onClick={() => setShowPassword(!showPassword)}
                className="absolute right-3 text-slate-400 hover:text-slate-200 cursor-pointer"
              >
                {showPassword ? <EyeOff size={15} /> : <Eye size={15} />}
              </button>
            </div>
          </div>

          {/* Confirm password (Inscription only) */}
          {authMode === 'register' && (
            <div className="space-y-1 text-left">
              <label className="block text-xs font-medium text-slate-300">
                Confirmer le mot de passe
              </label>
              <div className="relative flex items-center">
                <div className="absolute left-3 text-slate-400 pointer-events-none">
                  <CheckCircle2 size={15} />
                </div>
                <input
                  type={showPassword ? 'text' : 'password'}
                  required
                  minLength={6}
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  placeholder="••••••••"
                  className="w-full pl-9 pr-3 py-2 bg-slate-900/90 border border-slate-700/80 rounded-xl text-xs text-white placeholder-slate-500 focus:outline-none focus:border-red-500 focus:ring-1 focus:ring-red-500 transition-all"
                />
              </div>
            </div>
          )}

          {/* Submit Button in signature HolPdf Red */}
          <button
            type="submit"
            disabled={isLoading}
            className="w-full mt-2 py-2.5 px-4 rounded-xl text-white text-xs font-bold tracking-wide flex items-center justify-center gap-2 shadow-lg active:scale-[0.98] transition-all cursor-pointer disabled:opacity-70 bg-gradient-to-r from-red-600 to-rose-600 hover:from-red-500 hover:to-rose-500 shadow-[0_4px_16px_rgba(239,68,68,0.35)]"
          >
            {isLoading ? (
              <span className="inline-block w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin" />
            ) : (
              <>
                <span>
                  {authMode === 'register' ? "Créer mon compte HolPdf" : 'Se connecter'}
                </span>
                <ArrowRight size={14} />
              </>
            )}
          </button>

          {/* Mode Switch text link */}
          <div className="pt-1.5 text-center">
            {authMode === 'login' ? (
              <p className="text-xs text-slate-400">
                Pas encore de compte ?{' '}
                <button
                  type="button"
                  onClick={() => {
                    setAuthMode('register');
                    setErrorMessage(null);
                    setInfoMessage(null);
                    setIsEmailUnconfirmedError(false);
                    setResendStatus(null);
                  }}
                  className="text-red-400 hover:text-red-300 font-semibold underline underline-offset-2 transition-colors cursor-pointer"
                >
                  S'inscrire
                </button>
              </p>
            ) : (
              <p className="text-xs text-slate-400">
                Vous avez déjà un compte ?{' '}
                <button
                  type="button"
                  onClick={() => {
                    setAuthMode('login');
                    setErrorMessage(null);
                    setInfoMessage(null);
                    setIsEmailUnconfirmedError(false);
                    setResendStatus(null);
                  }}
                  className="text-red-400 hover:text-red-300 font-semibold underline underline-offset-2 transition-colors cursor-pointer"
                >
                  Se connecter
                </button>
              </p>
            )}
          </div>
        </form>
      </div>

      {/* Footer info in Red/Slate tone */}
      <div className="text-center text-[11px] text-slate-500 flex items-center justify-center gap-1.5 z-10 pt-2">
        <ShieldCheck size={13} className="text-red-500" />
        <span>Authentification chiffrée & sécurisée par Supabase</span>
      </div>
    </div>
  );
};
