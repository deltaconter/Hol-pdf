import { createClient } from "@supabase/supabase-js";

export interface QuotaConsumptionResult {
  allowed: boolean;
  used: number;
  remaining: number;
}

export async function consumeQuota(
  token: string,
  kind: "ask_book" | "tts",
  limit: number
): Promise<QuotaConsumptionResult> {
  const supabaseUrl = process.env.SUPABASE_URL?.trim() || "";
  const supabaseAnonKey = process.env.SUPABASE_ANON_KEY?.trim() || "";

  if (!supabaseUrl || !supabaseAnonKey) {
    throw new Error("Configuration Supabase manquante");
  }

  const client = createClient(supabaseUrl, supabaseAnonKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
    },
    global: {
      headers: {
        Authorization: `Bearer ${token}`,
      },
    },
  });

  const { data, error } = await client.rpc("consume_ai_quota", {
    p_kind: kind,
    p_limit: limit,
  });

  if (error) {
    throw new Error(error.message || "Erreur RPC consume_ai_quota");
  }

  const row = Array.isArray(data) ? data[0] : data;
  if (!row || typeof row.allowed !== "boolean") {
    throw new Error("Réponse invalide de consume_ai_quota");
  }

  return {
    allowed: row.allowed,
    used: Number(row.used ?? 0),
    remaining: Number(row.remaining ?? 0),
  };
}
