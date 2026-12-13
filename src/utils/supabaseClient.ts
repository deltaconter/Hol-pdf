import { createClient, SupabaseClient, User as SupabaseUser, Session } from '@supabase/supabase-js';
import type { NotificationItem } from '../types';

// Helper to extract the project ref from a Supabase URL
// (the first segment of the hostname)
const extractProjectRef = (url: string): string => {
  if (!url) return '';
  try {
    const parsed = new URL(url.startsWith('http') ? url : `https://${url}`);
    const hostParts = parsed.hostname.split('.');
    return hostParts[0] || '';
  } catch {
    return '';
  }
};

const rawEnvUrl = (import.meta.env.VITE_SUPABASE_URL || '').trim();
const rawEnvAnonKey = (import.meta.env.VITE_SUPABASE_ANON_KEY || '').trim();
const hasEnvConfig = Boolean(rawEnvUrl && rawEnvAnonKey);

const getStoredAuthTokenKey = (): string | null => {
  const activeRef = hasEnvConfig ? extractProjectRef(rawEnvUrl) : '';
  return activeRef ? `sb-${activeRef}-auth-token` : null;
};

// Unconditional startup cleanup of legacy localStorage keys and mismatched auth tokens
if (typeof window !== 'undefined' && window.localStorage) {
  try {
    ['url', 'anon_key'].forEach((suffix) =>
      localStorage.removeItem(`holpdf_supabase_${suffix}`)
    );

    const validTokenKey = getStoredAuthTokenKey();

    const keysToRemove: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key && key.startsWith('sb-') && key.endsWith('-auth-token')) {
        if (key !== validTokenKey) {
          keysToRemove.push(key);
        }
      }
    }
    keysToRemove.forEach((k) => localStorage.removeItem(k));
  } catch (e) {
    console.warn('Erreur lors du nettoyage du localStorage Supabase:', e);
  }
}

// Initial configuration selection (environment variables only)
const getInitialConfig = (): { url: string; anonKey: string } => {
  if (hasEnvConfig) {
    return { url: rawEnvUrl, anonKey: rawEnvAnonKey };
  }

  return { url: '', anonKey: '' };
};

const currentConfig = getInitialConfig();

// Singleton management: single GoTrueClient instance across the entire application
let supabaseInstance: SupabaseClient | null = null;
let initializedUrl: string | null = null;
let initializedKey: string | null = null;

const initClient = (url: string, anonKey: string): SupabaseClient | null => {
  if (!url || !anonKey) return null;

  // Singleton: Only recreate if url or key has actually changed
  if (supabaseInstance && initializedUrl === url && initializedKey === anonKey) {
    return supabaseInstance;
  }

  try {
    supabaseInstance = createClient(url, anonKey, {
      auth: {
        persistSession: true,
        autoRefreshToken: true,
        detectSessionInUrl: true,
      },
    });
    initializedUrl = url;
    initializedKey = anonKey;
    return supabaseInstance;
  } catch (err) {
    console.error('Failed to initialize Supabase client:', err);
    return null;
  }
};

// Initialize singleton client at startup
if (currentConfig.url && currentConfig.anonKey) {
  supabaseInstance = initClient(currentConfig.url, currentConfig.anonKey);
}

export const getSupabase = (): SupabaseClient | null => {
  if (!supabaseInstance && currentConfig.url && currentConfig.anonKey) {
    supabaseInstance = initClient(currentConfig.url, currentConfig.anonKey);
  }
  return supabaseInstance;
};

export const isSupabaseConfigured = (): boolean => {
  return Boolean(currentConfig.url && currentConfig.anonKey);
};

export const getSupabaseConfig = () => ({
  url: currentConfig.url,
  anonKey: currentConfig.anonKey,
});

/**
 * Synchronously read the locally stored Supabase session for offline/instant startup
 * (only used to open the local library; server calls still rely on the Supabase SDK token).
 */
export const readStoredSession = (): { userId: string; user: SupabaseUser } | null => {
  if (typeof window === 'undefined' || !window.localStorage) {
    return null;
  }

  const key = getStoredAuthTokenKey();
  if (!key) return null;

  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return null;

    const parsed = JSON.parse(raw);
    if (
      parsed &&
      typeof parsed === 'object' &&
      typeof parsed.refresh_token === 'string' &&
      parsed.refresh_token.trim().length > 0 &&
      parsed.user &&
      typeof parsed.user === 'object' &&
      typeof parsed.user.id === 'string' &&
      parsed.user.id.trim().length > 0
    ) {
      return {
        userId: parsed.user.id,
        user: parsed.user as SupabaseUser,
      };
    }

    return null;
  } catch {
    return null;
  }
};

export interface AuthResult {
  success: boolean;
  user?: SupabaseUser | null;
  session?: Session | null;
  error?: string | null;
  needsEmailConfirmation?: boolean;
}

const getUnavailableAuthMessage = (): string =>
  import.meta.env.DEV
    ? "Supabase non configuré : vérifie SUPABASE_URL et SUPABASE_ANON_KEY dans les Secrets/variables d'environnement, puis relance l'aperçu."
    : "Le service de connexion est momentanément indisponible";

/**
 * Register a user via Supabase Auth
 */
export const registerWithSupabase = async (
  email: string,
  password: string,
  name?: string
): Promise<AuthResult> => {
  const client = getSupabase();

  const cleanEmail = email.trim().toLowerCase();
  const cleanName = name?.trim() || cleanEmail.split('@')[0];

  if (!client) {
    return {
      success: false,
      error: getUnavailableAuthMessage(),
    };
  }

  try {
    // 1. Attempt sign up
    const { data, error } = await client.auth.signUp({
      email: cleanEmail,
      password,
      options: {
        data: {
          full_name: cleanName,
          name: cleanName,
        },
      },
    });

    if (error) {
      const errMsg = error.message || '';

      // If user already registered, immediately try logging in with the entered password!
      if (
        errMsg.toLowerCase().includes('already registered') ||
        errMsg.toLowerCase().includes('already exists') ||
        errMsg.toLowerCase().includes('user already registered')
      ) {
        const loginAttempt = await client.auth.signInWithPassword({
          email: cleanEmail,
          password,
        });

        if (loginAttempt.data?.session) {
          return {
            success: true,
            user: loginAttempt.data.user,
            session: loginAttempt.data.session,
            needsEmailConfirmation: false,
          };
        } else if (loginAttempt.error) {
          if (loginAttempt.error.message.toLowerCase().includes('email not confirmed')) {
            return {
              success: false,
              error: "Ce compte existe déjà mais son e-mail n'a pas encore été validé. Cliquez sur le lien reçu par e-mail ou désactivez la confirmation dans Supabase.",
              needsEmailConfirmation: true,
            };
          }
          return {
            success: false,
            error: "Ce compte existe déjà avec un mot de passe différent. Veuillez vous connecter.",
          };
        }
      }

      // If database error caused by conflicting triggers on auth.users
      if (
        errMsg.toLowerCase().includes('database error') ||
        errMsg.toLowerCase().includes('saving new user')
      ) {
        return {
          success: false,
          error: "Erreur interne Supabase ('Database error saving new user'). Un déclencheur SQL bloque l'insertion. Supprimez les triggers sur auth.users (on_auth_user_auto_confirm).",
        };
      }

      return {
        success: false,
        error: error.message,
      };
    }

    // 2. If immediate session returned
    if (data.session) {
      return {
        success: true,
        user: data.user,
        session: data.session,
        needsEmailConfirmation: false,
      };
    }

    // 3. If session is null, test immediate signInWithPassword
    const directLogin = await client.auth.signInWithPassword({
      email: cleanEmail,
      password,
    });

    if (directLogin.data?.session) {
      return {
        success: true,
        user: directLogin.data.user,
        session: directLogin.data.session,
        needsEmailConfirmation: false,
      };
    }

    // 4. Check if user already exists (identities empty is Supabase's silent existing user check)
    if (data.user && Array.isArray(data.user.identities) && data.user.identities.length === 0) {
      // User existed already, let's notify user to log in
      return {
        success: false,
        error: "Cette adresse e-mail est déjà inscrite. Veuillez passer sur l'onglet 'Connexion'.",
      };
    }

    const needsEmailConfirmation = !directLogin.data?.session && Boolean(data.user);

    return {
      success: true,
      user: data.user,
      session: data.session,
      needsEmailConfirmation,
    };
  } catch (err: any) {
    return {
      success: false,
      error: err?.message || "Une erreur est survenue lors de l'inscription.",
    };
  }
};

/**
 * Log in a user via Supabase Auth
 */
export const loginWithSupabase = async (
  email: string,
  password: string
): Promise<AuthResult> => {
  const client = getSupabase();

  if (!client) {
    return {
      success: false,
      error: getUnavailableAuthMessage(),
    };
  }

  try {
    const { data, error } = await client.auth.signInWithPassword({
      email,
      password,
    });

    if (error) {
      return {
        success: false,
        error: error.message,
      };
    }

    return {
      success: true,
      user: data.user,
      session: data.session,
    };
  } catch (err: any) {
    return {
      success: false,
      error: err?.message || 'Identifiants invalides ou erreur de connexion.',
    };
  }
};

/**
 * Log in a user with Google via Supabase OAuth redirect flow
 */
export const loginWithGoogle = async (): Promise<{ success: boolean; error?: string }> => {
  const client = getSupabase();

  if (!client) {
    return {
      success: false,
      error: getUnavailableAuthMessage(),
    };
  }

  try {
    const { error } = await client.auth.signInWithOAuth({
      provider: 'google',
      options: {
        redirectTo: window.location.origin,
        queryParams: { prompt: 'select_account' },
      },
    });

    if (error) {
      return {
        success: false,
        error: 'Connexion avec Google impossible pour le moment',
      };
    }

    return { success: true };
  } catch {
    return {
      success: false,
      error: 'Connexion avec Google impossible pour le moment',
    };
  }
};

/**
 * Log in a user with a Google ID token via Supabase Auth (GIS / FedCM flow)
 */
export const loginWithGoogleIdToken = async (
  idToken: string,
  rawNonce: string
): Promise<{ success: boolean; error?: string }> => {
  const client = getSupabase();

  if (!client) {
    return {
      success: false,
      error: getUnavailableAuthMessage(),
    };
  }

  try {
    const { error } = await client.auth.signInWithIdToken({
      provider: 'google',
      token: idToken,
      nonce: rawNonce,
    });

    if (error) {
      return {
        success: false,
        error: 'Connexion avec Google impossible pour le moment',
      };
    }

    return { success: true };
  } catch {
    return {
      success: false,
      error: 'Connexion avec Google impossible pour le moment',
    };
  }
};

/**
 * Log out user from Supabase
 */
export const logoutFromSupabase = async (): Promise<void> => {
  const client = getSupabase();
  if (client) {
    try {
      await client.auth.signOut();
    } catch (e) {
      console.error('Error signing out of Supabase:', e);
    }
  }
};

/**
 * Send password reset email via Supabase
 */
export const resetSupabasePassword = async (email: string): Promise<{ success: boolean; error?: string }> => {
  const client = getSupabase();
  if (!client) {
    return { success: false, error: getUnavailableAuthMessage() };
  }

  try {
    const { error } = await client.auth.resetPasswordForEmail(email);
    if (error) return { success: false, error: error.message };
    return { success: true };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Erreur lors de la réinitialisation.' };
  }
};

/**
 * Resend email confirmation via Supabase
 */
export const resendConfirmationEmail = async (email: string): Promise<{ success: boolean; error?: string }> => {
  const client = getSupabase();
  if (!client) {
    return { success: false, error: getUnavailableAuthMessage() };
  }

  try {
    const { error } = await client.auth.resend({
      type: 'signup',
      email,
    });
    if (error) return { success: false, error: error.message };
    return { success: true };
  } catch (err: any) {
    return { success: false, error: err?.message || "Erreur lors de l'envoi de l'e-mail de confirmation." };
  }
};

/**
 * Get the current Supabase session
 */
export const getCurrentSupabaseSession = async () => {
  const client = getSupabase();
  if (!client) return null;
  try {
    const { data } = await client.auth.getSession();
    return data.session;
  } catch (err) {
    console.error('Error fetching Supabase session:', err);
    return null;
  }
};

/**
 * Synchronize document to Supabase database (if user is authenticated)
 */
export const syncDocumentToSupabase = async (doc: any, userId?: string) => {
  const client = getSupabase();
  if (!client) return;

  try {
    let targetUserId = userId;
    if (!targetUserId) {
      const { data } = await client.auth.getSession();
      targetUserId = data.session?.user?.id;
    }
    if (!targetUserId) return;

    await client.from('documents').upsert(
      {
        id: doc.id,
        user_id: targetUserId,
        title: doc.title,
        subtitle: doc.subtitle || '',
        pages: doc.pagesCount || 1,
        current_page: doc.progressPage || 1,
        progress: Math.round(((doc.progressPage || 1) / Math.max(1, doc.pagesCount || 1)) * 100),
        category: doc.category || 'pdf',
        color: doc.color || 'purple',
        is_favorite: Boolean(doc.isFavorite),
        format: doc.isOriginalPdf ? 'PDF' : 'DOC',
        file_url: doc.coverImageUrl || '',
        last_read_at: new Date().toISOString(),
      },
      { onConflict: 'user_id,id' }
    );
  } catch (err) {
    console.warn('Could not sync document to Supabase (continuing offline):', err);
  }
};

/**
 * Delete document from Supabase
 */
export const deleteDocumentFromSupabase = async (docId: string) => {
  const client = getSupabase();
  if (!client) return;

  try {
    await client.from('documents').delete().eq('id', docId);
  } catch (err) {
    console.warn('Could not delete document from Supabase:', err);
  }
};

/**
 * Permanently delete the authenticated user's account and synced data via Supabase RPC
 */
export const deleteMyAccount = async (): Promise<{ success: boolean; error?: string }> => {
  const client = getSupabase();
  if (!client) {
    return {
      success: false,
      error: "Impossible de supprimer le compte pour le moment",
    };
  }

  try {
    const { error } = await client.rpc('delete_my_account');
    if (error) {
      return {
        success: false,
        error: "Impossible de supprimer le compte pour le moment",
      };
    }

    try {
      await client.auth.signOut();
    } catch {
      // Ignore signOut cleanup errors after deletion
    }

    return { success: true };
  } catch {
    return {
      success: false,
      error: "Impossible de supprimer le compte pour le moment",
    };
  }
};

const VALID_NOTIFICATION_KINDS = ['info', 'update', 'tip', 'alert'] as const;

/**
 * Fetch user notifications via Supabase RPC my_notifications
 */
export const fetchNotifications = async (): Promise<NotificationItem[] | null> => {
  const client = getSupabase();
  if (!client) return null;

  try {
    const { data, error } = await client.rpc('my_notifications', { p_limit: 30 });
    if (error || !Array.isArray(data)) return null;

    return data.map((row: any): NotificationItem => {
      const rawKind = row?.kind;
      const kind = (VALID_NOTIFICATION_KINDS as readonly string[]).includes(rawKind)
        ? (rawKind as NotificationItem['kind'])
        : 'info';

      return {
        id: String(row?.id ?? ''),
        title: typeof row?.title === 'string' ? row.title : '',
        body: typeof row?.body === 'string' ? row.body : '',
        kind,
        linkUrl: typeof row?.link_url === 'string' && row.link_url.trim() ? row.link_url : null,
        createdAt: typeof row?.created_at === 'string' ? row.created_at : new Date().toISOString(),
        isRead: Boolean(row?.is_read),
      };
    });
  } catch {
    return null;
  }
};

/**
 * Mark notifications as read via Supabase RPC mark_notifications_read
 */
export const markNotificationsRead = async (ids: string[]): Promise<boolean> => {
  if (ids.length === 0) return true;
  const client = getSupabase();
  if (!client) return false;

  try {
    const { error } = await client.rpc('mark_notifications_read', { p_ids: ids });
    return !error;
  } catch {
    return false;
  }
};


