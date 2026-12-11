interface GoogleCredentialResponse {
  credential?: string;
  select_by?: string;
}

interface GoogleInitializeConfig {
  client_id: string;
  callback: (response: GoogleCredentialResponse) => void;
  nonce?: string;
  use_fedcm_for_prompt?: boolean;
  use_fedcm_for_button?: boolean;
  auto_select?: boolean;
  cancel_on_tap_outside?: boolean;
  itp_support?: boolean;
  context?: 'signin' | 'signup' | 'use';
}

interface GoogleRenderButtonOptions {
  type?: 'standard' | 'icon';
  theme?: 'outline' | 'filled_blue' | 'filled_black';
  size?: 'large' | 'medium' | 'small';
  text?: 'signin_with' | 'signup_with' | 'continue_with' | 'signin';
  shape?: 'rectangular' | 'pill' | 'circle' | 'square';
  logo_alignment?: 'left' | 'center';
  locale?: string;
  width?: number;
}

declare global {
  interface Window {
    google?: {
      accounts?: {
        id?: {
          initialize: (config: GoogleInitializeConfig) => void;
          renderButton: (parent: HTMLElement, options: GoogleRenderButtonOptions) => void;
        };
      };
    };
  }
}

const GSI_SCRIPT_SRC = 'https://accounts.google.com/gsi/client';
const GSI_LOAD_TIMEOUT_MS = 6000;

let scriptLoadPromise: Promise<boolean> | null = null;

export function loadGoogleScript(): Promise<boolean> {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return Promise.resolve(false);
  }

  if (window.google?.accounts?.id) {
    return Promise.resolve(true);
  }

  if (scriptLoadPromise) {
    return scriptLoadPromise;
  }

  scriptLoadPromise = new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      resolve(ok);
    };

    const timer = window.setTimeout(() => {
      finish(false);
    }, GSI_LOAD_TIMEOUT_MS);

    const existing = document.querySelector<HTMLScriptElement>(
      `script[src="${GSI_SCRIPT_SRC}"]`
    );
    if (existing) {
      if (window.google?.accounts?.id) {
        finish(true);
        return;
      }
      existing.addEventListener('load', () => finish(Boolean(window.google?.accounts?.id)), {
        once: true,
      });
      existing.addEventListener('error', () => finish(false), { once: true });
      return;
    }

    const script = document.createElement('script');
    script.src = GSI_SCRIPT_SRC;
    script.async = true;
    script.defer = true;
    script.onload = () => finish(Boolean(window.google?.accounts?.id));
    script.onerror = () => finish(false);
    document.head.appendChild(script);
  });

  return scriptLoadPromise;
}

export async function createNonce(): Promise<{ raw: string; hashed: string }> {
  const bytes = new Uint8Array(32);
  window.crypto.getRandomValues(bytes);

  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  const raw = btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');

  const encoded = new TextEncoder().encode(raw);
  const digest = await window.crypto.subtle.digest('SHA-256', encoded);
  const hashBytes = new Uint8Array(digest);
  const hashed = Array.from(hashBytes, (b) => b.toString(16).padStart(2, '0')).join('');

  return { raw, hashed };
}

export async function renderGoogleButton(
  container: HTMLElement,
  onCredential: (idToken: string, rawNonce: string) => void
): Promise<boolean> {
  const clientId = (import.meta.env.VITE_GOOGLE_CLIENT_ID || '').trim();
  if (!clientId) {
    return false;
  }

  const loaded = await loadGoogleScript();
  if (!loaded || !window.google?.accounts?.id) {
    return false;
  }

  try {
    const nonce = await createNonce();
    if (!container.isConnected) {
      return false;
    }

    const rawWidth = Math.round(container.getBoundingClientRect().width || container.clientWidth || 320);
    const width = Math.min(400, Math.max(200, rawWidth));

    container.innerHTML = '';

    window.google.accounts.id.initialize({
      client_id: clientId,
      callback: (r) => {
        if (r?.credential) {
          onCredential(r.credential, nonce.raw);
        }
      },
      nonce: nonce.hashed,
      use_fedcm_for_prompt: true,
      use_fedcm_for_button: true,
      auto_select: false,
      cancel_on_tap_outside: true,
      itp_support: true,
      context: 'signin',
    });

    window.google.accounts.id.renderButton(container, {
      type: 'standard',
      theme: 'outline',
      size: 'large',
      text: 'continue_with',
      shape: 'rectangular',
      logo_alignment: 'left',
      locale: 'fr',
      width,
    });

    return true;
  } catch {
    return false;
  }
}
