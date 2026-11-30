import { ApiRequest, ApiResponse } from "../http";
import { isSupabaseServerConfigured } from "../auth";

export async function healthHandler(_req: ApiRequest, res: ApiResponse): Promise<void> {
  res.json({
    status: "ok",
    hasGeminiKey: Boolean(process.env.GEMINI_API_KEY),
    supabaseConfigured: isSupabaseServerConfigured(),
    timestamp: new Date().toISOString(),
  });
}
