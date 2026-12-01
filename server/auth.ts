import { createClient, SupabaseClient } from "@supabase/supabase-js";
import type { ApiRequest, ApiResponse } from "./http.js";

let supabaseServerClient: SupabaseClient | null = null;
let initializedUrl = "";
let initializedKey = "";

export function isSupabaseServerConfigured(): boolean {
  return Boolean(process.env.SUPABASE_URL?.trim() && process.env.SUPABASE_ANON_KEY?.trim());
}

function getSupabaseServerClient(): SupabaseClient | null {
  const supabaseUrl = process.env.SUPABASE_URL?.trim() || "";
  const supabaseAnonKey = process.env.SUPABASE_ANON_KEY?.trim() || "";

  if (!supabaseUrl || !supabaseAnonKey) {
    return null;
  }

  if (!supabaseServerClient || initializedUrl !== supabaseUrl || initializedKey !== supabaseAnonKey) {
    supabaseServerClient = createClient(supabaseUrl, supabaseAnonKey, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
      },
    });
    initializedUrl = supabaseUrl;
    initializedKey = supabaseAnonKey;
  }

  return supabaseServerClient;
}

export interface AuthenticatedContext {
  user: {
    id: string;
    [key: string]: any;
  };
  token: string | null;
}

export async function requireUser(
  req: ApiRequest,
  res: ApiResponse
): Promise<AuthenticatedContext | null> {
  const rawHeader = req.headers?.authorization ?? req.headers?.Authorization;
  const authHeader = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
  const token = typeof authHeader === "string" && authHeader.startsWith("Bearer ")
    ? authHeader.slice(7).trim()
    : null;

  const client = getSupabaseServerClient();

  if (client) {
    if (!token) {
      res.status(401).json({ success: false, error: "Connexion requise" });
      return null;
    }

    try {
      const { data, error } = await client.auth.getUser(token);
      if (error || !data?.user) {
        res.status(401).json({ success: false, error: "Connexion requise" });
        return null;
      }
      return { user: data.user, token };
    } catch {
      res.status(401).json({ success: false, error: "Connexion requise" });
      return null;
    }
  }

  if (process.env.NODE_ENV !== "production") {
    return {
      user: { id: `dev-${req.ip || "local"}` },
      token: null,
    };
  }

  res.status(401).json({ success: false, error: "Connexion requise" });
  return null;
}
