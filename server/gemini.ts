import { GoogleGenAI, ThinkingLevel } from "@google/genai";

export const candidateModels = ["gemini-4-hydrogen", "gemini-3.1-flash-lite"];
export const ttsModel = "gemini-3.8-flash-lite-tts";

let aiClient: GoogleGenAI | null = null;
let initializedKey = "";

export function getGeminiClient(): GoogleGenAI | null {
  const apiKey = process.env.GEMINI_API_KEY?.trim() || "";
  if (!apiKey) {
    return null;
  }
  if (!aiClient || initializedKey !== apiKey) {
    aiClient = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: {
          "User-Agent": "aistudio-build",
        },
      },
    });
    initializedKey = apiKey;
  }
  return aiClient;
}

const REQUEST_TIMEOUT_MS = 9000;

function isTransientError(err: any): boolean {
  const status = err?.status;
  if (status === 429 || status === 500 || status === 502 || status === 503 || status === 504) {
    return true;
  }
  const msg = String(err?.message || "").toLowerCase();
  return (
    err?.name === "AbortError" ||
    msg.includes("abort") ||
    msg.includes("timeout") ||
    msg.includes("unavailable") ||
    msg.includes("high demand") ||
    msg.includes("econnreset") ||
    msg.includes("fetch failed")
  );
}

async function callModelOnce(
  ai: GoogleGenAI,
  model: string,
  prompt: string,
  systemInstruction: string
): Promise<string | null> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const config: Record<string, any> = {
      systemInstruction,
      abortSignal: controller.signal,
    };
    if (model === "gemini-4-hydrogen") {
      config.thinkingConfig = { thinkingLevel: ThinkingLevel.LOW };
    }

    const res = await ai.models.generateContent({
      model,
      contents: prompt,
      config,
    });
    if (res.text && res.text.trim().length > 0) {
      return res.text;
    }
    return null;
  } finally {
    clearTimeout(timeoutId);
  }
}

export async function generateWithFallback(
  ai: GoogleGenAI,
  prompt: string,
  systemInstruction: string
): Promise<string | null> {
  let lastError: any = null;

  for (let i = 0; i < candidateModels.length; i++) {
    const model = candidateModels[i];
    const maxAttempts = i === candidateModels.length - 1 ? 2 : 1;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const text = await callModelOnce(ai, model, prompt, systemInstruction);
        if (text) {
          return text;
        }
      } catch (err: any) {
        lastError = err;
        console.warn(`Model ${model} (attempt ${attempt}/${maxAttempts}) failed:`, err?.message || err);
        if (attempt < maxAttempts && isTransientError(err)) {
          await new Promise((resolve) => setTimeout(resolve, 400 * attempt));
          continue;
        }
        break;
      }
    }
  }

  if (lastError) {
    console.error("Tous les modèles Gemini ont échoué :", lastError?.message || lastError);
  }
  return null;
}
