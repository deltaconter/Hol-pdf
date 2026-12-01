import express from "express";
import http from "http";
import path from "path";
import dotenv from "dotenv";
import { createServer as createViteServer } from "vite";
import { healthHandler } from "./server/handlers/health.js";
import { askBookHandler } from "./server/handlers/askBook.js";
import { ttsHandler } from "./server/handlers/tts.js";
import { candidateModels, ttsModel } from "./server/gemini.js";

dotenv.config();

const app = express();
const PORT = Number(process.env.PORT) || 3000;

app.set("trust proxy", 1);

// CORS: Only process.env.APP_URL and http://localhost:3000 outside production
const allowedOrigins = new Set<string>();
if (process.env.APP_URL) {
  allowedOrigins.add(process.env.APP_URL.trim().replace(/\/$/, ""));
}
if (process.env.NODE_ENV !== "production") {
  allowedOrigins.add("http://localhost:3000");
  allowedOrigins.add("http://127.0.0.1:3000");
}

app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && allowedOrigins.has(origin)) {
    res.header("Access-Control-Allow-Origin", origin);
  }
  res.header("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, PATCH, OPTIONS");
  res.header("Access-Control-Allow-Headers", "Origin, X-Requested-With, Content-Type, Accept, Authorization");
  if (req.method === "OPTIONS") {
    return res.status(204).end();
  }
  next();
});

app.use(express.static(path.join(process.cwd(), "public")));
app.use(express.json({ limit: "10mb" }));

app.get("/api/health", async (req, res) => {
  await healthHandler(req, res);
});

app.post("/api/gemini/ask-book", async (req, res) => {
  await askBookHandler(req, res);
});

app.post("/api/gemini/tts", async (req, res) => {
  await ttsHandler(req, res);
});

async function startServer() {
  const server = http.createServer(app);

  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: false,
        watch: null,
        allowedHosts: true,
      },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.get("*", (_req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  server.listen(PORT, "0.0.0.0", () => {
    console.log(`HolPdf Server running on http://0.0.0.0:${PORT}`);
    console.log("Modèles Gemini configurés :", {
      textCandidates: candidateModels,
      ttsModel,
    });
  });
}

startServer();
