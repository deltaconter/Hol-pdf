import { askBookHandler } from "../../server/handlers/askBook";

export default async function handler(req: any, res: any) {
  if (req.method !== "POST") {
    return res.status(405).json({ success: false, error: "Method not allowed" });
  }
  await askBookHandler(req, res);
}
