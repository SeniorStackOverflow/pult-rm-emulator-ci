// Patcher e2e verifier: drives a patched (injected) APK through the panel API.
// Mirrors scripts/e2e-scenarios.mjs helpers. Env: PULT_URL, PULT_PANEL_PASSWORD,
// PULT_DEVICE_ID, PULT_ANDROID_API, PULT_E2E_REPORT.
import { writeFile } from "node:fs/promises";

const base = (process.env.PULT_URL || "http://127.0.0.1:3000").replace(/\/$/, "");
const password = process.env.PULT_PANEL_PASSWORD || process.env.PULT_LOCAL_PANEL_PASSWORD;
const deviceId = process.env.PULT_DEVICE_ID;
const reportPath = process.env.PULT_E2E_REPORT || "android-report.json";
const apiLevel = process.env.PULT_ANDROID_API || "?";
const results = [];
let cookie = "";

function record(name, ok, detail) {
  results.push({ name, ok, detail: detail || "" });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? " — " + detail : ""}`);
}

async function scenario(name, fn) {
  try {
    const detail = await fn();
    record(name, true, typeof detail === "string" ? detail : "");
    return true;
  } catch (error) {
    record(name, false, error instanceof Error ? error.message : String(error));
    return false;
  }
}

async function api(pathname, init = {}) {
  const headers = Object.assign({ "x-pult-panel": "1" }, init.headers || {});
  if (cookie) headers.cookie = cookie;
  if (init.body && !headers["content-type"]) headers["content-type"] = "application/json";
  const response = await fetch(base + pathname, { ...init, headers });
  const text = await response.text();
  let data = {};
  try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
  if (!response.ok) throw new Error(`${pathname} -> ${response.status} ${data.error || text}`);
  return data;
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function waitFor(fn, ms, what) {
  const deadline = Date.now() + ms;
  let last;
  while (Date.now() < deadline) {
    try { const v = await fn(); if (v) return v; } catch (e) { last = e; }
    await sleep(2000);
  }
  throw new Error("timeout waiting for " + what + (last ? ` (${last.message})` : ""));
}

async function login() {
  const response = await fetch(base + "/api/panel/login", {
    method: "POST",
    headers: { "content-type": "application/json", "x-pult-panel": "1" },
    body: JSON.stringify({ username: "owner", password }),
  });
  if (!response.ok) throw new Error("login " + response.status);
  cookie = (response.headers.get("set-cookie") || "").split(";")[0];
}

function waitCommand(commandId, timeout = 45000) {
  return waitFor(async () => {
    const detail = await api("/api/panel/devices/" + deviceId);
    const command = (detail.commands || []).find((item) => item.id === commandId);
    if (command && (command.status === "completed" || command.status === "failed")) return command;
    return null;
  }, timeout, "command " + commandId);
}

async function runCommand(type, payload = {}) {
  const queued = await api("/api/panel/devices/" + deviceId + "/commands", {
    method: "POST",
    body: JSON.stringify({ type, payload }),
  });
  return waitCommand(queued.command.id);
}

async function main() {
  if (!password) throw new Error("panel password missing");
  if (!deviceId) throw new Error("PULT_DEVICE_ID missing");
  await login();

  let ok = true;

  ok = await scenario(`Patcher API ${apiLevel}: patched app heartbeat`, async () => {
    await waitFor(async () => {
      const detail = await api("/api/panel/devices/" + deviceId);
      return detail.device && detail.device.online ? detail : null;
    }, 90000, "patched app heartbeat");
    const detail = await api("/api/panel/devices/" + deviceId);
    const d = detail.device;
    if (!d.model || d.model === "Pult SDK") throw new Error("expected real device model, got " + d.model);
    if (!(d.activeApp || "").includes("dev.pult.sdk.sample")) throw new Error("expected activeApp dev.pult.sdk.sample, got " + d.activeApp);
    if (!(d.storageFreeMb > 0)) throw new Error("expected storageFreeMb > 0, got " + d.storageFreeMb);
    if (!(d.screenWidth > 0 && d.screenHeight > 0)) throw new Error(`expected screenWidth/Height > 0, got ${d.screenWidth}x${d.screenHeight}`);
    if (!(d.ramFreeMb > 0 && d.ramTotalMb > 0)) throw new Error(`expected ramFree/Total > 0, got ${d.ramFreeMb}/${d.ramTotalMb}`);
    return `online, model=${d.model}, bat=${d.batteryPercent}%, free=${d.storageFreeMb}MB, screen=${d.screenWidth}x${d.screenHeight}, ram=${d.ramFreeMb}/${d.ramTotalMb}MB, temp=${d.batteryTempC}C, badge=${d.badge}`;
  }) && ok;

  ok = await scenario(`Patcher API ${apiLevel}: injected shizuku_status action`, async () => {
    const st = await runCommand("shizuku_status");
    if (st.status !== "completed" || !(st.stdout || "").includes("Shizuku"))
      throw new Error(st.stdout || st.stderr || st.status);
    return (st.stdout || "").slice(0, 80).trim();
  }) && ok;

  ok = await scenario(`Patcher API ${apiLevel}: injected vibrate action`, async () => {
    const vib = await runCommand("vibrate", { durationMs: 120 });
    if (vib.status !== "completed" || !(vib.stdout || "").includes("vibrated"))
      throw new Error(vib.stdout || vib.stderr || vib.status);
    return (vib.stdout || "").trim();
  }) && ok;

  ok = await scenario(`Patcher API ${apiLevel}: injected ring action`, async () => {
    const ring = await runCommand("ring", { durationMs: 300 });
    if (ring.status !== "completed")
      throw new Error(ring.stdout || ring.stderr || ring.status);
    return (ring.stdout || "ring ok").trim();
  }) && ok;

  ok = await scenario(`Patcher API ${apiLevel}: injected notifications_list action`, async () => {
    const nl = await runCommand("notifications_list");
    const msg = `${nl.stdout || ""} ${nl.stderr || ""}`.toLowerCase();
    if (nl.status === "completed") return (nl.stdout || "ok").split("\n")[0].trim();
    if (msg.includes("shizuku")) return "graceful Shizuku-required response";
    throw new Error(nl.stdout || nl.stderr || nl.status);
  }) && ok;

  ok = await scenario(`Patcher API ${apiLevel}: injected input keyevent action`, async () => {
    const inp = await runCommand("input", { mode: "keyevent", key: "VOLUME_UP" });
    const msg = `${inp.stdout || ""} ${inp.stderr || ""}`.toLowerCase();
    if (inp.status === "completed") return (inp.stdout || "ok").trim();
    if (msg.includes("shizuku")) return "graceful Shizuku-required response";
    throw new Error(inp.stdout || inp.stderr || inp.status);
  }) && ok;

  ok = await scenario(`Patcher API ${apiLevel}: injected actions ping`, async () => {
    const ping = await runCommand("ping");
    if (ping.status !== "completed" || !(ping.stdout || "").includes("pong injected"))
      throw new Error(ping.stdout || ping.stderr || ping.status);
    return (ping.stdout || "").trim();
  }) && ok;

  ok = await scenario(`Patcher API ${apiLevel}: injected shell command`, async () => {
    const shell = await runCommand("shell", { command: "echo patcher-shell-ok" });
    if (shell.status !== "completed" || !(shell.stdout || "").includes("patcher-shell-ok"))
      throw new Error(shell.stdout || shell.stderr || shell.status);
    return (shell.stdout || "").trim();
  }) && ok;

  ok = await scenario(`Patcher API ${apiLevel}: host package reported`, async () => {
    const apps = await runCommand("list_apps");
    if (apps.status !== "completed" || !(apps.stdout || "").includes("dev.pult.sdk.sample"))
      throw new Error(apps.stdout || apps.stderr || apps.status);
    return (apps.stdout || "").trim();
  }) && ok;

  ok = await scenario(`Patcher API ${apiLevel}: injected file_list action`, async () => {
    const files = await runCommand("file_list", { path: "~" });
    if (files.status !== "completed" || !(files.stdout || "").includes("dev.pult.sdk.sample"))
      throw new Error(files.stdout || files.stderr || files.status);
    if (!Array.isArray(files.resultPayload?.entries))
      throw new Error("expected structured resultPayload.entries array");
    return (files.stdout || "").split("\n")[0].trim() + ` (${files.resultPayload.entries.length} entries)`;
  }) && ok;

  ok = await scenario(`Patcher API ${apiLevel}: injected clipboard_set action`, async () => {
    const clip = await runCommand("clipboard_set", { text: "pult-clip-ok" });
    if (clip.status !== "completed" || !(clip.stdout || "").includes("copied"))
      throw new Error(clip.stdout || clip.stderr || clip.status);
    return (clip.stdout || "").trim();
  }) && ok;

  await writeFile(reportPath, JSON.stringify({
    mode: "real", suite: "patcher", url: base, results,
  }, null, 2));
  process.exit(ok ? 0 : 1);
}

main().catch(async (e) => {
  results.push({ name: "harness", ok: false, detail: e.message });
  await writeFile(reportPath, JSON.stringify({ mode: "real", suite: "patcher", results }, null, 2));
  console.error(e);
  process.exit(1);
});
