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

export function asFloat(value: unknown, min: number, max: number): number | null {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : NaN;
  if (!Number.isFinite(n)) return null;
  if (n < min || n > max) return null;
  return Math.round(n * 10) / 10;
}

const INPUT_KEYS = new Set(["BACK", "HOME", "RECENTS", "POWER", "VOLUME_UP", "VOLUME_DOWN"]);
const SAFE_PACKAGE_RE = /^[a-zA-Z0-9][a-zA-Z0-9._]{1,179}$/;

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
    type === "list_targets" ||
    type === "shizuku_status" ||
    type === "shizuku_request" ||
    type === "request_permissions" ||
    type === "ui_tree"
  ) {
    return {};
  }
  if (type === "screenshot") {
    const out: Record<string, unknown> = {};
    if (payload.quality !== undefined) {
      const quality = asInt(payload.quality, 30, 95);
      if (quality === null) throw new Error("Некорректное качество скриншота (30–95)");
      out.quality = quality;
    }
    if (payload.maxWidth !== undefined) {
      const maxWidth = asInt(payload.maxWidth, 240, 1440);
      if (maxWidth === null) throw new Error("Некорректная ширина скриншота (240–1440)");
      out.maxWidth = maxWidth;
    }
    if (payload.format !== undefined) {
      const format = typeof payload.format === "string" ? payload.format.trim().toLowerCase() : "";
      if (format !== "jpeg" && format !== "png") {
        throw new Error("Формат скриншота должен быть jpeg или png");
      }
      out.format = format;
    }
    return out;
  }
  if (type === "input") {
    const mode = asString(payload.mode ?? payload.action, 20).trim().toLowerCase();
    if (mode === "tap") {
      const x = asInt(payload.x, 0, 10000);
      const y = asInt(payload.y, 0, 10000);
      if (x === null || y === null) throw new Error("Укажите координаты x и y (0–10000)");
      return { mode: "tap", x, y };
    }
    if (mode === "swipe") {
      const x1 = asInt(payload.x1, 0, 10000);
      const y1 = asInt(payload.y1, 0, 10000);
      const x2 = asInt(payload.x2, 0, 10000);
      const y2 = asInt(payload.y2, 0, 10000);
      if (x1 === null || y1 === null || x2 === null || y2 === null) {
        throw new Error("Укажите координаты свайпа x1, y1, x2, y2 (0–10000)");
      }
      let durationMs = 300;
      if (payload.durationMs !== undefined) {
        const parsed = asInt(payload.durationMs, 50, 5000);
        if (parsed === null) throw new Error("Длительность свайпа должна быть 50–5000 мс");
        durationMs = parsed;
      }
      return { mode: "swipe", x1, y1, x2, y2, durationMs };
    }
    if (mode === "text") {
      if (typeof payload.text !== "string" || payload.text.length === 0) {
        throw new Error("Укажите текст для ввода");
      }
      const normalized = payload.text.replace(/\r\n|\r|\n/g, " ");
      if (normalized.trim().length === 0) {
        throw new Error("Укажите текст для ввода");
      }
      if (normalized.length > 500) {
        throw new Error("Текст для input text должен быть не длиннее 500 символов");
      }
      if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(normalized)) {
        throw new Error("Текст содержит недопустимые управляющие символы");
      }
      return { mode: "text", text: normalized };
    }
    if (mode === "keyevent") {
      const key = asString(payload.key, 30).trim().toUpperCase();
      if (!INPUT_KEYS.has(key) && !/^\d{1,3}$/.test(key) && !/^KEYCODE_[A-Z0-9_]{1,40}$/.test(key)) {
        throw new Error("Допустимые клавиши: BACK, HOME, RECENTS, POWER, VOLUME_UP, VOLUME_DOWN или код клавиши");
      }
      return { mode: "keyevent", key };
    }
    throw new Error("Некорректный режим input (допустимы tap, swipe, text, keyevent)");
  }
  if (type === "clear_app_data" || type === "uninstall_app") {
    const app = asString(payload.app ?? payload.package, 180).trim();
    if (!app || app.includes("..") || !SAFE_PACKAGE_RE.test(app)) {
      throw new Error("Укажите корректное имя пакета приложения");
    }
    return { app };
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
  if (type === "sms_send") {
    const phone = asString(payload.phone, 32).trim();
    const text = asString(payload.text, 500).trim();
    if (!/^\+?[0-9][0-9\s()-]{5,30}$/.test(phone)) throw new Error("Укажите номер телефона");
    if (!text) throw new Error("Укажите текст SMS");
    return { phone, text };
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
  if (type === "file_write") {
    const content = asString(payload.content ?? payload.text, 8000);
    if (!content) throw new Error("Укажите содержимое файла");
    return { path: safePath(payload.path), content };
  }
  if (type === "self_update") {
    const out: Record<string, unknown> = {};
    const jobId = asString(payload.jobId, 80).trim();
    if (jobId) out.jobId = jobId;
    const sdkBuild = asString(payload.sdkBuild, 64).trim();
    if (sdkBuild) out.sdkBuild = sdkBuild;
    const downloadPath = asString(payload.downloadPath, 300).trim();
    if (downloadPath) {
      if (!downloadPath.startsWith("/") && !/^https?:\/\//i.test(downloadPath)) {
        throw new Error("Некорректный downloadPath");
      }
      out.downloadPath = downloadPath;
    }
    const sha256 = asString(payload.sha256, 64).trim();
    if (sha256) out.sha256 = sha256;
    const sizeBytes = asInt(payload.sizeBytes, 0, 512 * 1024 * 1024);
    if (sizeBytes !== null) out.sizeBytes = sizeBytes;
    if (payload.force === true) out.force = true;
    return out;
  }
  if (type === "stream_start") {
    const out: Record<string, unknown> = {};
    if (payload.quality !== undefined) {
      const q = asInt(payload.quality, 30, 90);
      if (q !== null) out.quality = q;
    }
    if (payload.maxWidth !== undefined) {
      const mw = asInt(payload.maxWidth, 240, 1080);
      if (mw !== null) out.maxWidth = mw;
    }
    return out;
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
  return Number.isFinite(ts) && now - ts < 90_000;
}
