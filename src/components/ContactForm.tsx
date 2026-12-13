import React, { useState } from 'react';
import { Send, CheckCircle2, AlertCircle } from 'lucide-react';
import { CONTACT_FORM_ENDPOINT, SUPPORT_EMAIL } from '../config';

const SUBJECT_OPTIONS = [
  'Question',
  'Problème technique',
  'Suggestion',
  'Vie privée ou suppression de données',
] as const;

const RATE_LIMIT_KEY = 'holpdf_contact_last_sent';
const RATE_LIMIT_MS = 60_000;
const SUCCESS_TEXT =
  'Merci ! Votre message a bien été envoyé. Nous vous répondons dès que possible.';

export const ContactForm: React.FC = () => {
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [subject, setSubject] = useState<string>(SUBJECT_OPTIONS[0]);
  const [message, setMessage] = useState('');
  const [consent, setConsent] = useState(false);
  const [honey, setHoney] = useState('');

  const [isSubmitting, setIsSubmitting] = useState(false);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);
  const [errorState, setErrorState] = useState<'validation' | 'cooldown' | 'network' | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const resetFormFields = () => {
    setName('');
    setEmail('');
    setSubject(SUBJECT_OPTIONS[0]);
    setMessage('');
    setConsent(false);
    setHoney('');
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSuccessMessage(null);
    setErrorState(null);
    setErrorMessage(null);

    const cleanEmail = email.trim();
    const cleanMessage = message.trim();

    if (!cleanEmail) {
      setErrorState('validation');
      setErrorMessage('Veuillez saisir votre adresse e-mail.');
      return;
    }

    if (cleanMessage.length < 10 || cleanMessage.length > 2000) {
      setErrorState('validation');
      setErrorMessage('Votre message doit contenir entre 10 et 2000 caractères.');
      return;
    }

    if (!consent) {
      setErrorState('validation');
      setErrorMessage('Veuillez accepter la transmission de votre message pour continuer.');
      return;
    }

    // Honeypot anti-spam: simulate success without sending any request
    if (honey.trim().length > 0) {
      resetFormFields();
      setSuccessMessage(SUCCESS_TEXT);
      return;
    }

    // Client-side rate limit: 1 message every 60 seconds
    try {
      const rawLast = localStorage.getItem(RATE_LIMIT_KEY);
      if (rawLast) {
        const elapsed = Date.now() - Number(rawLast);
        if (!Number.isNaN(elapsed) && elapsed < RATE_LIMIT_MS) {
          const remainingSec = Math.max(1, Math.ceil((RATE_LIMIT_MS - elapsed) / 1000));
          setErrorState('cooldown');
          setErrorMessage(
            `Veuillez patienter encore ${remainingSec} seconde${remainingSec > 1 ? 's' : ''} avant d'envoyer un autre message.`
          );
          return;
        }
      }
    } catch {
      // Ignore localStorage access errors
    }

    setIsSubmitting(true);
    try {
      const res = await fetch(CONTACT_FORM_ENDPOINT, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          name: name.trim(),
          email: cleanEmail,
          _replyto: cleanEmail,
          _subject: `HolPDF – ${subject}`,
          _template: 'table',
          message: cleanMessage,
          _honey: '',
        }),
      });

      const data = await res.json().catch(() => null);
      const isOk =
        res.ok && data !== null && (data.success === true || data.success === 'true');

      if (!isOk) {
        setErrorState('network');
        setErrorMessage("L'envoi a échoué.");
        return;
      }

      try {
        localStorage.setItem(RATE_LIMIT_KEY, String(Date.now()));
      } catch {
        // Ignore localStorage access errors
      }

      resetFormFields();
      setSuccessMessage(SUCCESS_TEXT);
    } catch {
      setErrorState('network');
      setErrorMessage("L'envoi a échoué.");
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <form onSubmit={handleSubmit} className="space-y-3 text-left">
      <div className="space-y-0.5">
        <h3 className="text-sm font-bold text-white">Nous contacter</h3>
        <p className="text-[11px] text-slate-400">
          Envoyez-nous votre message directement depuis l'application.
        </p>
      </div>

      {/* Honeypot invisible */}
      <input
        type="text"
        name="_honey"
        value={honey}
        onChange={(e) => setHoney(e.target.value)}
        tabIndex={-1}
        autoComplete="off"
        aria-hidden="true"
        style={{ display: 'none' }}
      />

      {successMessage && (
        <div className="p-3 rounded-xl bg-emerald-500/10 border border-emerald-500/30 flex items-start gap-2.5 text-emerald-300 text-[11px] leading-relaxed">
          <CheckCircle2 size={15} className="flex-shrink-0 mt-0.5" />
          <span>{successMessage}</span>
        </div>
      )}

      {errorState && errorMessage && (
        <div className="p-3 rounded-xl bg-red-500/10 border border-red-500/30 flex items-start gap-2.5 text-red-300 text-[11px] leading-relaxed">
          <AlertCircle size={15} className="flex-shrink-0 mt-0.5" />
          <span>
            {errorState === 'network' ? (
              <>
                L'envoi a échoué. Vous pouvez nous écrire directement à{' '}
                <a
                  href={`mailto:${SUPPORT_EMAIL}`}
                  className="underline font-mono text-red-200 hover:text-white"
                >
                  {SUPPORT_EMAIL}
                </a>
                .
              </>
            ) : (
              errorMessage
            )}
          </span>
        </div>
      )}

      {/* Nom (facultatif) */}
      <div className="space-y-1">
        <label htmlFor="contact-name" className="block text-xs font-medium text-slate-300">
          Nom <span className="text-slate-500 font-normal">(facultatif)</span>
        </label>
        <input
          id="contact-name"
          type="text"
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="Votre nom"
          className="w-full px-3 py-2 bg-slate-900/90 border border-slate-700/80 rounded-xl text-xs text-white placeholder-slate-500 focus:outline-none focus:border-red-500 focus:ring-1 focus:ring-red-500 transition-all"
        />
      </div>

      {/* E-mail */}
      <div className="space-y-1">
        <label htmlFor="contact-email" className="block text-xs font-medium text-slate-300">
          E-mail
        </label>
        <input
          id="contact-email"
          type="email"
          required
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          placeholder="votre.email@exemple.com"
          className="w-full px-3 py-2 bg-slate-900/90 border border-slate-700/80 rounded-xl text-xs text-white placeholder-slate-500 focus:outline-none focus:border-red-500 focus:ring-1 focus:ring-red-500 transition-all"
        />
      </div>

      {/* Sujet */}
      <div className="space-y-1">
        <label htmlFor="contact-subject" className="block text-xs font-medium text-slate-300">
          Sujet
        </label>
        <select
          id="contact-subject"
          value={subject}
          onChange={(e) => setSubject(e.target.value)}
          className="w-full px-3 py-2 bg-slate-900/90 border border-slate-700/80 rounded-xl text-xs text-white focus:outline-none focus:border-red-500 focus:ring-1 focus:ring-red-500 transition-all"
        >
          {SUBJECT_OPTIONS.map((option) => (
            <option key={option} value={option}>
              {option}
            </option>
          ))}
        </select>
      </div>

      {/* Message */}
      <div className="space-y-1">
        <div className="flex items-center justify-between">
          <label htmlFor="contact-message" className="block text-xs font-medium text-slate-300">
            Message
          </label>
          <span className="text-[10px] text-slate-400 tabular-nums">
            {message.length}/2000
          </span>
        </div>
        <textarea
          id="contact-message"
          required
          minLength={10}
          maxLength={2000}
          rows={4}
          value={message}
          onChange={(e) => setMessage(e.target.value)}
          placeholder="Décrivez votre question ou le problème rencontré (10 caractères minimum)..."
          className="w-full px-3 py-2 bg-slate-900/90 border border-slate-700/80 rounded-xl text-xs text-white placeholder-slate-500 focus:outline-none focus:border-red-500 focus:ring-1 focus:ring-red-500 transition-all resize-y min-h-[96px]"
        />
      </div>

      {/* Case à cocher */}
      <label className="flex items-start gap-2.5 pt-0.5 cursor-pointer select-text">
        <input
          type="checkbox"
          required
          checked={consent}
          onChange={(e) => setConsent(e.target.checked)}
          className="mt-0.5 h-3.5 w-3.5 rounded border-slate-600 bg-slate-900 text-red-600 focus:ring-red-500 flex-shrink-0 cursor-pointer"
        />
        <span className="text-[11px] text-slate-300 leading-relaxed">
          J'accepte que ce message soit transmis à l'équipe HolPDF pour y répondre
        </span>
      </label>

      {/* Bouton d'envoi */}
      <button
        type="submit"
        disabled={isSubmitting}
        className="w-full mt-2 py-2.5 px-4 rounded-xl text-white text-xs font-bold tracking-wide flex items-center justify-center gap-2 shadow-lg active:scale-[0.98] transition-all cursor-pointer disabled:opacity-70 bg-gradient-to-r from-red-600 to-rose-600 hover:from-red-500 hover:to-rose-500 shadow-[0_4px_16px_rgba(239,68,68,0.35)]"
      >
        {isSubmitting ? (
          <>
            <span className="inline-block w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin" />
            <span>Envoi en cours…</span>
          </>
        ) : (
          <>
            <Send size={14} />
            <span>Envoyer le message</span>
          </>
        )}
      </button>
    </form>
  );
};
