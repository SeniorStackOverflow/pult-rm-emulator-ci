import { readFileSync } from "node:fs";

function normalizePublicUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed || trimmed.length > 256) return "";
  if (/[\s\r\n\0]/.test(trimmed)) return "";
  if (!/^https?:\/\/[a-zA-Z0-9.-]+(?::\d+)?(?:\/.*)?$/.test(trimmed)) return "";
  return trimmed;
}

export function readPublicUrl(): string {
  const fromEnv = process.env.PULT_PUBLIC_URL?.trim() ?? "";
  if (fromEnv) {
    const clean = normalizePublicUrl(fromEnv);
    if (clean) return clean;
  }
  const filePath = process.env.PULT_PUBLIC_URL_FILE?.trim() ?? "";
  if (filePath) {
    try {
      return normalizePublicUrl(readFileSync(filePath, "utf8"));
    } catch {
      return "";
    }
  }
  return "";
}
