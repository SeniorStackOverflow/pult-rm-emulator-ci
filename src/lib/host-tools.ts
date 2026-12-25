import { execFile } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  applyHeartbeat,
  claimNextCommand,
  createDevice,
  findLocalBridge,
  finishCommand,
  getDevice,
  getOwnedFile,
  saveFile,
  setScreenshot,
  syncBridgeTargets,
  type BridgeTarget,
} from "./store";
import type { DeviceRow } from "./types";
import { parseJsonField } from "./validate";

const execFileAsync = promisify(execFile);

function ownerId(device: DeviceRow): string {
  if (!device.user_id) throw new Error("device owner missing");
  return device.user_id;
}

type RunResult = { code: number; stdout: string; stderr: string; raw?: Buffer };

function which(name: string): string | null {
  const paths = (process.env.PATH ?? "").split(path.delimiter);
  for (const dir of paths) {
    const candidate = path.join(dir, name);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      /* next */
    }
  }
  return null;
}

async function run(bin: string, args: string[], timeout = 25_000, binary = false): Promise<RunResult> {
  try {
    const result = await execFileAsync(bin, args, {
      timeout,
      maxBuffer: 12_000_000,
      encoding: binary ? "buffer" : "utf8",
    });
    if (binary) {
      const stdout = result.stdout as unknown as Buffer;
      return { code: 0, stdout: "", stderr: String(result.stderr ?? ""), raw: stdout };
    }
    return { code: 0, stdout: String(result.stdout ?? ""), stderr: String(result.stderr ?? "") };
  } catch (error) {
    const err = error as { code?: number | string; stdout?: string | Buffer; stderr?: string | Buffer; killed?: boolean };
    const stdout = err.stdout ?? "";
    const stderr = err.stderr ?? "";
    return {
      code: typeof err.code === "number" ? err.code : err.killed ? 124 : 1,
      stdout: Buffer.isBuffer(stdout) ? "" : String(stdout),
      stderr: Buffer.isBuffer(stderr) ? stderr.toString("utf8") : String(stderr || (error instanceof Error ? error.message : "ошибка")),
      raw: Buffer.isBuffer(stdout) ? stdout : undefined,
    };
  }
}

export function hostTools() {
  return { adb: Boolean(which("adb")), idb: Boolean(which("idb")) };
}

export async function discoverHostTargets(): Promise<BridgeTarget[]> {
  const targets: BridgeTarget[] = [];
  if (which("adb")) {
    const listed = await run("adb", ["devices", "-l"], 12_000);
    for (const line of listed.stdout.split(/\r?\n/)) {
      const match = /^(\S+)\s+(device|offline|unauthorized)\b(.*)$/.exec(line.trim());
      if (!match) continue;
      const serial = match[1];
      const state = match[2];
      const model = /model:(\S+)/.exec(match[3] || "")?.[1]?.replace(/_/g, " ") ?? serial;
      let osVersion: string | null = null;
      if (state === "device") {
        const prop = await run("adb", ["-s", serial, "shell", "getprop", "ro.build.version.release"], 8_000);
        osVersion = prop.stdout.trim() || null;
      }
      targets.push({
        targetId: serial,
        name: model,
        platform: "adb",
        model,
        osName: "Android",
        osVersion,
        state,
        companion: serial.includes(":") ? "wireless" : "usb",
        online: state === "device",
      });
    }
  }
  if (which("idb")) {
    const listed = await run("idb", ["list-targets", "--json"], 12_000);
    const text = listed.stdout.trim();
    if (text.startsWith("[") || text.startsWith("{")) {
      try {
        const parsed = JSON.parse(text) as unknown;
        const rows = Array.isArray(parsed) ? parsed : [parsed];
        for (const item of rows) {
          if (!item || typeof item !== "object") continue;
          const row = item as Record<string, unknown>;
          const udid = String(row.udid ?? row.UDID ?? "");
          if (!udid) continue;
          const state = String(row.state ?? row.State ?? "");
          targets.push({
            targetId: udid,
            name: String(row.name ?? row.Name ?? udid),
            platform: "ios",
            model: String(row.name ?? row.Name ?? udid),
            osName: "iOS",
            osVersion: String(row.os_version ?? row.osVersion ?? "") || null,
            state: state || null,
            companion: String(row.companion ?? "") || null,
            online: /booted|connected/i.test(state) || state === "",
          });
        }
      } catch {
        /* text fallback below */
      }
    } else {
      for (const line of text.split(/\r?\n/)) {
        const parts = line.split("|").map((part) => part.trim());
        if (parts.length < 2 || parts[0].toLowerCase() === "udid") continue;
        const state = parts[4] ?? "";
        targets.push({
          targetId: parts[0],
          name: parts[1] || parts[0],
          platform: "ios",
          model: parts[1] || parts[0],
          osName: "iOS",
          osVersion: parts[3] || null,
          state: state || null,
          companion: parts[5] || null,
          online: /booted|connected/i.test(state),
        });
      }
    }
  }
  return targets;
}

export async function syncLocalBridge(ownerKey: string): Promise<{ bridge: DeviceRow | null; targets: BridgeTarget[]; tools: { adb: boolean; idb: boolean } }> {
  const tools = hostTools();
  if (!tools.adb && !tools.idb) return { bridge: null, targets: [], tools };
  let bridge = await findLocalBridge(ownerKey);
  if (!bridge) {
    const created = await createDevice(ownerKey, "Этот сервер", "bridge", "local");
    bridge = created.device;
  }
  const targets = await discoverHostTargets();
  await applyHeartbeat(bridge.id, {
    batteryPercent: null,
    charging: null,
    networkType: "local",
    networkDetail: "adb/idb",
    storageFreeMb: null,
    storageTotalMb: null,
    model: "Этот сервер",
    osName: "local",
    osVersion: null,
    activeApp: null,
    appsCount: targets.length,
    appsSummary: targets.map((item) => item.name).join(", ").slice(0, 1000) || null,
    clipboardText: null,
    capabilities: [tools.adb ? "adb" : "", tools.idb ? "idb" : "", "local"].filter(Boolean).join(","),
    agentVersion: "2.0.0",
  });
  await syncBridgeTargets(bridge, targets);
  return { bridge, targets, tools };
}

async function adb(serial: string, args: string[], timeout = 25_000, binary = false) {
  return run("adb", ["-s", serial, ...args], timeout, binary);
}

async function idb(udid: string, args: string[], timeout = 25_000) {
  return run("idb", [...args, "--udid", udid], timeout);
}

export async function executeHostCommand(device: DeviceRow, type: string, payload: Record<string, unknown>): Promise<{
  exitCode: number;
  stdout: string;
  stderr: string;
  payload: Record<string, unknown>;
}> {
  const target = device.target_id || "";
  if (!target) return { exitCode: 1, stdout: "", stderr: "нет target id", payload: {} };
  try {
    if (device.platform === "adb") return await executeAdb(device, target, type, payload);
    if (device.platform === "ios") return await executeIdb(device, target, type, payload);
    return { exitCode: 1, stdout: "", stderr: "локальный мост не знает эту платформу", payload: {} };
  } catch (error) {
    return { exitCode: 1, stdout: "", stderr: error instanceof Error ? error.message : "ошибка", payload: {} };
  }
}

async function executeAdb(device: DeviceRow, serial: string, type: string, payload: Record<string, unknown>) {
  if (type === "ping") {
    const result = await adb(serial, ["shell", "echo", "pong"]);
    return { exitCode: result.code, stdout: result.stdout || "pong", stderr: result.stderr, payload: { serial } };
  }
  if (type === "list_apps") {
    const result = await adb(serial, ["shell", "pm", "list", "packages", "-3"]);
    const apps = result.stdout.split(/\r?\n/).map((line) => line.replace("package:", "").trim()).filter(Boolean);
    return { exitCode: result.code, stdout: apps.join("\n"), stderr: result.stderr, payload: { apps, count: apps.length } };
  }
  if (type === "launch_app") {
    const app = String(payload.app ?? "");
    const result = await adb(serial, ["shell", "monkey", "-p", app, "-c", "android.intent.category.LAUNCHER", "1"]);
    return { exitCode: result.code, stdout: result.stdout, stderr: result.stderr, payload: { app } };
  }
  if (type === "terminate_app") {
    const app = String(payload.app ?? "");
    const result = await adb(serial, ["shell", "am", "force-stop", app]);
    return { exitCode: result.code, stdout: result.stdout || `stopped ${app}`, stderr: result.stderr, payload: { app } };
  }
  if (type === "clear_app_data") {
    const app = String(payload.app ?? "");
    const result = await adb(serial, ["shell", "pm", "clear", app]);
    return { exitCode: result.code, stdout: result.stdout || `cleared ${app}`, stderr: result.stderr, payload: { app } };
  }
  if (type === "uninstall_app") {
    const app = String(payload.app ?? "");
    const result = await adb(serial, ["shell", "pm", "uninstall", app], 35_000);
    return { exitCode: result.code, stdout: result.stdout || `uninstalled ${app}`, stderr: result.stderr, payload: { app } };
  }
  if (type === "input") {
    const mode = String(payload.mode ?? "");
    if (mode === "tap") {
      const result = await adb(serial, ["shell", "input", "tap", String(payload.x ?? 0), String(payload.y ?? 0)]);
      return { exitCode: result.code, stdout: result.stdout || "tap ok", stderr: result.stderr, payload };
    }
    if (mode === "swipe") {
      const result = await adb(serial, [
        "shell",
        "input",
        "swipe",
        String(payload.x1 ?? 0),
        String(payload.y1 ?? 0),
        String(payload.x2 ?? 0),
        String(payload.y2 ?? 0),
        String(payload.durationMs ?? 300),
      ]);
      return { exitCode: result.code, stdout: result.stdout || "swipe ok", stderr: result.stderr, payload };
    }
    if (mode === "text") {
      const encoded = String(payload.text ?? "").replace(/ /g, "%s").replace(/'/g, "'\\''");
      const result = await adb(serial, ["shell", `input text '${encoded}'`]);
      return { exitCode: result.code, stdout: result.stdout || "text ok", stderr: result.stderr, payload };
    }
    if (mode === "keyevent") {
      const keyMap: Record<string, string> = {
        BACK: "4",
        HOME: "3",
        RECENTS: "187",
        POWER: "26",
        VOLUME_UP: "24",
        VOLUME_DOWN: "25",
      };
      const code = keyMap[String(payload.key ?? "").toUpperCase()] ?? "";
      if (!code) return { exitCode: 1, stdout: "", stderr: "неизвестная клавиша", payload: {} };
      const result = await adb(serial, ["shell", "input", "keyevent", code]);
      return { exitCode: result.code, stdout: result.stdout || `keyevent ${payload.key}`, stderr: result.stderr, payload };
    }
    return { exitCode: 1, stdout: "", stderr: "некорректный режим input", payload: {} };
  }
  if (type === "notifications_list") {
    const result = await adb(serial, ["shell", "dumpsys", "notification", "--noredact"], 20_000);
    return { exitCode: result.code, stdout: result.stdout.slice(0, 24000), stderr: result.stderr, payload: { source: "adb" } };
  }
  if (type === "ring") {
    return { exitCode: 0, stdout: "ring command requires in-app SDK", stderr: "", payload: { durationMs: payload.durationMs ?? 4000 } };
  }
  if (type === "open_url") {
    const url = String(payload.url ?? "");
    const result = await adb(serial, ["shell", "am", "start", "-a", "android.intent.action.VIEW", "-d", url]);
    return { exitCode: result.code, stdout: result.stdout, stderr: result.stderr, payload: { url } };
  }
  if (type === "shell") {
    const command = String(payload.command ?? "");
    const result = await adb(serial, ["shell", command], 40_000);
    return { exitCode: result.code, stdout: result.stdout, stderr: result.stderr, payload: { adb: true } };
  }
  if (type === "screenshot") {
    const shot = await adb(serial, ["exec-out", "screencap", "-p"], 20_000, true);
    if (shot.code !== 0 || !shot.raw?.length) {
      return { exitCode: shot.code || 1, stdout: "", stderr: shot.stderr || "снимок не получен", payload: {} };
    }
    const saved = await saveFile(ownerId(device), device.id, "screenshot.png", "image/png", shot.raw);
    await setScreenshot(device.id, saved.id);
    return { exitCode: 0, stdout: `screenshot ${saved.size_bytes} bytes`, stderr: "", payload: { fileId: saved.id, screenshot: true } };
  }
  if (type === "clipboard_get") {
    const result = await adb(serial, ["shell", "cmd", "clipboard", "get"]);
    const text = result.code === 0 ? result.stdout : "";
    return { exitCode: 0, stdout: text, stderr: result.code === 0 ? "" : result.stderr, payload: { text, eventKind: "clipboard", eventTitle: "Буфер обмена", eventBody: text.slice(0, 500) } };
  }
  if (type === "clipboard_set") {
    const text = String(payload.text ?? "");
    const result = await adb(serial, ["shell", "cmd", "clipboard", "set", text]);
    return { exitCode: result.code, stdout: result.stdout || "clipboard updated", stderr: result.stderr, payload: { text } };
  }
  if (type === "file_list") {
    const remote = String(payload.path || "/sdcard");
    const result = await adb(serial, ["shell", "ls", "-la", remote]);
    return { exitCode: result.code, stdout: result.stdout, stderr: result.stderr, payload: { path: remote } };
  }
  if (type === "file_download") {
    const remote = String(payload.path ?? "");
    const dir = await mkdtemp(path.join(tmpdir(), "pult-"));
    const local = path.join(dir, path.basename(remote) || "download.bin");
    try {
      const pulled = await adb(serial, ["pull", remote, local], 40_000);
      if (pulled.code !== 0) return { exitCode: pulled.code, stdout: pulled.stdout, stderr: pulled.stderr, payload: {} };
      const bytes = await readFile(local);
      const saved = await saveFile(ownerId(device), device.id, path.basename(local), "application/octet-stream", bytes);
      return { exitCode: 0, stdout: `uploaded ${saved.name}`, stderr: "", payload: { fileId: saved.id, eventKind: "file", eventTitle: "Файл скачан", eventBody: saved.name } };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
  if (type === "file_upload" || type === "install_app") {
    const fileId = String(payload.fileId ?? "");
    if (fileId) {
      const file = await getOwnedFile(ownerId(device), fileId);
      if (!file) return { exitCode: 1, stdout: "", stderr: "файл не найден", payload: {} };
      const dir = await mkdtemp(path.join(tmpdir(), "pult-"));
      const local = path.join(dir, file.name || "upload.bin");
      try {
        await writeFile(local, Buffer.from(file.content_b64, "base64"));
        if (type === "install_app") {
          const installed = await adb(serial, ["install", "-r", local], 90_000);
          return { exitCode: installed.code, stdout: installed.stdout, stderr: installed.stderr, payload: { fileId } };
        }
        const remote = String(payload.path ?? "/sdcard");
        const pushed = await adb(serial, ["push", local, remote], 40_000);
        return { exitCode: pushed.code, stdout: pushed.stdout, stderr: pushed.stderr, payload: { path: remote } };
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }
    return { exitCode: 1, stdout: "", stderr: "для локальной установки нужен загруженный APK", payload: {} };
  }
  if (type === "list_targets") {
    const targets = await discoverHostTargets();
    return { exitCode: 0, stdout: JSON.stringify(targets), stderr: "", payload: { targets } };
  }
  return { exitCode: 1, stdout: "", stderr: `команда ${type} недоступна через ADB host`, payload: {} };
}

async function executeIdb(device: DeviceRow, udid: string, type: string, payload: Record<string, unknown>) {
  if (type === "ping") {
    const result = await run("idb", ["list-targets"], 12_000);
    const ok = result.stdout.includes(udid);
    return { exitCode: ok ? 0 : 1, stdout: ok ? `pong ${udid}` : "", stderr: ok ? "" : "цель не найдена", payload: { udid } };
  }
  if (type === "list_apps") {
    const result = await idb(udid, ["list-apps"]);
    return { exitCode: result.code, stdout: result.stdout, stderr: result.stderr, payload: {} };
  }
  if (type === "launch_app") {
    const app = String(payload.app ?? "");
    const result = await idb(udid, ["launch", app]);
    return { exitCode: result.code, stdout: result.stdout, stderr: result.stderr, payload: { app } };
  }
  if (type === "terminate_app") {
    const app = String(payload.app ?? "");
    const result = await idb(udid, ["terminate", app]);
    return { exitCode: result.code, stdout: result.stdout, stderr: result.stderr, payload: { app } };
  }
  if (type === "open_url") {
    const url = String(payload.url ?? "");
    const result = await idb(udid, ["open", url]);
    return { exitCode: result.code, stdout: result.stdout, stderr: result.stderr, payload: { url } };
  }
  if (type === "shell") {
    return { exitCode: 1, stdout: "", stderr: "произвольный shell на iOS через IDB не выполняется", payload: {} };
  }
  if (type === "screenshot") {
    const dir = await mkdtemp(path.join(tmpdir(), "pult-"));
    const local = path.join(dir, "screenshot.png");
    try {
      const shot = await idb(udid, ["screenshot", local], 20_000);
      if (shot.code !== 0) return { exitCode: shot.code, stdout: shot.stdout, stderr: shot.stderr, payload: {} };
      const bytes = await readFile(local);
      const saved = await saveFile(ownerId(device), device.id, "screenshot.png", "image/png", bytes);
      await setScreenshot(device.id, saved.id);
      return { exitCode: 0, stdout: `screenshot ${saved.size_bytes} bytes`, stderr: "", payload: { fileId: saved.id, screenshot: true } };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
  if (type === "clipboard_get") {
    const result = await idb(udid, ["clipboard", "get"]);
    const text = result.code === 0 ? result.stdout : "";
    return { exitCode: result.code === 0 ? 0 : result.code, stdout: text, stderr: result.stderr, payload: { text } };
  }
  if (type === "clipboard_set") {
    const text = String(payload.text ?? "");
    const result = await run("idb", ["clipboard", "set", text, "--udid", udid], 12_000);
    return { exitCode: result.code, stdout: result.stdout || "clipboard updated", stderr: result.stderr, payload: { text } };
  }
  if (type === "file_list") {
    const remote = String(payload.path || "/");
    const result = await idb(udid, ["file", "ls", remote]);
    return { exitCode: result.code, stdout: result.stdout, stderr: result.stderr, payload: { path: remote } };
  }
  if (type === "file_download") {
    const remote = String(payload.path ?? "");
    const dir = await mkdtemp(path.join(tmpdir(), "pult-"));
    const local = path.join(dir, path.basename(remote) || "download.bin");
    try {
      const pulled = await run("idb", ["file", "pull", remote, local, "--udid", udid], 40_000);
      if (pulled.code !== 0) return { exitCode: pulled.code, stdout: pulled.stdout, stderr: pulled.stderr, payload: {} };
      const bytes = await readFile(local);
      const saved = await saveFile(ownerId(device), device.id, path.basename(local), "application/octet-stream", bytes);
      return { exitCode: 0, stdout: `uploaded ${saved.name}`, stderr: "", payload: { fileId: saved.id } };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
  if (type === "file_upload" || type === "install_app") {
    const fileId = String(payload.fileId ?? "");
    const file = fileId ? await getOwnedFile(ownerId(device), fileId) : null;
    if (!file) return { exitCode: 1, stdout: "", stderr: "файл не найден", payload: {} };
    const dir = await mkdtemp(path.join(tmpdir(), "pult-"));
    const local = path.join(dir, file.name || "upload.bin");
    try {
      await writeFile(local, Buffer.from(file.content_b64, "base64"));
      if (type === "install_app") {
        const installed = await idb(udid, ["install", local], 90_000);
        return { exitCode: installed.code, stdout: installed.stdout, stderr: installed.stderr, payload: { fileId } };
      }
      const remote = String(payload.path ?? "/");
      const pushed = await run("idb", ["file", "push", local, remote, "--udid", udid], 40_000);
      return { exitCode: pushed.code, stdout: pushed.stdout, stderr: pushed.stderr, payload: { path: remote } };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
  if (type === "list_targets") {
    const targets = await discoverHostTargets();
    return { exitCode: 0, stdout: JSON.stringify(targets), stderr: "", payload: { targets } };
  }
  return { exitCode: 1, stdout: "", stderr: `команда ${type} недоступна через IDB`, payload: {} };
}

export async function drainLocalCommands(device: DeviceRow): Promise<void> {
  if (device.kind !== "target") return;
  const bridge = device.bridge_id ? await getDevice(device.bridge_id) : null;
  if (!bridge || bridge.platform !== "local") return;
  for (let i = 0; i < 5; i += 1) {
    const command = await claimNextCommand(device.id);
    if (!command) return;
    const result = await executeHostCommand(device, command.type, parseJsonField(command.payload));
    await finishCommand(device.id, command.id, result);
  }
}
