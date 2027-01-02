import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

function deviceCipherKey(): Buffer {
  const material =
    process.env.PULT_SESSION_SECRET ||
    process.env.PULT_PANEL_PASSWORD ||
    process.env.PULT_LOCAL_PANEL_PASSWORD ||
    "pult-device-key";
  return createHash("sha256").update(`pult-device-aes:${material}`, "utf8").digest();
}

export function encryptDeviceSecret(plain: string): string {
  if (!plain) return "";
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", deviceCipherKey(), iv);
  const enc = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString("base64url")}.${tag.toString("base64url")}.${enc.toString("base64url")}`;
}

export function decryptDeviceSecret(encoded: string | null | undefined): string {
  if (!encoded) return "";
  const parts = encoded.split(".");
  if (parts.length !== 3) return "";
  try {
    const iv = Buffer.from(parts[0], "base64url");
    const tag = Buffer.from(parts[1], "base64url");
    const enc = Buffer.from(parts[2], "base64url");
    const decipher = createDecipheriv("aes-256-gcm", deviceCipherKey(), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(enc), decipher.final()]).toString("utf8");
  } catch {
    return "";
  }
}
