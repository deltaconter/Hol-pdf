import { healthHandler } from "../server/handlers/health.js";

export default async function handler(req: any, res: any) {
  if (req.method && req.method !== "GET") {
    return res.status(405).json({ success: false, error: "Method not allowed" });
  }
  await healthHandler(req, res);
}
