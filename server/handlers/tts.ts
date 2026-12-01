import { Modality } from "@google/genai";
import type { ApiRequest, ApiResponse } from "../http.js";
import { requireUser } from "../auth.js";
import { checkRateLimit } from "../rateLimit.js";
import { getGeminiClient, ttsModel } from "../gemini.js";

export async function ttsHandler(req: ApiRequest, res: ApiResponse): Promise<void> {
  if (process.env.GEMINI_TTS_ENABLED !== "true") {
    res.status(403).json({
      success: false,
      error: "Fonctionnalité bientôt disponible",
    });
    return;
  }

  try {
    const auth = await requireUser(req, res);
    if (!auth) return;

    if (!checkRateLimit(auth.user.id, "tts", 10, res)) return;

    // TODO: brancher consumeQuota(auth.token, 'tts', ...) lors de l'activation

    const { text, voiceName = "Kore" } = req.body || {};

    if (!text || typeof text !== "string") {
      res.status(400).json({ success: false, error: "Texte manquant" });
      return;
    }

    const trimmedText = text.trim().slice(0, 800);
    if (!trimmedText) {
      res.status(400).json({ success: false, error: "Texte vide" });
      return;
    }

    const ai = getGeminiClient();
    if (!ai) {
      console.error("Erreur TTS Gemini : Clé API GEMINI_API_KEY non configurée.");
      res.status(502).json({
        success: false,
        error: "Le service IA est momentanément indisponible",
      });
      return;
    }

    const allowedVoices = ["Kore", "Puck", "Fenrir", "Zephyr", "Charon"];
    const chosenVoice = allowedVoices.includes(voiceName) ? voiceName : "Kore";

    const response = await ai.models.generateContent({
      model: ttsModel,
      contents: [{ parts: [{ text: trimmedText }] }],
      config: {
        responseModalities: [Modality.AUDIO],
        speechConfig: {
          voiceConfig: {
            prebuiltVoiceConfig: { voiceName: chosenVoice },
          },
        },
      },
    });

    const audioPart = response.candidates?.[0]?.content?.parts?.[0]?.inlineData;
    if (audioPart && audioPart.data) {
      res.json({
        success: true,
        audioBase64: audioPart.data,
        mimeType: audioPart.mimeType || "audio/pcm;rate=24000",
        sampleRate: 24000,
        voice: chosenVoice,
      });
      return;
    }

    console.error("Erreur TTS Gemini : Aucun flux audio retourné par le modèle.");
    res.status(502).json({
      success: false,
      error: "Le service IA est momentanément indisponible",
    });
  } catch (error: any) {
    console.error("Erreur TTS Gemini:", error?.message || error);
    res.status(502).json({
      success: false,
      error: "Le service IA est momentanément indisponible",
    });
  }
}
