import type { ApiResponse } from "./http.js";

interface RateLimitRecord {
  count: number;
  resetAt: number;
}

const rateLimitStore = new Map<string, RateLimitRecord>();

const cleanupTimer = setInterval(() => {
  const now = Date.now();
  for (const [k, v] of rateLimitStore.entries()) {
    if (now > v.resetAt) {
      rateLimitStore.delete(k);
    }
  }
}, 300000);

if (typeof cleanupTimer.unref === "function") {
  cleanupTimer.unref();
}

export function checkRateLimit(
  userId: string,
  type: "text" | "tts",
  limit: number,
  res: ApiResponse
): boolean {
  const key = `${userId}:${type}`;
  const now = Date.now();
  const record = rateLimitStore.get(key);

  if (!record || now > record.resetAt) {
    rateLimitStore.set(key, { count: 1, resetAt: now + 60000 });
    return true;
  }

  if (record.count >= limit) {
    res.status(429).json({
      success: false,
      code: "RATE_LIMITED",
      error: "Trop de requêtes, réessaie dans un instant",
    });
    return false;
  }

  record.count += 1;
  return true;
}
