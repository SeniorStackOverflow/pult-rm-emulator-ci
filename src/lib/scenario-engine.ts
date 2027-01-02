import { drainLocalCommands } from "./host-tools";
import { hashToken, hashesEqual, newDeviceToken, newId } from "./ids";
import { tryDirectP2PCommand } from "./p2p";
import {
  assertPublicHttpUrl,
  conditionsPass,
  fetchPublicUrl,
  inActiveWindow,
  interpolate,
  matchCondition,
  parseDefinition,
  type ScenarioDefinition,
  type ScenarioStep,
} from "./scenarios";
import { tickSimulator } from "./simulator";
import {
  assertChatWebhookUrl,
  deliverChatWebhook,
  deliverEmail,
  deliverTelegram,
  emailTransportReady,
  loadIntegrations,
  mockSends,
} from "./scenario-integrations";
import { enqueueCommand, getDevice, getOwnedCommand, getOwnedDevice, getOwnedFile, listDevices } from "./store";
import type { CommandRow, DeviceRow, EventRow } from "./types";
import { sql } from "./db";
import { isCommandType, isOnline, parseJsonField, validateCommandPayload } from "./validate";

type ScenarioRow = {
  id: string;
  user_id: string;
  name: string;
  description: string;
  enabled: boolean;
  definition: ScenarioDefinition | string;
  webhook_token_hash: string | null;
  webhook_token_prefix: string | null;
  last_run_at: string | Date | null;
  last_run_status: string | null;
  created_at: string | Date;
  updated_at: string | Date;
};

type RunStepLog = {
  id: string;
  type: string;
  status: string;
  durationMs: number;
  commandId: string | null;
  stdout: string;
  error: string;
};

type EventBag = Record<string, string>;

const scheduler = globalThis as unknown as { pultScenarioTimer?: NodeJS.Timeout; pultScenarioBusy?: Set<string> };

function busy(): Set<string> {
  scheduler.pultScenarioBusy ??= new Set();
  return scheduler.pultScenarioBusy;
}

function definitionOf(row: ScenarioRow): ScenarioDefinition {
  return parseDefinition(typeof row.definition === "string" ? JSON.parse(row.definition) : row.definition);
}

function deviceVars(device: DeviceRow | null): EventBag {
  if (!device) return {};
  return {
    "device.id": device.id,
    "device.name": device.name,
    "device.online": isOnline(device.last_heartbeat_at) ? "true" : "false",
    "device.battery": device.battery_percent == null ? "" : String(device.battery_percent),
    "device.platform": device.platform || "",
    "device.foregroundApp": device.active_app || "",
    "device.network": [device.network_type, device.network_detail].filter(Boolean).join(" "),
    "device.charging": device.charging == null ? "" : device.charging ? "true" : "false",
  };
}

function matchesTarget(def: ScenarioDefinition, device: DeviceRow): boolean {
  if (device.revoked_at || device.kind === "bridge") return false;
  if (def.targetMode === "devices") return def.deviceIds.includes(device.id);
  if (def.targetMode === "platform") {
    const platform = (device.platform || "").toLowerCase();
    if (def.platform === "ios") return platform === "ios";
    if (def.platform === "android") return platform !== "ios" && device.kind !== "simulator";
  }
  return device.kind !== "simulator" || def.targetMode === "all";
}

async function listEnabled(userId: string, trigger: string): Promise<ScenarioRow[]> {
  const rows = await sql<ScenarioRow>(`select * from scenarios where user_id = $1 and enabled = true`, [userId]);
  return rows.filter((row) => definitionOf(row).trigger.type === trigger);
}

async function recentRuns(scenarioId: string, deviceId: string | null): Promise<{ lastAt: number; hourCount: number }> {
  const rows = await sql<{ started_at: string | Date }>(
    `select started_at from scenario_runs
     where scenario_id = $1 and ($2::text is null or device_id = $2) and status <> 'skipped'
     order by started_at desc limit 120`,
    [scenarioId, deviceId],
  );
  const now = Date.now();
  const hourCount = rows.filter((row) => now - new Date(row.started_at).getTime() < 3_600_000).length;
  const lastAt = rows[0] ? new Date(rows[0].started_at).getTime() : 0;
  return { lastAt, hourCount };
}

async function pruneRuns(userId: string): Promise<void> {
  await sql(
    `delete from scenario_runs where user_id = $1 and id not in (
       select id from scenario_runs where user_id = $1 order by started_at desc limit 200
     )`,
    [userId],
  );
}

async function recordSkip(row: ScenarioRow, deviceId: string | null, trigger: string, reason: string, event: EventBag): Promise<void> {
  await sql(
    `insert into scenario_runs (id, scenario_id, user_id, device_id, trigger_type, status, dry_run, skip_reason, event, steps, finished_at)
     values ($1,$2,$3,$4,$5,'skipped',true,$6,$7::jsonb,'[]'::jsonb, now())`,
    [newId("run"), row.id, row.user_id, deviceId, trigger, reason, JSON.stringify(event)],
  );
  await pruneRuns(row.user_id);
}

export async function runScenario(options: {
  userId: string;
  scenarioId: string;
  deviceId?: string | null;
  trigger: string;
  event?: EventBag;
  dryRun?: boolean;
  recordSkip?: boolean;
  depth?: number;
}): Promise<{ id: string; status: string; steps: RunStepLog[]; error: string | null }> {
  ensureScenarioScheduler();
  const rows = await sql<ScenarioRow>(`select * from scenarios where id = $1 and user_id = $2`, [options.scenarioId, options.userId]);
  const row = rows[0];
  if (!row) throw new Error("Сценарий не найден");
  const def = definitionOf(row);
  const device = options.deviceId ? await getOwnedDevice(options.userId, options.deviceId) : null;
  if (options.deviceId && !device) throw new Error("Устройство не найдено");
  const event = { ...(options.event ?? {}) };
  const vars: EventBag = { ...deviceVars(device), ...event };
  const dryRun = Boolean(options.dryRun);
  const recordSkip = Boolean(options.recordSkip || dryRun);

  const skip = async (reason: string) => {
    if (recordSkip) await recordSkipRow(row, device?.id ?? null, options.trigger, reason, event);
    return { id: "", status: "skipped", steps: [], error: reason };
  };

  if (!row.enabled && options.trigger !== "manual") return skip("сценарий выключен");
  if (device && !matchesTarget(def, device) && options.trigger !== "manual") return skip("устройство не входит в сценарий");
  if (!inActiveWindow(def.windowStart, def.windowEnd, def.utcOffsetMin)) return skip("вне активного окна");
  if (!conditionsPass(def.conditionMode, def.conditions, vars)) return skip("условия не выполнены");

  const history = await recentRuns(row.id, device?.id ?? null);
  if (def.cooldownSec > 0 && history.lastAt && Date.now() - history.lastAt < def.cooldownSec * 1000) {
    return skip("пауза между запусками");
  }
  if (history.hourCount >= def.maxRunsPerHour) return skip("лимит запусков за час");

  const lockKey = `${row.id}:${device?.id ?? "none"}`;
  if (busy().has(lockKey) && !dryRun) return skip("сценарий уже выполняется");
  busy().add(lockKey);

  const runId = newId("run");
  const logs: RunStepLog[] = [];
  await sql(
    `insert into scenario_runs (id, scenario_id, user_id, device_id, trigger_type, status, dry_run, event, steps)
     values ($1,$2,$3,$4,$5,'running',$6,$7::jsonb,'[]'::jsonb)`,
    [runId, row.id, row.user_id, device?.id ?? null, options.trigger, dryRun, JSON.stringify(event)],
  );

  let status = "success";
  let error: string | null = null;
  try {
    const outcome = await executeSteps(def.steps, {
      userId: options.userId,
      scenarioId: row.id,
      device,
      runId,
      vars,
      logs,
      dryRun,
      depth: options.depth ?? 0,
    });
    if (!outcome) {
      status = "failed";
      error = logs.find((item) => item.status === "failed")?.error || "шаг не выполнен";
    }
  } catch (err) {
    status = "failed";
    error = err instanceof Error ? err.message : "ошибка сценария";
  } finally {
    busy().delete(lockKey);
  }

  await sql(
    `update scenario_runs set status = $2, steps = $3::jsonb, finished_at = now(), error = $4 where id = $1`,
    [runId, status, JSON.stringify(logs), error],
  );
  await sql(`update scenarios set last_run_at = now(), last_run_status = $2, updated_at = now() where id = $1`, [row.id, status]);
  await pruneRuns(row.user_id);
  return { id: runId, status, steps: logs, error };
}

async function recordSkipRow(row: ScenarioRow, deviceId: string | null, trigger: string, reason: string, event: EventBag): Promise<void> {
  await recordSkip(row, deviceId, trigger, reason, event);
}

async function executeSteps(
  steps: ScenarioStep[],
  ctx: {
    userId: string;
    scenarioId: string;
    device: DeviceRow | null;
    runId: string;
    vars: EventBag;
    logs: RunStepLog[];
    dryRun: boolean;
    depth: number;
  },
): Promise<boolean> {
  for (const step of steps) {
    if (!step.enabled) {
      ctx.logs.push({ id: step.id, type: step.type, status: "skipped", durationMs: 0, commandId: null, stdout: "", error: "блок выключен" });
      continue;
    }
    const started = Date.now();
    try {
      const result = await executeStep(step, ctx);
      ctx.logs.push({
        id: step.id,
        type: step.type,
        status: result.ok ? "success" : "failed",
        durationMs: Date.now() - started,
        commandId: result.commandId,
        stdout: result.stdout.slice(0, 2000),
        error: result.error,
      });
      ctx.vars[`steps.${ctx.logs.length}.stdout`] = result.stdout;
      ctx.vars["steps.prev.stdout"] = result.stdout;
      ctx.vars["steps.prev.ok"] = result.ok ? "true" : "false";
      if (!result.ok) return false;
    } catch (error) {
      ctx.logs.push({
        id: step.id,
        type: step.type,
        status: "failed",
        durationMs: Date.now() - started,
        commandId: null,
        stdout: "",
        error: error instanceof Error ? error.message : "ошибка шага",
      });
      return false;
    }
  }
  return true;
}

function wantsScreenshot(step: ScenarioStep): boolean {
  const value = step.config.includeScreenshot;
  return value === true || value === "true";
}

function crossDeviceCommand(action: string, payloadText: string): { type: string; payload: Record<string, unknown> } {
  if (action === "toast") return { type: "notify", payload: { title: "Пульт", body: payloadText || "Пульт" } };
  if (action === "open_url") return { type: "open_url", payload: { url: payloadText } };
  if (action === "ring") return { type: "ring", payload: { durationMs: 4000 } };
  if (action === "vibrate") return { type: "vibrate", payload: { durationMs: 400 } };
  return { type: "clipboard_set", payload: { text: payloadText } };
}

async function dispatchDeviceCommand(
  ctx: { userId: string; runId: string },
  device: DeviceRow,
  type: string,
  payload: Record<string, unknown>,
  timeoutMs: number,
): Promise<{ ok: boolean; stdout: string; error: string; commandId: string | null }> {
  if (!isCommandType(type)) throw new Error("Блок нельзя выполнить на устройстве");
  const clean = validateCommandPayload(type, payload);
  const fresh = (await getDevice(device.id)) ?? device;
  const command = await enqueueCommand(ctx.userId, fresh.id, type, clean, ctx.runId);
  if (fresh.kind === "simulator") await tickSimulator(ctx.userId);
  if (fresh.kind === "target") await drainLocalCommands(fresh);
  if (fresh.kind !== "simulator" && fresh.kind !== "target" && fresh.p2p_endpoint) {
    await tryDirectP2PCommand(ctx.userId, fresh, command.id, type, clean);
  }
  const finished = await waitForCommand(ctx.userId, command.id, timeoutMs, fresh);
  const ok = finished?.status === "completed";
  return {
    ok,
    stdout: finished?.stdout ?? "",
    error: ok ? "" : finished?.stderr || "команда не выполнена",
    commandId: command.id,
  };
}

async function captureScreenshotNote(
  ctx: { userId: string; device: DeviceRow | null; runId: string; dryRun: boolean },
  timeoutMs: number,
): Promise<{ note: string; bytes: Buffer | null }> {
  if (!ctx.device) return { note: "", bytes: null };
  if (ctx.dryRun) return { note: "скриншот будет приложен", bytes: null };
  const shot = await dispatchDeviceCommand(ctx, ctx.device, "screenshot", { format: "jpeg", quality: 65, maxWidth: 720 }, timeoutMs);
  if (!shot.ok || !shot.commandId) return { note: "скриншот не получен", bytes: null };
  const command = await getOwnedCommand(ctx.userId, shot.commandId);
  const payload = parseJsonField(command?.result_payload);
  const fileId = typeof payload.fileId === "string" ? payload.fileId : "";
  const file = fileId ? await getOwnedFile(ctx.userId, fileId) : null;
  if (!file) return { note: `скриншот ${fileId || "без файла"}`, bytes: null };
  return { note: `скриншот ${file.id}`, bytes: Buffer.from(file.content_b64, "base64") };
}

async function executeOutboundStep(
  step: ScenarioStep,
  ctx: {
    userId: string;
    scenarioId: string;
    device: DeviceRow | null;
    runId: string;
    vars: EventBag;
    logs: RunStepLog[];
    dryRun: boolean;
    depth: number;
  },
  text: (key: string) => string,
): Promise<{ ok: boolean; stdout: string; error: string; commandId: string | null }> {
  if (step.type === "save_note") {
    const title = text("title") || "Заметка";
    const body = text("text") || text("body");
    if (!body) throw new Error("Укажите текст заметки");
    const preview = `${new Date().toISOString()} ${title}: ${body}`;
    if (ctx.dryRun) return { ok: true, stdout: `сухой прогон, заметка: ${preview}`, error: "", commandId: null };
    await sql(
      `insert into scenario_notes (id, user_id, scenario_id, device_id, title, body)
       values ($1,$2,$3,$4,$5,$6)`,
      [newId("note"), ctx.userId, ctx.scenarioId, ctx.device?.id ?? null, title.slice(0, 180), body.slice(0, 4000)],
    );
    await sql(
      `delete from scenario_notes where user_id = $1 and id not in (
         select id from scenario_notes where user_id = $1 order by created_at desc limit 200
       )`,
      [ctx.userId],
    );
    return { ok: true, stdout: preview, error: "", commandId: null };
  }

  const shot = wantsScreenshot(step) ? await captureScreenshotNote(ctx, step.timeoutMs) : { note: "", bytes: null };

  if (step.type === "send_email") {
    const to = text("to");
    const subject = text("subject") || "Пульт";
    const body = text("body") || text("text");
    if (!to || !to.includes("@")) throw new Error("Укажите адрес email");
    const preview = `письмо для ${to}: ${subject}\n${body}${shot.note ? `\n${shot.note}` : ""}`;
    if (ctx.dryRun || mockSends()) return { ok: true, stdout: `сухой прогон, ${preview}`, error: "", commandId: null };
    const settings = await loadIntegrations(ctx.userId);
    if (!emailTransportReady(settings)) {
      return { ok: false, stdout: preview, error: "Настройте SMTP или Resend API в настройках панели", commandId: null };
    }
    try {
      const sent = await deliverEmail(settings, {
        to,
        subject,
        body,
        screenshotNote: shot.note,
        screenshotBytes: shot.bytes ?? undefined,
      });
      return { ok: true, stdout: sent, error: "", commandId: null };
    } catch (error) {
      return { ok: false, stdout: preview, error: error instanceof Error ? error.message : "email failed", commandId: null };
    }
  }

  if (step.type === "send_telegram") {
    const chatId = text("chatId");
    const message = text("text") || text("body");
    if (!chatId || !message) throw new Error("Укажите chat id и текст");
    const preview = `Telegram ${chatId}: ${message}${shot.note ? `\n${shot.note}` : ""}`;
    if (ctx.dryRun || mockSends()) return { ok: true, stdout: `сухой прогон, ${preview}`, error: "", commandId: null };
    const settings = await loadIntegrations(ctx.userId);
    const token = text("botToken") || settings.telegramToken;
    if (!token) return { ok: false, stdout: preview, error: "Настройте токен Telegram в настройках панели", commandId: null };
    try {
      const sent = await deliverTelegram(token, chatId, message, shot.bytes ?? undefined);
      return { ok: true, stdout: sent, error: "", commandId: null };
    } catch (error) {
      return { ok: false, stdout: preview, error: error instanceof Error ? error.message : "telegram failed", commandId: null };
    }
  }

  const provider = String(step.config.provider ?? "discord") === "slack" ? "slack" : "discord";
  const webhookUrl = text("webhookUrl");
  const message = text("text") || text("body");
  const title = text("title");
  const preview = `${provider}: ${title} ${message}`.trim();
  if (ctx.dryRun || mockSends()) {
    await assertChatWebhookUrl(provider, webhookUrl);
    return { ok: true, stdout: `сухой прогон, ${preview}`, error: "", commandId: null };
  }
  try {
    const sent = await deliverChatWebhook(provider, webhookUrl, message, title);
    return { ok: true, stdout: sent, error: "", commandId: null };
  } catch (error) {
    return { ok: false, stdout: preview, error: error instanceof Error ? error.message : "webhook failed", commandId: null };
  }
}

async function executeStep(
  step: ScenarioStep,
  ctx: {
    userId: string;
    scenarioId: string;
    device: DeviceRow | null;
    runId: string;
    vars: EventBag;
    logs: RunStepLog[];
    dryRun: boolean;
    depth: number;
  },
): Promise<{ ok: boolean; stdout: string; error: string; commandId: string | null }> {
  const text = (key: string) => interpolate(String(step.config[key] ?? ""), ctx.vars);
  if (step.type === "wait") {
    const ms = Math.max(0, Math.min(60_000, Number(step.config.ms ?? Number(step.config.seconds ?? 0) * 1000) || 0));
    if (!ctx.dryRun) await new Promise((resolve) => setTimeout(resolve, ms));
    return { ok: true, stdout: `wait ${ms}`, error: "", commandId: null };
  }
  if (step.type === "set_var") {
    const name = String(step.config.name ?? "").replace(/[^a-zA-Z0-9_]/g, "").slice(0, 40);
    if (!name) throw new Error("Укажите имя переменной");
    const source = interpolate(String(step.config.source ?? "{{event.text}}"), ctx.vars);
    const pattern = String(step.config.pattern ?? "");
    let value = source;
    if (pattern) {
      const match = new RegExp(pattern).exec(source.slice(0, 2000));
      value = match ? (match[1] ?? match[0]) : "";
    }
    ctx.vars[`vars.${name}`] = value;
    return { ok: Boolean(value) || !pattern, stdout: value, error: value || !pattern ? "" : "совпадение не найдено", commandId: null };
  }
  if (step.type === "if") {
    const field = String(step.config.field ?? "steps.prev.ok");
    const operator = String(step.config.operator ?? "equals");
    const expected = interpolate(String(step.config.value ?? "true"), ctx.vars);
    const actual = ctx.vars[field] ?? "";
    const pass = matchCondition(actual, operator as "equals", expected);
    if (pass) {
      const ok = await executeSteps(step.thenSteps, ctx);
      return { ok, stdout: "true", error: ok ? "" : "ветка условия не выполнена", commandId: null };
    }
    if (step.elseSteps.length) {
      const ok = await executeSteps(step.elseSteps, ctx);
      if (String(step.config.onFalse ?? "") === "continue") return { ok: true, stdout: "false", error: "", commandId: null };
      return { ok, stdout: "false", error: ok ? "" : "ветка условия не выполнена", commandId: null };
    }
    if (String(step.config.onFalse ?? "") === "continue") {
      return { ok: true, stdout: "false", error: "", commandId: null };
    }
    return { ok: false, stdout: "false", error: "условие ложно", commandId: null };
  }
  if (step.type === "retry") {
    const attempts = Math.max(1, Math.min(5, Number(step.config.attempts ?? 3) || 3));
    const delayMs = Math.max(0, Math.min(10_000, Number(step.config.delayMs ?? 500) || 0));
    const nested = step.thenSteps[0];
    if (!nested) throw new Error("Для повтора нужен вложенный блок");
    let last = { ok: false, stdout: "", error: "повтор не выполнен", commandId: null as string | null };
    for (let i = 0; i < attempts; i += 1) {
      last = await executeStep(nested, ctx);
      if (last.ok) return { ...last, stdout: last.stdout || `попытка ${i + 1}` };
      if (i < attempts - 1 && !ctx.dryRun) await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
    return last;
  }
  if (step.type === "http_webhook") {
    const url = text("url");
    const method = String(step.config.method ?? "POST").toUpperCase() === "GET" ? "GET" : "POST";
    const rawHeaders = (step.config.headers && typeof step.config.headers === "object" ? step.config.headers : {}) as Record<string, string>;
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(rawHeaders)) {
      const cleanKey = k.replace(/[\r\n:]+/g, "").trim();
      if (!cleanKey) continue;
      headers[cleanKey] = interpolate(String(v ?? ""), ctx.vars).replace(/[\r\n]+/g, " ").trim();
    }
    const body = method === "GET" ? undefined : text("body") || "{}";
    await assertPublicHttpUrl(url);
    if (ctx.dryRun) return { ok: true, stdout: `сухой прогон, ${method} ${url}`, error: "", commandId: null };
    const result = await fetchPublicUrl(url, {
      method,
      headers: { "content-type": "application/json", ...headers },
      body,
    });
    return {
      ok: result.status >= 200 && result.status < 300,
      stdout: result.text,
      error: result.status >= 200 && result.status < 300 ? "" : `HTTP ${result.status}`,
      commandId: null,
    };
  }
  if (step.type === "ai_task") {
    if (!ctx.device) throw new Error("Для ИИ-задачи нужно устройство");
    const goal = (text("goal") || text("text")).trim();
    if (!goal) throw new Error("Укажите задачу для ИИ");
    const maxSteps = Math.max(1, Math.min(12, Number(step.config.maxSteps ?? 6) || 6));
    if (ctx.dryRun) return { ok: true, stdout: `сухой прогон, ИИ-задача: ${goal}`, error: "", commandId: null };
    const { runAiAgent } = await import("./ai-agent");
    const res = await runAiAgent({
      userId: ctx.userId,
      device: ctx.device,
      goal,
      dryRun: false,
      allowDangerous: false,
      maxSteps,
    });
    return { ok: true, stdout: res.answer, error: "", commandId: null };
  }
  if (step.type === "send_email" || step.type === "send_telegram" || step.type === "send_discord_slack" || step.type === "save_note") {
    return executeOutboundStep(step, ctx, text);
  }
  if (step.type === "cross_device") {
    const targetId = text("targetDeviceId");
    const target = targetId ? await getOwnedDevice(ctx.userId, targetId) : null;
    if (!target) throw new Error("Укажите устройство для пересылки");
    const action = String(step.config.action ?? "clipboard_set");
    const payloadText = text("payload") || text("text");
    const mapped = crossDeviceCommand(action, payloadText);
    const actionLabel = action === "toast" ? "сообщение" : action === "open_url" ? "ссылка" : action === "ring" ? "сигнал" : action === "vibrate" ? "вибрация" : "буфер";
    if (ctx.dryRun) return { ok: true, stdout: `сухой прогон, ${actionLabel} → ${target.name}: ${payloadText}`, error: "", commandId: null };
    return dispatchDeviceCommand(ctx, target, mapped.type, mapped.payload, step.timeoutMs);
  }
  if (step.type === "send_sms") {
    if (!ctx.device) throw new Error("Для этого блока нужно устройство");
    const mapped = { type: "sms_send" as const, payload: validateCommandPayload("sms_send", { phone: text("phone"), text: text("text") }) };
    if (ctx.dryRun) return { ok: true, stdout: `сухой прогон, SMS ${String(mapped.payload.phone)}: ${String(mapped.payload.text)}`, error: "", commandId: null };
    return dispatchDeviceCommand(ctx, ctx.device, mapped.type, mapped.payload, step.timeoutMs);
  }
  if (step.type === "write_file") {
    if (!ctx.device) throw new Error("Для этого блока нужно устройство");
    const mapped = { type: "file_write" as const, payload: validateCommandPayload("file_write", { path: text("path"), content: text("content") || text("text") }) };
    if (ctx.dryRun) return { ok: true, stdout: `сухой прогон, файл ${String(mapped.payload.path)}`, error: "", commandId: null };
    return dispatchDeviceCommand(ctx, ctx.device, mapped.type, mapped.payload, step.timeoutMs);
  }

  if (step.type === "run_scenario") {
    if (ctx.depth >= 3) throw new Error("Превышена глубина вложенных сценариев");
    const scenarioId = text("scenarioId");
    const nested = await runScenario({
      userId: ctx.userId,
      scenarioId,
      deviceId: ctx.device?.id ?? null,
      trigger: "manual",
      event: ctx.vars,
      dryRun: ctx.dryRun,
      depth: ctx.depth + 1,
    });
    return { ok: nested.status === "success", stdout: nested.status, error: nested.error ?? "", commandId: null };
  }

  if (!ctx.device) throw new Error("Для этого блока нужно устройство");
  if (step.type === "wake_app" && !text("package") && (ctx.device as DeviceRow & { wake_package?: string | null }).wake_package) {
    step = { ...step, config: { ...step.config, package: (ctx.device as DeviceRow & { wake_package?: string | null }).wake_package } };
  }
  const mapped = mapDeviceCommand(step, text);
  if (!isCommandType(mapped.type)) throw new Error("Блок нельзя выполнить на устройстве");
  mapped.payload = validateCommandPayload(mapped.type, mapped.payload);
  if (ctx.dryRun) return { ok: true, stdout: `сухой прогон, ${mapped.type}`, error: "", commandId: null };
  const fresh = (await getDevice(ctx.device.id)) ?? ctx.device;
  const command = await enqueueCommand(ctx.userId, fresh.id, mapped.type, mapped.payload, ctx.runId);
  if (fresh.kind === "simulator") await tickSimulator(ctx.userId);
  if (fresh.kind === "target") await drainLocalCommands(fresh);
  if (fresh.kind !== "simulator" && fresh.kind !== "target" && fresh.p2p_endpoint) {
    await tryDirectP2PCommand(ctx.userId, fresh, command.id, mapped.type, mapped.payload);
  }
  const finished = await waitForCommand(ctx.userId, command.id, step.timeoutMs, fresh);
  const ok = finished?.status === "completed";
  const stdout = finished?.stdout ?? "";
  if (step.type === "screenshot" && finished) {
    const payload = parseJsonField(finished.result_payload);
    if (typeof payload.fileId === "string") ctx.vars["steps.prev.fileId"] = payload.fileId;
  }
  if (step.type === "clipboard_get") ctx.vars["vars.clipboard"] = stdout;
  return {
    ok,
    stdout,
    error: ok ? "" : finished?.stderr || "команда не выполнена",
    commandId: command.id,
  };
}

function mapDeviceCommand(step: ScenarioStep, text: (key: string) => string): { type: string; payload: Record<string, unknown> } {
  if (step.type === "shell") return { type: "shell", payload: { command: text("command") } };
  if (step.type === "tap") return { type: "input", payload: { mode: "tap", x: Number(step.config.x ?? 0), y: Number(step.config.y ?? 0) } };
  if (step.type === "swipe") {
    return {
      type: "input",
      payload: {
        mode: "swipe",
        x1: Number(step.config.x1 ?? 0),
        y1: Number(step.config.y1 ?? 0),
        x2: Number(step.config.x2 ?? 0),
        y2: Number(step.config.y2 ?? 0),
        durationMs: Number(step.config.durationMs ?? 300),
      },
    };
  }
  if (step.type === "keyevent") {
    const raw = (text("key") || "HOME").toUpperCase();
    const key = raw === "VOL_UP" ? "VOLUME_UP" : raw === "VOL_DOWN" ? "VOLUME_DOWN" : raw;
    return { type: "input", payload: { mode: "keyevent", key } };
  }
  if (step.type === "input_text") return { type: "input", payload: { mode: "text", text: text("text") } };
  if (step.type === "launch_app") return { type: "launch_app", payload: { app: text("package") || text("app") } };
  if (step.type === "open_url") return { type: "open_url", payload: { url: text("url") } };
  if (step.type === "screenshot") return { type: "screenshot", payload: { format: "jpeg", quality: 65, maxWidth: 720 } };
  if (step.type === "toast" || step.type === "notify") return { type: "notify", payload: { title: text("title") || "Пульт", body: text("body") || text("message") } };
  if (step.type === "vibrate") return { type: "vibrate", payload: { durationMs: Number(step.config.durationMs ?? 400) } };
  if (step.type === "ring") return { type: "ring", payload: { durationMs: Number(step.config.durationMs ?? 4000) } };
  if (step.type === "clipboard_set") return { type: "clipboard_set", payload: { text: text("text") } };
  if (step.type === "clipboard_get") return { type: "clipboard_get", payload: {} };
  if (step.type === "wake_app") return { type: "launch_app", payload: { app: text("package") } };
  throw new Error("Блок нельзя выполнить на устройстве");
}

async function waitForCommand(userId: string, commandId: string, timeoutMs: number, device: DeviceRow): Promise<CommandRow | null> {
  const deadline = Date.now() + Math.max(1000, Math.min(60_000, timeoutMs || 20_000));
  while (Date.now() < deadline) {
    if (device.kind === "simulator") await tickSimulator(userId);
    if (device.kind === "target") {
      const fresh = await getDevice(device.id);
      if (fresh) await drainLocalCommands(fresh);
    }
    const command = await getOwnedCommand(userId, commandId);
    if (command && (command.status === "completed" || command.status === "failed")) return command;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return getOwnedCommand(userId, commandId);
}

async function dispatch(userId: string, trigger: string, device: DeviceRow | null, event: EventBag): Promise<void> {
  const scenarios = await listEnabled(userId, trigger);
  const bag = { ...deviceVars(device), ...event };
  for (const row of scenarios) {
    const def = definitionOf(row);
    if (device && !matchesTarget(def, device)) continue;
    if (!triggerMatches(def, bag)) continue;
    await runScenario({
      userId,
      scenarioId: row.id,
      deviceId: device?.id ?? null,
      trigger,
      event: bag,
      recordSkip: false,
    });
  }
}

function triggerMatches(def: ScenarioDefinition, event: EventBag): boolean {
  const trigger = def.trigger;
  if (trigger.type === "clipboard.changed") {
    if (trigger.text) {
      const body = event["event.text"] || "";
      if (trigger.textMode === "regex") {
        try {
          if (!new RegExp(trigger.text).test(body)) return false;
        } catch {
          return false;
        }
      } else if (!body.includes(trigger.text)) return false;
    }
  }
  if (trigger.type === "notification.received") {
    const pkg = event["event.package"] || "";
    if (trigger.package) {
      if (trigger.packageMode === "exact" ? pkg !== trigger.package : !pkg.includes(trigger.package)) return false;
    }
    if (trigger.title && !(event["event.title"] || "").includes(trigger.title)) return false;
    if (trigger.sender && !(event["event.sender"] || "").includes(trigger.sender)) return false;
    if (trigger.text) {
      const body = event["event.text"] || "";
      if (trigger.textMode === "regex") {
        try {
          if (!new RegExp(trigger.text).test(body)) return false;
        } catch {
          return false;
        }
      } else if (!body.includes(trigger.text)) return false;
    }
  }
  if (trigger.type === "app.foreground_changed" && trigger.app) {
    const app = event["event.package"] || event["device.foregroundApp"] || "";
    if (trigger.appMode === "regex") {
      try {
        if (!new RegExp(trigger.app).test(app)) return false;
      } catch {
        return false;
      }
    } else if (app !== trigger.app) return false;
  }
  if (trigger.type === "network.changed" && trigger.network) {
    if (!(event["event.network"] || "").includes(trigger.network)) return false;
  }
  if (trigger.type === "command.finished") {
    if (trigger.commandType && event["event.commandType"] !== trigger.commandType) return false;
    if (trigger.exitOk === "ok" && event["event.ok"] !== "true") return false;
    if (trigger.exitOk === "fail" && event["event.ok"] !== "false") return false;
    if (trigger.stdout) {
      try {
        if (!new RegExp(trigger.stdout).test(event["event.stdout"] || "")) return false;
      } catch {
        return false;
      }
    }
  }
  if (trigger.type === "battery.threshold") {
    if (trigger.charging === "changed") return event["event.chargingChanged"] === "true";
    if (trigger.charging === "true" && event["device.charging"] !== "true") return false;
    if (trigger.charging === "false" && event["device.charging"] !== "false") return false;
    const battery = Number(event["device.battery"]);
    if (!Number.isFinite(battery)) return false;
    const prevRaw = event["event.prevBattery"];
    const prev = prevRaw === undefined || prevRaw === "" ? null : Number(prevRaw);
    if (trigger.batteryOp === "gt") {
      if (!(battery > trigger.batteryPercent)) return false;
      return prev == null || !(prev > trigger.batteryPercent);
    }
    if (!(battery < trigger.batteryPercent)) return false;
    return prev == null || !(prev < trigger.batteryPercent);
  }
  return true;
}

export async function onDeviceHeartbeat(previous: DeviceRow): Promise<void> {
  ensureScenarioScheduler();
  const device = await getDevice(previous.id);
  if (!device?.user_id) return;
  const wasOnline = isOnline(previous.last_heartbeat_at);
  const nowOnline = isOnline(device.last_heartbeat_at);
  const prevBattery = previous.scenario_battery ?? previous.battery_percent;
  const prevCharging = previous.scenario_charging ?? previous.charging;
  const prevNetwork = previous.scenario_network ?? [previous.network_type, previous.network_detail].filter(Boolean).join(" ");
  const prevApp = previous.scenario_app ?? previous.active_app ?? "";
  const network = [device.network_type, device.network_detail].filter(Boolean).join(" ");
  const app = device.active_app || "";

  if (!wasOnline && nowOnline) await dispatch(device.user_id, "device.online", device, { "event.title": "online" });
  if (device.battery_percent != null && device.battery_percent !== prevBattery) {
    await dispatch(device.user_id, "battery.threshold", device, {
      "event.title": "battery",
      "event.prevBattery": prevBattery == null ? "" : String(prevBattery),
      "event.chargingChanged": String(prevCharging !== device.charging),
    });
  } else if (prevCharging !== device.charging && device.charging != null) {
    await dispatch(device.user_id, "battery.threshold", device, { "event.title": "charging", "event.chargingChanged": "true" });
  }
  if (network && network !== prevNetwork) {
    await dispatch(device.user_id, "network.changed", device, { "event.network": network, "event.title": network });
  }
  if (app && app !== prevApp) {
    await dispatch(device.user_id, "app.foreground_changed", device, { "event.package": app, "event.title": app });
  }
  await sql(
    `update devices set scenario_seen_online = $2, scenario_battery = $3, scenario_charging = $4, scenario_network = $5, scenario_app = $6 where id = $1`,
    [device.id, nowOnline, device.battery_percent, device.charging, network, app],
  );
}

export async function onBridgeTargetsSynced(userId: string, bridgeId: string): Promise<void> {
  const rows = await sql<DeviceRow>(`select * from devices where user_id = $1 and bridge_id = $2 and revoked_at is null`, [userId, bridgeId]);
  for (const device of rows) {
    const online = isOnline(device.last_heartbeat_at);
    if (online && device.scenario_seen_online !== true) {
      await dispatch(userId, "device.online", device, { "event.title": "online" });
    }
    if (!online && device.scenario_seen_online === true) {
      await dispatch(userId, "device.offline", device, { "event.title": "offline" });
    }
    await sql(`update devices set scenario_seen_online = $2 where id = $1`, [device.id, online]);
  }
}

export async function onClipboardEvent(event: EventRow): Promise<void> {
  ensureScenarioScheduler();
  const device = await getDevice(event.device_id);
  if (!device?.user_id) return;
  const payload = parseJsonField(event.payload);
  await dispatch(device.user_id, "clipboard.changed", device, {
    "event.title": event.title || "Буфер обмена",
    "event.text": event.body || String(payload.text ?? payload.clipboard ?? ""),
    "event.package": String(payload.package ?? payload.pkg ?? ""),
  });
}

export async function onNotification(event: EventRow): Promise<void> {
  ensureScenarioScheduler();
  const device = await getDevice(event.device_id);
  if (!device?.user_id) return;
  const payload = parseJsonField(event.payload);
  await dispatch(device.user_id, "notification.received", device, {
    "event.title": event.title || "",
    "event.text": event.body || "",
    "event.package": String(payload.package ?? payload.pkg ?? ""),
    "event.sender": String(payload.sender ?? payload.from ?? ""),
  });
}

export async function onCommandFinished(command: CommandRow): Promise<void> {
  const device = await getDevice(command.device_id);
  if (!device?.user_id) return;
  await dispatch(device.user_id, "command.finished", device, {
    "event.commandType": command.type,
    "event.ok": command.status === "completed" ? "true" : "false",
    "event.stdout": command.stdout || "",
    "event.exitCode": command.exit_code == null ? "" : String(command.exit_code),
    "event.title": command.type,
    "event.text": command.stdout || "",
  });
}

export async function defaultScenarioDeviceId(userId: string, scenarioId: string): Promise<string | null> {
  const rows = await sql<ScenarioRow>(`select * from scenarios where id = $1 and user_id = $2`, [scenarioId, userId]);
  if (!rows[0]) return null;
  const def = definitionOf(rows[0]);
  const devices = await listDevices(userId);
  const matched = devices.filter((device) => matchesTarget(def, device));
  return matched.find((device) => isOnline(device.last_heartbeat_at))?.id ?? matched[0]?.id ?? null;
}

export async function findScenarioByWebhookToken(token: string): Promise<ScenarioRow | null> {
  const hash = hashToken(token);
  const rows = await sql<ScenarioRow>(`select * from scenarios where webhook_token_hash = $1`, [hash]);
  const row = rows[0];
  if (!row?.webhook_token_hash || !hashesEqual(row.webhook_token_hash, hash)) return null;
  return row;
}

export function newWebhookToken(): { token: string; hash: string; prefix: string } {
  const generated = newDeviceToken();
  const token = generated.token.replace(/^pc_/, "sw_");
  return { token, hash: hashToken(token), prefix: token.slice(0, 10) };
}

export function ensureScenarioScheduler(): void {
  if (scheduler.pultScenarioTimer) return;
  scheduler.pultScenarioTimer = setInterval(() => {
    void sweepScenarios().catch(() => undefined);
  }, 30_000);
  scheduler.pultScenarioTimer.unref?.();
}

async function sweepScenarios(): Promise<void> {
  const stale = await sql<DeviceRow>(
    `select * from devices
     where revoked_at is null and scenario_seen_online = true
       and (last_heartbeat_at is null or last_heartbeat_at <= now() - interval '95 seconds')`,
  );
  for (const device of stale) {
    if (!device.user_id) continue;
    await sql(`update devices set scenario_seen_online = false where id = $1`, [device.id]);
    await dispatch(device.user_id, "device.offline", device, { "event.title": "offline" });
  }

  const rows = await sql<ScenarioRow>(`select * from scenarios where enabled = true`);
  const now = new Date();
  for (const row of rows) {
    const def = definitionOf(row);
    if (def.trigger.type !== "schedule.interval") continue;
    const shifted = new Date(now.getTime() + def.utcOffsetMin * 60_000);
    const hhmm = `${String(shifted.getUTCHours()).padStart(2, "0")}:${String(shifted.getUTCMinutes()).padStart(2, "0")}`;
    if (def.trigger.dailyAt) {
      if (hhmm !== def.trigger.dailyAt) continue;
      const recent = await sql<{ id: string }>(
        `select id from scenario_runs
         where scenario_id = $1 and trigger_type = 'schedule.interval' and started_at > now() - interval '20 hours'
         limit 1`,
        [row.id],
      );
      if (recent[0]) continue;
    } else {
      const last = row.last_run_at ? new Date(row.last_run_at).getTime() : 0;
      if (Date.now() - last < def.trigger.everyMin * 60_000) continue;
    }
    const devices = await listDevices(row.user_id, { includeSimulator: true });
    const targets = devices.filter((device) => matchesTarget(def, device));
    for (const device of targets.slice(0, 8)) {
      await runScenario({ userId: row.user_id, scenarioId: row.id, deviceId: device.id, trigger: "schedule.interval", event: { "event.title": "schedule" } });
    }
  }
}
