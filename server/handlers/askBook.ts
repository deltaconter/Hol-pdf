import type { ApiRequest, ApiResponse } from "../http.js";
import { requireUser } from "../auth.js";
import { checkRateLimit } from "../rateLimit.js";
import { consumeQuota } from "../quota.js";
import { getGeminiClient, generateWithFallback } from "../gemini.js";

export async function askBookHandler(req: ApiRequest, res: ApiResponse): Promise<void> {
  try {
    // 1. Authentification
    const auth = await requireUser(req, res);
    if (!auth) return;

    // 2. Limiteur par minute (20 requêtes/minute)
    if (!checkRateLimit(auth.user.id, "text", 20, res)) return;

    // 3. Validation du corps
    const { question, documentTitle, currentPage, documentContext, history } = req.body || {};
    if (typeof question !== "string" || !question.trim() || question.trim().length > 1000) {
      res.status(400).json({ success: false, error: "Question requise" });
      return;
    }

    const safeDocumentContext = Array.isArray(documentContext) ? documentContext.slice(0, 20) : [];
    const safeHistory = Array.isArray(history) ? history.slice(-6) : [];

    // 4. Vérification de disponibilité Gemini avant de consommer le quota utilisateur
    const ai = getGeminiClient();
    if (!ai) {
      console.error("Erreur ask-book Gemini : Clé API GEMINI_API_KEY non configurée.");
      res.status(503).json({
        success: false,
        error: "Le service IA est momentanément indisponible",
      });
      return;
    }

    // 5. Consommation du quota quotidien
    const limit = Number(process.env.ASK_BOOK_DAILY_LIMIT) || 5;
    let remaining: number | undefined;

    if (auth.token) {
      try {
        const quota = await consumeQuota(auth.token, "ask_book", limit);
        if (!quota.allowed) {
          res.status(429).json({
            success: false,
            code: "QUOTA_EXCEEDED",
            error: "Limite quotidienne atteinte",
            limit,
            remaining: 0,
          });
          return;
        }
        remaining = quota.remaining;
      } catch (quotaErr: any) {
        console.error("Erreur quota ask-book :", quotaErr?.message || quotaErr);
        res.status(503).json({
          success: false,
          error: "Le service IA est momentanément indisponible",
        });
        return;
      }
    }

    const allowedPages = new Set<number>();
    for (const item of safeDocumentContext) {
      if (typeof item?.page === "number") {
        allowedPages.add(item.page);
      }
    }
    if (typeof currentPage === "number") {
      allowedPages.add(currentPage);
    }

    const formattedContext = safeDocumentContext.length > 0
      ? safeDocumentContext
          .map((c: any) => `[PAGE ${c.page || 1}${c.chapter ? " - " + c.chapter : ""}] :\n${(c.text || "").slice(0, 2000)}`)
          .join("\n\n---\n\n")
      : "";

    let prompt = `Tu es l'assistant de lecture conversationnel "Ask the Book" dans l'application HolPdf.
L'utilisateur est en train de lire le document : "${documentTitle || "Document"}".
Page active du lecteur : Page ${currentPage || 1}.`;

    if (safeHistory.length > 0) {
      prompt +=
        `\n\nHistorique récent de l'échange :\n` +
        safeHistory
          .map((h: any) => `${h.role === "user" ? "Lecteur" : "Ask the Book"} : ${h.text}`)
          .join("\n");
    }

    prompt += `\n\nNouvelle question du lecteur :\n"${question}"`;

    if (formattedContext) {
      prompt += `\n\nExtraits textuels tirés du document pour formuler votre réponse :\n"""\n${formattedContext.slice(0, 25000)}\n"""`;
    }

    prompt += `\n\nDirectives indispensables :
1. Réponds UNIQUEMENT à partir des extraits fournis. Si la réponse n'y figure pas, dis-le clairement. Ne cite que des pages présentes dans les extraits.
2. CITATIONS DIRECTES : Intègre des citations exactes tirées des extraits entre guillemets français : « ... ».
3. SOURCES PRÉCISES : Indique clairement la page source pour chaque citation ou idée majeure sous la forme [Page X]. Ne cite aucune page en dehors des extraits fournis.
4. Mets la réponse en forme avec du Markdown simple : une courte phrase d'introduction, puis des listes à puces (avec « - ») ou numérotées (« 1. ») pour les points, du **gras** pour les termes clés, et un titre court précédé de « ## » seulement si la réponse dépasse 150 mots environ. N'utilise ni tableaux, ni blocs de code, ni HTML, ni émojis. Aère avec des paragraphes courts.
5. Rédige en français soigné, dynamique et agréable à lire ou à écouter.`;

    const responseText = await generateWithFallback(
      ai,
      prompt,
      "Tu es un bibliothécaire d'élite, érudit et rigoureux qui répond UNIQUEMENT à partir des extraits fournis et ne cite que les pages présentes dans les extraits."
    );

    if (responseText) {
      let filteredResponse = responseText.replace(/\[Page\s*(\d+)\]/gi, (match, p1) => {
        const pageNum = parseInt(p1, 10);
        return allowedPages.has(pageNum) ? match : "";
      });
      filteredResponse = filteredResponse.replace(/[ \t]{2,}/g, " ").trim();

      const pageMatches = [...filteredResponse.matchAll(/\[Page\s*(\d+)\]/gi)];
      const sources = pageMatches
        .map((m) => parseInt(m[1], 10))
        .filter((pageNum) => allowedPages.has(pageNum))
        .map((p) => ({ page: p, quote: `Page ${p}` }));
      const uniqueSources = sources.filter(
        (v, i, a) => a.findIndex((t) => t.page === v.page) === i
      );

      res.json({
        success: true,
        answer: filteredResponse,
        sources:
          uniqueSources.length > 0
            ? uniqueSources
            : allowedPages.has(currentPage)
            ? [{ page: currentPage, quote: `Page ${currentPage}` }]
            : [],
        source: "gemini",
        limit,
        ...(typeof remaining === "number" ? { remaining } : {}),
      });
      return;
    }

    console.error("Erreur ask-book Gemini : Aucun texte retourné.");
    res.status(502).json({
      success: false,
      error: "Le service IA est momentanément indisponible",
    });
  } catch (error: any) {
    console.error("Erreur ask-book Gemini:", error?.message || error);
    res.status(502).json({
      success: false,
      error: "Le service IA est momentanément indisponible",
    });
  }
}
