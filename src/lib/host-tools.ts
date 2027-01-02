import { execFile } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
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
  const isWin = process.platform === "win32";
  const rawPath = process.env.PATH || process.env.Path || "";
  const dirs = rawPath.split(path.delimiter).filter(Boolean);
  const exts = isWin ? ["", ".exe", ".cmd", ".bat"] : [""];
  const mode = isWin ? constants.F_OK : constants.X_OK;
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, `${name}${ext}`);
      try {
        accessSync(candidate, mode);
        return candidate;
      } catch {
        /* next */
      }
    }
  }
  if (name === "adb") {
    const binName = isWin ? "adb.exe" : "adb";
    const candidates: string[] = [];
    if (process.env.ANDROID_HOME) candidates.push(path.join(process.env.ANDROID_HOME, "platform-tools", binName));
    if (process.env.ANDROID_SDK_ROOT) candidates.push(path.join(process.env.ANDROID_SDK_ROOT, "platform-tools", binName));
    if (isWin && process.env.LOCALAPPDATA) {
      candidates.push(path.join(process.env.LOCALAPPDATA, "Android", "platform-tools", "adb.exe"));
      candidates.push(path.join(process.env.LOCALAPPDATA, "Android", "Sdk", "platform-tools", "adb.exe"));
    }
    const home = homedir();
    candidates.push(path.join(home, "Library", "Android", "sdk", "platform-tools", "adb"));
    candidates.push(path.join(home, "Android", "Sdk", "platform-tools", "adb"));
    for (const candidate of candidates) {
      try {
        accessSync(candidate, mode);
        return candidate;
      } catch {
        /* next */
      }
    }
  }
  return null;
}

function adbBin(): string {
  return which("adb") ?? "adb";
}

function idbBin(): string {
  return which("idb") ?? "idb";
}

async function run(bin: string, args: string[], timeout = 25_000, binary = false): Promise<RunResult> {
  try {
    const result = await execFileAsync(bin, args, {
      timeout,
      maxBuffer: 12_000_000,
      encoding: binary ? "buffer" : "utf8",
      windowsHide: true,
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
  const adbPath = which("adb");
  if (adbPath) {
    const listed = await run(adbPath, ["devices", "-l"], 12_000);
    for (const line of listed.stdout.split(/\r?\n/)) {
      const match = /^(\S+)\s+(device|offline|unauthorized)\b(.*)$/.exec(line.trim());
      if (!match) continue;
      const serial = match[1];
      const state = match[2];
      const model = /model:(\S+)/.exec(match[3] || "")?.[1]?.replace(/_/g, " ") ?? serial;
      let osVersion: string | null = null;
      if (state === "device") {
        const prop = await run(adbPath, ["-s", serial, "shell", "getprop", "ro.build.version.release"], 8_000);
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
  const idbPath = which("idb");
  if (idbPath) {
    const listed = await run(idbPath, ["list-targets", "--json"], 12_000);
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

type AdbTelemetry = {
  batteryPercent: number | null;
  charging: boolean | null;
  batteryTempC: number | null;
  screenWidth: number | null;
  screenHeight: number | null;
  ramFreeMb: number | null;
  ramTotalMb: number | null;
  storageFreeMb: number | null;
  storageTotalMb: number | null;
  activeApp: string | null;
  appsCount: number | null;
  appsSummary: string | null;
  ipAddress: string | null;
  networkType: string;
};

async function probeAdbTelemetry(serial: string): Promise<AdbTelemetry | null> {
  const script = [
    "echo '@@BATT'",
    "dumpsys battery 2>/dev/null",
    "echo '@@SIZE'",
    "wm size 2>/dev/null",
    "echo '@@MEM'",
    "head -n 6 /proc/meminfo 2>/dev/null",
    "echo '@@DF'",
    "df -k /data 2>/dev/null",
    "echo '@@ACT'",
    "dumpsys activity activities 2>/dev/null | grep -E 'topResumedActivity|mResumedActivity' | head -n 3",
    "echo '@@APPS'",
    "pm list packages -3 2>/dev/null",
    "echo '@@IP'",
    "ip -4 addr show wlan0 2>/dev/null",
  ].join("; ");
  const res = await adb(serial, ["shell", script], 12_000);
  if (res.code !== 0 && !res.stdout) return null;

  const sections: Record<string, string> = {};
  let current = "";
  for (const line of res.stdout.split(/\r?\n/)) {
    const m = /^@@([A-Z]+)$/.exec(line.trim());
    if (m) {
      current = m[1];
      sections[current] = "";
    } else if (current) {
      sections[current] += `${line}\n`;
    }
  }

  const batt = sections.BATT ?? "";
  const levelMatch = /^\s*level:\s*(\d+)/m.exec(batt);
  const statusMatch = /^\s*status:\s*(\d+)/m.exec(batt);
  const tempMatch = /^\s*temperature:\s*(-?\d+)/m.exec(batt);
  const acPowered = /^\s*AC powered:\s*true/im.test(batt);
  const usbPowered = /^\s*USB powered:\s*true/im.test(batt);
  const wirelessPowered = /^\s*Wireless powered:\s*true/im.test(batt);
  const batteryPercent = levelMatch ? Number(levelMatch[1]) : null;
  const statusNum = statusMatch ? Number(statusMatch[1]) : null;
  const charging =
    statusNum !== null || acPowered || usbPowered || wirelessPowered
      ? statusNum === 2 || statusNum === 5 || acPowered || usbPowered || wirelessPowered
      : null;
  const batteryTempC = tempMatch ? Math.round((Number(tempMatch[1]) / 10) * 10) / 10 : null;

  const size = sections.SIZE ?? "";
  const overrideSize = /Override size:\s*(\d+)x(\d+)/i.exec(size);
  const physicalSize = /Physical size:\s*(\d+)x(\d+)/i.exec(size);
  const sizeMatch = overrideSize ?? physicalSize;
  const screenWidth = sizeMatch ? Number(sizeMatch[1]) : null;
  const screenHeight = sizeMatch ? Number(sizeMatch[2]) : null;

  const mem = sections.MEM ?? "";
  const memTotalMatch = /^MemTotal:\s*(\d+)/m.exec(mem);
  const memAvailMatch = /^MemAvailable:\s*(\d+)/m.exec(mem);
  const memFreeMatch = /^MemFree:\s*(\d+)/m.exec(mem);
  const ramTotalMb = memTotalMatch ? Math.round(Number(memTotalMatch[1]) / 1024) : null;
  const ramFreeKb = memAvailMatch ? Number(memAvailMatch[1]) : memFreeMatch ? Number(memFreeMatch[1]) : null;
  const ramFreeMb = ramFreeKb !== null ? Math.round(ramFreeKb / 1024) : null;

  const dfLines = (sections.DF ?? "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  let storageTotalMb: number | null = null;
  let storageFreeMb: number | null = null;
  for (let i = dfLines.length - 1; i >= 0; i -= 1) {
    const parts = dfLines[i].split(/\s+/);
    if (parts.length >= 4 && /^\d+$/.test(parts[1]) && /^\d+$/.test(parts[3])) {
      storageTotalMb = Math.round(Number(parts[1]) / 1024);
      storageFreeMb = Math.round(Number(parts[3]) / 1024);
      break;
    }
  }

  const act = sections.ACT ?? "";
  const actMatch = /([a-zA-Z0-9._-]+)\/[a-zA-Z0-9._$]+/.exec(act);
  const activeApp = actMatch ? actMatch[1] : null;

  const apps = (sections.APPS ?? "")
    .split(/\r?\n/)
    .map((line) => line.replace(/^package:/, "").trim())
    .filter(Boolean);
  const appsCount = apps.length;
  const appsSummary = apps.slice(0, 40).join(", ").slice(0, 1000) || null;

  const ipMatch = /\binet\s+(\d{1,3}(?:\.\d{1,3}){3})\//.exec(sections.IP ?? "");
  const serialIpMatch = /^(\d{1,3}(?:\.\d{1,3}){3}):\d+$/.exec(serial);
  const ipAddress = ipMatch ? ipMatch[1] : serialIpMatch ? serialIpMatch[1] : null;

  return {
    batteryPercent,
    charging,
    batteryTempC,
    screenWidth,
    screenHeight,
    ramFreeMb,
    ramTotalMb,
    storageFreeMb,
    storageTotalMb,
    activeApp,
    appsCount,
    appsSummary,
    ipAddress,
    networkType: serial.includes(":") ? "wifi" : "usb",
  };
}

function parseAdbNotifications(raw: string): string[] {
  const items: string[] = [];
  const seen = new Set<string>();
  const blocks = raw.split(/(?=NotificationRecord\()/);
  for (const block of blocks) {
    if (!block.startsWith("NotificationRecord(")) continue;
    const pkgMatch = /\bpkg=([^\s]+)/.exec(block);
    const pkg = pkgMatch ? pkgMatch[1] : "";
    const titleMatch = /android\.title=String \(([^)]*)\)/.exec(block) ?? /android\.title=([^\r\n]+)/.exec(block);
    const textMatch = /android\.text=String \(([^)]*)\)/.exec(block) ?? /android\.text=([^\r\n]+)/.exec(block);
    const cleanVal = (v: string | undefined) => {
      const t = (v ?? "").trim();
      if (!t || t === "null" || /^SpannableString\(/i.test(t) || /^CharSequence\(/i.test(t)) return "";
      return t.replace(/^String \(/, "").replace(/\)$/, "").trim();
    };
    const title = cleanVal(titleMatch?.[1]);
    const text = cleanVal(textMatch?.[1]);
    if (!title && !text) continue;
    const line = `[${pkg || "app"}] ${[title, text].filter(Boolean).join(" — ")}`.slice(0, 260);
    if (seen.has(line)) continue;
    seen.add(line);
    items.push(line);
    if (items.length >= 50) break;
  }
  return items;
}

function parseLsLa(raw: string): Array<{ name: string; type: "dir" | "file" | "link"; size: number; modified: string }> {
  const entries: Array<{ name: string; type: "dir" | "file" | "link"; size: number; modified: string }> = [];
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^total\s+/i.test(line)) continue;
    const m = /^([dlcbps-])([rwxstST-]{9})\S*\s+\d+\s+\S+\s+\S+\s+(\d+)\s+(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2})\s+(.+)$/.exec(line);
    if (!m) continue;
    const modeChar = m[1];
    const size = Number(m[3]) || 0;
    const modified = m[4];
    let name = m[5].trim();
    if (modeChar === "l") {
      const arrow = name.indexOf(" -> ");
      if (arrow > 0) name = name.slice(0, arrow);
    }
    if (name === "." || name === "..") continue;
    entries.push({
      name,
      type: modeChar === "d" ? "dir" : modeChar === "l" ? "link" : "file",
      size,
      modified,
    });
  }
  return entries;
}

function decodeXmlEntities(s: string): string {
  return s
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/&#(\d+);/g, (_m, n) => String.fromCodePoint(Number(n) || 32))
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, h) => String.fromCodePoint(parseInt(h, 16) || 32));
}

function parseUiHierarchyXml(xml: string): { app: string; count: number; text: string } {
  const lines: string[] = [];
  let app = "";
  const nodeRe = /<node\b([^>]*?)\/?>/g;
  const getAttr = (attrs: string, name: string): string => {
    const m = new RegExp(`\\b${name}="([^"]*)"`).exec(attrs);
    return m ? decodeXmlEntities(m[1]).trim() : "";
  };
  let m: RegExpExecArray | null;
  let idx = 0;
  let inListBounds: { x1: number; y1: number; x2: number; y2: number } | null = null;
  const seenKeys = new Set<string>();
  while ((m = nodeRe.exec(xml)) !== null && idx < 70) {
    const attrs = m[1];
    const pkg = getAttr(attrs, "package");
    if (!app && pkg) app = pkg;
    const text = getAttr(attrs, "text");
    const desc = getAttr(attrs, "content-desc");
    const resIdRaw = getAttr(attrs, "resource-id");
    const resId = resIdRaw.includes("/") ? resIdRaw.split("/").pop() || "" : resIdRaw;
    const clsRaw = getAttr(attrs, "class");
    const cls = clsRaw.includes(".") ? clsRaw.split(".").pop() || clsRaw : clsRaw;
    const clickable = getAttr(attrs, "clickable") === "true";
    const scrollable = getAttr(attrs, "scrollable") === "true";
    const editable = /EditText/i.test(clsRaw);
    const boundsRaw = getAttr(attrs, "bounds");
    const bm = /^\[(\d+),(\d+)\]\[(\d+),(\d+)\]$/.exec(boundsRaw);
    if (!bm) continue;
    const x1 = Number(bm[1]);
    const y1 = Number(bm[2]);
    const x2 = Number(bm[3]);
    const y2 = Number(bm[4]);
    const w = x2 - x1;
    const h = y2 - y1;
    if (w <= 0 || h <= 0) continue;
    if (/RecyclerView|ListView/i.test(clsRaw) && scrollable) {
      inListBounds = { x1, y1, x2, y2 };
    }
    const isRowInList = Boolean(
      inListBounds &&
      (clsRaw.endsWith("ViewGroup") || clsRaw.endsWith("LinearLayout") || clsRaw.endsWith("FrameLayout")) &&
      w >= 250 && h >= 50 && h <= 260 &&
      y1 >= inListBounds.y1 && y2 <= inListBounds.y2
    );
    if (!text && !desc && !editable && !scrollable && !isRowInList && !(clickable && w < 780 && h < 400)) {
      continue;
    }
    const cx = Math.round((x1 + x2) / 2);
    const cy = Math.round((y1 + y2) / 2);
    const label = [text, desc].filter(Boolean).join(" / ").slice(0, 90);
    const flags = [
      clickable ? "click" : "",
      scrollable ? "scroll" : "",
      editable ? "edit" : "",
      !label && isRowInList ? "row" : "",
    ].filter(Boolean).join(",");
    const dedupKey = `${cx},${cy},${label},${flags}`;
    if (seenKeys.has(dedupKey)) continue;
    seenKeys.add(dedupKey);
    idx += 1;
    const parts = [
      `[${idx}] (${cx},${cy})`,
      flags ? `[${flags}]` : "",
      label ? `"${label}"` : cls,
      resId ? `#${resId}` : "",
      `[${x1},${y1}..${x2},${y2}]`,
    ].filter(Boolean);
    lines.push(parts.join(" "));
  }
  const header = `App: ${app || "unknown"} (${lines.length} elements)`;
  return {
    app: app || "unknown",
    count: lines.length,
    text: lines.length ? `${header}\n${lines.join("\n")}` : `${header}\n(нет видимых элементов)`,
  };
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
  const synced = await syncBridgeTargets(bridge, targets);
  for (const dev of synced) {
    if (dev.platform !== "adb" || !dev.target_id) continue;
    const matching = targets.find((t) => t.targetId === dev.target_id);
    if (!matching?.online) continue;
    const tel = await probeAdbTelemetry(dev.target_id);
    if (!tel) continue;
    await applyHeartbeat(dev.id, {
      batteryPercent: tel.batteryPercent,
      charging: tel.charging,
      batteryTempC: tel.batteryTempC,
      networkType: tel.networkType,
      networkDetail: matching.state ?? (matching.companion || null),
      storageFreeMb: tel.storageFreeMb,
      storageTotalMb: tel.storageTotalMb,
      ramFreeMb: tel.ramFreeMb,
      ramTotalMb: tel.ramTotalMb,
      screenWidth: tel.screenWidth,
      screenHeight: tel.screenHeight,
      model: matching.model,
      osName: matching.osName,
      osVersion: matching.osVersion,
      activeApp: tel.activeApp,
      appsCount: tel.appsCount,
      appsSummary: tel.appsSummary,
      clipboardText: null,
      ipAddress: tel.ipAddress,
      capabilities: "adb,screenshot,shell,input,files,apps,notifications",
      agentVersion: "2.0.0",
    });
  }
  return { bridge, targets, tools };
}

async function adb(serial: string, args: string[], timeout = 25_000, binary = false) {
  return run(adbBin(), ["-s", serial, ...args], timeout, binary);
}

async function idb(udid: string, args: string[], timeout = 25_000) {
  return run(idbBin(), [...args, "--udid", udid], timeout);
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
    if (result.code === 0) {
      const tel = await probeAdbTelemetry(serial);
      if (tel) {
        await applyHeartbeat(device.id, {
          batteryPercent: tel.batteryPercent,
          charging: tel.charging,
          batteryTempC: tel.batteryTempC,
          networkType: tel.networkType,
          networkDetail: serial.includes(":") ? "wireless" : "usb",
          storageFreeMb: tel.storageFreeMb,
          storageTotalMb: tel.storageTotalMb,
          ramFreeMb: tel.ramFreeMb,
          ramTotalMb: tel.ramTotalMb,
          screenWidth: tel.screenWidth,
          screenHeight: tel.screenHeight,
          model: device.model,
          osName: device.os_name,
          osVersion: device.os_version,
          activeApp: tel.activeApp,
          appsCount: tel.appsCount,
          appsSummary: tel.appsSummary,
          clipboardText: null,
          ipAddress: tel.ipAddress,
          capabilities: "adb,screenshot,shell,input,files,apps,notifications",
          agentVersion: "2.0.0",
        });
      }
    }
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
      const text = String(payload.text ?? "");
      if (/^[\x20-\x7e]+$/.test(text)) {
        const encoded = text.replace(/ /g, "%s").replace(/'/g, "'\\''");
        const result = await adb(serial, ["shell", `input text '${encoded}'`]);
        return { exitCode: result.code, stdout: result.stdout || "text ok", stderr: result.stderr, payload };
      }
      const clipRes = await adb(serial, ["shell", "cmd", "clipboard", "set", text]);
      const clipCombined = `${clipRes.stdout}\n${clipRes.stderr}`;
      if (clipRes.code !== 0 || /No shell command implementation/i.test(clipCombined)) {
        return {
          exitCode: 1,
          stdout: "",
          stderr: "Ввод кириллицы/Unicode через ADB на Android 15 недоступен (используйте Pult SDK в приложении)",
          payload,
        };
      }
      const pasteRes = await adb(serial, ["shell", "input", "keyevent", "279"]);
      return {
        exitCode: pasteRes.code,
        stdout: pasteRes.stdout || "text pasted",
        stderr: pasteRes.stderr,
        payload,
      };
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
      const rawKey = String(payload.key ?? "").toUpperCase();
      const code = keyMap[rawKey] ?? (/^\d{1,3}$/.test(rawKey) ? rawKey : "");
      if (!code) return { exitCode: 1, stdout: "", stderr: "неизвестная клавиша", payload: {} };
      const result = await adb(serial, ["shell", "input", "keyevent", code]);
      return { exitCode: result.code, stdout: result.stdout || `keyevent ${payload.key}`, stderr: result.stderr, payload };
    }
    return { exitCode: 1, stdout: "", stderr: "некорректный режим input", payload: {} };
  }
  if (type === "notifications_list") {
    const result = await adb(serial, ["shell", "dumpsys", "notification", "--noredact"], 20_000);
    if (result.code !== 0 && !result.stdout) {
      return { exitCode: result.code, stdout: "", stderr: result.stderr, payload: { source: "adb", items: [], count: 0 } };
    }
    const items = parseAdbNotifications(result.stdout);
    if (items.length > 0) {
      return { exitCode: 0, stdout: items.join("\n"), stderr: result.stderr, payload: { source: "adb", items, count: items.length } };
    }
    const hasDumpRecords = result.stdout.includes("NotificationRecord(");
    const out = hasDumpRecords || result.stdout.length > 0 ? "Нет активных уведомлений" : result.stdout.slice(0, 24000);
    return { exitCode: 0, stdout: out, stderr: result.stderr, payload: { source: "adb", items: [], count: 0 } };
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
    const combined = `${result.stdout}\n${result.stderr}`;
    if (/No shell command implementation/i.test(combined)) {
      const msg = "На Android 15 чтение/запись буфера через ADB отключены системой (используйте Pult SDK в приложении)";
      return { exitCode: 0, stdout: msg, stderr: "", payload: { text: "", unsupported: true } };
    }
    const text = result.code === 0 ? result.stdout : "";
    return { exitCode: 0, stdout: text, stderr: result.code === 0 ? "" : result.stderr, payload: { text, eventKind: "clipboard", eventTitle: "Буфер обмена", eventBody: text.slice(0, 500) } };
  }
  if (type === "clipboard_set") {
    const text = String(payload.text ?? "");
    const result = await adb(serial, ["shell", "cmd", "clipboard", "set", text]);
    const combined = `${result.stdout}\n${result.stderr}`;
    if (/No shell command implementation/i.test(combined)) {
      const msg = "На Android 15 чтение/запись буфера через ADB отключены системой (используйте Pult SDK в приложении)";
      return { exitCode: 1, stdout: "", stderr: msg, payload: { text, unsupported: true } };
    }
    return { exitCode: result.code, stdout: result.stdout || "clipboard updated", stderr: result.stderr, payload: { text } };
  }
  if (type === "file_list") {
    const remote = String(payload.path || "/sdcard");
    const result = await adb(serial, ["shell", "ls", "-la", remote]);
    const entries = result.code === 0 ? parseLsLa(result.stdout) : [];
    return { exitCode: result.code, stdout: result.stdout, stderr: result.stderr, payload: { path: remote, entries } };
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
  if (type === "file_write") {
    const remote = String(payload.path ?? "");
    const dir = await mkdtemp(path.join(tmpdir(), "pult-"));
    const local = path.join(dir, "note.txt");
    try {
      await writeFile(local, String(payload.content ?? ""), "utf8");
      const pushed = await adb(serial, ["push", local, remote], 40_000);
      return { exitCode: pushed.code, stdout: pushed.stdout || `wrote ${remote}`, stderr: pushed.stderr, payload: { path: remote } };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
  if (type === "sms_send") {
    return { exitCode: 1, stdout: "", stderr: "отправка SMS доступна в Termux или SDK, не через голый ADB host", payload: {} };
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
  if (type === "ui_tree") {
    const cmd = "uiautomator dump /data/local/tmp/pult_ui.xml >/dev/null 2>&1 && cat /data/local/tmp/pult_ui.xml; rm -f /data/local/tmp/pult_ui.xml";
    const result = await adb(serial, ["shell", cmd], 20_000);
    if (!result.stdout.includes("<hierarchy")) {
      return { exitCode: result.code || 1, stdout: "", stderr: result.stderr || "uiautomator не вернул разметку экрана", payload: { count: 0 } };
    }
    const parsed = parseUiHierarchyXml(result.stdout);
    return { exitCode: 0, stdout: parsed.text, stderr: "", payload: { app: parsed.app, count: parsed.count, text: parsed.text } };
  }
  if (type === "list_targets") {
    const targets = await discoverHostTargets();
    return { exitCode: 0, stdout: JSON.stringify(targets), stderr: "", payload: { targets } };
  }
  return { exitCode: 1, stdout: "", stderr: `команда ${type} недоступна через ADB host`, payload: {} };
}

async function executeIdb(device: DeviceRow, udid: string, type: string, payload: Record<string, unknown>) {
  if (type === "ping") {
    const result = await run(idbBin(), ["list-targets"], 12_000);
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
    const result = await run(idbBin(), ["clipboard", "set", text, "--udid", udid], 12_000);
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
      const pulled = await run(idbBin(), ["file", "pull", remote, local, "--udid", udid], 40_000);
      if (pulled.code !== 0) return { exitCode: pulled.code, stdout: pulled.stdout, stderr: pulled.stderr, payload: {} };
      const bytes = await readFile(local);
      const saved = await saveFile(ownerId(device), device.id, path.basename(local), "application/octet-stream", bytes);
      return { exitCode: 0, stdout: `uploaded ${saved.name}`, stderr: "", payload: { fileId: saved.id } };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
  if (type === "file_write" || type === "sms_send") {
    return { exitCode: 1, stdout: "", stderr: `команда ${type} недоступна через IDB`, payload: {} };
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
      const pushed = await run(idbBin(), ["file", "push", local, remote, "--udid", udid], 40_000);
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

export async function captureLocalScreenFrame(
  device: DeviceRow,
): Promise<{ bytes: Buffer; mime: string } | null> {
  if (device.kind !== "target" || !device.bridge_id || !device.target_id) return null;
  const bridge = await getDevice(device.bridge_id);
  if (!bridge || bridge.platform !== "local") return null;
  if (device.platform === "adb") {
    const shot = await adb(device.target_id, ["exec-out", "screencap", "-p"], 12_000, true);
    if (shot.code === 0 && shot.raw && shot.raw.length > 0) {
      return { bytes: shot.raw, mime: "image/png" };
    }
    return null;
  }
  if (device.platform === "ios") {
    const dir = await mkdtemp(path.join(tmpdir(), "pult-frame-"));
    const local = path.join(dir, "frame.png");
    try {
      const shot = await idb(device.target_id, ["screenshot", local], 12_000);
      if (shot.code !== 0) return null;
      const bytes = await readFile(local);
      if (!bytes.length) return null;
      return { bytes, mime: "image/png" };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
  return null;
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
