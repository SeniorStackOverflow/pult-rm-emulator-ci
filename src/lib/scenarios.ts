import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { asBool, asInt, asRecord, asString } from "./validate";

export const MAX_SCENARIOS = 100;
export const MAX_STEPS = 50;
export const MAX_RUNS_KEPT = 200;

export const TRIGGER_TYPES = [
  "device.online",
  "device.offline",
  "notification.received",
  "clipboard.changed",
  "battery.threshold",
  "network.changed",
  "app.foreground_changed",
  "command.finished",
  "schedule.interval",
  "manual",
  "webhook",
] as const;

export const CONDITION_OPS = [
  "equals",
  "not_equals",
  "contains",
  "not_contains",
  "regex",
  "gt",
  "lt",
  "exists",
] as const;

export const STEP_TYPES = [
  "shell",
  "tap",
  "swipe",
  "keyevent",
  "input_text",
  "launch_app",
  "open_url",
  "screenshot",
  "toast",
  "notify",
  "vibrate",
  "ring",
  "clipboard_set",
  "clipboard_get",
  "wake_app",
  "wait",
  "if",
  "set_var",
  "retry",
  "http_webhook",
  "run_scenario",
  "send_email",
  "send_telegram",
  "send_discord_slack",
  "send_sms",
  "cross_device",
  "save_note",
  "write_file",
  "ai_task",
] as const;

export type TriggerType = (typeof TRIGGER_TYPES)[number];
export type ConditionOp = (typeof CONDITION_OPS)[number];
export type StepType = (typeof STEP_TYPES)[number];

export type ScenarioCondition = {
  field: string;
  operator: ConditionOp;
  value: string;
};

export type ScenarioStep = {
  id: string;
  type: StepType;
  enabled: boolean;
  timeoutMs: number;
  config: Record<string, unknown>;
  thenSteps: ScenarioStep[];
  elseSteps: ScenarioStep[];
};

export type ScenarioDefinition = {
  targetMode: "all" | "devices" | "platform";
  deviceIds: string[];
  platform: "" | "android" | "ios";
  cooldownSec: number;
  maxRunsPerHour: number;
  windowStart: string;
  windowEnd: string;
  utcOffsetMin: number;
  trigger: {
    type: TriggerType;
    package: string;
    packageMode: "contains" | "exact";
    title: string;
    text: string;
    textMode: "contains" | "regex";
    sender: string;
    batteryOp: "lt" | "gt";
    batteryPercent: number;
    charging: "" | "changed" | "true" | "false";
    network: string;
    app: string;
    appMode: "exact" | "regex";
    commandType: string;
    exitOk: "" | "ok" | "fail";
    stdout: string;
    everyMin: number;
    dailyAt: string;
  };
  conditionMode: "and" | "or";
  conditions: ScenarioCondition[];
  steps: ScenarioStep[];
};

export type ScenarioTemplate = {
  id: string;
  name: string;
  description: string;
  definition: ScenarioDefinition;
};

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const FIELD_RE = /^[a-zA-Z][a-zA-Z0-9_.]{0,60}$/;

function blankTrigger(type: TriggerType = "manual"): ScenarioDefinition["trigger"] {
  return {
    type,
    package: "",
    packageMode: "contains",
    title: "",
    text: "",
    textMode: "contains",
    sender: "",
    batteryOp: "lt",
    batteryPercent: 15,
    charging: "",
    network: "",
    app: "",
    appMode: "exact",
    commandType: "",
    exitOk: "",
    stdout: "",
    everyMin: 15,
    dailyAt: "",
  };
}

export function emptyDefinition(): ScenarioDefinition {
  return {
    targetMode: "all",
    deviceIds: [],
    platform: "",
    cooldownSec: 30,
    maxRunsPerHour: 20,
    windowStart: "",
    windowEnd: "",
    utcOffsetMin: 0,
    trigger: blankTrigger("manual"),
    conditionMode: "and",
    conditions: [],
    steps: [],
  };
}

function asTime(value: unknown): string {
  const text = asString(value, 5).trim();
  return TIME_RE.test(text) ? text : "";
}

function safeRegex(pattern: string): string {
  const text = pattern.trim().slice(0, 80);
  if (!text) return "";
  if (/(\.\*){3,}|(\+.*){4,}|\([^)]*[+*][^)]*\)[+*]/.test(text)) {
    throw new Error("Слишком сложное регулярное выражение");
  }
  try {
    new RegExp(text);
  } catch {
    throw new Error("Некорректное регулярное выражение");
  }
  return text;
}

function parseStep(value: unknown, depth: number, counter: { n: number }): ScenarioStep {
  if (depth > 3) throw new Error("Слишком глубокая вложенность блоков");
  const row = asRecord(value);
  const type = asString(row.type, 40) as StepType;
  if (!(STEP_TYPES as readonly string[]).includes(type)) throw new Error("Неизвестный блок действия");
  counter.n += 1;
  if (counter.n > MAX_STEPS) throw new Error("В сценарии больше 50 блоков");
  const config = asRecord(row.config);
  const clean: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(config).slice(0, 24)) {
    if (!/^[a-zA-Z][a-zA-Z0-9_]{0,40}$/.test(key)) continue;
    if (typeof item === "string") clean[key] = item.slice(0, 2000);
    else if (typeof item === "number" && Number.isFinite(item)) clean[key] = item;
    else if (typeof item === "boolean") clean[key] = item;
    else if (item && typeof item === "object" && !Array.isArray(item)) {
      const nested: Record<string, string> = {};
      for (const [nestedKey, nestedValue] of Object.entries(item as Record<string, unknown>).slice(0, 12)) {
        if (typeof nestedValue === "string") nested[nestedKey.slice(0, 40)] = nestedValue.slice(0, 500);
      }
      clean[key] = nested;
    }
  }
  const thenSteps = Array.isArray(row.thenSteps) ? row.thenSteps.map((item) => parseStep(item, depth + 1, counter)) : [];
  const elseSteps = Array.isArray(row.elseSteps) ? row.elseSteps.map((item) => parseStep(item, depth + 1, counter)) : [];
  return {
    id: asString(row.id, 40) || `step_${counter.n}`,
    type,
    enabled: asBool(row.enabled) ?? true,
    timeoutMs: asInt(row.timeoutMs, 1000, 60_000) ?? 20_000,
    config: clean,
    thenSteps,
    elseSteps,
  };
}

export function parseDefinition(value: unknown): ScenarioDefinition {
  const row = asRecord(value);
  const base = emptyDefinition();
  const targetMode = asString(row.targetMode, 20);
  base.targetMode = targetMode === "devices" || targetMode === "platform" ? targetMode : "all";
  base.deviceIds = Array.isArray(row.deviceIds)
    ? row.deviceIds.filter((item): item is string => typeof item === "string").map((item) => item.slice(0, 80)).slice(0, 20)
    : [];
  const platform = asString(row.platform, 12);
  base.platform = platform === "android" || platform === "ios" ? platform : "";
  base.cooldownSec = asInt(row.cooldownSec, 0, 86_400) ?? 30;
  base.maxRunsPerHour = asInt(row.maxRunsPerHour, 1, 120) ?? 20;
  base.windowStart = asTime(row.windowStart);
  base.windowEnd = asTime(row.windowEnd);
  base.utcOffsetMin = asInt(row.utcOffsetMin, -14 * 60, 14 * 60) ?? 0;
  const trigger = asRecord(row.trigger);
  const triggerType = asString(trigger.type, 40) as TriggerType;
  base.trigger = blankTrigger((TRIGGER_TYPES as readonly string[]).includes(triggerType) ? triggerType : "manual");
  base.trigger.package = asString(trigger.package, 180);
  base.trigger.packageMode = asString(trigger.packageMode, 12) === "exact" ? "exact" : "contains";
  base.trigger.title = asString(trigger.title, 180);
  base.trigger.text = asString(trigger.text, 180);
  base.trigger.textMode = asString(trigger.textMode, 12) === "regex" ? "regex" : "contains";
  if (base.trigger.textMode === "regex" && base.trigger.text) base.trigger.text = safeRegex(base.trigger.text);
  base.trigger.sender = asString(trigger.sender, 80);
  base.trigger.batteryOp = asString(trigger.batteryOp, 4) === "gt" ? "gt" : "lt";
  base.trigger.batteryPercent = asInt(trigger.batteryPercent, 0, 100) ?? 15;
  const charging = asString(trigger.charging, 12);
  base.trigger.charging = charging === "changed" || charging === "true" || charging === "false" ? charging : "";
  base.trigger.network = asString(trigger.network, 80);
  base.trigger.app = asString(trigger.app, 180);
  base.trigger.appMode = asString(trigger.appMode, 12) === "regex" ? "regex" : "exact";
  if (base.trigger.appMode === "regex" && base.trigger.app) base.trigger.app = safeRegex(base.trigger.app);
  base.trigger.commandType = asString(trigger.commandType, 40);
  const exitOk = asString(trigger.exitOk, 8);
  base.trigger.exitOk = exitOk === "ok" || exitOk === "fail" ? exitOk : "";
  base.trigger.stdout = asString(trigger.stdout, 80);
  if (base.trigger.stdout) base.trigger.stdout = safeRegex(base.trigger.stdout);
  base.trigger.everyMin = asInt(trigger.everyMin, 1, 24 * 60) ?? 15;
  base.trigger.dailyAt = asTime(trigger.dailyAt);
  base.conditionMode = asString(row.conditionMode, 4) === "or" ? "or" : "and";
  base.conditions = Array.isArray(row.conditions)
    ? row.conditions.slice(0, 12).map((item) => {
        const cond = asRecord(item);
        const operator = asString(cond.operator, 20) as ConditionOp;
        const field = asString(cond.field, 60);
        if (!FIELD_RE.test(field)) throw new Error("Некорректное поле условия");
        if (!(CONDITION_OPS as readonly string[]).includes(operator)) throw new Error("Неизвестный оператор условия");
        const condValue = asString(cond.value, 180);
        if (operator === "regex" && condValue) safeRegex(condValue);
        return { field, operator, value: condValue };
      })
    : [];
  const counter = { n: 0 };
  base.steps = Array.isArray(row.steps) ? row.steps.map((item) => parseStep(item, 0, counter)) : [];
  return base;
}

export function interpolate(template: string, vars: Record<string, string>): string {
  return template.replace(/\{\{\s*([a-zA-Z][a-zA-Z0-9_.]*)\s*\}\}/g, (_all, key: string) => vars[key] ?? "");
}

export function readPath(source: Record<string, string>, field: string): string {
  return source[field] ?? "";
}

export function matchCondition(actual: string, operator: ConditionOp, expected: string): boolean {
  if (operator === "exists") return actual.trim() !== "";
  if (operator === "equals") return actual === expected;
  if (operator === "not_equals") return actual !== expected;
  if (operator === "contains") return actual.includes(expected);
  if (operator === "not_contains") return !actual.includes(expected);
  if (operator === "gt") return Number(actual) > Number(expected);
  if (operator === "lt") return Number(actual) < Number(expected);
  if (operator === "regex") {
    try {
      return new RegExp(expected).test(actual.slice(0, 2000));
    } catch {
      return false;
    }
  }
  return false;
}

export function conditionsPass(mode: "and" | "or", conditions: ScenarioCondition[], vars: Record<string, string>): boolean {
  if (!conditions.length) return true;
  const results = conditions.map((item) => matchCondition(readPath(vars, item.field), item.operator, interpolate(item.value, vars)));
  return mode === "or" ? results.some(Boolean) : results.every(Boolean);
}

export function inActiveWindow(start: string, end: string, utcOffsetMin: number, now = new Date()): boolean {
  if (!start || !end) return true;
  const shifted = new Date(now.getTime() + utcOffsetMin * 60_000);
  const hhmm = `${String(shifted.getUTCHours()).padStart(2, "0")}:${String(shifted.getUTCMinutes()).padStart(2, "0")}`;
  if (start <= end) return hhmm >= start && hhmm <= end;
  return hhmm >= start || hhmm <= end;
}

function ipv4Private(ip: string): boolean {
  const parts = ip.split(".").map((part) => Number(part));
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part))) return true;
  const [a, b] = parts;
  if (a === 10 || a === 127 || a === 0 || a === 169 && b === 254) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a >= 224) return true;
  return false;
}

export function ipBlocked(ip: string): boolean {
  const host = ip.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "::1" || host === "::" || host.startsWith("fe80:") || host.startsWith("fc") || host.startsWith("fd")) return true;
  if (host.startsWith("::ffff:")) return ipBlocked(host.slice(7));
  if (isIP(host) === 4) return ipv4Private(host);
  return isIP(host) === 0;
}

export async function assertPublicHttpUrl(raw: string): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error("Некорректный URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("Разрешены только http и https");
  if (parsed.username || parsed.password) throw new Error("URL с учётными данными запрещён");
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host === "metadata.google.internal") {
    throw new Error("Адрес недоступен");
  }
  if (isIP(host)) {
    if (ipBlocked(host)) throw new Error("Адрес недоступен");
    return parsed;
  }
  const records = await lookup(host, { all: true });
  if (!records.length || records.some((item) => ipBlocked(item.address))) throw new Error("Адрес недоступен");
  return parsed;
}

export async function fetchPublicUrl(
  raw: string,
  init: { method: string; headers: Record<string, string>; body?: string },
): Promise<{ status: number; text: string }> {
  const url = await assertPublicHttpUrl(raw);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const response = await fetch(url, {
      method: init.method,
      headers: init.headers,
      body: init.body,
      redirect: "error",
      signal: controller.signal,
    });
    const text = (await response.text()).slice(0, 4000);
    return { status: response.status, text };
  } finally {
    clearTimeout(timer);
  }
}

function step(type: StepType, config: Record<string, unknown>, extra: Partial<ScenarioStep> = {}): ScenarioStep {
  return {
    id: `${type}_${Math.random().toString(16).slice(2, 8)}`,
    type,
    enabled: true,
    timeoutMs: 20_000,
    config,
    thenSteps: [],
    elseSteps: [],
    ...extra,
  };
}

export function scenarioTemplates(): ScenarioTemplate[] {
  const low = emptyDefinition();
  low.trigger = { ...blankTrigger("battery.threshold"), batteryOp: "lt", batteryPercent: 15 };
  low.cooldownSec = 600;
  low.steps = [
    step("notify", { title: "Пульт", body: "Низкий заряд: {{device.battery}}%" }),
    step("ring", { durationMs: 4000 }),
  ];

  const sms = emptyDefinition();
  sms.trigger = { ...blankTrigger("notification.received"), text: "\\b\\d{4,6}\\b", textMode: "regex" };
  sms.steps = [
    step("set_var", { name: "code", source: "{{event.text}}", pattern: "\\b\\d{4,6}\\b" }),
    step("clipboard_set", { text: "{{vars.code}}" }),
    step("notify", { title: "Код", body: "Код {{vars.code}} скопирован" }),
  ];

  const app = emptyDefinition();
  app.trigger = { ...blankTrigger("app.foreground_changed"), app: "", appMode: "exact" };
  app.steps = [step("screenshot", {}), step("wait", { ms: 1500 })];

  const online = emptyDefinition();
  online.trigger = blankTrigger("device.online");
  online.steps = [step("shell", { command: "echo scenario-online" }), step("screenshot", {})];

  const hook = emptyDefinition();
  hook.trigger = blankTrigger("webhook");
  hook.steps = [
    step("open_url", { url: "https://example.com" }),
    step("keyevent", { key: "POWER" }),
  ];

  const forward = emptyDefinition();
  forward.trigger = blankTrigger("notification.received");
  forward.steps = [
    step("send_email", { to: "owner@example.com", subject: "{{event.title}}", body: "{{event.text}}", includeScreenshot: false }),
    step("cross_device", { targetDeviceId: "", action: "clipboard_set", payload: "{{event.text}}" }),
    step("save_note", { title: "Уведомление", text: "{{device.name}}: {{event.text}}" }),
  ];

  const clipMail = emptyDefinition();
  clipMail.trigger = blankTrigger("clipboard.changed");
  clipMail.steps = [
    step("send_email", { to: "owner@example.com", subject: "Текст с {{device.name}}", body: "{{event.text}}", includeScreenshot: false }),
    step("save_note", { title: "Буфер {{device.name}}", text: "{{event.text}}" }),
  ];

  return [
    { id: "low-battery", name: "Низкий заряд (< 15%) → уведомление + сигнал", description: "Сообщает о низком заряде и подаёт сигнал.", definition: low },
    { id: "sms-code", name: "Код из SMS/уведомления → скопировать в буфер + лог", description: "Достаёт код из текста и кладёт его в буфер.", definition: sms },
    { id: "app-shot", name: "Открылось приложение → сделать скриншот + пауза", description: "Делает снимок, когда меняется приложение на экране.", definition: app },
    { id: "online-diag", name: "Устройство вышло онлайн → диагностика", description: "Когда устройство появляется в сети, выполняет проверку и снимок.", definition: online },
    { id: "webhook-wake", name: "Внешний Webhook → открыть URL и разбудить экран", description: "Внешний вызов открывает ссылку и нажимает питание.", definition: hook },
    { id: "notify-forward", name: "Уведомление с телефона → отправить на Email и скопировать на другое устройство", description: "Пересылает текст уведомления на почту и в буфер выбранного устройства.", definition: forward },
    { id: "clipboard-email", name: "Устройство скопировало/написало текст → отправить на Email и в заметки", description: "Отправляет новый текст из буфера устройства на почту и сохраняет заметку.", definition: clipMail },
  ];
}
