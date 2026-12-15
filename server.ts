import express from "express";
import fs from "fs";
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

const NEURAL_RUNTIME_MIME_BY_EXT: Record<string, string> = {
  ".wasm": "application/wasm",
  ".mjs": "application/javascript; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".ucd": "application/octet-stream",
};

function resolveNeuralRuntimeRoot(): string {
  if (process.env.NODE_ENV === "production") {
    const distNeural = path.join(process.cwd(), "dist", "neural-runtime");
    if (fs.existsSync(distNeural)) {
      return distNeural;
    }
  }
  return path.join(process.cwd(), "public", "neural-runtime");
}

app.use("/neural-runtime", (req, res) => {
  if (req.method !== "GET" && req.method !== "HEAD") {
    return res.status(405).json({ error: "METHOD_NOT_ALLOWED" });
  }

  const rawPath = (req.path || "/").replace(/^\/+/, "");
  const normalizedPath = path.posix.normalize(rawPath);
  if (!normalizedPath || normalizedPath.startsWith("..") || normalizedPath.includes("\0")) {
    return res.status(400).json({ error: "INVALID_NEURAL_RUNTIME_PATH" });
  }

  const rootDir = resolveNeuralRuntimeRoot();
  const targetFile = path.resolve(rootDir, normalizedPath);
  if (!targetFile.startsWith(path.resolve(rootDir) + path.sep)) {
    return res.status(403).json({ error: "FORBIDDEN_NEURAL_RUNTIME_PATH" });
  }

  if (!fs.existsSync(targetFile) || !fs.statSync(targetFile).isFile()) {
    return res.status(404).json({
      error: "NEURAL_RUNTIME_ASSET_NOT_FOUND",
      path: `/neural-runtime/${normalizedPath}`,
    });
  }

  const ext = path.extname(targetFile).toLowerCase();
  const mime = NEURAL_RUNTIME_MIME_BY_EXT[ext] || "application/octet-stream";
  res.setHeader("Content-Type", mime);
  res.setHeader("X-Content-Type-Options", "nosniff");
  // no-transform prevents proxies/CDNs from altering .mjs or .wasm bytes in transit
  res.setHeader(
    "Cache-Control",
    normalizedPath.includes("ort-") && normalizedPath.includes("/")
      ? "public, max-age=31536000, immutable, no-transform"
      : "public, max-age=3600, no-transform"
  );
  return res.sendFile(targetFile);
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
