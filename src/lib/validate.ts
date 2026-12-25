import { COMMAND_TYPES, type CommandType } from "./types";
import { clip } from "./ids";

const MAX_JSON_BYTES = 64_000;

export async function readJson(request: Request, maxBytes = MAX_JSON_BYTES): Promise<unknown> {
  const length = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(length) && length > maxBytes) {
    throw new Error("payload_too_large");
  }
  const text = await request.text();
  if (text.length > maxBytes) throw new Error("payload_too_large");
  if (text.trim() === "") return {};
  return JSON.parse(text) as unknown;
}

export function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

export function asString(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  return clip(value.replace(/\0/g, ""), max);
}

export function asInt(value: unknown, min: number, max: number): number | null {
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  if (!Number.isFinite(n)) return null;
  const rounded = Math.round(n);
  if (rounded < min || rounded > max) return null;
  return rounded;
}

export function asBool(value: unknown): boolean | null {
  if (typeof value === "boolean") return value;
  return null;
}

export function isCommandType(value: unknown): value is CommandType {
  return typeof value === "string" && (COMMAND_TYPES as readonly string[]).includes(value);
}

function safePath(value: unknown): string {
  const path = asString(value, 500).trim();
  if (!path) throw new Error("Укажите путь");
  if (path.includes("\0")) throw new Error("Некорректный путь");
  return path;
}

export function validateCommandPayload(type: CommandType, payload: Record<string, unknown>): Record<string, unknown> {
  if (
    type === "ping" ||
    type === "list_apps" ||
    type === "clipboard_get" ||
    type === "notifications_list" ||
    type === "screenshot" ||
    type === "list_targets" ||
    type === "shizuku_status" ||
    type === "shizuku_request"
  ) {
    return {};
  }
  if (type === "terminate_app") {
    const app = asString(payload.app ?? payload.package, 180);
    if (!app) throw new Error("Укажите приложение");
    return { app };
  }
  if (type === "launch_app") {
    const app = asString(payload.app ?? payload.package, 180);
    if (!app) throw new Error("Укажите приложение");
    return { app };
  }
  if (type === "install_app") {
    const url = asString(payload.url, 2000);
    const path = asString(payload.path, 500);
    const fileId = asString(payload.fileId, 80);
    if (fileId) return { fileId, path: path || undefined };
    if (url) {
      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        throw new Error("Некорректный URL APK");
      }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw new Error("Разрешены только http и https");
      }
      return { url: parsed.toString() };
    }
    if (path) return { path };
    throw new Error("Укажите URL, путь или загруженный APK/IPA");
  }
  if (type === "open_url") {
    const url = asString(payload.url, 2000);
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error("Некорректный URL");
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error("Разрешены только http и https");
    }
    return { url: parsed.toString() };
  }
  if (type === "clipboard_set") {
    const text = asString(payload.text, 8000);
    return { text };
  }
  if (type === "notify") {
    const title = asString(payload.title, 120) || "Пульт";
    const body = asString(payload.body ?? payload.text, 500);
    if (!body) throw new Error("Укажите текст уведомления");
    return { title, body };
  }
  if (type === "vibrate") {
    const durationMs = asInt(payload.durationMs ?? payload.ms, 50, 5000) ?? 400;
    return { durationMs };
  }
  if (type === "ring") {
    const durationMs = asInt(payload.durationMs ?? payload.ms, 500, 15000) ?? 4000;
    return { durationMs };
  }
  if (type === "shell") {
    const command = asString(payload.command, 2000);
    if (!command.trim()) throw new Error("Укажите команду");
    const useAdb = payload.adb === true;
    return { command, adb: useAdb };
  }
  if (type === "sms_list") {
    const limit = asInt(payload.limit, 1, 50) ?? 20;
    return { limit };
  }
  if (type === "file_list") {
    return { path: asString(payload.path, 500).trim() || "~" };
  }
  if (type === "file_download") {
    return { path: safePath(payload.path) };
  }
  if (type === "file_upload") {
    const fileId = asString(payload.fileId, 80);
    if (!fileId) throw new Error("Нет файла для загрузки");
    return { fileId, path: safePath(payload.path) };
  }
  return {};
}

export function parseJsonField(value: unknown): Record<string, unknown> {
  if (typeof value === "string") {
    try {
      return asRecord(JSON.parse(value));
    } catch {
      return {};
    }
  }
  return asRecord(value);
}

export function iso(value: string | Date | null | undefined): string | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString();
}

export function isOnline(lastHeartbeatAt: string | Date | null, now = Date.now()): boolean {
  if (!lastHeartbeatAt) return false;
  const ts = lastHeartbeatAt instanceof Date ? lastHeartbeatAt.getTime() : new Date(lastHeartbeatAt).getTime();
  return Number.isFinite(ts) && now - ts < 45_000;
}
