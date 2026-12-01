import type { ApiRequest, ApiResponse } from "../http.js";
import { isSupabaseServerConfigured } from "../auth.js";

export async function healthHandler(_req: ApiRequest, res: ApiResponse): Promise<void> {
  res.json({
    status: "ok",
    hasGeminiKey: Boolean(process.env.GEMINI_API_KEY),
    supabaseConfigured: isSupabaseServerConfigured(),
    timestamp: new Date().toISOString(),
  });
}
