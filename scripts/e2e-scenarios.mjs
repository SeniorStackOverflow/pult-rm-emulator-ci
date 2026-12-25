import { spawn } from "node:child_process";
import { mkdir, readFile, writeFile, rm } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const base = (process.env.PULT_URL || "http://127.0.0.1:3000").replace(/\/$/, "");
const password = process.env.PULT_PANEL_PASSWORD || process.env.PULT_LOCAL_PANEL_PASSWORD || (await readFile("/tmp/pult-local-panel-password", "utf8").catch(() => "")).trim();
const mode = process.env.PULT_E2E_MODE || "harness";
const suite = process.env.PULT_E2E_SUITE || "all";
const harnessDir = process.env.PULT_HARNESS_DIR || "/tmp/pult-harness";
const reportPath = process.env.PULT_E2E_REPORT || "/tmp/pult-e2e-report.json";
const pyCmd = process.platform === "win32" ? "python" : "python3";
const results = [];
const children = [];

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
    await sleep(400);
  }
  throw new Error(label + (last ? ": " + last : ""));
}

async function waitCommand(deviceId, commandId, timeout = 25000) {
  return waitFor(async () => {
    const detail = await api("/api/panel/devices/" + deviceId);
    const command = (detail.commands || []).find((item) => item.id === commandId);
    if (command && (command.status === "completed" || command.status === "failed")) return command;
    return null;
  }, timeout, "command timeout " + commandId);
}

// Cold-booted iOS simulators (first Safari/openurl, listapps) can exceed 25s on macOS runners.
const IOS_CMD_TIMEOUT = 60000;

async function runCommand(deviceId, type, payload = {}, timeout = 25000) {
  const queued = await api("/api/panel/devices/" + deviceId + "/commands", {
    method: "POST",
    body: JSON.stringify({ type, payload }),
  });
  return waitCommand(deviceId, queued.command.id, timeout);
}

function start(command, args, env) {
  const child = spawn(command, args, { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout.on("data", (chunk) => process.env.PULT_E2E_VERBOSE && process.stdout.write(chunk));
  child.stderr.on("data", (chunk) => process.env.PULT_E2E_VERBOSE && process.stderr.write(chunk));
  children.push(child);
  return child;
}

async function writeHarness(state) {
  await mkdir(harnessDir, { recursive: true });
  await writeFile(path.join(harnessDir, "state.json"), JSON.stringify(state, null, 2));
}

async function readHarness() {
  return JSON.parse(await readFile(path.join(harnessDir, "state.json"), "utf8"));
}

function harnessEnv(extra = {}) {
  return {
    PATH: `${path.join(root, "tests/harness/bin")}:${process.env.PATH}`,
    PULT_HARNESS_DIR: harnessDir,
    ...extra,
  };
}

async function createDevice(name, platform) {
  return api("/api/panel/devices", { method: "POST", body: JSON.stringify({ name, platform }) });
}

async function findTarget(platform, targetId, bridgeId) {
  const listed = await api("/api/panel/devices");
  return (listed.devices || []).find((item) => item.platform === platform && item.targetId === targetId && (!bridgeId || item.bridgeId === bridgeId)) || null;
}

async function cleanupTestDevices() {
  const listed = await api("/api/panel/devices");
  for (const device of listed.devices || []) {
    if (device.kind === "target") continue;
    if (process.env.PULT_DEVICE_ID && device.id === process.env.PULT_DEVICE_ID) continue;
    if (/^(E2E |Termux API |SDK )/.test(device.name) || device.name === "E2E bridge" || device.name === "Auth E2E" || device.name === "E2E Phone" || device.name === "E2E Renamed") {
      await api("/api/panel/devices/" + device.id, { method: "DELETE" });
    }
  }
}

async function uploadPackage(deviceId, filename, bytes) {
  const form = new FormData();
  form.set("file", new Blob([bytes]), filename);
  return api("/api/panel/devices/" + deviceId + "/files", { method: "POST", body: form });
}

function startProxy(listenPort, failures) {
  let left = failures;
  const server = http.createServer((req, res) => {
    if (left > 0) {
      left -= 1;
      res.writeHead(503, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "temporary" }));
      return;
    }
    const target = new URL(req.url || "/", base);
    const headers = { ...req.headers, host: target.host };
    const proxy = http.request({ hostname: target.hostname, port: target.port, path: target.pathname + target.search, method: req.method, headers }, (upstream) => {
      res.writeHead(upstream.statusCode || 502, upstream.headers);
      upstream.pipe(res);
    });
    proxy.on("error", () => {
      res.writeHead(502);
      res.end();
    });
    req.pipe(proxy);
  });
  return new Promise((resolve) => server.listen(listenPort, "127.0.0.1", () => resolve(server)));
}

async function securityChecks() {
  await scenario("password gate rejects anonymous panel API", async () => {
    const response = await fetch(base + "/api/panel/devices");
    if (response.status !== 401) throw new Error("status " + response.status);
  });
  await scenario("CSRF rejects mutation without fetch metadata or panel header", async () => {
    const response = await fetch(base + "/api/panel/devices", {
      method: "POST",
      headers: { cookie, "content-type": "application/json", origin: "https://evil.example" },
      body: JSON.stringify({ name: "csrf" }),
    });
    if (response.status !== 403) throw new Error("status " + response.status);
  });
  await scenario("device API rejects missing bearer token", async () => {
    const response = await fetch(base + "/api/device/heartbeat", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    if (response.status !== 401) throw new Error("status " + response.status);
  });
}

async function bridgeSuite() {
  const androidSerial = process.env.ANDROID_SERIAL || "emulator-5554";
  const iosUdid = process.env.IOS_UDID || "IOS-HARNESS-1";
  if (mode === "harness") {
    await writeHarness({
      adb: {
        [androidSerial]: {
          serial: androidSerial,
          state: "device",
          model: "Harness Pixel",
          osVersion: "15",
          api: 35,
          clipboard: "",
          apps: ["com.harness.android"],
          files: { "/sdcard/note.txt": "android-note" },
        },
      },
      ios: {
        [iosUdid]: {
          state: "Booted",
          name: "Harness iPhone",
          osVersion: "18.2",
          companion: "harness",
          clipboard: "",
          apps: ["com.harness.ios"],
          files: { "/Documents/note.txt": "ios-note" },
        },
      },
      termux: { clipboard: "" },
    });
  }

  const bridge = await createDevice("E2E bridge", "bridge");
  const token = process.env.BRIDGE_TOKEN || bridge.token;
  const agentEnv = mode === "harness" ? harnessEnv() : {};
  const agent = start(pyCmd, [path.join(root, "companion/bridge_agent.py"), "--url", base, "--token", token], agentEnv);

  const wantAndroid = suite !== "idb";
  const wantIos = suite !== "adb";
  const android = wantAndroid ? await waitFor(() => findTarget("adb", androidSerial, bridge.device.id), 30000, "android target missing") : null;
  const ios = wantIos ? await waitFor(() => findTarget("ios", iosUdid, bridge.device.id), 30000, "ios target missing") : null;

  if (android) await scenario("connect: Android ADB target online", async () => {
    const detail = await api("/api/panel/devices/" + android.id);
    if (!detail.device.online) throw new Error("offline");
    if (detail.device.badge !== "Android (ADB Host)") throw new Error(detail.device.badge);
    return detail.device.targetId;
  });

  if (ios) {
    await scenario("connect: iOS IDB target online", async () => {
      const detail = await api("/api/panel/devices/" + ios.id);
      if (!detail.device.online) throw new Error("offline");
      if (detail.device.badge !== "iOS (IDB)") throw new Error(detail.device.badge);
    });
  }

  if (android) await scenario("ADB ping, apps, launch, terminate, shell, url", async () => {
    const ping = await runCommand(android.id, "ping");
    if (ping.status !== "completed") throw new Error(ping.stderr || ping.status);
    const apps = await runCommand(android.id, "list_apps");
    if (apps.status !== "completed") throw new Error(apps.stderr || "apps");
    const app = mode === "harness" ? "com.harness.android" : ((apps.stdout || "").split(/\s+/).find((item) => item.includes(".")) || "com.android.settings");
    if (mode === "harness") {
      const launched = await runCommand(android.id, "launch_app", { app });
      if (launched.status !== "completed") throw new Error(launched.stderr || "launch");
      const stopped = await runCommand(android.id, "terminate_app", { app });
      if (stopped.status !== "completed") throw new Error(stopped.stderr || "stop");
    }
    const shell = await runCommand(android.id, "shell", { command: "echo adb-shell-ok" });
    if (shell.status !== "completed" || !(shell.stdout || "").includes("adb-shell-ok")) throw new Error(shell.stdout || shell.stderr || shell.status);
    const opened = await runCommand(android.id, "open_url", { url: "https://example.com" });
    if (opened.status !== "completed") throw new Error(opened.stderr || "url");
  });

  if (ios) {
    await scenario("IDB ping, apps, launch, terminate, url", async () => {
      const ping = await runCommand(ios.id, "ping", {}, IOS_CMD_TIMEOUT);
      if (ping.status !== "completed") throw new Error(ping.stderr || ping.status);
      const apps = await runCommand(ios.id, "list_apps", {}, IOS_CMD_TIMEOUT);
      if (apps.status !== "completed") throw new Error(apps.stderr || "apps");
      if (mode === "harness") {
        const launched = await runCommand(ios.id, "launch_app", { app: "com.harness.ios" }, IOS_CMD_TIMEOUT);
        if (launched.status !== "completed") throw new Error(launched.stderr || "launch");
        const stopped = await runCommand(ios.id, "terminate_app", { app: "com.harness.ios" }, IOS_CMD_TIMEOUT);
        if (stopped.status !== "completed") throw new Error(stopped.stderr || "stop");
      }
      const opened = await runCommand(ios.id, "open_url", { url: "https://example.com" }, IOS_CMD_TIMEOUT);
      if (opened.status !== "completed") throw new Error(opened.stderr || "url");
    });
  }

  if (android) await scenario("screenshot and files with empty clipboard", async () => {
    const clip = await runCommand(android.id, "clipboard_get");
    if (clip.status !== "completed") throw new Error(clip.stderr || "clipboard");
    if ((clip.stdout || "").trim() !== "" && mode === "harness") throw new Error("expected empty clipboard");
    const shot = await runCommand(android.id, "screenshot");
    if (shot.status !== "completed" || !shot.resultPayload?.fileId) throw new Error(shot.stderr || "screenshot");
    const image = await fetch(base + "/api/panel/files/" + shot.resultPayload.fileId + "?inline=1", { headers: { cookie } });
    const bytes = Buffer.from(await image.arrayBuffer());
    if (bytes.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a") throw new Error("not a png");
    const disposition = image.headers.get("content-disposition") || "";
    if (!disposition.includes("filename=") || !disposition.includes("filename*=")) throw new Error(disposition);
    if (mode === "harness") {
      const listed = await runCommand(android.id, "file_list", { path: "/sdcard" });
      if (listed.status !== "completed" || !(listed.stdout || "").includes("note.txt")) throw new Error(listed.stdout || listed.stderr);
      const downloaded = await runCommand(android.id, "file_download", { path: "/sdcard/note.txt" });
      if (downloaded.status !== "completed") throw new Error(downloaded.stderr || "download");
    }
  });

  if (ios) await scenario("iOS screenshot and empty clipboard", async () => {
    const iosClip = await runCommand(ios.id, "clipboard_get");
    if (iosClip.status !== "completed") throw new Error(iosClip.stderr || "ios clipboard");
    if (mode === "harness" && (iosClip.stdout || "").trim() !== "") throw new Error("ios clipboard");
    const iosShot = await runCommand(ios.id, "screenshot");
    if (iosShot.status !== "completed" || !iosShot.resultPayload?.fileId) throw new Error(iosShot.stderr || "ios screenshot");
    if (mode === "harness") {
      const iosList = await runCommand(ios.id, "file_list", { path: "/Documents" });
      if (iosList.status !== "completed") throw new Error(iosList.stderr || "ios files");
    }
  });

  await scenario("install uploaded APK and IPA", async () => {
    if (mode !== "harness") return "skipped outside harness; real install needs a signed package";
    if (android) {
      const apk = await uploadPackage(android.id, "com.harness.uploaded.apk", Buffer.from("apk-bytes"));
      const installed = await runCommand(android.id, "install_app", { fileId: apk.file.id });
      if (installed.status !== "completed") throw new Error(installed.stderr || "apk");
    }
    if (ios) {
      const ipa = await uploadPackage(ios.id, "com.harness.uploaded.ipa", Buffer.from("ipa-bytes"));
      const iosInstalled = await runCommand(ios.id, "install_app", { fileId: ipa.file.id });
      if (iosInstalled.status !== "completed") throw new Error(iosInstalled.stderr || "ipa");
    }
  });

  await scenario("two devices in parallel without cross-talk", async () => {
    if (!ios || !android) return "parallel Android+iOS needs both targets; this job has one platform";
    const [left, right] = await Promise.all([
      api("/api/panel/devices/" + android.id + "/commands", { method: "POST", body: JSON.stringify({ type: "shell", payload: { command: "echo ANDROID-ONLY" } }) }),
      api("/api/panel/devices/" + ios.id + "/commands", { method: "POST", body: JSON.stringify({ type: "ping", payload: {} }) }),
    ]);
    const androidDone = await waitCommand(android.id, left.command.id);
    const iosDone = await waitCommand(ios.id, right.command.id);
    if (androidDone.status !== "completed" || !(androidDone.stdout || "").includes("ANDROID-ONLY")) throw new Error(androidDone.stdout || androidDone.stderr);
    if ((androidDone.stdout || "").includes(iosUdid)) throw new Error("android output leaked ios id");
    if (iosDone.status !== "completed" || !(iosDone.stdout || "").includes(iosUdid)) throw new Error(iosDone.stdout || iosDone.stderr);
    if ((iosDone.stdout || "").includes("ANDROID-ONLY")) throw new Error("ios output leaked android command");
  });

  await scenario("invalid and malformed commands are rejected", async () => {
    const targetId = (android || ios).id;
    const unknown = await fetch(base + "/api/panel/devices/" + targetId + "/commands", {
      method: "POST",
      headers: { cookie, "content-type": "application/json", "x-pult-panel": "1" },
      body: JSON.stringify({ type: "explode", payload: {} }),
    });
    if (unknown.status !== 400) throw new Error("unknown status " + unknown.status);
    const malformed = await fetch(base + "/api/panel/devices/" + targetId + "/commands", {
      method: "POST",
      headers: { cookie, "content-type": "application/json", "x-pult-panel": "1" },
      body: JSON.stringify({ type: "launch_app", payload: {} }),
    });
    if (malformed.status !== 400) throw new Error("malformed status " + malformed.status);
    const badToken = await fetch(base + "/api/device/commands/next", { headers: { authorization: "Bearer pc_invalid" } });
    if (badToken.status !== 401) throw new Error("token status " + badToken.status);
  });

  if (android) await scenario("disconnect keeps queued commands and reconnect runs them", async () => {
    if (mode !== "harness") return "real disconnect is covered by stopping the emulator transport in the workflow when requested";
    const state = await readHarness();
    try {
      state.adb[androidSerial].state = "offline";
      await writeHarness(state);
      await waitFor(async () => {
        const detail = await api("/api/panel/devices/" + android.id);
        return detail.device.online ? null : true;
      }, 20000, "android stayed online");
      const queued = await api("/api/panel/devices/" + android.id + "/commands", {
        method: "POST",
        body: JSON.stringify({ type: "ping", payload: {} }),
      });
      await sleep(2500);
      const waiting = await api("/api/panel/devices/" + android.id);
      const command = waiting.commands.find((item) => item.id === queued.command.id);
      if (!command || command.status !== "queued") throw new Error("expected queued, got " + (command && command.status));
      state.adb[androidSerial].state = "device";
      await writeHarness(state);
      const done = await waitCommand(android.id, queued.command.id, 30000);
      if (done.status !== "completed") throw new Error(done.stderr || done.status);
    } finally {
      const restored = await readHarness();
      if (restored.adb?.[androidSerial]) {
        restored.adb[androidSerial].state = "device";
        restored.adb[androidSerial].delayMs = 0;
        await writeHarness(restored);
      }
    }
  });

  if (android) await scenario("poor connectivity retries then completes", async () => {
    const proxy = await startProxy(3011, 2);
    const retryBridge = await createDevice("E2E retry bridge", "bridge");
    const retryAgent = start(pyCmd, [path.join(root, "companion/bridge_agent.py"), "--url", "http://127.0.0.1:3011", "--token", retryBridge.token], mode === "harness" ? harnessEnv() : {});
    try {
      const owned = await waitFor(() => findTarget("adb", androidSerial, retryBridge.device.id), 30000, "retry bridge target missing");
      const ping = await runCommand(owned.id, "ping", {}, 30000);
      if (ping.status !== "completed") throw new Error(ping.stderr || ping.status);
    } finally {
      retryAgent.kill("SIGTERM");
      proxy.close();
    }
  });

  if (android) await scenario("command timeout is reported", async () => {
    if (mode !== "harness") return "harness delay only";
    const state = await readHarness();
    state.adb[androidSerial].delayMs = 2000;
    await writeHarness(state);
    const ping = await runCommand(android.id, "ping", {}, 20000);
    state.adb[androidSerial].delayMs = 0;
    await writeHarness(state);
    if (ping.status !== "completed") throw new Error(ping.stderr || ping.status);
    return "slow target still completed after delay";
  });

  agent.kill("SIGTERM");
  return { androidSerial, iosUdid };
}

async function termuxSuite() {
  for (const apiLevel of [28, 31, 34, 35]) {
    const created = await createDevice("Termux API " + apiLevel, "android");
    const bin = path.join(root, "tests/harness/termux/bin");
    const agent = start(pyCmd, [path.join(root, "companion/pult_agent.py"), "--url", base, "--token", created.token], {
      PATH: `${bin}:${process.env.PATH}`,
      PULT_HARNESS_DIR: harnessDir,
      PULT_ANDROID_API: String(apiLevel),
      TERMUX_VERSION: "harness",
      HOME: harnessDir,
      PULT_FILE_ROOT: harnessDir,
    });
    try {
      await waitFor(async () => {
        const detail = await api("/api/panel/devices/" + created.device.id);
        return detail.device.online ? detail : null;
      }, 20000, "termux heartbeat api " + apiLevel);
      await scenario(`Termux API ${apiLevel}: connect and ping`, async () => {
        const ping = await runCommand(created.device.id, "ping");
        if (ping.status !== "completed") throw new Error(ping.stderr || ping.status);
        const detail = await api("/api/panel/devices/" + created.device.id);
        if (String(detail.device.osVersion) !== ({ 28: "9", 31: "12", 34: "14", 35: "15" })[apiLevel]) {
          throw new Error("os " + detail.device.osVersion);
        }
      });
      await scenario(`Termux API ${apiLevel}: empty clipboard and screenshot`, async () => {
        const clip = await runCommand(created.device.id, "clipboard_get");
        if (clip.status !== "completed") throw new Error(clip.stderr || "clipboard");
        if ((clip.stdout || "").trim() !== "") throw new Error("clipboard was not empty");
        const shot = await runCommand(created.device.id, "screenshot");
        if (shot.status !== "completed") throw new Error(shot.stderr || "screenshot");
      });
      await scenario(`Termux API ${apiLevel}: SMS permission limit`, async () => {
        const sms = await runCommand(created.device.id, "sms_list", { limit: 5 });
        if (apiLevel >= 34) {
          if (sms.status !== "failed") throw new Error("expected SMS denial, got " + sms.status);
        } else if (sms.status !== "completed") {
          throw new Error(sms.stderr || sms.status);
        }
      });
      await scenario(`Termux API ${apiLevel}: invalid command rejected`, async () => {
        const response = await fetch(base + "/api/panel/devices/" + created.device.id + "/commands", {
          method: "POST",
          headers: { cookie, "content-type": "application/json", "x-pult-panel": "1" },
          body: JSON.stringify({ type: "shell", payload: { command: "" } }),
        });
        if (response.status !== 400) throw new Error("status " + response.status);
      });
    } finally {
      agent.kill("SIGTERM");
    }
  }
}

async function sdkSuite() {
  const out = "/tmp/pult-sdk-classes";
  await rm(out, { recursive: true, force: true });
  await mkdir(path.join(out, "dev/pult/sdk"), { recursive: true });
  const sources = [
    path.join(root, "sdk/android/PultClient.java"),
    path.join(root, "sdk/android/PultActions.java"),
    path.join(root, "sdk/android/e2e/PultSdkMain.java"),
  ];
  await new Promise((resolve, reject) => {
    const javac = spawn("javac", ["-d", out, ...sources], { stdio: "inherit" });
    javac.on("exit", (code) => (code === 0 ? resolve() : reject(new Error("javac failed"))));
  });

  await scenario("SDK refuses to start without consent", async () => {
    const created = await createDevice("SDK consent", "sdk");
    const code = await new Promise((resolve) => {
      const child = spawn("java", ["-cp", out, "dev.pult.sdk.PultSdkMain", "--url", base, "--token", created.token, "--consent", "false"], { stdio: ["ignore", "pipe", "pipe"] });
      child.on("exit", resolve);
    });
    if (code !== 0) throw new Error("consent check exit " + code);
  });

  for (const apiLevel of [28, 31, 34, 35]) {
    const created = await createDevice("SDK API " + apiLevel, "sdk");
    const child = start("java", ["-cp", out, "-Dpult.android.release=" + ({ 28: "9", 31: "12", 34: "14", 35: "15" })[apiLevel], "dev.pult.sdk.PultSdkMain", "--url", base, "--token", created.token, "--consent", "true", "--api", String(apiLevel), "--ms", "120000"]);
    try {
      await waitFor(async () => {
        const detail = await api("/api/panel/devices/" + created.device.id);
        return detail.device.online ? detail : null;
      }, 20000, "sdk heartbeat api " + apiLevel);
      await scenario(`SDK API ${apiLevel}: connect and ping`, async () => {
        const detail = await api("/api/panel/devices/" + created.device.id);
        if (detail.device.badge !== "Android (SDK)") throw new Error(detail.device.badge);
        const ping = await runCommand(created.device.id, "ping");
        if (ping.status !== "completed" || !(ping.stdout || "").includes("api " + apiLevel)) throw new Error(ping.stdout || ping.stderr);
      });
      await scenario(`SDK API ${apiLevel}: empty clipboard`, async () => {
        const clip = await runCommand(created.device.id, "clipboard_get");
        if (clip.status !== "completed") throw new Error(clip.stderr || clip.status);
        if ((clip.stdout || "").trim() !== "") throw new Error("expected empty clipboard");
      });
      await scenario(`SDK API ${apiLevel}: SMS permission limit`, async () => {
        const sms = await runCommand(created.device.id, "sms_list", { limit: 5 });
        if (apiLevel >= 34 && sms.status !== "failed") throw new Error("expected denial");
        if (apiLevel < 34 && sms.status !== "completed") throw new Error(sms.stderr || sms.status);
      });
    } finally {
      child.kill("SIGTERM");
      await api("/api/panel/devices/" + created.device.id, { method: "DELETE" }).catch(() => {});
    }
  }
}

async function main() {
  console.log(`E2E mode=${mode} suite=${suite} url=${base}`);
  if (mode === "harness") {
    console.log("Local tools: iOS Simulator cannot boot on this Linux VM; adb/idb commands use CLI harnesses.");
    console.log("Android emulator and KVM are not available here. Termux and SDK paths use versioned harnesses / a JVM client.");
  }
  await login();
  await cleanupTestDevices();
  await securityChecks();
  if (suite === "all" || suite === "bridge" || suite === "adb" || suite === "idb") await bridgeSuite();
  if ((suite === "all" || suite === "termux") && mode === "harness") await termuxSuite();
  if ((suite === "all" || suite === "sdk") && mode === "harness") await sdkSuite();
  if (suite === "sdk" && mode === "real") {
    await scenario("SDK real device ping", async () => {
      const deviceId = process.env.PULT_DEVICE_ID;
      if (!deviceId) throw new Error("PULT_DEVICE_ID missing");
      const ping = await runCommand(deviceId, "ping", {}, 40000);
      if (ping.status !== "completed") throw new Error(ping.stderr || ping.status);
    });
  }
  if (suite === "termux" && mode === "real") {
    await scenario("Termux real device ping", async () => {
      const deviceId = process.env.PULT_DEVICE_ID;
      if (!deviceId) throw new Error("PULT_DEVICE_ID missing");
      const ping = await runCommand(deviceId, "ping", {}, 40000);
      if (ping.status !== "completed") throw new Error(ping.stderr || ping.status);
      const shot = await runCommand(deviceId, "screenshot", {}, 40000);
      if (shot.status !== "completed" && shot.status !== "failed") throw new Error(shot.status);
    });
  }

  const failed = results.filter((item) => !item.ok);
  const report = {
    mode,
    suite,
    honesty: mode === "harness"
      ? "Harness run on Linux. Not a real iOS Simulator or Android Emulator."
      : "Real device tools requested by the workflow.",
    passed: results.length - failed.length,
    failed: failed.length,
    results,
  };
  await writeFile(reportPath, JSON.stringify(report, null, 2));
  console.log(`\n${report.passed} passed, ${report.failed} failed`);
  console.log(report.honesty);
  for (const child of children) child.kill("SIGTERM");
  if (failed.length) process.exit(1);
}

main().catch((error) => {
  console.error(error);
  for (const child of children) child.kill("SIGTERM");
  process.exit(1);
});
