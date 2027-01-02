import { spawn } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const base = (process.env.PULT_URL || "http://127.0.0.1:3000").replace(/\/$/, "");
const password = process.env.PULT_PANEL_PASSWORD || process.env.PULT_LOCAL_PANEL_PASSWORD || (await readFile("/tmp/pult-local-panel-password", "utf8").catch(() => "")).trim();
const harnessDir = path.join(os.tmpdir(), "pult-scenario-harness");
const pyCmd = process.platform === "win32" ? "python" : "python3";
const results = [];
const children = [];
const pollers = [];

function record(name, ok, detail) {
  results.push({ name, ok, detail: detail || "" });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? " — " + detail : ""}`);
}

async function scenario(name, fn) {
  try {
    const detail = await fn();
    record(name, true, typeof detail === "string" ? detail : "");
  } catch (error) {
    record(name, false, error instanceof Error ? error.message : String(error));
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

let cookie = "";

async function api(pathname, init = {}) {
  const headers = Object.assign({ "x-pult-panel": "1" }, init.headers || {});
  if (cookie) headers.cookie = cookie;
  if (init.body && !(init.body instanceof FormData) && !headers["content-type"]) headers["content-type"] = "application/json";
  const response = await fetch(base + pathname, { ...init, headers });
  const text = await response.text();
  let data = {};
  try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
  if (!response.ok) {
    const error = new Error(`${pathname} -> ${response.status} ${data.error || text}`);
    error.status = response.status;
    error.data = data;
    throw error;
  }
  return data;
}

async function login() {
  if (!password) throw new Error("panel password missing");
  const response = await fetch(base + "/api/panel/login", {
    method: "POST",
    headers: { "content-type": "application/json", "x-pult-panel": "1" },
    body: JSON.stringify({ username: "owner", password }),
  });
  if (!response.ok) throw new Error("login failed " + response.status);
  cookie = (response.headers.get("set-cookie") || "").split(";")[0];
  if (!cookie.includes("pult_session=")) throw new Error("session cookie missing");
}

async function waitFor(fn, timeout, label) {
  const start = Date.now();
  let last = "";
  while (Date.now() - start < timeout) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
    }
    await sleep(300);
  }
  throw new Error(label + (last ? ": " + last : ""));
}

function start(command, args, env) {
  const child = spawn(command, args, { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout.on("data", (chunk) => process.env.PULT_E2E_VERBOSE && process.stdout.write(chunk));
  child.stderr.on("data", (chunk) => process.env.PULT_E2E_VERBOSE && process.stderr.write(chunk));
  children.push(child);
  return child;
}

function startPhonePoller(token, options = {}) {
  const state = { stop: false, failShellOnce: Boolean(options.failShellOnce), commands: [] };
  const loop = (async () => {
    try {
      await fetch(base + "/api/device/heartbeat", {
        method: "POST",
        headers: { authorization: "Bearer " + token, "content-type": "application/json" },
        body: JSON.stringify({
          battery: { percent: options.battery ?? 80, charging: false },
          network: { type: "wifi", ssid: options.ssid || "Lab" },
          model: options.model || "Scenario phone",
          os: { name: "Android", version: "15" },
          activeApp: options.app || "com.scenario.phone",
          capabilities: ["shell", "clipboard_set"],
          agentVersion: "scenario-e2e",
        }),
      });
    } catch {
      // The loop below retries heartbeats.
    }
    while (!state.stop) {
      try {
        await fetch(base + "/api/device/heartbeat", {
          method: "POST",
          headers: { authorization: "Bearer " + token, "content-type": "application/json" },
          body: JSON.stringify({
            network: { type: "wifi", ssid: options.ssid || "Lab" },
            model: options.model || "Scenario phone",
            os: { name: "Android", version: "15" },
            activeApp: options.app || "com.scenario.phone",
            capabilities: ["shell", "clipboard_set"],
            agentVersion: "scenario-e2e",
          }),
        });
        const next = await fetch(base + "/api/device/commands/next?wait=1", { headers: { authorization: "Bearer " + token } });
        const body = await next.json().catch(() => ({}));
        const command = body.command;
        if (command) {
          state.commands.push(command);
          let exitCode = 0;
          let stdout = "ok";
          let stderr = "";
          if (command.type === "sms_send") {
            stdout = "sms:" + (command.payload?.phone || "") + ":" + (command.payload?.text || "");
          } else if (command.type === "file_write") {
            stdout = "file:" + (command.payload?.path || "");
          } else if (command.type === "shell") {
            if (state.failShellOnce) {
              state.failShellOnce = false;
              exitCode = 1;
              stderr = "transient";
              stdout = "";
            } else {
              stdout = "shell:" + (command.payload?.command || "");
            }
          } else if (command.type === "clipboard_set") {
            stdout = String(command.payload?.text || "");
          }
          await fetch(base + "/api/device/commands/" + command.id + "/result", {
            method: "POST",
            headers: { authorization: "Bearer " + token, "content-type": "application/json" },
            body: JSON.stringify({ exitCode, stdout, stderr, payload: { ok: exitCode === 0 } }),
          });
        }
      } catch {
        await sleep(200);
      }
    }
  })();
  pollers.push({ state, loop });
  return state;
}

async function runsFor(scenarioId) {
  const data = await api("/api/panel/scenarios/runs?scenarioId=" + encodeURIComponent(scenarioId));
  return data.runs || [];
}

async function waitRun(scenarioId, predicate, timeout, label) {
  return waitFor(async () => {
    const runs = await runsFor(scenarioId);
    return runs.find(predicate) || null;
  }, timeout, label);
}

function definition(partial) {
  return Object.assign({
    targetMode: "devices",
    deviceIds: [],
    platform: "",
    cooldownSec: 0,
    maxRunsPerHour: 20,
    windowStart: "",
    windowEnd: "",
    utcOffsetMin: 0,
    trigger: { type: "manual" },
    conditionMode: "and",
    conditions: [],
    steps: [],
  }, partial);
}

async function cleanup() {
  const listed = await api("/api/panel/scenarios");
  for (const item of listed.scenarios || []) {
    if (/^(E2E |Шаблон |Импорт )/.test(item.name) || item.name === "Новый сценарий" || item.name === "E2E CRUD saved") {
      await api("/api/panel/scenarios/" + item.id, { method: "DELETE" });
    }
  }
  const devices = await api("/api/panel/devices");
  for (const device of devices.devices || []) {
    if (device.kind === "target") continue;
    if (/^(E2E Scenario|SDK Scenario|Fallback Scenario)/.test(device.name)) {
      await api("/api/panel/devices/" + device.id, { method: "DELETE" });
    }
  }
}

await login();
await cleanup();

const anonymous = await fetch(base + "/api/panel/scenarios");
await scenario("scenario API requires a panel session", async () => {
  if (anonymous.status !== 401) throw new Error("status " + anonymous.status);
});

await scenario("scenario mutation rejects missing CSRF header", async () => {
  const response = await fetch(base + "/api/panel/scenarios", {
    method: "POST",
    headers: { cookie, "content-type": "application/json", origin: "https://evil.example" },
    body: JSON.stringify({ name: "csrf" }),
  });
  if (response.status !== 403) throw new Error("status " + response.status);
});

const phoneA = await api("/api/panel/devices", { method: "POST", body: JSON.stringify({ name: "E2E Scenario A", platform: "android" }) });
const phoneB = await api("/api/panel/devices", { method: "POST", body: JSON.stringify({ name: "E2E Scenario B", platform: "android" }) });
const pollerA = startPhonePoller(phoneA.token, { model: "Scenario A" });
const pollerB = startPhonePoller(phoneB.token, { model: "Scenario B" });
await waitFor(async () => (await api("/api/panel/devices/" + phoneA.device.id)).device.online, 15000, "phone A offline");
await waitFor(async () => (await api("/api/panel/devices/" + phoneB.device.id)).device.online, 15000, "phone B offline");

await mkdir(harnessDir, { recursive: true });
await writeFile(path.join(harnessDir, "state.json"), JSON.stringify({
  adb: {
    "emulator-5554": { serial: "emulator-5554", state: "device", model: "Harness Pixel", osVersion: "15", api: 35, clipboard: "", apps: ["com.harness.android"], files: {} },
    FALLBACK1: { serial: "FALLBACK1", state: "device", model: "Fallback Pixel", osVersion: "14", api: 34, clipboard: "", apps: ["com.harness.fallback"], files: {} },
  },
  ios: {
    "IOS-HARNESS-1": { state: "Booted", name: "Harness iPhone", osVersion: "18.2", companion: "harness", clipboard: "", apps: ["com.harness.ios"], files: {} },
  },
  termux: { clipboard: "" },
}, null, 2));

const bridge = await api("/api/panel/devices", { method: "POST", body: JSON.stringify({ name: "E2E Scenario bridge", platform: "bridge" }) });
const runBridge = process.platform !== "win32";
let androidTarget = null;
let iosTarget = null;
if (runBridge) {
  start(pyCmd, [path.join(root, "companion/bridge_agent.py"), "--url", base, "--token", bridge.token], {
    PATH: `${path.join(root, "tests/harness/bin")}${path.delimiter}${process.env.PATH}`,
    PULT_HARNESS_DIR: harnessDir,
  });

  androidTarget = await waitFor(async () => {
    const listed = await api("/api/panel/devices");
    return (listed.devices || []).find((item) => item.platform === "adb" && item.targetId === "emulator-5554" && item.bridgeId === bridge.device.id) || null;
  }, 30000, "android bridge target missing");
  iosTarget = await waitFor(async () => {
    const listed = await api("/api/panel/devices");
    return (listed.devices || []).find((item) => item.platform === "ios" && item.targetId === "IOS-HARNESS-1" && item.bridgeId === bridge.device.id) || null;
  }, 30000, "ios bridge target missing");
}

const sdkOut = path.join(os.tmpdir(), "pult-scenario-sdk");
await rm(sdkOut, { recursive: true, force: true });
await mkdir(path.join(sdkOut, "dev", "pult", "sdk"), { recursive: true });
await new Promise((resolve, reject) => {
  const javac = spawn("javac", ["-d", sdkOut, path.join(root, "sdk/android/PultClient.java"), path.join(root, "sdk/android/PultActions.java"), path.join(root, "sdk/android/e2e/PultSdkMain.java")], { stdio: "inherit" });
  javac.on("exit", (code) => (code === 0 ? resolve() : reject(new Error("javac failed"))));
});
const sdk = await api("/api/panel/devices", { method: "POST", body: JSON.stringify({ name: "SDK Scenario", platform: "sdk" }) });
start("java", ["-cp", sdkOut, "dev.pult.sdk.PultSdkMain", "--url", base, "--token", sdk.token, "--consent", "true", "--api", "35", "--ms", "180000"]);
await waitFor(async () => (await api("/api/panel/devices/" + sdk.device.id)).device.online, 20000, "sdk offline");

let createdId = "";
let webhookToken = "";

await scenario("CRUD, templates, export and import", async () => {
  const listed = await api("/api/panel/scenarios");
  if (!Array.isArray(listed.templates) || listed.templates.length < 5) throw new Error("templates missing");
  const names = listed.templates.map((item) => item.name).join(" | ");
  for (const needle of ["Низкий заряд", "Код из SMS", "Открылось приложение", "вышло онлайн", "Webhook"]) {
    if (!names.includes(needle)) throw new Error("missing template " + needle);
  }
  const created = await api("/api/panel/scenarios", {
    method: "POST",
    body: JSON.stringify({
      name: "E2E CRUD",
      description: "проверка",
      definition: definition({ deviceIds: [phoneA.device.id], steps: [{ id: "s1", type: "wait", enabled: true, timeoutMs: 5000, config: { ms: 10 }, thenSteps: [], elseSteps: [] }] }),
    }),
  });
  createdId = created.scenario.id;
  webhookToken = created.webhookToken;
  if (!webhookToken || !webhookToken.startsWith("sw_")) throw new Error("webhook token missing");
  const patched = await api("/api/panel/scenarios/" + createdId, {
    method: "PATCH",
    body: JSON.stringify({ name: "E2E CRUD saved", enabled: true }),
  });
  if (patched.scenario.name !== "E2E CRUD saved") throw new Error("patch failed");
  const exported = await api("/api/panel/scenarios/" + createdId);
  const imported = await api("/api/panel/scenarios/import", {
    method: "POST",
    body: JSON.stringify({ name: "Импорт E2E", description: exported.scenario.description, definition: exported.scenario.definition }),
  });
  if (!imported.scenario?.id) throw new Error("import failed");
  const fromTemplate = listed.templates.find((item) => item.id === "sms-code");
  const templated = await api("/api/panel/scenarios", {
    method: "POST",
    body: JSON.stringify({ name: "Шаблон SMS", description: fromTemplate.description, definition: fromTemplate.definition, enabled: false }),
  });
  if (templated.scenario.definition.trigger.type !== "notification.received") throw new Error("template trigger");
  if (!listed.templates.some((item) => item.id === "notify-forward")) throw new Error("forward template missing");
  const copy = await api("/api/panel/scenarios/" + createdId + "/duplicate", { method: "POST", body: "{}" });
  if (!copy.id) throw new Error("duplicate failed");
  return createdId;
});

await scenario("notification on device A extracts code and leaves device B idle", async () => {
  const created = await api("/api/panel/scenarios", {
    method: "POST",
    body: JSON.stringify({
      name: "E2E SMS A",
      definition: definition({
        deviceIds: [phoneA.device.id],
        trigger: { type: "notification.received", text: "\\b\\d{4,6}\\b", textMode: "regex" },
        steps: [
          { id: "v1", type: "set_var", enabled: true, timeoutMs: 5000, config: { name: "code", source: "{{event.text}}", pattern: "\\b\\d{4,6}\\b" }, thenSteps: [], elseSteps: [] },
          { id: "c1", type: "clipboard_set", enabled: true, timeoutMs: 15000, config: { text: "{{vars.code}}" }, thenSteps: [], elseSteps: [] },
          { id: "h1", type: "shell", enabled: true, timeoutMs: 15000, config: { command: "echo code-{{vars.code}}" }, thenSteps: [], elseSteps: [] },
        ],
      }),
    }),
  });
  const beforeB = pollerB.commands.length;
  const posted = await fetch(base + "/api/device/events", {
    method: "POST",
    headers: { authorization: "Bearer " + phoneA.token, "content-type": "application/json" },
    body: JSON.stringify({ kind: "notification", title: "SMS", body: "Код 654321", payload: { package: "com.sms", sender: "bank" } }),
  });
  if (!posted.ok) throw new Error("event status " + posted.status);
  const run = await waitRun(created.scenario.id, (item) => item.device_id === phoneA.device.id && item.status === "success", 20000, "notification run missing");
  const steps = Array.isArray(run.steps) ? run.steps : JSON.parse(run.steps || "[]");
  if (steps.length < 3 || steps.some((step) => step.status !== "success")) throw new Error("steps " + JSON.stringify(steps));
  if (!steps.some((step) => step.type === "set_var" && step.stdout === "654321")) throw new Error("regex var missing");
  if (!steps.some((step) => step.type === "clipboard_set" && String(step.stdout).includes("654321"))) throw new Error("clipboard step");
  if (!steps.some((step) => step.type === "shell" && String(step.stdout).includes("code-654321") && step.commandId)) throw new Error("shell step");
  await fetch(base + "/api/device/events", {
    method: "POST",
    headers: { authorization: "Bearer " + phoneB.token, "content-type": "application/json" },
    body: JSON.stringify({ kind: "notification", title: "SMS", body: "Код 111111", payload: { package: "com.sms" } }),
  });
  await sleep(1500);
  const runs = await runsFor(created.scenario.id);
  if (runs.some((item) => item.device_id === phoneB.device.id && item.status === "success")) throw new Error("device B fired");
  if (pollerB.commands.length !== beforeB) throw new Error("device B received a scenario command");
});

await scenario("battery threshold fires once and respects cooldown", async () => {
  const created = await api("/api/panel/scenarios", {
    method: "POST",
    body: JSON.stringify({
      name: "E2E battery",
      definition: definition({
        deviceIds: [phoneA.device.id],
        cooldownSec: 120,
        trigger: { type: "battery.threshold", batteryOp: "lt", batteryPercent: 20 },
        steps: [{ id: "w1", type: "wait", enabled: true, timeoutMs: 5000, config: { ms: 20 }, thenSteps: [], elseSteps: [] }],
      }),
    }),
  });
  const beat = (percent) => fetch(base + "/api/device/heartbeat", {
    method: "POST",
    headers: { authorization: "Bearer " + phoneA.token, "content-type": "application/json" },
    body: JSON.stringify({ battery: { percent, charging: false }, network: { type: "wifi", ssid: "Lab" }, model: "Scenario A", activeApp: "com.scenario.phone" }),
  });
  await beat(55);
  await waitFor(async () => {
    const detail = await api("/api/panel/devices/" + phoneA.device.id);
    return detail.device.batteryPercent === 55 ? true : null;
  }, 8000, "battery 55 not stored");
  await sleep(600);
  await beat(12);
  const first = await waitRun(created.scenario.id, (item) => item.status === "success", 15000, "battery run missing");
  await beat(9);
  await sleep(1500);
  const runs = (await runsFor(created.scenario.id)).filter((item) => item.status === "success");
  if (runs.length !== 1) throw new Error("expected one success, got " + runs.length + " first " + first.id);
});

await scenario("if branch, wait and retry recover from a transient failure", async () => {
  pollerA.failShellOnce = true;
  const created = await api("/api/panel/scenarios", {
    method: "POST",
    body: JSON.stringify({
      name: "E2E logic",
      definition: definition({
        deviceIds: [phoneA.device.id],
        trigger: { type: "manual" },
        steps: [
          {
            id: "if1",
            type: "if",
            enabled: true,
            timeoutMs: 20000,
            config: { field: "device.online", operator: "equals", value: "true", onFalse: "stop" },
            thenSteps: [{ id: "then1", type: "wait", enabled: true, timeoutMs: 5000, config: { ms: 20 }, thenSteps: [], elseSteps: [] }],
            elseSteps: [{ id: "else1", type: "shell", enabled: true, timeoutMs: 15000, config: { command: "echo ELSE-BAD" }, thenSteps: [], elseSteps: [] }],
          },
          { id: "wait1", type: "wait", enabled: true, timeoutMs: 5000, config: { ms: 30 }, thenSteps: [], elseSteps: [] },
          {
            id: "retry1",
            type: "retry",
            enabled: true,
            timeoutMs: 20000,
            config: { attempts: 3, delayMs: 50 },
            thenSteps: [{ id: "retry-shell", type: "shell", enabled: true, timeoutMs: 15000, config: { command: "echo RETRY-OK" }, thenSteps: [], elseSteps: [] }],
            elseSteps: [],
          },
        ],
      }),
    }),
  });
  const ran = await api("/api/panel/scenarios/" + created.scenario.id + "/run", {
    method: "POST",
    body: JSON.stringify({ deviceId: phoneA.device.id, dryRun: false }),
  });
  if (ran.run.status !== "success") throw new Error(ran.run.error || ran.run.status);
  const steps = ran.run.steps || [];
  if (!steps.some((step) => step.id === "then1" && step.status === "success")) throw new Error("true branch did not run");
  if (steps.some((step) => step.id === "else1")) throw new Error("false branch ran");
  const detail = await api("/api/panel/devices/" + phoneA.device.id);
  if ((detail.commands || []).some((item) => String(item.stdout || "").includes("ELSE-BAD"))) throw new Error("false branch ran");
  if (!(ran.run.steps || []).some((step) => step.type === "wait" && step.status === "success")) throw new Error("wait missing");
  if (!(ran.run.steps || []).some((step) => step.type === "retry" && step.status === "success")) throw new Error("retry missing");
});

await scenario("webhook trigger runs and SSRF blocks private addresses", async () => {
  const hook = await api("/api/panel/scenarios", {
    method: "POST",
    body: JSON.stringify({
      name: "E2E webhook",
      definition: definition({
        targetMode: "devices",
        deviceIds: [phoneA.device.id],
        trigger: { type: "webhook" },
        steps: [{ id: "w1", type: "wait", enabled: true, timeoutMs: 5000, config: { ms: 10 }, thenSteps: [], elseSteps: [] }],
      }),
    }),
  });
  const denied = await fetch(base + "/api/scenarios/webhook/sw_invalid_token_value_123456", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ title: "nope" }),
  });
  if (denied.status !== 401) throw new Error("bad token status " + denied.status);
  const fired = await fetch(base + "/api/scenarios/webhook/" + hook.webhookToken, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ title: "hook", text: "payload" }),
  });
  const firedBody = await fired.json();
  if (!fired.ok || firedBody.run?.status !== "success") throw new Error("webhook run " + fired.status + " " + JSON.stringify(firedBody));

  for (const url of ["http://127.0.0.1/", "http://169.254.169.254/latest/meta-data"]) {
    const blocked = await api("/api/panel/scenarios", {
      method: "POST",
      body: JSON.stringify({
        name: "E2E SSRF",
        definition: definition({
          deviceIds: [phoneA.device.id],
          steps: [{ id: "http1", type: "http_webhook", enabled: true, timeoutMs: 15000, config: { url, method: "GET", body: "" }, thenSteps: [], elseSteps: [] }],
        }),
      }),
    });
    const ran = await api("/api/panel/scenarios/" + blocked.scenario.id + "/run", {
      method: "POST",
      body: JSON.stringify({ deviceId: phoneA.device.id, dryRun: false }),
    });
    if (ran.run.status !== "failed") throw new Error(url + " was not blocked");
    const err = String(ran.run.error || "") + JSON.stringify(ran.run.steps || []);
    if (!/недоступ|Адрес|URL|http/i.test(err) && ran.run.status !== "failed") throw new Error(err);
  }
});

await scenario("cross-device clipboard, notes, and email dry-run", async () => {
  const created = await api("/api/panel/scenarios", {
    method: "POST",
    body: JSON.stringify({
      name: "E2E forward",
      definition: definition({
        deviceIds: [phoneA.device.id],
        trigger: { type: "notification.received" },
        steps: [
          { id: "fwd", type: "cross_device", enabled: true, timeoutMs: 15000, config: { targetDeviceId: phoneB.device.id, action: "clipboard_set", payload: "{{event.text}}" }, thenSteps: [], elseSteps: [] },
          { id: "note", type: "save_note", enabled: true, timeoutMs: 5000, config: { title: "SMS", text: "{{event.text}}" }, thenSteps: [], elseSteps: [] },
          { id: "mail", type: "send_email", enabled: true, timeoutMs: 10000, config: { to: "owner@example.com", subject: "{{event.title}}", body: "{{event.text}}", includeScreenshot: false }, thenSteps: [], elseSteps: [] },
        ],
      }),
    }),
  });
  const dry = await api("/api/panel/scenarios/" + created.scenario.id + "/run", {
    method: "POST",
    body: JSON.stringify({ deviceId: phoneA.device.id, dryRun: true, event: { title: "Почта", text: "preview-mail" } }),
  });
  if (dry.run.status !== "success") throw new Error(dry.run.error || dry.run.status);
  if (!(dry.run.steps || []).some((step) => step.type === "send_email" && String(step.stdout).includes("owner@example.com") && String(step.stdout).includes("preview-mail"))) {
    throw new Error("email dry-run preview missing");
  }
  const before = pollerB.commands.length;
  const posted = await fetch(base + "/api/device/events", {
    method: "POST",
    headers: { authorization: "Bearer " + phoneA.token, "content-type": "application/json" },
    body: JSON.stringify({ kind: "notification", title: "Банк", body: "перевод на планшет", payload: { package: "com.bank" } }),
  });
  if (!posted.ok) throw new Error("event status " + posted.status);
  const run = await waitRun(created.scenario.id, (item) => item.dry_run !== true && (item.status === "success" || item.status === "failed"), 20000, "forward run missing");
  const steps = Array.isArray(run.steps) ? run.steps : JSON.parse(run.steps || "[]");
  if (!steps.some((step) => step.type === "cross_device" && step.status === "success")) throw new Error("cross_device failed " + JSON.stringify(steps));
  if (!steps.some((step) => step.type === "save_note" && step.status === "success")) throw new Error("save_note failed");
  const mail = steps.find((step) => step.type === "send_email");
  if (!mail || mail.status !== "failed" || !String(mail.error || "").includes("Настройте SMTP или Resend API")) {
    throw new Error("email without transport should ask for settings: " + JSON.stringify(mail));
  }
  await waitFor(() => pollerB.commands.slice(before).some((command) => command.type === "clipboard_set" && String(command.payload?.text || "").includes("перевод на планшет")), 8000, "device B did not receive clipboard");
  const notes = await api("/api/panel/scenarios/notes");
  if (!(notes.notes || []).some((note) => String(note.body || "").includes("перевод на планшет"))) throw new Error("note missing");
});

await scenario("manual dry-run records a simulator run", async () => {
  const dry = await api("/api/panel/scenarios/" + createdId + "/run", {
    method: "POST",
    body: JSON.stringify({ deviceId: phoneA.device.id, dryRun: true, event: { title: "sim", text: "dry" } }),
  });
  if (dry.run.status !== "success") throw new Error(dry.run.error || dry.run.status);
  const runs = await runsFor(createdId);
  if (!runs.some((item) => item.dry_run === true && item.status === "success")) throw new Error("dry run not stored");
});

await scenario("clipboard trigger, note scenario_id, ai_task dry-run, Cyrillic input_text, and integrations masking", async () => {
  const intPut = await api("/api/panel/scenarios/integrations", {
    method: "PUT",
    body: JSON.stringify({
      smtpHost: "smtp.example.com",
      smtpPort: 587,
      smtpUser: "mailer@example.com",
      smtpPass: "super-secret-smtp-pass",
      smtpFrom: "mailer@example.com",
      resendKey: "re_secret_12345",
      telegramToken: "123456:ABCDEF_secret_token_value",
    }),
  });
  const pub = intPut.integrations || {};
  if (!pub.smtpConfigured || !pub.smtpPassSet || !pub.resendConfigured || !pub.telegramConfigured) {
    throw new Error("integrations flags missing: " + JSON.stringify(pub));
  }
  const intRaw = JSON.stringify(intPut);
  if (intRaw.includes("super-secret-smtp-pass") || intRaw.includes("re_secret_12345") || intRaw.includes("ABCDEF_secret_token_value")) {
    throw new Error("secret leaked in integrations PUT response!");
  }
  const intGet = await api("/api/panel/scenarios/integrations");
  const getRaw = JSON.stringify(intGet);
  if (getRaw.includes("super-secret-smtp-pass") || getRaw.includes("re_secret_12345") || getRaw.includes("ABCDEF_secret_token_value")) {
    throw new Error("secret leaked in integrations GET response!");
  }

  // Clean secrets afterwards
  await api("/api/panel/scenarios/integrations", {
    method: "PUT",
    body: JSON.stringify({ smtpHost: "", smtpFrom: "", smtpUser: "", clearSmtpPass: true, clearResendKey: true, clearTelegramToken: true }),
  });

  const clipScn = await api("/api/panel/scenarios", {
    method: "POST",
    body: JSON.stringify({
      name: "E2E clipboard",
      definition: definition({
        deviceIds: [phoneA.device.id],
        trigger: { type: "clipboard.changed", text: "Привет", textMode: "contains" },
        steps: [
          { id: "n1", type: "save_note", enabled: true, timeoutMs: 5000, config: { title: "Буфер", text: "{{event.text}}" }, thenSteps: [], elseSteps: [] },
          { id: "t1", type: "input_text", enabled: true, timeoutMs: 15000, config: { text: "Привет мир" }, thenSteps: [], elseSteps: [] },
        ],
      }),
    }),
  });
  const posted = await fetch(base + "/api/device/events", {
    method: "POST",
    headers: { authorization: "Bearer " + phoneA.token, "content-type": "application/json" },
    body: JSON.stringify({ kind: "clipboard", title: "Буфер обмена", body: "Привет из планшета", payload: {} }),
  });
  if (!posted.ok) throw new Error("clipboard event status " + posted.status);
  const run = await waitRun(clipScn.scenario.id, (item) => item.status === "success", 15000, "clipboard run missing");
  const steps = Array.isArray(run.steps) ? run.steps : JSON.parse(run.steps || "[]");
  if (!steps.some((s) => s.type === "input_text" && s.status === "success")) throw new Error("cyrillic input_text failed: " + JSON.stringify(steps));
  const notes = await api("/api/panel/scenarios/notes");
  if (!(notes.notes || []).some((note) => note.scenario_id === clipScn.scenario.id && String(note.body || "").includes("Привет из планшета"))) {
    throw new Error("note missing scenario_id link");
  }

  const aiScn = await api("/api/panel/scenarios", {
    method: "POST",
    body: JSON.stringify({
      name: "E2E ai_task",
      definition: definition({
        deviceIds: [phoneA.device.id],
        steps: [
          { id: "ai1", type: "ai_task", enabled: true, timeoutMs: 15000, config: { goal: "Проверь батарею", maxSteps: 3 }, thenSteps: [], elseSteps: [] },
        ],
      }),
    }),
  });
  const aiDry = await api("/api/panel/scenarios/" + aiScn.scenario.id + "/run", {
    method: "POST",
    body: JSON.stringify({ deviceId: phoneA.device.id, dryRun: true }),
  });
  if (aiDry.run.status !== "success") throw new Error("ai_task dry-run failed: " + JSON.stringify(aiDry));
});

await scenario("SDK and iOS bridge devices can run scoped scenarios", async () => {
  const sdkScenario = await api("/api/panel/scenarios", {
    method: "POST",
    body: JSON.stringify({
      name: "E2E SDK clip",
      definition: definition({
        deviceIds: [sdk.device.id],
        steps: [{ id: "clip", type: "clipboard_set", enabled: true, timeoutMs: 20000, config: { text: "sdk-scenario" }, thenSteps: [], elseSteps: [] }],
      }),
    }),
  });
  const sdkRun = await api("/api/panel/scenarios/" + sdkScenario.scenario.id + "/run", {
    method: "POST",
    body: JSON.stringify({ deviceId: sdk.device.id }),
  });
  if (sdkRun.run.status !== "success") throw new Error("sdk " + (sdkRun.run.error || sdkRun.run.status));

  if (iosTarget) {
    const iosScenario = await api("/api/panel/scenarios", {
      method: "POST",
      body: JSON.stringify({
        name: "E2E iOS url",
        definition: definition({
          deviceIds: [iosTarget.id],
          steps: [{ id: "url", type: "open_url", enabled: true, timeoutMs: 20000, config: { url: "https://example.com" }, thenSteps: [], elseSteps: [] }],
        }),
      }),
    });
    const iosRun = await api("/api/panel/scenarios/" + iosScenario.scenario.id + "/run", {
      method: "POST",
      body: JSON.stringify({ deviceId: iosTarget.id }),
    });
    if (iosRun.run.status !== "success") throw new Error("ios " + (iosRun.run.error || iosRun.run.status));
  }
  void androidTarget;
});

for (const poller of pollers) poller.state.stop = true;
for (const child of children) child.kill("SIGTERM");
await cleanup();

const failed = results.filter((item) => !item.ok);
if (failed.length) {
  console.error(failed.length + " scenario builder checks failed");
  process.exit(1);
}
console.log("scenario builder e2e ok");
