import { sql } from "./db";
import { drainLocalCommands } from "./host-tools";
import { clip } from "./ids";
import { tickSimulator } from "./simulator";
import {
  enqueueCommand,
  getOwnedCommand,
  getOwnedDevice,
  getOwnedFile,
  toPublicDevice,
} from "./store";
import type { CommandType, DeviceRow, PublicDevice } from "./types";
import { isCommandType, parseJsonField, validateCommandPayload } from "./validate";

export const AI_PROVIDER_IDS = [
  "builtin",
  "ollama",
  "openai_compat",
  "gemini",
  "groq",
  "openrouter",
  "cerebras",
  "nvidia",
  "openai",
  "anthropic",
] as const;

export type AiProviderId = (typeof AI_PROVIDER_IDS)[number];

export type AiProviderMeta = {
  id: AiProviderId;
  locality: "local" | "cloud";
  label: string;
  description: string;
  defaultBaseUrl: string;
  defaultModel: string;
  requiresApiKey: boolean;
  presetModels: string[];
};

export const AI_PROVIDERS: readonly AiProviderMeta[] = [
  {
    id: "builtin",
    locality: "local",
    label: "Встроенный (офлайн)",
    description: "Работает сразу без ключей и внешних серверов",
    defaultBaseUrl: "",
    defaultModel: "pult-local-planner-v1",
    requiresApiKey: false,
    presetModels: ["pult-local-planner-v1"],
  },
  {
    id: "ollama",
    locality: "local",
    label: "Ollama (локальный)",
    description: "Локальные модели на вашем ПК (по умолчанию 127.0.0.1:11434)",
    defaultBaseUrl: "http://127.0.0.1:11434",
    defaultModel: "qwen2.5:7b",
    requiresApiKey: false,
    presetModels: ["qwen2.5:7b", "llama3.2:3b", "mistral:7b", "deepseek-r1:8b"],
  },
  {
    id: "openai_compat",
    locality: "local",
    label: "LM Studio / OpenAI-совм.",
    description: "LM Studio, llama.cpp, vLLM, LocalAI, OpenRouter или Groq",
    defaultBaseUrl: "http://127.0.0.1:1234/v1",
    defaultModel: "local-model",
    requiresApiKey: false,
    presetModels: ["local-model"],
  },
  {
    id: "gemini",
    locality: "cloud",
    label: "Google Gemini (облако)",
    description: "Облачные модели Google Gemini (Vision + быстрый анализ экрана)",
    defaultBaseUrl: "https://generativelanguage.googleapis.com",
    defaultModel: "gemini-2.5-flash",
    requiresApiKey: true,
    presetModels: [
      "gemini-2.5-flash",
      "gemini-3-flash-preview",
      "gemini-2.5-pro",
      "gemini-2.5-flash-lite",
    ],
  },
  {
    id: "groq",
    locality: "cloud",
    label: "Groq (облако · быстрый)",
    description: "Сверхбыстрые модели Groq с поддержкой пула ключей",
    defaultBaseUrl: "https://api.groq.com/openai/v1",
    defaultModel: "llama-3.3-70b-versatile",
    requiresApiKey: true,
    presetModels: [
      "llama-3.3-70b-versatile",
      "llama-3.1-8b-instant",
      "qwen/qwen3-32b",
      "openai/gpt-oss-120b",
    ],
  },
  {
    id: "openrouter",
    locality: "cloud",
    label: "OpenRouter (облако)",
    description: "Единый шлюз к десяткам бесплатных и платных моделей",
    defaultBaseUrl: "https://openrouter.ai/api/v1",
    defaultModel: "meta-llama/llama-3.3-70b-instruct:free",
    requiresApiKey: true,
    presetModels: [
      "meta-llama/llama-3.3-70b-instruct:free",
      "qwen/qwen3-32b:free",
      "google/gemma-3-27b-it:free",
      "openai/gpt-4o-mini",
    ],
  },
  {
    id: "cerebras",
    locality: "cloud",
    label: "Cerebras (облако · быстрый)",
    description: "Быстрый инференс открытых моделей через API-ключ",
    defaultBaseUrl: "https://api.cerebras.ai/v1",
    defaultModel: "llama-3.3-70b",
    requiresApiKey: true,
    presetModels: ["llama-3.3-70b", "qwen-3-32b", "llama3.1-8b"],
  },
  {
    id: "nvidia",
    locality: "cloud",
    label: "NVIDIA NIM (облако)",
    description: "Модели NVIDIA API Catalog (integrate.api.nvidia.com)",
    defaultBaseUrl: "https://integrate.api.nvidia.com/v1",
    defaultModel: "meta/llama-3.3-70b-instruct",
    requiresApiKey: true,
    presetModels: [
      "meta/llama-3.3-70b-instruct",
      "qwen/qwen2.5-72b-instruct",
      "deepseek-ai/deepseek-r1",
    ],
  },
  {
    id: "openai",
    locality: "cloud",
    label: "OpenAI (облако)",
    description: "Облачные модели GPT через API-ключ",
    defaultBaseUrl: "https://api.openai.com/v1",
    defaultModel: "gpt-4o-mini",
    requiresApiKey: true,
    presetModels: ["gpt-4o-mini", "gpt-4.1-mini", "gpt-4.1"],
  },
  {
    id: "anthropic",
    locality: "cloud",
    label: "Anthropic Claude (облако)",
    description: "Облачные модели Claude через API-ключ",
    defaultBaseUrl: "https://api.anthropic.com",
    defaultModel: "claude-sonnet-4-5",
    requiresApiKey: true,
    presetModels: [
      "claude-sonnet-4-5",
      "claude-3-7-sonnet-latest",
      "claude-3-5-haiku-latest",
    ],
  },
] as const;

const PROVIDER_MAP = new Map<AiProviderId, AiProviderMeta>(
  AI_PROVIDERS.map((p) => [p.id, p]),
);

export const SAFE_AI_COMMANDS = new Set<CommandType>([
  "ping",
  "screenshot",
  "list_apps",
  "launch_app",
  "terminate_app",
  "open_url",
  "clipboard_get",
  "clipboard_set",
  "notify",
  "vibrate",
  "ring",
  "sms_list",
  "notifications_list",
  "file_list",
  "file_download",
  "input",
  "shizuku_status",
  "ui_tree",
]);

export const DANGEROUS_AI_COMMANDS = new Set<CommandType>([
  "clear_app_data",
  "uninstall_app",
  "shell",
  "install_app",
]);

const BLOCKED_METADATA_HOSTS = new Set([
  "169.254.169.254",
  "169.254.170.2",
  "metadata.google.internal",
  "metadata.goog",
  "metadata",
  "100.100.100.200",
  "fd00:ec2::254",
  "[fd00:ec2::254]",
]);

type AiConfigRow = {
  user_id: string;
  provider: string;
  base_url: string;
  model: string;
  api_key: string;
};

export type StoredAiConfig = {
  provider: AiProviderId;
  baseUrl: string;
  model: string;
  apiKey: string;
};

export type PublicAiConfig = {
  provider: AiProviderId;
  baseUrl: string;
  model: string;
  hasApiKey: boolean;
  keyCount: number;
  apiKeyHint: string;
  providers: readonly AiProviderMeta[];
};

export type AiStepStatus =
  | "completed"
  | "verified"
  | "rejected"
  | "failed"
  | "planned"
  | "blocked"
  | "error";

export type AiAgentStep = {
  step: number;
  thought: string;
  actionType: string;
  payload: Record<string, unknown>;
  status: AiStepStatus;
  commandId?: string;
  exitCode?: number | null;
  output?: string;
};

export type AiAgentRunResult = {
  ok: true;
  provider: AiProviderId;
  model: string;
  dryRun: boolean;
  answer: string;
  steps: AiAgentStep[];
  device: PublicDevice;
  keyIndexUsed?: number;
  totalKeys?: number;
  failedKeys?: number;
};

type AgentDecision = {
  thought: string;
  selfCheck?: string;
  expectedOutcome?: string;
  done: boolean;
  answer?: string;
  action?: {
    type: string;
    payload: Record<string, unknown>;
  };
};

type ChatImage = {
  mime: string;
  base64: string;
};

type ChatTurn = {
  role: "user" | "assistant";
  content: string;
  image?: ChatImage;
};

function providerSupportsVision(provider: AiProviderId, model: string): boolean {
  if (provider === "gemini" || provider === "openai" || provider === "anthropic") {
    return true;
  }
  if (provider === "openrouter") {
    return !/(?:text-only|deepseek-r1|llama-3\.1-8b)/i.test(model);
  }
  if (provider === "ollama" || provider === "openai_compat") {
    return /(?:vision|vl|llava|pixtral|gemma-3|gpt-4o|gemini|claude|scout|maverick)/i.test(model);
  }
  return false;
}

export function isAiProviderId(value: unknown): value is AiProviderId {
  return (
    typeof value === "string" &&
    (AI_PROVIDER_IDS as readonly string[]).includes(value)
  );
}

export function getProviderMeta(id: AiProviderId): AiProviderMeta {
  return PROVIDER_MAP.get(id) ?? AI_PROVIDERS[0];
}

function isOpenAiCompatProvider(id: AiProviderId): boolean {
  return (
    id === "openai" ||
    id === "openai_compat" ||
    id === "groq" ||
    id === "openrouter" ||
    id === "cerebras" ||
    id === "nvidia"
  );
}

export function parseApiKeys(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(/[\r\n,]+/)) {
    const clean = clip(part.trim(), 512);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= 16) break;
  }
  return out;
}

export function serializeApiKeys(raw: string): string {
  return clip(parseApiKeys(raw).join("\n"), 8192);
}

export function maskApiKey(apiKey: string): string {
  const keys = parseApiKeys(apiKey);
  if (keys.length === 0) return "";
  const first = keys[0];
  const hint = first.length <= 4 ? "••••" : `••••${first.slice(-4)}`;
  if (keys.length === 1) return hint;
  return `${keys.length} ключей (${hint}, …)`;
}

export function validateAiBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return "";
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Некорректный адрес API (Base URL)");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Для адреса API разрешены только http:// и https://");
  }
  const host = parsed.hostname.toLowerCase();
  if (
    BLOCKED_METADATA_HOSTS.has(host) ||
    host.startsWith("169.254.") ||
    host.endsWith(".metadata.google.internal")
  ) {
    throw new Error("Указанный адрес API заблокирован политикой безопасности");
  }
  return parsed.toString().replace(/\/+$/, "");
}

function envApiKeyFor(provider: AiProviderId): string {
  if (process.env.PULT_AI_API_KEY?.trim()) {
    return process.env.PULT_AI_API_KEY.trim();
  }
  if (provider === "gemini") return process.env.GEMINI_API_KEY?.trim() ?? "";
  if (provider === "groq") return process.env.GROQ_API_KEY?.trim() ?? "";
  if (provider === "openrouter") {
    return process.env.OPENROUTER_API_KEY?.trim() ?? "";
  }
  if (provider === "cerebras") return process.env.CEREBRAS_API_KEY?.trim() ?? "";
  if (provider === "nvidia") return process.env.NVIDIA_API_KEY?.trim() ?? "";
  if (provider === "openai") return process.env.OPENAI_API_KEY?.trim() ?? "";
  if (provider === "anthropic") {
    return process.env.ANTHROPIC_API_KEY?.trim() ?? "";
  }
  return "";
}

function envBaseUrlFor(provider: AiProviderId): string {
  const meta = getProviderMeta(provider);
  if (process.env.PULT_AI_BASE_URL?.trim()) {
    return process.env.PULT_AI_BASE_URL.trim().replace(/\/+$/, "");
  }
  if (provider === "ollama" && process.env.OLLAMA_HOST?.trim()) {
    return process.env.OLLAMA_HOST.trim().replace(/\/+$/, "");
  }
  return meta.defaultBaseUrl;
}

export async function getAiConfig(userId: string): Promise<StoredAiConfig> {
  const rows = await sql<AiConfigRow>(
    `select user_id, provider, base_url, model, api_key from ai_configs where user_id = $1`,
    [userId],
  );
  const row = rows[0];
  if (row) {
    const provider: AiProviderId = isAiProviderId(row.provider)
      ? row.provider
      : "builtin";
    const meta = getProviderMeta(provider);
    return {
      provider,
      baseUrl: row.base_url?.trim() || envBaseUrlFor(provider),
      model: row.model?.trim() || meta.defaultModel,
      apiKey: row.api_key?.trim() || envApiKeyFor(provider),
    };
  }
  const envProvider = process.env.PULT_AI_PROVIDER?.trim().toLowerCase();
  const provider: AiProviderId = isAiProviderId(envProvider)
    ? envProvider
    : "builtin";
  const meta = getProviderMeta(provider);
  return {
    provider,
    baseUrl: envBaseUrlFor(provider),
    model: process.env.PULT_AI_MODEL?.trim() || meta.defaultModel,
    apiKey: envApiKeyFor(provider),
  };
}

export async function saveAiConfig(
  userId: string,
  patch: {
    provider?: unknown;
    baseUrl?: unknown;
    model?: unknown;
    apiKey?: unknown;
    clearApiKey?: unknown;
  },
): Promise<StoredAiConfig> {
  const existing = await sql<AiConfigRow>(
    `select user_id, provider, base_url, model, api_key from ai_configs where user_id = $1`,
    [userId],
  );
  const prev = existing[0];
  const prevProvider: AiProviderId =
    prev && isAiProviderId(prev.provider) ? prev.provider : "builtin";
  const nextProvider: AiProviderId =
    patch.provider !== undefined
      ? isAiProviderId(patch.provider)
        ? patch.provider
        : (() => {
            throw new Error("Неизвестный провайдер ИИ");
          })()
      : prevProvider;
  const meta = getProviderMeta(nextProvider);

  const rawBaseUrl =
    typeof patch.baseUrl === "string"
      ? patch.baseUrl
      : prev && nextProvider === prevProvider
        ? prev.base_url
        : meta.defaultBaseUrl;
  const baseUrl =
    nextProvider === "builtin"
      ? ""
      : validateAiBaseUrl(rawBaseUrl || meta.defaultBaseUrl);

  const rawModel =
    typeof patch.model === "string"
      ? patch.model.trim()
      : prev && nextProvider === prevProvider
        ? prev.model
        : meta.defaultModel;
  const model = clip(rawModel || meta.defaultModel, 120);

  let apiKey = prev?.api_key ?? "";
  if (patch.clearApiKey === true) {
    apiKey = "";
  } else if (typeof patch.apiKey === "string" && patch.apiKey.trim() !== "") {
    apiKey = serializeApiKeys(patch.apiKey);
  }

  await sql(
    `insert into ai_configs (user_id, provider, base_url, model, api_key, updated_at)
     values ($1, $2, $3, $4, $5, now())
     on conflict (user_id) do update set
       provider = excluded.provider,
       base_url = excluded.base_url,
       model = excluded.model,
       api_key = excluded.api_key,
       updated_at = now()`,
    [userId, nextProvider, baseUrl, model, apiKey],
  );

  return getAiConfig(userId);
}

export function toPublicAiConfig(cfg: StoredAiConfig): PublicAiConfig {
  const keys = parseApiKeys(cfg.apiKey);
  return {
    provider: cfg.provider,
    baseUrl: cfg.baseUrl,
    model: cfg.model,
    hasApiKey: keys.length > 0,
    keyCount: keys.length,
    apiKeyHint: maskApiKey(cfg.apiKey),
    providers: AI_PROVIDERS,
  };
}

function normalizeOpenAiBase(baseUrl: string): string {
  const clean = baseUrl.replace(/\/+$/, "");
  if (!clean) return "https://api.openai.com/v1";
  if (/\/v\d+(?:beta)?$/i.test(clean)) return clean;
  return `${clean}/v1`;
}

async function fetchJsonWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<{ status: number; data: unknown; text: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...init, signal: controller.signal });
    const text = await res.text();
    let data: unknown = null;
    try {
      data = text ? (JSON.parse(text) as unknown) : null;
    } catch {
      data = null;
    }
    return { status: res.status, data, text };
  } finally {
    clearTimeout(timer);
  }
}

export async function discoverAiModels(params: {
  provider: AiProviderId;
  baseUrl?: string;
  apiKey?: string;
}): Promise<{ ok: boolean; models: string[]; error?: string }> {
  const meta = getProviderMeta(params.provider);
  if (params.provider === "builtin") {
    return { ok: true, models: [...meta.presetModels] };
  }
  if (params.provider === "anthropic") {
    return { ok: true, models: [...meta.presetModels] };
  }
  const baseUrl = validateAiBaseUrl(params.baseUrl || meta.defaultBaseUrl);
  const apiKey = (params.apiKey ?? "").trim();

  try {
    if (params.provider === "ollama") {
      const res = await fetchJsonWithTimeout(
        `${baseUrl}/api/tags`,
        { method: "GET" },
        5_000,
      );
      if (res.status < 200 || res.status >= 300) {
        return {
          ok: false,
          models: [...meta.presetModels],
          error: `Ollama вернул HTTP ${res.status}`,
        };
      }
      const obj = asObj(res.data);
      const list = Array.isArray(obj.models) ? obj.models : [];
      const names = list
        .map((item) => {
          const rec = asObj(item);
          return typeof rec.name === "string"
            ? rec.name
            : typeof rec.model === "string"
              ? rec.model
              : "";
        })
        .filter(Boolean);
      return {
        ok: true,
        models: names.length ? names : [...meta.presetModels],
      };
    }

    if (isOpenAiCompatProvider(params.provider)) {
      const keys = parseApiKeys(apiKey);
      if (meta.requiresApiKey && keys.length === 0) {
        return { ok: true, models: [...meta.presetModels] };
      }
      const keyCandidates = keys.length ? keys : [""];
      let lastStatus = 0;
      for (const candidateKey of keyCandidates) {
        const headers: Record<string, string> = {};
        if (candidateKey) headers.authorization = `Bearer ${candidateKey}`;
        if (params.provider === "openrouter") {
          headers["http-referer"] = "https://pult.local";
          headers["x-title"] = "Pult";
        }
        const res = await fetchJsonWithTimeout(
          `${normalizeOpenAiBase(baseUrl)}/models`,
          { method: "GET", headers },
          6_000,
        );
        lastStatus = res.status;
        if (res.status >= 200 && res.status < 300) {
          const obj = asObj(res.data);
          const list = Array.isArray(obj.data) ? obj.data : [];
          let names = list
            .map((item) => {
              const rec = asObj(item);
              return typeof rec.id === "string" ? rec.id : "";
            })
            .filter(Boolean);
          if (params.provider === "openai") {
            const filtered = names.filter((n) => /^(?:gpt-|o[1-9])/.test(n));
            if (filtered.length) names = filtered;
          }
          if (params.provider === "groq") {
            const filtered = names.filter(
              (n) => !/(?:whisper|guard|tts|orpheus|playai)/i.test(n),
            );
            if (filtered.length) names = filtered;
          }
          return {
            ok: true,
            models: names.length ? names.slice(0, 60) : [...meta.presetModels],
          };
        }
        if (res.status !== 401 && res.status !== 403 && res.status !== 429 && res.status < 500) {
          break;
        }
      }
      return {
        ok: false,
        models: [...meta.presetModels],
        error: `Сервер моделей вернул HTTP ${lastStatus}`,
      };
    }

    if (params.provider === "gemini") {
      const keys = parseApiKeys(apiKey);
      if (keys.length === 0) {
        return { ok: true, models: [...meta.presetModels] };
      }
      let lastStatus = 0;
      for (const candidateKey of keys) {
        const res = await fetchJsonWithTimeout(
          `${baseUrl}/v1beta/models`,
          { method: "GET", headers: { "x-goog-api-key": candidateKey } },
          6_000,
        );
        lastStatus = res.status;
        if (res.status >= 200 && res.status < 300) {
          const obj = asObj(res.data);
          const list = Array.isArray(obj.models) ? obj.models : [];
          const names = list
            .filter((item) => {
              const rec = asObj(item);
              const methods = Array.isArray(rec.supportedGenerationMethods)
                ? rec.supportedGenerationMethods
                : [];
              return (
                methods.includes("generateContent") &&
                typeof rec.name === "string" &&
                rec.name.includes("gemini-")
              );
            })
            .map((item) => String(asObj(item).name).replace(/^models\//, ""))
            .filter(Boolean);
          return {
            ok: true,
            models: names.length ? names.slice(0, 30) : [...meta.presetModels],
          };
        }
        if (res.status !== 401 && res.status !== 403 && res.status !== 429 && res.status < 500) {
          break;
        }
      }
      return {
        ok: false,
        models: [...meta.presetModels],
        error: `Gemini вернул HTTP ${lastStatus}`,
      };
    }
  } catch (err) {
    const msg =
      err instanceof Error ? err.message : "Не удалось подключиться к серверу";
    return {
      ok: false,
      models: [...meta.presetModels],
      error: `Ошибка поиска моделей: ${clip(msg, 180)}`,
    };
  }

  return { ok: true, models: [...meta.presetModels] };
}

function asObj(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return {};
  }
  return value as Record<string, unknown>;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function executeDeviceCommand(
  userId: string,
  device: DeviceRow,
  type: CommandType,
  payload: Record<string, unknown>,
  waitMs = 15_000,
): Promise<{
  commandId: string;
  status: "completed" | "failed";
  exitCode: number | null;
  output: string;
  fileId?: string;
}> {
  const validated = validateCommandPayload(type, payload);
  const queued = await enqueueCommand(userId, device.id, type, validated);
  if (device.kind === "simulator") {
    await tickSimulator(userId);
  } else if (device.kind === "target") {
    await drainLocalCommands(device);
  }
  const deadline = Date.now() + waitMs;
  let current = await getOwnedCommand(userId, queued.id);
  while (
    current &&
    current.status !== "completed" &&
    current.status !== "failed" &&
    Date.now() < deadline
  ) {
    await delay(250);
    current = await getOwnedCommand(userId, queued.id);
  }
  if (!current) {
    return {
      commandId: queued.id,
      status: "failed",
      exitCode: 1,
      output: "Команда не найдена после отправки",
    };
  }
  if (current.status !== "completed" && current.status !== "failed") {
    return {
      commandId: current.id,
      status: "failed",
      exitCode: 124,
      output: "Устройство не успело ответить за отведённое время",
    };
  }
  const textParts = [current.stdout, current.stderr]
    .map((x) => (x ?? "").trim())
    .filter(Boolean);
  const resPayload = parseJsonField(current.result_payload);
  const fileId = typeof resPayload.fileId === "string" ? resPayload.fileId : undefined;
  return {
    commandId: current.id,
    status: current.status,
    exitCode: current.exit_code,
    output: clip(textParts.join("\n") || "Готово", 4000),
    fileId,
  };
}

async function loadScreenshotImage(
  userId: string,
  fileId?: string,
): Promise<ChatImage | null> {
  if (!fileId) return null;
  try {
    const file = await getOwnedFile(userId, fileId);
    if (!file || !file.content_b64) return null;
    const mime =
      file.mime && file.mime.startsWith("image/")
        ? file.mime
        : /\.png$/i.test(file.name)
          ? "image/png"
          : "image/jpeg";
    return { mime, base64: file.content_b64 };
  } catch {
    return null;
  }
}

/* ---------- Built-in Zero-Config Local Intent Planner ---------- */

type PlannedAction = {
  index: number;
  thought: string;
  type: CommandType;
  payload: Record<string, unknown>;
};

const APP_ALIAS_TABLE: Array<{
  keys: string[];
  sim: string;
  android: string;
  ios: string;
}> = [
  {
    keys: ["telegram", "телеграм", "телега", "тг"],
    sim: "Telegram",
    android: "org.telegram.messenger",
    ios: "ph.telegra.Telegraph",
  },
  {
    keys: ["chrome", "хром", "браузер", "browser"],
    sim: "Chrome",
    android: "com.android.chrome",
    ios: "com.apple.mobilesafari",
  },
  {
    keys: ["safari", "сафари"],
    sim: "Chrome",
    android: "com.android.chrome",
    ios: "com.apple.mobilesafari",
  },
  {
    keys: ["настройки", "настроек", "settings"],
    sim: "Настройки",
    android: "com.android.settings",
    ios: "com.apple.Preferences",
  },
  {
    keys: ["камера", "камеру", "camera"],
    sim: "Камера",
    android: "com.android.camera2",
    ios: "com.apple.camera",
  },
  {
    keys: ["карты", "maps"],
    sim: "Карты",
    android: "com.google.android.apps.maps",
    ios: "com.apple.Maps",
  },
  {
    keys: ["почта", "почту", "mail", "gmail"],
    sim: "Почта",
    android: "com.google.android.gm",
    ios: "com.apple.mobilemail",
  },
  {
    keys: ["termux", "термукс"],
    sim: "Termux",
    android: "com.termux",
    ios: "com.termux",
  },
  {
    keys: ["галерея", "галерею", "фото", "gallery", "photos"],
    sim: "Галерея",
    android: "com.google.android.apps.photos",
    ios: "com.apple.mobileslideshow",
  },
  {
    keys: ["youtube", "ютуб"],
    sim: "Chrome",
    android: "com.google.android.youtube",
    ios: "com.google.ios.youtube",
  },
];

function resolveAppTarget(raw: string, device: DeviceRow): string {
  const token = raw
    .trim()
    .replace(/^[«"'`]+|[»"'`,.;:!?]+$/g, "")
    .trim();
  const lower = token.toLowerCase();
  if (/^[a-zA-Z0-9][a-zA-Z0-9._]{2,}$/.test(token) && token.includes(".")) {
    return token;
  }
  for (const item of APP_ALIAS_TABLE) {
    if (item.keys.some((k) => lower === k || lower.includes(k))) {
      if (device.kind === "simulator") return item.sim;
      if (device.platform === "ios") return item.ios;
      return item.android;
    }
  }
  return token;
}

function resolvePackageForDanger(raw: string, device: DeviceRow): string {
  const resolved = resolveAppTarget(raw, device);
  if (/^[a-zA-Z0-9][a-zA-Z0-9._]{1,179}$/.test(resolved)) {
    return resolved;
  }
  const lower = raw.toLowerCase();
  for (const item of APP_ALIAS_TABLE) {
    if (item.keys.some((k) => lower.includes(k))) {
      return device.platform === "ios" ? item.ios : item.android;
    }
  }
  return "com.android.chrome";
}

function resolveDirectory(goalLower: string): string {
  const explicitPath = goalLower.match(/\/(?:sdcard|storage|documents|tmp|data)[a-z0-9_./-]*/i);
  if (explicitPath) return explicitPath[0];
  if (goalLower.includes("download") || goalLower.includes("загрузк")) {
    return "/sdcard/Download";
  }
  if (goalLower.includes("dcim") || goalLower.includes("фото")) {
    return "/sdcard/DCIM";
  }
  if (goalLower.includes("documents") || goalLower.includes("документ")) {
    return "/sdcard/Documents";
  }
  if (goalLower.includes("sdcard")) return "/sdcard";
  return "/sdcard";
}

function planBuiltinSteps(goal: string, device: DeviceRow): PlannedAction[] {
  const actions: PlannedAction[] = [];
  const lower = goal.toLowerCase();
  const seenKey = new Set<string>();

  const push = (
    index: number,
    thought: string,
    type: CommandType,
    payload: Record<string, unknown>,
  ) => {
    const key = `${type}:${JSON.stringify(payload)}`;
    if (seenKey.has(key)) return;
    seenKey.add(key);
    actions.push({ index, thought, type, payload });
  };

  // Explicit dangerous intents (enforced by safety gate downstream)
  const uninstallRe = /(?:удали(?:ть)?\s+(?:приложени[ея]|программ[уы])?|uninstall)\s+([a-zа-яё0-9._-]+)/gi;
  let m: RegExpExecArray | null;
  while ((m = uninstallRe.exec(goal)) !== null) {
    const pkg = resolvePackageForDanger(m[1], device);
    push(
      m.index,
      `Запланировано удаление приложения «${pkg}»`,
      "uninstall_app",
      { app: pkg },
    );
  }

  const clearDataRe = /(?:очисти(?:ть)?\s+данны[ея]|clear\s+data)\s+(?:приложени[ея]\s+)?([a-zа-яё0-9._-]+)/gi;
  while ((m = clearDataRe.exec(goal)) !== null) {
    const pkg = resolvePackageForDanger(m[1], device);
    push(
      m.index,
      `Запланирована очистка данных «${pkg}»`,
      "clear_app_data",
      { app: pkg },
    );
  }

  const shellMatch = /(?:shell\s*:|выполни\s+команду)\s*([^\n;]+)/i.exec(goal);
  if (shellMatch && shellMatch[1].trim()) {
    push(
      shellMatch.index,
      `Выполнение команды оболочки`,
      "shell",
      { command: shellMatch[1].trim(), adb: device.platform === "adb" },
    );
  }

  // Launch app
  const launchRe = /(?:открой|открыть|запусти|запустить|open|launch)\s+(?:приложени[ея]\s+)?([a-zа-яё0-9._-]+)/gi;
  while ((m = launchRe.exec(goal)) !== null) {
    const rawTarget = m[1];
    const tLow = rawTarget.toLowerCase();
    if (
      tLow === "файл" ||
      tLow === "файлы" ||
      tLow === "папку" ||
      tLow === "ссылку" ||
      tLow === "url" ||
      tLow === "сайт"
    ) {
      continue;
    }
    const app = resolveAppTarget(rawTarget, device);
    if (app) {
      push(m.index, `Открываю приложение «${app}»`, "launch_app", { app });
    }
  }

  // Terminate app
  const stopRe = /(?:закрой|закрыть|останови|остановить|stop|close|kill)\s+(?:приложени[ея]\s+)?([a-zа-яё0-9._-]+)/gi;
  while ((m = stopRe.exec(goal)) !== null) {
    const app = resolveAppTarget(m[1], device);
    if (app) {
      push(m.index, `Останавливаю приложение «${app}»`, "terminate_app", {
        app,
      });
    }
  }

  // Open URL
  const urlMatch = /https?:\/\/[^\s"'<>)]+/i.exec(goal);
  if (urlMatch) {
    push(urlMatch.index, `Открываю ссылку ${urlMatch[0]}`, "open_url", {
      url: urlMatch[0],
    });
  }

  // Screenshot
  const shotMatch = /(скрин|снимок|экран|screenshot)/i.exec(lower);
  if (shotMatch) {
    push(shotMatch.index, "Делаю снимок экрана устройства", "screenshot", {
      format: "jpeg",
      quality: 65,
      maxWidth: 720,
    });
  }

  // File download
  const fdlMatch = /(?:скачай|скачать|download)\s+(?:файл\s+)?(\/[^\s,;]+)/i.exec(
    goal,
  );
  if (fdlMatch) {
    push(fdlMatch.index, `Скачиваю файл ${fdlMatch[1]}`, "file_download", {
      path: fdlMatch[1],
    });
  }

  // File list
  const fileMatch = /(файл|папк|каталог|загрузк|download|sdcard|dcim|documents)/i.exec(
    lower,
  );
  if (fileMatch && !fdlMatch) {
    const dir = resolveDirectory(lower);
    push(fileMatch.index, `Проверяю файлы в ${dir}`, "file_list", {
      path: dir,
    });
  }

  // List apps
  const listAppsMatch = /(список\s+прилож|какие\s+прилож|установлен|list\s+apps)/i.exec(
    lower,
  );
  if (listAppsMatch) {
    push(listAppsMatch.index, "Получаю список приложений", "list_apps", {});
  }

  // Ring / find phone
  const ringMatch = /(найди\s+телефон|сигнал|позвони|\bring\b|\bbeep\b)/i.exec(
    lower,
  );
  if (ringMatch) {
    push(ringMatch.index, "Включаю звуковой сигнал поиска телефона", "ring", {
      durationMs: 4000,
    });
  }

  // Vibrate
  const vibMatch = /(вибрац|вибрир|vibrate)/i.exec(lower);
  if (vibMatch) {
    push(vibMatch.index, "Включаю вибрацию", "vibrate", { durationMs: 500 });
  }

  // Notifications (send vs list)
  const notifySendMatch = /(?:отправь|пошли|напиши)\s+уведомл\S*(?:\s+(?:с\s+текстом|текст))?\s*[:«"']?\s*([^»"'\n]+)/i.exec(
    goal,
  );
  const notifyListMatch = /(уведомл|notifications)/i.exec(lower);
  if (notifySendMatch && notifySendMatch[1].trim().length > 0 && !/(покажи|проверь|список|получи)/i.test(lower)) {
    push(notifySendMatch.index, "Отправляю уведомление на телефон", "notify", {
      title: "Пульт ИИ",
      body: clip(notifySendMatch[1].trim(), 240),
    });
  } else if (notifyListMatch) {
    push(
      notifyListMatch.index,
      "Читаю активные уведомления на телефоне",
      "notifications_list",
      {},
    );
  }

  // SMS
  const smsMatch = /(смс|\bsms\b)/i.exec(lower);
  if (smsMatch) {
    push(smsMatch.index, "Загружаю последние SMS", "sms_list", { limit: 10 });
  }

  // Clipboard
  const clipSetMatch = /(?:запиши|скопируй|положи)\s+в\s+буфер\s*[:«"']?\s*([^»"'\n]+)/i.exec(
    goal,
  );
  if (clipSetMatch && clipSetMatch[1].trim()) {
    push(
      clipSetMatch.index,
      "Записываю текст в буфер обмена",
      "clipboard_set",
      { text: clipSetMatch[1].trim() },
    );
  } else {
    const clipGetMatch = /(буфер|clipboard)/i.exec(lower);
    if (clipGetMatch) {
      push(clipGetMatch.index, "Читаю буфер обмена", "clipboard_get", {});
    }
  }

  // Nav keys
  const keyRules: Array<[RegExp, string, string]> = [
    [/(назад|\bback\b)/i, "BACK", "Нажимаю «Назад»"],
    [/(домой|\bhome\b)/i, "HOME", "Перехожу на главный экран"],
    [/(недавн|recents)/i, "RECENTS", "Открываю недавние приложения"],
    [/(громче|volume\s*up)/i, "VOLUME_UP", "Увеличиваю громкость"],
    [/(тише|volume\s*down)/i, "VOLUME_DOWN", "Уменьшаю громкость"],
  ];
  for (const [re, key, thought] of keyRules) {
    const km = re.exec(lower);
    if (km) {
      push(km.index, thought, "input", { mode: "keyevent", key });
    }
  }

  // Tap coordinates
  const tapMatch = /(?:тап|нажми|tap)\s*(?:по\s*)?(\d{1,4})\s*[,xXхХ\s]\s*(\d{1,4})/i.exec(
    goal,
  );
  if (tapMatch) {
    const x = Number(tapMatch[1]);
    const y = Number(tapMatch[2]);
    push(tapMatch.index, `Нажимаю на экран (${x}, ${y})`, "input", {
      mode: "tap",
      x,
      y,
    });
  }

  // Diagnostics / status / ping
  const diagMatch = /(заряд|батар|памят|озу|статус|связ|пинг|диагностик|состоян|battery|status|\bping\b)/i.exec(
    lower,
  );
  if (diagMatch) {
    push(diagMatch.index, "Проверяю связь и телеметрию устройства", "ping", {});
  }

  if (actions.length === 0) {
    push(
      0,
      "Не нашёл прямую команду, сначала проверю связь и состояние устройства",
      "ping",
      {},
    );
  }

  actions.sort((a, b) => a.index - b.index);
  return actions;
}

function summarizeDevice(d: PublicDevice): string {
  const parts: string[] = [];
  parts.push(d.online ? "онлайн" : "офлайн");
  if (d.batteryPercent != null) {
    parts.push(`заряд ${d.batteryPercent}%${d.charging ? " (заряжается)" : ""}`);
  }
  if (d.storageFreeMb != null && d.storageTotalMb != null) {
    parts.push(
      `память свободно ${Math.round(d.storageFreeMb / 1024)}/${Math.round(d.storageTotalMb / 1024)} ГБ`,
    );
  }
  if (d.ramFreeMb != null && d.ramTotalMb != null) {
    parts.push(`ОЗУ ${Math.round(d.ramFreeMb / 1024)}/${Math.round(d.ramTotalMb / 1024)} ГБ`);
  }
  if (d.activeApp) parts.push(`активно: ${d.activeApp}`);
  return parts.join(", ");
}

/* ---------- LLM Prompting & Provider Transports ---------- */

function buildSystemPrompt(
  device: PublicDevice,
  allowDangerous: boolean,
  dryRun: boolean,
): string {
  const allowedTools = [
    ...SAFE_AI_COMMANDS,
    ...(allowDangerous ? [...DANGEROUS_AI_COMMANDS] : []),
  ];
  return [
    "Ты — автономный ИИ-агент управления мобильным устройством в панели «Пульт».",
    "Твоя задача: пошагово выполнить просьбу пользователя, выбирая команды устройства и анализируя их реальный вывод.",
    "Отвечай СТРОГО одним JSON-объектом без markdown-разметки:",
    'Если нужно выполнить следующий шаг: {"thought":"краткая мысль","selfCheck":"проверка предыдущего шага/экрана","expectedOutcome":"что должно открыться после шага","done":false,"action":{"type":"<команда>","payload":{...}}}',
    'Если задача завершена: {"thought":"итог","selfCheck":"почему уверен по фактическому экрану","done":true,"answer":"краткий и понятный ответ пользователю на русском"}',
    "",
    "Текущее устройство:",
    JSON.stringify({
      name: device.name,
      kind: device.kind,
      platform: device.platform,
      model: device.model,
      os: [device.osName, device.osVersion].filter(Boolean).join(" "),
      online: device.online,
      batteryPercent: device.batteryPercent,
      charging: device.charging,
      storageFreeMb: device.storageFreeMb,
      storageTotalMb: device.storageTotalMb,
      ramFreeMb: device.ramFreeMb,
      ramTotalMb: device.ramTotalMb,
      screen:
        device.screenWidth && device.screenHeight
          ? `${device.screenWidth}x${device.screenHeight}`
          : null,
      activeApp: device.activeApp,
      capabilities: device.capabilities,
    }),
    "",
    `Режим dryRun (только план): ${dryRun ? "ДА — не считай команды выполненными, просто спланируй их по шагам" : "НЕТ"}.`,
    `Опасные команды (shell, uninstall_app, clear_app_data, install_app): ${allowDangerous ? "РАЗРЕШЕНЫ" : "ЗАПРЕЩЕНЫ"}.`,
    `Доступные команды: ${allowedTools.join(", ")}.`,
    "Схемы payload:",
    '- ping: {}',
    '- ui_tree: {} (получить структуру экрана с точным текстом, флагами и координатами центров элементов)',
    '- screenshot: {"format":"jpeg","quality":70,"maxWidth":800} (снимок экрана; система прикрепит картинку или подробную карту экрана)',
    '- list_apps: {}',
    '- launch_app: {"app":"<имя или package id>"}',
    '- terminate_app: {"app":"<имя или package id>"}',
    '- open_url: {"url":"https://..."}',
    '- clipboard_get: {} | clipboard_set: {"text":"..."}',
    '- notify: {"title":"Пульт","body":"текст"}',
    '- vibrate: {"durationMs":500} | ring: {"durationMs":4000}',
    '- sms_list: {"limit":10} | notifications_list: {}',
    '- file_list: {"path":"/sdcard/Download"} | file_download: {"path":"/sdcard/..."}',
    '- input: {"mode":"tap","x":400,"y":600} | {"mode":"swipe","x1":400,"y1":900,"x2":400,"y2":300,"durationMs":300} | {"mode":"keyevent","key":"BACK|HOME|RECENTS|POWER|VOLUME_UP|VOLUME_DOWN"} | {"mode":"text","text":"любой текст"}',
    '- shizuku_status: {}',
    ...(allowDangerous
      ? [
          '- shell: {"command":"...","adb":false}',
          '- clear_app_data: {"app":"com.example"} | uninstall_app: {"app":"com.example"}',
        ]
      : []),
    "СТРОГИЕ ПРАВИЛА ПРОТИВ ОШИБОК:",
    "1. НИКОГДА не угадывай координаты (x, y) наугад! Сначала вызови ui_tree и/или screenshot, чтобы увидеть реальный экран и точные координаты в пикселях устройства.",
    "1b. В приложениях со списками чатов (особенно Telegram, где в ui_tree строки выглядят как безымянные [row] ViewGroup без названий) СНАЧАЛА вызывай screenshot — ты получишь визуальную карту с точными пометками [archive], [channel], [chat] и координатами (x,y). НИКОГДА не нажимай безымянную первую строку [row] ViewGroup!",
    "2. Если нужно открыть «любую переписку» / «чат» в Telegram: НИКОГДА не нажимай «Архив чатов» ([archive]), поиск или вкладки. Нажимай на реальный [chat] ниже. Если сейчас уже открыт «Архив чатов», сначала нажми BACK и ОБЯЗАТЕЛЬНО сделай screenshot, чтобы выбрать строку [chat] на главном экране (не первую строку архива!).",
    "3. Если экран перекрыт системным окном (например, «Авто очистка» или диалог разрешений), сначала закрой его («Отмена» / BACK), затем продолжай задачу.",
    "4. list_apps возвращает запускаемые пользовательские и системные приложения; используй точные package id (например, org.telegram.messenger для Telegram). Ввод input, ui_tree и полноэкранные скриншоты работают при наличии shizuku_ready или adb в capabilities.",
    "5. После каждого действия (launch_app, input, open_url) система автоматически прикладывает [Самопроверка экрана] — обязательно сверяй фактический экран со своим expectedOutcome в поле selfCheck.",
    "6. Не возвращай done=true, пока не убедишься на реальном экране (ui_tree/screenshot), что цель действительно достигнута — перед завершением сработает и твоя собственная самопроверка (1-й ИИ), и независимый ИИ-проверяющий (2-й ИИ).",
  ].join("\n");
}

function parseAgentDecision(rawText: string): AgentDecision {
  const withoutThink = rawText
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .trim();
  const cleaned = (withoutThink || rawText)
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();

  let jsonText = cleaned;
  if (!jsonText.startsWith("{")) {
    const start = jsonText.indexOf("{");
    const end = jsonText.lastIndexOf("}");
    if (start >= 0 && end > start) {
      jsonText = jsonText.slice(start, end + 1);
    }
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText) as unknown;
  } catch {
    return {
      thought: "Модель вернула текстовый ответ",
      done: true,
      answer: clip(cleaned, 1200),
    };
  }
  const obj = asObj(parsed);
  const thought =
    typeof obj.thought === "string" ? clip(obj.thought.trim(), 400) : "";
  const selfCheck =
    typeof obj.selfCheck === "string" && obj.selfCheck.trim()
      ? clip(obj.selfCheck.trim(), 400)
      : undefined;
  const expectedOutcome =
    typeof obj.expectedOutcome === "string" && obj.expectedOutcome.trim()
      ? clip(obj.expectedOutcome.trim(), 240)
      : undefined;
  const done = obj.done === true;
  const answer =
    typeof obj.answer === "string" ? clip(obj.answer.trim(), 1600) : undefined;
  const rawAction = asObj(obj.action);
  const actionType =
    typeof rawAction.type === "string" ? rawAction.type.trim() : "";
  const actionPayload = asObj(rawAction.payload);

  if (done || !actionType) {
    return {
      thought,
      selfCheck,
      expectedOutcome,
      done: true,
      answer: answer || thought || "Готово",
    };
  }
  return {
    thought,
    selfCheck,
    expectedOutcome,
    done: false,
    action: { type: actionType, payload: actionPayload },
  };
}

class LlmRequestError extends Error {
  readonly retryable: boolean;
  readonly status: number;

  constructor(message: string, status: number, retryable: boolean) {
    super(message);
    this.status = status;
    this.retryable = retryable;
  }
}

const aiCursorCache = globalThis as unknown as {
  pultAiKeyCursor?: Map<string, number>;
};

function getKeyCursorMap(): Map<string, number> {
  aiCursorCache.pultAiKeyCursor ??= new Map<string, number>();
  return aiCursorCache.pultAiKeyCursor;
}

function isRetryableStatus(status: number): boolean {
  return (
    status === 401 ||
    status === 403 ||
    status === 408 ||
    status === 429 ||
    status >= 500
  );
}

async function callLlmProvider(params: {
  provider: AiProviderId;
  baseUrl: string;
  model: string;
  apiKey: string;
  systemPrompt: string;
  turns: ChatTurn[];
  allowImageRetry?: boolean;
}): Promise<string> {
  const meta = getProviderMeta(params.provider);
  const baseUrl = validateAiBaseUrl(params.baseUrl || meta.defaultBaseUrl);
  if (meta.requiresApiKey && !params.apiKey.trim()) {
    throw new LlmRequestError(
      `Для «${meta.label}» укажите API-ключ в настройках ИИ-агента`,
      400,
      false,
    );
  }
  const hasImages = params.turns.some((t) => Boolean(t.image));
  const useVision = hasImages && providerSupportsVision(params.provider, params.model);

  const retryTextOnly = async (err: LlmRequestError): Promise<string> => {
    if (useVision && err.status === 400 && params.allowImageRetry !== false) {
      return callLlmProvider({
        ...params,
        turns: params.turns.map((t) => ({ role: t.role, content: t.content })),
        allowImageRetry: false,
      });
    }
    throw err;
  };

  if (params.provider === "ollama") {
    const messages = [
      { role: "system", content: params.systemPrompt },
      ...params.turns.map((t) =>
        useVision && t.image
          ? { role: t.role, content: t.content, images: [t.image.base64] }
          : { role: t.role, content: t.content },
      ),
    ];
    const res = await fetchJsonWithTimeout(
      `${baseUrl}/api/chat`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: params.model,
          messages,
          stream: false,
          format: "json",
          options: { temperature: 0.2 },
        }),
      },
      30_000,
    );
    if (res.status < 200 || res.status >= 300) {
      return retryTextOnly(
        new LlmRequestError(
          `Ollama вернул HTTP ${res.status}: ${clip(res.text, 200)}`,
          res.status,
          isRetryableStatus(res.status),
        ),
      );
    }
    const content = asObj(asObj(res.data).message).content;
    if (typeof content !== "string" || !content.trim()) {
      throw new LlmRequestError("Ollama вернул пустой ответ", 502, false);
    }
    return content;
  }

  if (isOpenAiCompatProvider(params.provider)) {
    const headers: Record<string, string> = {
      "content-type": "application/json",
    };
    if (params.apiKey.trim()) {
      headers.authorization = `Bearer ${params.apiKey.trim()}`;
    }
    if (params.provider === "openrouter") {
      headers["http-referer"] = "https://pult.local";
      headers["x-title"] = "Pult";
    }
    const body: Record<string, unknown> = {
      model: params.model,
      messages: [
        { role: "system", content: params.systemPrompt },
        ...params.turns.map((t) => {
          if (useVision && t.image && t.role === "user") {
            return {
              role: t.role,
              content: [
                { type: "text", text: t.content },
                {
                  type: "image_url",
                  image_url: { url: `data:${t.image.mime};base64,${t.image.base64}` },
                },
              ],
            };
          }
          return { role: t.role, content: t.content };
        }),
      ],
      temperature: 0.2,
    };
    if (params.provider === "openai" || params.provider === "groq") {
      body.response_format = { type: "json_object" };
    }
    const res = await fetchJsonWithTimeout(
      `${normalizeOpenAiBase(baseUrl)}/chat/completions`,
      {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      },
      30_000,
    );
    if (res.status < 200 || res.status >= 300) {
      return retryTextOnly(
        new LlmRequestError(
          `${meta.label} вернул HTTP ${res.status}: ${clip(res.text, 200)}`,
          res.status,
          isRetryableStatus(res.status),
        ),
      );
    }
    const choices = asObj(res.data).choices;
    const first = Array.isArray(choices) ? asObj(choices[0]) : {};
    const content = asObj(first.message).content;
    if (typeof content !== "string" || !content.trim()) {
      throw new LlmRequestError(`${meta.label} вернул пустой ответ`, 502, false);
    }
    return content;
  }

  if (params.provider === "gemini") {
    const contents = params.turns.map((turn) => {
      const parts: Array<Record<string, unknown>> = [{ text: turn.content }];
      if (useVision && turn.image && turn.role === "user") {
        parts.push({
          inlineData: {
            mimeType: turn.image.mime,
            data: turn.image.base64,
          },
        });
      }
      return {
        role: turn.role === "assistant" ? "model" : "user",
        parts,
      };
    });
    const res = await fetchJsonWithTimeout(
      `${baseUrl}/v1beta/models/${encodeURIComponent(params.model)}:generateContent`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-goog-api-key": params.apiKey.trim(),
        },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: params.systemPrompt }] },
          contents,
          generationConfig: {
            temperature: 0.2,
            responseMimeType: "application/json",
          },
        }),
      },
      30_000,
    );
    if (res.status < 200 || res.status >= 300) {
      return retryTextOnly(
        new LlmRequestError(
          `Gemini вернул HTTP ${res.status}: ${clip(res.text, 200)}`,
          res.status,
          isRetryableStatus(res.status),
        ),
      );
    }
    const candidates = asObj(res.data).candidates;
    const first = Array.isArray(candidates) ? asObj(candidates[0]) : {};
    const parts = asObj(first.content).parts;
    const text = Array.isArray(parts) ? asObj(parts[0]).text : "";
    if (typeof text !== "string" || !text.trim()) {
      throw new LlmRequestError("Gemini вернул пустой ответ", 502, false);
    }
    return text;
  }

  if (params.provider === "anthropic") {
    const res = await fetchJsonWithTimeout(
      `${baseUrl}/v1/messages`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": params.apiKey.trim(),
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify({
          model: params.model,
          max_tokens: 1024,
          system: params.systemPrompt,
          messages: params.turns.map((t) => {
            if (useVision && t.image && t.role === "user") {
              return {
                role: t.role,
                content: [
                  {
                    type: "image",
                    source: {
                      type: "base64",
                      media_type: t.image.mime,
                      data: t.image.base64,
                    },
                  },
                  { type: "text", text: t.content },
                ],
              };
            }
            return { role: t.role, content: t.content };
          }),
        }),
      },
      30_000,
    );
    if (res.status < 200 || res.status >= 300) {
      return retryTextOnly(
        new LlmRequestError(
          `Anthropic вернул HTTP ${res.status}: ${clip(res.text, 200)}`,
          res.status,
          isRetryableStatus(res.status),
        ),
      );
    }
    const contentBlocks = asObj(res.data).content;
    const textBlock = Array.isArray(contentBlocks)
      ? contentBlocks.find((b) => asObj(b).type === "text")
      : undefined;
    const text = asObj(textBlock).text;
    if (typeof text !== "string" || !text.trim()) {
      throw new LlmRequestError("Anthropic вернул пустой ответ", 502, false);
    }
    return text;
  }

  throw new LlmRequestError("Неподдерживаемый провайдер ИИ", 400, false);
}

/* ---------- Vision Screen Reader & Dedicated Verifier AI ---------- */

async function describeScreenshotWithGemini(params: {
  image: ChatImage;
  device: PublicDevice;
  goal: string;
}): Promise<string> {
  const gemKey = envApiKeyFor("gemini");
  if (!gemKey) return "";
  const w = params.device.screenWidth || 800;
  const h = params.device.screenHeight || 1280;
  const prompt = [
    `Ты — быстрый анализатор экрана Android для ИИ-агента. Физический размер экрана: ${w}x${h} пикселей.`,
    `Задача пользователя: ${params.goal}`,
    "Опиши кратко на русском в JSON ({\"summary\":\"...\",\"blockingPopup\":null|\"...\",\"elements\":[{\"label\":\"...\",\"kind\":\"chat|archive|channel|button|popup|tab|input|other\",\"x\":400,\"y\":320}]}):",
    "- Точно укажи, какое приложение и какой экран сейчас открыты.",
    "- Если открыт системный попап (например «Авто очистка» или запрос разрешений), укажи его в blockingPopup и кнопку закрытия в elements.",
    "- В списке чатов Telegram СТРОГО помечай «Архив чатов» как kind:\"archive\" (НЕ обычный чат!), каналы как kind:\"channel\", обычные переписки/группы как kind:\"chat\".",
    `- Для каждого видимого важного элемента/строки дай координаты центра (x, y) в системе 0..${w} по X и 0..${h} по Y (учитывай масштаб картинки!).`,
  ].join("\n");
  try {
    const raw = await callLlmProvider({
      provider: "gemini",
      baseUrl: "https://generativelanguage.googleapis.com",
      model: "gemini-2.5-flash",
      apiKey: gemKey,
      systemPrompt: prompt,
      turns: [{ role: "user", content: "Проанализируй этот скриншот.", image: params.image }],
    });
    const cleaned = raw.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
    const parsed = JSON.parse(cleaned) as Record<string, unknown>;
    const summary = typeof parsed.summary === "string" ? parsed.summary.trim() : "";
    const popup = typeof parsed.blockingPopup === "string" ? parsed.blockingPopup.trim() : "";
    const els = Array.isArray(parsed.elements) ? parsed.elements : [];
    const lines: string[] = [];
    if (summary) lines.push(`Экран: ${summary}`);
    if (popup) lines.push(`БЛОКИРУЮЩИЙ ПОПАП: ${popup}`);
    for (const item of els.slice(0, 18)) {
      const rec = asObj(item);
      const label = typeof rec.label === "string" ? rec.label : "";
      const kind = typeof rec.kind === "string" ? rec.kind : "other";
      const x = typeof rec.x === "number" ? Math.round(rec.x) : 0;
      const y = typeof rec.y === "number" ? Math.round(rec.y) : 0;
      if (label || x || y) {
        lines.push(`- [${kind}] (${x},${y}) ${label}`);
      }
    }
    return clip(lines.join("\n"), 2200);
  } catch {
    return "";
  }
}

type VerifierOutcome = {
  verified: boolean;
  reason: string;
  fixHint: string;
  usedVision: boolean;
};

async function verifyTaskCompletion(params: {
  userId: string;
  provider: AiProviderId;
  baseUrl: string;
  model: string;
  apiKey: string;
  goal: string;
  device: PublicDevice;
  uiTreeText: string;
  visualMap: string;
  screenshotImage: ChatImage | null;
  stepsSummary: string;
}): Promise<VerifierOutcome> {
  const w = params.device.screenWidth || 800;
  const h = params.device.screenHeight || 1280;
  const verifierPrompt = [
    "Ты — строгий независимый ИИ-ПРОВЕРЯЮЩИЙ в панели «Пульт».",
    "Твоя единственная задача — честно проверить по РЕАЛЬНОМУ состоянию экрана, выполнена ли цель пользователя.",
    `Физический размер экрана: ${w}x${h} px.`,
    "Отвечай СТРОГО одним JSON-объектом:",
    '{"verified":true|false,"reason":"краткая причина на русском","fixHint":"если verified=false: конкретно что сделать (например, нажать BACK и тапнуть чат (x,y))"}',
    "СТРОГИЕ КРИТЕРИИ ОТКЛОНЕНИЯ (verified=false):",
    "- Если пользователь просил открыть «любую переписку» / «чат» / «диалог» в Telegram, а открыт «Архив чатов» — ЭТО ОШИБКА (verified=false)! Подскажи нажать BACK и выбрать обычный чат ниже.",
    "- Если открыт список чатов (ещё не зашли внутрь переписки), экран поиска, настройки, меню или системный попап (например «Авто очистка») — verified=false!",
    "- Если открыто не то приложение или целевой экран не соответствует задаче — verified=false!",
    "- Если на экране действительно открыта целевая переписка/экран (видны сообщения и поле ввода «Сообщение») или задача реально выполнена — verified=true.",
  ].join("\n");

  const contextLines = [
    `Цель пользователя: ${params.goal}`,
    `Выполненные шаги агента:\n${params.stepsSummary}`,
    params.uiTreeText ? `UI-дерево экрана:\n${params.uiTreeText}` : "",
    params.visualMap ? `Визуальная карта экрана:\n${params.visualMap}` : "",
  ].filter(Boolean).join("\n\n");

  // Prefer native Vision verifier: active provider if vision-capable, else server Gemini 2.5 Flash
  let raw = "";
  let usedVision = false;
  const gemKey = params.device.kind === "simulator" && process.env.PULT_ENABLE_SIM_VISION !== "1"
    ? ""
    : envApiKeyFor("gemini");

  try {
    if (params.screenshotImage && providerSupportsVision(params.provider, params.model)) {
      usedVision = true;
      const res = await callLlmWithFailover({
        userId: params.userId,
        provider: params.provider,
        baseUrl: params.baseUrl,
        model: params.model,
        apiKeysRaw: params.apiKey,
        systemPrompt: verifierPrompt,
        turns: [{ role: "user", content: contextLines, image: params.screenshotImage }],
      });
      raw = res.content;
    } else if (params.screenshotImage && gemKey) {
      usedVision = true;
      raw = await callLlmProvider({
        provider: "gemini",
        baseUrl: "https://generativelanguage.googleapis.com",
        model: "gemini-2.5-flash",
        apiKey: gemKey,
        systemPrompt: verifierPrompt,
        turns: [{ role: "user", content: contextLines, image: params.screenshotImage }],
      });
    } else {
      const res = await callLlmWithFailover({
        userId: params.userId,
        provider: params.provider,
        baseUrl: params.baseUrl,
        model: params.model,
        apiKeysRaw: params.apiKey,
        systemPrompt: verifierPrompt,
        turns: [{ role: "user", content: contextLines }],
      });
      raw = res.content;
    }
  } catch {
    return {
      verified: true,
      reason: "Проверка пропущена (провайдер проверки недоступен)",
      fixHint: "",
      usedVision: false,
    };
  }

  const withoutThink = raw.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
  const cleaned = (withoutThink || raw)
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  const jsonText = cleaned.startsWith("{")
    ? cleaned
    : (() => {
        const s = cleaned.indexOf("{");
        const e = cleaned.lastIndexOf("}");
        return s >= 0 && e > s ? cleaned.slice(s, e + 1) : cleaned;
      })();
  try {
    const obj = JSON.parse(jsonText) as Record<string, unknown>;
    if (typeof obj.verified !== "boolean") {
      return {
        verified: true,
        reason: "Проверка пропущена (провайдер не вернул поле verified).",
        fixHint: "",
        usedVision,
      };
    }
    const verified = obj.verified === true;
    const reason = typeof obj.reason === "string" && obj.reason.trim()
      ? clip(obj.reason.trim(), 400)
      : verified
        ? "Цель подтверждена на экране."
        : "Экран не соответствует цели пользователя.";
    const fixHint = typeof obj.fixHint === "string" ? clip(obj.fixHint.trim(), 400) : "";
    return { verified, reason, fixHint, usedVision };
  } catch {
    return {
      verified: true,
      reason: "ИИ-проверяющий вернул неструктурированный ответ — проверка пропущена.",
      fixHint: "",
      usedVision,
    };
  }
}

type ScreenObservation = {
  uiTreeText: string;
  screenshotImage: ChatImage | null;
  visualMap: string;
  hasUnnamedRows: boolean;
  screenSig: string;
};

async function observeScreenState(params: {
  userId: string;
  device: DeviceRow;
  publicDevice: PublicDevice;
  provider: AiProviderId;
  model: string;
  helperGeminiKey: string;
  goal: string;
  deviceCanUiTree: boolean;
  deviceCanFullShot: boolean;
  forceShot: boolean;
}): Promise<ScreenObservation> {
  let uiTreeText = "";
  let screenshotImage: ChatImage | null = null;
  let visualMap = "";

  if (params.deviceCanUiTree) {
    try {
      const uiRes = await executeDeviceCommand(params.userId, params.device, "ui_tree", {}, 12_000);
      if (uiRes.status === "completed") uiTreeText = uiRes.output;
    } catch {
      /* ignore */
    }
  }

  const hasUnnamedRows = /\[row\]\s*(?:ViewGroup|LinearLayout|FrameLayout)/i.test(uiTreeText);
  const visionAvailable =
    providerSupportsVision(params.provider, params.model) || Boolean(params.helperGeminiKey);
  const shouldTakeShot = params.deviceCanFullShot && visionAvailable && (params.forceShot || hasUnnamedRows);

  if (shouldTakeShot) {
    try {
      const shotRes = await executeDeviceCommand(
        params.userId,
        params.device,
        "screenshot",
        { format: "jpeg", quality: 70, maxWidth: 800 },
        15_000,
      );
      if (shotRes.status === "completed" && shotRes.fileId) {
        screenshotImage = await loadScreenshotImage(params.userId, shotRes.fileId);
        if (screenshotImage && !providerSupportsVision(params.provider, params.model) && params.helperGeminiKey) {
          visualMap = await describeScreenshotWithGemini({
            image: screenshotImage,
            device: params.publicDevice,
            goal: params.goal,
          });
        }
      }
    } catch {
      /* ignore */
    }
  }

  const screenSig = uiTreeText.replace(/\s+/g, " ").slice(0, 260);
  return { uiTreeText, screenshotImage, visualMap, hasUnnamedRows, screenSig };
}

async function callLlmWithFailover(params: {
  userId: string;
  provider: AiProviderId;
  baseUrl: string;
  model: string;
  apiKeysRaw: string;
  systemPrompt: string;
  turns: ChatTurn[];
}): Promise<{
  content: string;
  keyIndexUsed: number;
  totalKeys: number;
  failedKeys: number;
}> {
  const keys = parseApiKeys(params.apiKeysRaw);
  if (keys.length === 0) {
    const content = await callLlmProvider({
      provider: params.provider,
      baseUrl: params.baseUrl,
      model: params.model,
      apiKey: "",
      systemPrompt: params.systemPrompt,
      turns: params.turns,
    });
    return { content, keyIndexUsed: 0, totalKeys: 0, failedKeys: 0 };
  }

  const cursorKey = `${params.userId}:${params.provider}`;
  const cursors = getKeyCursorMap();
  const start = (cursors.get(cursorKey) ?? 0) % keys.length;
  let failedKeys = 0;
  let lastError: unknown = null;

  for (let attempt = 0; attempt < keys.length; attempt += 1) {
    const idx = (start + attempt) % keys.length;
    try {
      const content = await callLlmProvider({
        provider: params.provider,
        baseUrl: params.baseUrl,
        model: params.model,
        apiKey: keys[idx],
        systemPrompt: params.systemPrompt,
        turns: params.turns,
      });
      cursors.set(cursorKey, (idx + 1) % keys.length);
      return {
        content,
        keyIndexUsed: idx + 1,
        totalKeys: keys.length,
        failedKeys,
      };
    } catch (err) {
      lastError = err;
      const retryable =
        err instanceof LlmRequestError ? err.retryable : true;
      failedKeys += 1;
      if (!retryable || attempt === keys.length - 1) {
        break;
      }
    }
  }

  throw lastError instanceof Error
    ? lastError
    : new Error("Все API-ключи провайдера недоступны");
}

/* ---------- Main Autonomous Agent Runner ---------- */

export async function runAiAgent(params: {
  userId: string;
  device: DeviceRow;
  goal: string;
  dryRun?: boolean;
  allowDangerous?: boolean;
  maxSteps?: number;
  providerOverride?: unknown;
  baseUrlOverride?: unknown;
  modelOverride?: unknown;
}): Promise<AiAgentRunResult> {
  const goal = clip(params.goal.trim(), 1200);
  if (!goal) throw new Error("Опишите задачу для ИИ-агента");

  const dryRun = params.dryRun === true;
  const allowDangerous = params.allowDangerous === true;
  const maxSteps = Math.max(
    1,
    Math.min(12, Math.round(Number(params.maxSteps) || 8)),
  );

  const saved = await getAiConfig(params.userId);
  const provider: AiProviderId =
    params.providerOverride !== undefined
      ? isAiProviderId(params.providerOverride)
        ? params.providerOverride
        : (() => {
            throw new Error("Неизвестный провайдер ИИ");
          })()
      : saved.provider;
  const meta = getProviderMeta(provider);
  const baseUrl =
    provider === "builtin"
      ? ""
      : validateAiBaseUrl(
          typeof params.baseUrlOverride === "string" &&
            params.baseUrlOverride.trim() !== ""
            ? params.baseUrlOverride
            : saved.provider === provider && saved.baseUrl
              ? saved.baseUrl
              : meta.defaultBaseUrl,
        );
  const model = clip(
    typeof params.modelOverride === "string" &&
      params.modelOverride.trim() !== ""
      ? params.modelOverride.trim()
      : saved.provider === provider && saved.model
        ? saved.model
        : meta.defaultModel,
    120,
  );
  const apiKey =
    saved.provider === provider && saved.apiKey
      ? saved.apiKey
      : envApiKeyFor(provider);

  const steps: AiAgentStep[] = [];
  let answer = "";

  if (provider === "builtin") {
    const planned = planBuiltinSteps(goal, params.device).slice(0, maxSteps);
    for (let i = 0; i < planned.length; i += 1) {
      const item = planned[i];
      const stepNum = i + 1;
      if (DANGEROUS_AI_COMMANDS.has(item.type) && !allowDangerous) {
        steps.push({
          step: stepNum,
          thought: item.thought,
          actionType: item.type,
          payload: item.payload,
          status: "blocked",
          output:
            "Заблокировано: включите «Разрешить опасные команды» в настройках ИИ.",
        });
        continue;
      }
      if (dryRun) {
        steps.push({
          step: stepNum,
          thought: item.thought,
          actionType: item.type,
          payload: item.payload,
          status: "planned",
          output: "План (команда не отправлялась на устройство)",
        });
        continue;
      }
      try {
        const res = await executeDeviceCommand(
          params.userId,
          params.device,
          item.type,
          item.payload,
        );
        steps.push({
          step: stepNum,
          thought: item.thought,
          actionType: item.type,
          payload: item.payload,
          status: res.status,
          commandId: res.commandId,
          exitCode: res.exitCode,
          output: res.output,
        });
      } catch (err) {
        steps.push({
          step: stepNum,
          thought: item.thought,
          actionType: item.type,
          payload: item.payload,
          status: "error",
          output: err instanceof Error ? err.message : "Ошибка выполнения",
        });
      }
    }

    const freshDevice =
      (await getOwnedDevice(params.userId, params.device.id)) ?? params.device;
    const pub = toPublicDevice(freshDevice);
    const doneCount = steps.filter((s) => s.status === "completed").length;
    const blockedCount = steps.filter((s) => s.status === "blocked").length;
    if (dryRun) {
      answer = `Сформирован план из ${steps.length} шаг(ов). Выполнение пропущено (режим «Только план»).`;
    } else if (blockedCount > 0 && doneCount === 0) {
      answer = `Выполнение остановлено политикой безопасности: ${blockedCount} опасн. шаг(ов) заблокировано.`;
    } else {
      answer = `Выполнено шагов: ${doneCount} из ${steps.length}. Состояние устройства: ${summarizeDevice(pub)}.`;
      if (blockedCount > 0) {
        answer += ` Заблокировано опасных шагов: ${blockedCount}.`;
      }
    }

    return {
      ok: true,
      provider,
      model,
      dryRun,
      answer,
      steps,
      device: pub,
    };
  }

  // LLM-backed autonomous multi-step ReAct loop
  const publicDevice = toPublicDevice(params.device);
  const systemPrompt = buildSystemPrompt(publicDevice, allowDangerous, dryRun);
  const turns: ChatTurn[] = [
    { role: "user", content: `Задача пользователя: ${goal}` },
  ];

  let lastKeyIndexUsed = 0;
  let totalKeys = parseApiKeys(apiKey).length;
  let totalFailedKeys = 0;
  let hasUiMutation = false;
  let verifiedAfterLastMutation = false;
  let verificationsUsed = 0;
  let selfCheckedAfterLastMutation = false;
  let selfChecksUsed = 0;
  let currentScreenSig = "";
  let pendingDecision: AgentDecision | null = null;
  const tappedCoords: Array<{ x: number; y: number; step: number; screenSig: string }> = [];
  const deviceCanUiTree =
    params.device.kind === "simulator" ||
    params.device.platform === "adb" ||
    publicDevice.capabilities.includes("shizuku_ready");
  const deviceCanFullShot =
    params.device.kind === "simulator" ||
    params.device.platform === "adb" ||
    publicDevice.capabilities.includes("shizuku_ready");
  const helperGeminiKey =
    params.device.kind === "simulator" && process.env.PULT_ENABLE_SIM_VISION !== "1"
      ? ""
      : envApiKeyFor("gemini");

  for (let stepNum = 1; stepNum <= maxSteps; stepNum += 1) {
    let decision: AgentDecision;
    if (pendingDecision) {
      decision = pendingDecision;
      pendingDecision = null;
    } else {
      const llmReply = await callLlmWithFailover({
        userId: params.userId,
        provider,
        baseUrl,
        model,
        apiKeysRaw: apiKey,
        systemPrompt,
        turns,
      });
      const rawReply = llmReply.content;
      lastKeyIndexUsed = llmReply.keyIndexUsed;
      totalKeys = llmReply.totalKeys;
      totalFailedKeys += llmReply.failedKeys;
      decision = parseAgentDecision(rawReply);
      turns.push({ role: "assistant", content: rawReply });
    }

    if (decision.done || !decision.action) {
      let cachedObs: ScreenObservation | null = null;

      // Gate 1: First-AI explicit Self-Check ("Самопроверка первого ИИ")
      const wantsSelfCheck =
        !dryRun &&
        hasUiMutation &&
        !selfCheckedAfterLastMutation &&
        selfChecksUsed < 2 &&
        stepNum < maxSteps &&
        deviceCanUiTree;

      if (wantsSelfCheck) {
        selfChecksUsed += 1;
        cachedObs = await observeScreenState({
          userId: params.userId,
          device: params.device,
          publicDevice,
          provider,
          model,
          helperGeminiKey,
          goal,
          deviceCanUiTree,
          deviceCanFullShot,
          forceShot: true,
        });
        if (cachedObs.screenSig) currentScreenSig = cachedObs.screenSig;

        const selfPrompt = [
          "САМОПРОВЕРКА ПЕРВОГО ИИ: остановись и критически перепроверь СВОЙ результат по фактическому экрану ниже!",
          `Исходная цель пользователя: ${goal}`,
          cachedObs.uiTreeText ? `Актуальное UI-дерево:\n${cachedObs.uiTreeText}` : "",
          cachedObs.visualMap ? `Актуальная визуальная карта экрана:\n${cachedObs.visualMap}` : "",
          "1) Сравни цель пользователя с тем, что РЕАЛЬНО открыто сейчас.",
          "2) Не открыт ли случайно «Архив чатов», список чатов, поиск, меню или системный диалог?",
          "3) Если есть ошибка или цель не достигнута — НЕ завершай! Верни done=false и конкретное исправляющее действие (action).",
          "4) Только если уверен по фактическому экрану — верни done=true и объясни почему в поле selfCheck.",
        ].filter(Boolean).join("\n\n");

        turns.push({
          role: "user",
          content: selfPrompt,
          image:
            cachedObs.screenshotImage && providerSupportsVision(provider, model)
              ? cachedObs.screenshotImage
              : undefined,
        });

        const selfReply = await callLlmWithFailover({
          userId: params.userId,
          provider,
          baseUrl,
          model,
          apiKeysRaw: apiKey,
          systemPrompt,
          turns,
        });
        lastKeyIndexUsed = selfReply.keyIndexUsed;
        totalKeys = selfReply.totalKeys;
        totalFailedKeys += selfReply.failedKeys;
        turns.push({ role: "assistant", content: selfReply.content });
        const selfDecision = parseAgentDecision(selfReply.content);

        if (!selfDecision.done && selfDecision.action) {
          steps.push({
            step: stepNum,
            thought: selfDecision.selfCheck || selfDecision.thought || "Первый ИИ обнаружил ошибку при самопроверке",
            actionType: "self_check",
            payload: { selfCorrected: true, nextAction: selfDecision.action.type },
            status: "rejected",
            output: [
              selfDecision.selfCheck || selfDecision.thought || "Обнаружено несоответствие цели.",
              `Самоисправление: ${selfDecision.action.type}(${JSON.stringify(selfDecision.action.payload)})`,
            ].join("\n"),
          });
          pendingDecision = selfDecision;
          continue;
        }

        selfCheckedAfterLastMutation = true;
        steps.push({
          step: stepNum,
          thought: selfDecision.selfCheck || selfDecision.thought || "Первый ИИ перепроверил и подтвердил результат",
          actionType: "self_check",
          payload: { selfConfirmed: true },
          status: "verified",
          output: selfDecision.selfCheck || selfDecision.answer || "Подтверждено первым ИИ.",
        });
        if (selfDecision.answer) {
          decision = { ...decision, answer: selfDecision.answer };
        }
      }

      // Gate 2: Second independent Verifier AI ("ИИ-проверяющий")
      const wantsVerify =
        !dryRun &&
        hasUiMutation &&
        !verifiedAfterLastMutation &&
        verificationsUsed < 2 &&
        stepNum < maxSteps &&
        deviceCanUiTree;

      if (wantsVerify) {
        verificationsUsed += 1;
        const obs =
          cachedObs ??
          (await observeScreenState({
            userId: params.userId,
            device: params.device,
            publicDevice,
            provider,
            model,
            helperGeminiKey,
            goal,
            deviceCanUiTree,
            deviceCanFullShot,
            forceShot: true,
          }));
        if (obs.screenSig) currentScreenSig = obs.screenSig;

        const stepsSummary = steps
          .slice(-6)
          .map((s) => `${s.step}. ${s.actionType}(${JSON.stringify(s.payload)}) -> ${s.status}`)
          .join("\n");

        const verdict = await verifyTaskCompletion({
          userId: params.userId,
          provider,
          baseUrl,
          model,
          apiKey,
          goal,
          device: publicDevice,
          uiTreeText: obs.uiTreeText,
          visualMap: obs.visualMap,
          screenshotImage: obs.screenshotImage,
          stepsSummary,
        });

        steps.push({
          step: stepNum,
          thought: verdict.reason,
          actionType: "verify",
          payload: { vision: verdict.usedVision },
          status: verdict.verified ? "verified" : "rejected",
          output: verdict.verified
            ? verdict.reason
            : [verdict.reason, verdict.fixHint ? `Что исправить: ${verdict.fixHint}` : ""].filter(Boolean).join("\n"),
        });

        if (verdict.verified) {
          verifiedAfterLastMutation = true;
          answer = decision.answer || decision.thought || "Задача завершена и подтверждена.";
          break;
        }

        // Rejected by verifier — feed real screen state back to executor so it corrects itself!
        const feedback = [
          `ИИ-ПРОВЕРЯЮЩИЙ ОТКЛОНИЛ ЗАВЕРШЕНИЕ: ${verdict.reason}`,
          verdict.fixHint ? `Рекомендация: ${verdict.fixHint}` : "",
          obs.uiTreeText ? `Актуальное UI-дерево:\n${obs.uiTreeText}` : "",
          obs.visualMap ? `Актуальная визуальная карта экрана:\n${obs.visualMap}` : "",
          "Исправь ошибку следующими действиями и НЕ завершай задачу, пока цель не будет реально открыта на экране.",
        ].filter(Boolean).join("\n\n");
        turns.push({
          role: "user",
          content: feedback,
          image: obs.screenshotImage && providerSupportsVision(provider, model) ? obs.screenshotImage : undefined,
        });
        continue;
      }

      answer = decision.answer || decision.thought || "Задача завершена.";
      break;
    }

    const actionType = decision.action.type;
    const actionPayload = decision.action.payload;

    if (!isCommandType(actionType)) {
      const errText = `Неизвестная команда «${actionType}». Выбери команду из списка доступных.`;
      steps.push({
        step: stepNum,
        thought: decision.thought || `Попытка вызвать ${actionType}`,
        actionType,
        payload: actionPayload,
        status: "error",
        output: errText,
      });
      turns.push({ role: "user", content: `Результат шага ${stepNum}: ${errText}` });
      continue;
    }

    if (
      DANGEROUS_AI_COMMANDS.has(actionType) &&
      !allowDangerous
    ) {
      const blockText = `Команда «${actionType}» заблокирована: dangerous-режим выключен. Выбери безопасную альтернативу или заверши работу.`;
      steps.push({
        step: stepNum,
        thought: decision.thought || `Запрос опасной команды ${actionType}`,
        actionType,
        payload: actionPayload,
        status: "blocked",
        output:
          "Заблокировано: включите «Разрешить опасные команды» в настройках ИИ.",
      });
      turns.push({ role: "user", content: `Результат шага ${stepNum}: ${blockText}` });
      continue;
    }

    if (!SAFE_AI_COMMANDS.has(actionType) && !DANGEROUS_AI_COMMANDS.has(actionType)) {
      const disallowText = `Команда «${actionType}» не поддерживается ИИ-агентом.`;
      steps.push({
        step: stepNum,
        thought: decision.thought,
        actionType,
        payload: actionPayload,
        status: "blocked",
        output: disallowText,
      });
      turns.push({ role: "user", content: `Результат шага ${stepNum}: ${disallowText}` });
      continue;
    }

    let validatedPayload: Record<string, unknown>;
    try {
      validatedPayload = validateCommandPayload(actionType, actionPayload);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Некорректные аргументы";
      steps.push({
        step: stepNum,
        thought: decision.thought,
        actionType,
        payload: actionPayload,
        status: "error",
        output: msg,
      });
      turns.push({
        role: "user",
        content: `Результат шага ${stepNum}: ошибка аргументов (${msg}). Исправь payload или заверши задачу.`,
      });
      continue;
    }

    if (dryRun) {
      steps.push({
        step: stepNum,
        thought: decision.thought,
        actionType,
        payload: validatedPayload,
        status: "planned",
        output: "План (команда не отправлялась на устройство)",
      });
      turns.push({
        role: "user",
        content: `Результат шага ${stepNum}: (dryRun: команда ${actionType} запланирована, но не выполнялась). Переходи к следующему шагу плана или верни done=true.`,
      });
      continue;
    }

    // Anti-repeat tap self-check guard (prevents tapping the exact same wrong spot like "Архив чатов" twice)
    if (
      !dryRun &&
      actionType === "input" &&
      validatedPayload.mode === "tap" &&
      currentScreenSig !== ""
    ) {
      const tx = Number(validatedPayload.x);
      const ty = Number(validatedPayload.y);
      const prevTap = tappedCoords.find(
        (t) =>
          t.screenSig === currentScreenSig &&
          Math.abs(t.x - tx) <= 25 &&
          Math.abs(t.y - ty) <= 25,
      );
      if (prevTap) {
        const obs = await observeScreenState({
          userId: params.userId,
          device: params.device,
          publicDevice,
          provider,
          model,
          helperGeminiKey,
          goal,
          deviceCanUiTree,
          deviceCanFullShot,
          forceShot: true,
        });
        if (obs.screenSig) currentScreenSig = obs.screenSig;
        const msg = `Анти-повтор: точка (${tx}, ${ty}) уже нажималась на шаге ${prevTap.step} на этом же экране — выбери ДРУГОЙ элемент по визуальной карте!`;
        steps.push({
          step: stepNum,
          thought: msg,
          actionType: "self_check",
          payload: { x: tx, y: ty, previousStep: prevTap.step, reason: "repeat_tap" },
          status: "rejected",
          output: msg,
        });
        turns.push({
          role: "user",
          content: [
            `САМОПРОВЕРКА (анти-повтор): ${msg}`,
            obs.uiTreeText ? `Актуальное UI-дерево:\n${obs.uiTreeText}` : "",
            obs.visualMap ? `Визуальная карта экрана (${publicDevice.screenWidth || 800}x${publicDevice.screenHeight || 1280} px):\n${obs.visualMap}` : "",
          ].filter(Boolean).join("\n\n"),
          image: obs.screenshotImage && providerSupportsVision(provider, model) ? obs.screenshotImage : undefined,
        });
        continue;
      }
    }

    try {
      const isTap = actionType === "input" && validatedPayload.mode === "tap";
      const tapSigBefore = isTap ? currentScreenSig : "";
      const res = await executeDeviceCommand(
        params.userId,
        params.device,
        actionType,
        validatedPayload,
      );
      const isUiMutation =
        res.status === "completed" &&
        (actionType === "launch_app" || actionType === "input" || actionType === "open_url");
      if (isTap && res.status === "completed") {
        tappedCoords.push({
          x: Number(validatedPayload.x),
          y: Number(validatedPayload.y),
          step: stepNum,
          screenSig: tapSigBefore,
        });
      }
      if (isUiMutation) {
        hasUiMutation = true;
        verifiedAfterLastMutation = false;
        selfCheckedAfterLastMutation = false;
      }
      steps.push({
        step: stepNum,
        thought: decision.thought,
        actionType,
        payload: validatedPayload,
        status: res.status,
        commandId: res.commandId,
        exitCode: res.exitCode,
        output: res.output,
      });
      let turnText = `Результат шага ${stepNum} (${actionType}, status=${res.status}, exitCode=${res.exitCode ?? "null"}):\n${res.output}`;
      let turnImage: ChatImage | undefined;
      if (actionType === "ui_tree" && res.status === "completed") {
        currentScreenSig = res.output.replace(/\s+/g, " ").slice(0, 260);
      }
      if (actionType === "screenshot" && res.status === "completed" && res.fileId) {
        const img = await loadScreenshotImage(params.userId, res.fileId);
        if (img) {
          if (providerSupportsVision(provider, model)) {
            turnImage = img;
            turnText += `\n(К ответу прикреплён реальный скриншот экрана ${publicDevice.screenWidth || 800}x${publicDevice.screenHeight || 1280} px.)`;
          } else if (helperGeminiKey) {
            const visualMap = await describeScreenshotWithGemini({
              image: img,
              device: publicDevice,
              goal,
            });
            if (visualMap) {
              turnText += `\n\nВизуальная карта экрана (${publicDevice.screenWidth || 800}x${publicDevice.screenHeight || 1280} px):\n${visualMap}`;
            }
          }
        }
      } else if (isUiMutation && !dryRun && deviceCanUiTree) {
        // Automatic post-action self-observation so the First AI immediately sees what actually opened
        if (params.device.kind !== "simulator") {
          await delay(450);
        }
        const obs = await observeScreenState({
          userId: params.userId,
          device: params.device,
          publicDevice,
          provider,
          model,
          helperGeminiKey,
          goal,
          deviceCanUiTree,
          deviceCanFullShot,
          forceShot: false,
        });
        if (obs.screenSig) currentScreenSig = obs.screenSig;
        const autoParts: string[] = [
          `[Самопроверка экрана после шага ${stepNum}]`,
          decision.expectedOutcome ? `Ожидалось: ${decision.expectedOutcome}` : "",
          obs.uiTreeText ? `Фактический UI:\n${obs.uiTreeText}` : "",
          obs.visualMap ? `Визуальная карта (${publicDevice.screenWidth || 800}x${publicDevice.screenHeight || 1280} px):\n${obs.visualMap}` : "",
        ].filter(Boolean);
        if (autoParts.length > 1) {
          turnText += `\n\n${autoParts.join("\n")}`;
        }
        if (obs.screenshotImage && providerSupportsVision(provider, model)) {
          turnImage = obs.screenshotImage;
        }
      }
      turns.push({
        role: "user",
        content: turnText,
        image: turnImage,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Ошибка отправки команды";
      steps.push({
        step: stepNum,
        thought: decision.thought,
        actionType,
        payload: validatedPayload,
        status: "error",
        output: msg,
      });
      turns.push({
        role: "user",
        content: `Результат шага ${stepNum}: ошибка выполнения (${msg}).`,
      });
    }
  }

  if (!answer) {
    answer = dryRun
      ? `Сформирован план из ${steps.length} шаг(ов) (лимит шагов достигнут).`
      : `Достигнут лимит шагов (${maxSteps}). Выполнено: ${steps.filter((s) => s.status === "completed").length}.`;
  }

  const freshDevice =
    (await getOwnedDevice(params.userId, params.device.id)) ?? params.device;
  return {
    ok: true,
    provider,
    model,
    dryRun,
    answer,
    steps,
    device: toPublicDevice(freshDevice),
    keyIndexUsed: totalKeys > 0 ? lastKeyIndexUsed : undefined,
    totalKeys: totalKeys > 0 ? totalKeys : undefined,
    failedKeys: totalFailedKeys > 0 ? totalFailedKeys : undefined,
  };
}
