import { deflateSync } from "node:zlib";
import path from "node:path";
import {
  applyHeartbeat,
  claimNextCommand,
  findSimulator,
  finishCommand,
  insertEvent,
  saveFile,
  setClipboard,
  setScreenshot,
  toPublicDevice,
} from "./store";
import { parseJsonField } from "./validate";
import type { DeviceRow } from "./types";

const APPS = [
  "Chrome",
  "Telegram",
  "Камера",
  "Настройки",
  "Карты",
  "Почта",
  "Termux",
  "Галерея",
];

type SimState = {
  activeApp: string;
  lastAction: string;
  lastTap?: { x: number; y: number };
};

type VfsEntry = { name: string; dir: boolean; size: number | null };

const VFS_DIRS: Record<string, VfsEntry[]> = {
  "/": [{ name: "sdcard", dir: true, size: null }],
  "/sdcard": [
    { name: "Download", dir: true, size: null },
    { name: "DCIM", dir: true, size: null },
    { name: "Documents", dir: true, size: null },
    { name: "welcome.txt", dir: false, size: 128 },
  ],
  "/sdcard/Download": [
    { name: "demo-note.txt", dir: false, size: 94 },
    { name: "report.json", dir: false, size: 162 },
  ],
  "/sdcard/DCIM": [{ name: "photo_01.jpg", dir: false, size: 42800 }],
  "/sdcard/Documents": [{ name: "guide.md", dir: false, size: 215 }],
};

const VFS_FILES: Record<string, { mime: string; content: () => Buffer }> = {
  "/sdcard/welcome.txt": {
    mime: "text/plain; charset=utf-8",
    content: () =>
      Buffer.from(
        "Добро пожаловать в виртуальную ФС симулятора Пульт!\nПапки: Download, DCIM, Documents.\n",
        "utf8",
      ),
  },
  "/sdcard/Download/demo-note.txt": {
    mime: "text/plain; charset=utf-8",
    content: () =>
      Buffer.from(
        "Тестовый файл из /sdcard/Download симулятора Пульт.\nСкачивание работает в один клик.\n",
        "utf8",
      ),
  },
  "/sdcard/Download/report.json": {
    mime: "application/json; charset=utf-8",
    content: () =>
      Buffer.from(
        JSON.stringify(
          { device: "Pixel Simulator", os: "Android 15", screen: "1080x2400", ok: true },
          null,
          2,
        ),
        "utf8",
      ),
  },
  "/sdcard/Documents/guide.md": {
    mime: "text/markdown; charset=utf-8",
    content: () =>
      Buffer.from(
        "# Симулятор Пульт\n\nПопробуйте:\n- Тап по экрану телефона\n- Запуск приложений\n- Просмотр и скачивание файлов\n",
        "utf8",
      ),
  },
  "/sdcard/DCIM/photo_01.jpg": {
    mime: "image/png",
    content: () => renderSimulatorScreenPng("Галерея", "photo_01"),
  },
};

const DEMO_SMS = [
  {
    sender: "Пульт",
    body: "Добро пожаловать! Симулятор готов к тестированию.",
    at: "10:15",
  },
  {
    sender: "Доставка",
    body: "Заказ #4821 передан курьеру. Ожидайте с 14:00 до 16:00.",
    at: "12:40",
  },
  {
    sender: "Банк",
    body: "Вход выполнен успешно. Баланс обновлён.",
    at: "15:02",
  },
];

const simGlobal = globalThis as unknown as { pultSimState?: Map<string, SimState> };
function getSimState(deviceId: string): SimState {
  if (!simGlobal.pultSimState) simGlobal.pultSimState = new Map();
  let st = simGlobal.pultSimState.get(deviceId);
  if (!st) {
    st = { activeApp: "com.pult.simulator", lastAction: "ready" };
    simGlobal.pultSimState.set(deviceId, st);
  }
  return st;
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function appAccent(activeApp: string): [number, number, number] {
  const k = activeApp.toLowerCase();
  if (k.includes("chrome")) return [59, 130, 246];
  if (k.includes("telegram")) return [14, 165, 233];
  if (k.includes("камер") || k.includes("cam")) return [168, 85, 247];
  if (k.includes("настрой") || k.includes("setting")) return [20, 184, 166];
  if (k.includes("карт") || k.includes("map")) return [34, 197, 94];
  if (k.includes("почт") || k.includes("mail")) return [244, 63, 94];
  if (k.includes("termux")) return [16, 185, 129];
  if (k.includes("галер") || k.includes("photo")) return [245, 158, 11];
  return [45, 212, 191];
}

function renderSimulatorScreenPng(
  activeApp: string,
  lastAction: string,
  tap?: { x: number; y: number },
): Buffer {
  const W = 270;
  const H = 480;
  const stride = 1 + W * 3;
  const raw = Buffer.alloc(stride * H);
  const [ar, ag, ab] = appAccent(activeApp);
  const isHome =
    activeApp === "com.pult.simulator" ||
    activeApp === "com.pult.launcher" ||
    activeApp === "";

  const setPx = (x: number, y: number, r: number, g: number, b: number, alpha = 1) => {
    if (x < 0 || y < 0 || x >= W || y >= H) return;
    const idx = y * stride + 1 + x * 3;
    if (alpha >= 1) {
      raw[idx] = r;
      raw[idx + 1] = g;
      raw[idx + 2] = b;
    } else {
      raw[idx] = Math.round(raw[idx] * (1 - alpha) + r * alpha);
      raw[idx + 1] = Math.round(raw[idx + 1] * (1 - alpha) + g * alpha);
      raw[idx + 2] = Math.round(raw[idx + 2] * (1 - alpha) + b * alpha);
    }
  };

  const fillRect = (
    x0: number,
    y0: number,
    w: number,
    h: number,
    r: number,
    g: number,
    b: number,
    alpha = 1,
  ) => {
    const x1 = Math.min(W, x0 + w);
    const y1 = Math.min(H, y0 + h);
    for (let y = Math.max(0, y0); y < y1; y += 1) {
      for (let x = Math.max(0, x0); x < x1; x += 1) {
        setPx(x, y, r, g, b, alpha);
      }
    }
  };

  // Smooth dark gradient wallpaper with subtle accent glow
  for (let y = 0; y < H; y += 1) {
    raw[y * stride] = 0;
    const t = y / (H - 1);
    const baseR = Math.round(11 + 14 * t);
    const baseG = Math.round(18 + 20 * t);
    const baseB = Math.round(32 + 24 * t);
    for (let x = 0; x < W; x += 1) {
      const dx = (x - W * 0.5) / W;
      const dy = (y - H * 0.22) / H;
      const glow = Math.max(0, 1 - (dx * dx * 4.2 + dy * dy * 5.2));
      const idx = y * stride + 1 + x * 3;
      raw[idx] = Math.min(255, Math.round(baseR + ar * glow * 0.22));
      raw[idx + 1] = Math.min(255, Math.round(baseG + ag * glow * 0.22));
      raw[idx + 2] = Math.min(255, Math.round(baseB + ab * glow * 0.22));
    }
  }

  // Top status bar indicator dots
  fillRect(16, 12, 34, 6, 148, 163, 184, 0.7);
  fillRect(W - 44, 11, 20, 8, 52, 211, 153, 0.9);
  fillRect(W - 22, 13, 3, 4, 148, 163, 184, 0.8);

  if (isHome) {
    // Clock widget card
    fillRect(18, 42, W - 36, 86, 22, 34, 56, 0.88);
    fillRect(36, 62, 74, 16, 241, 245, 249, 0.92);
    fillRect(36, 88, 118, 8, ar, ag, ab, 0.9);
    fillRect(36, 104, 86, 6, 148, 163, 184, 0.55);

    // Search bar pill
    fillRect(18, 146, W - 36, 30, 30, 41, 59, 0.92);
    fillRect(30, 157, 8, 8, ar, ag, ab, 0.9);
    fillRect(46, 158, 92, 6, 148, 163, 184, 0.45);

    // 4x2 app icon grid
    const iconColors: [number, number, number][] = [
      [59, 130, 246],
      [14, 165, 233],
      [168, 85, 247],
      [20, 184, 166],
      [34, 197, 94],
      [244, 63, 94],
      [16, 185, 129],
      [245, 158, 11],
    ];
    for (let row = 0; row < 2; row += 1) {
      for (let col = 0; col < 4; col += 1) {
        const ix = 22 + col * 60;
        const iy = 202 + row * 78;
        const [ir, ig, ib] = iconColors[row * 4 + col];
        fillRect(ix, iy, 46, 46, ir, ig, ib, 0.92);
        fillRect(ix + 12, iy + 12, 22, 22, 255, 255, 255, 0.25);
        fillRect(ix + 6, iy + 54, 34, 5, 203, 213, 225, 0.55);
      }
    }

    // Bottom dock
    fillRect(18, H - 72, W - 36, 52, 30, 41, 59, 0.72);
    for (let i = 0; i < 4; i += 1) {
      const [ir, ig, ib] = iconColors[i];
      fillRect(30 + i * 56, H - 61, 34, 30, ir, ig, ib, 0.95);
    }
  } else {
    // Active app screen layout
    fillRect(14, 34, W - 28, 44, ar, ag, ab, 0.92);
    fillRect(28, 51, 96, 10, 255, 255, 255, 0.92);
    fillRect(W - 48, 48, 18, 16, 255, 255, 255, 0.35);

    // Content cards
    for (let i = 0; i < 4; i += 1) {
      const cy = 94 + i * 74;
      fillRect(16, cy, W - 32, 60, 24, 34, 52, 0.92);
      fillRect(28, cy + 16, 28, 28, ar, ag, ab, i === 0 ? 0.95 : 0.45);
      fillRect(68, cy + 17, 130 - i * 12, 8, 226, 232, 240, 0.85);
      fillRect(68, cy + 33, 98 + (i % 2) * 26, 6, 148, 163, 184, 0.55);
    }

    // Status pill at bottom
    const pillColor: [number, number, number] =
      lastAction === "ring" ? [245, 158, 11] : [ar, ag, ab];
    fillRect(16, H - 72, W - 32, 42, 15, 23, 42, 0.94);
    fillRect(26, H - 56, 46, 10, pillColor[0], pillColor[1], pillColor[2], 0.95);
    fillRect(88, H - 56, 46, 10, 71, 85, 105, 0.7);
    fillRect(150, H - 56, 46, 10, 71, 85, 105, 0.7);
    fillRect(212, H - 56, 30, 10, 71, 85, 105, 0.7);
  }

  // Gesture bar
  fillRect(Math.floor(W / 2 - 40), H - 14, 80, 4, 226, 232, 240, 0.55);

  // Touch ripple ring if last interaction was tap/swipe
  if (tap) {
    const tx = Math.max(12, Math.min(W - 12, Math.round((tap.x / 1080) * W)));
    const ty = Math.max(12, Math.min(H - 12, Math.round((tap.y / 2400) * H)));
    for (let dy = -22; dy <= 22; dy += 1) {
      for (let dx = -22; dx <= 22; dx += 1) {
        const dist = Math.sqrt(dx * dx + dy * dy);
        if (dist >= 16 && dist <= 20) {
          setPx(tx + dx, ty + dy, 94, 234, 212, 0.95);
        } else if (dist <= 6) {
          setPx(tx + dx, ty + dy, 45, 212, 191, 0.9);
        }
      }
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(W, 0);
  ihdr.writeUInt32BE(H, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw, { level: 6 })),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function normalizeVfsDir(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed === "~" || trimmed === "~/") return "/sdcard";
  if (trimmed.startsWith("~/")) return "/sdcard/" + trimmed.slice(2).replace(/\/+$/, "");
  if (trimmed === "/") return "/";
  const clean = (trimmed.startsWith("/") ? trimmed : "/" + trimmed).replace(/\/+$/, "");
  return clean || "/";
}

async function refreshSimulatorScreen(
  ownerKey: string,
  deviceId: string,
  st: SimState,
): Promise<string> {
  const png = renderSimulatorScreenPng(st.activeApp, st.lastAction, st.lastTap);
  const saved = await saveFile(ownerKey, deviceId, "sim-screen.png", "image/png", png);
  await setScreenshot(deviceId, saved.id);
  return saved.id;
}

export async function tickSimulator(ownerKey: string): Promise<DeviceRow | null> {
  const device = await findSimulator(ownerKey);
  if (!device || !device.simulator_enabled) return device;

  const st = getSimState(device.id);
  const minute = Math.floor(Date.now() / 60000);
  const battery = 62 + (minute % 17);
  await applyHeartbeat(device.id, {
    batteryPercent: battery,
    charging: minute % 2 === 0,
    networkType: "wifi",
    networkDetail: "Home-5G",
    storageFreeMb: 18420,
    storageTotalMb: 128000,
    model: "Pixel Simulator",
    osName: "Android",
    osVersion: "15",
    activeApp: st.activeApp,
    appsCount: APPS.length,
    appsSummary: APPS.join(", "),
    clipboardText: device.clipboard_text,
    ipAddress: "10.0.0.8",
    capabilities: "simulator",
    agentVersion: "lab",
    screenWidth: 1080,
    screenHeight: 2400,
    ramFreeMb: 3450,
    ramTotalMb: 8192,
    batteryTempC: 31.4,
  });

  if (!device.screenshot_file_id) {
    await refreshSimulatorScreen(ownerKey, device.id, st);
  }

  let ranAny = false;
  for (let i = 0; i < 5; i += 1) {
    const command = await claimNextCommand(device.id);
    if (!command) break;
    ranAny = true;
    const payload = parseJsonField(command.payload);
    const result = await runSimulated(ownerKey, device.id, st, command.type, payload, device.clipboard_text ?? "");
    if (typeof result.clipboard === "string") {
      await setClipboard(device.id, result.clipboard);
    }
    await finishCommand(device.id, command.id, {
      exitCode: result.exitCode,
      stdout: result.stdout,
      stderr: result.stderr,
      payload: result.payload,
    });
    if (result.event) {
      await insertEvent(ownerKey, device.id, result.event.kind, result.event.title, result.event.body, result.payload);
    }
  }

  if (ranAny && st.activeApp !== device.active_app) {
    await applyHeartbeat(device.id, {
      batteryPercent: null,
      charging: null,
      networkType: null,
      networkDetail: null,
      storageFreeMb: null,
      storageTotalMb: null,
      model: null,
      osName: null,
      osVersion: null,
      activeApp: st.activeApp,
      appsCount: null,
      appsSummary: null,
      clipboardText: null,
    });
  }

  return findSimulator(ownerKey);
}

async function runSimulated(
  ownerKey: string,
  deviceId: string,
  st: SimState,
  type: string,
  payload: Record<string, unknown>,
  clipboard: string,
): Promise<{
  exitCode: number;
  stdout: string;
  stderr: string;
  payload: Record<string, unknown>;
  clipboard?: string;
  event?: { kind: string; title: string; body: string };
}> {
  if (type === "ping") {
    return {
      exitCode: 0,
      stdout: "pong",
      stderr: "",
      payload: { latencyMs: 18, source: "simulator" },
    };
  }
  if (type === "list_apps") {
    return {
      exitCode: 0,
      stdout: APPS.map((name, index) => `${index + 1}. ${name}`).join("\n"),
      stderr: "",
      payload: { apps: APPS },
    };
  }
  if (type === "launch_app") {
    const app = String(payload.app ?? "").trim() || "com.pult.simulator";
    st.activeApp = app;
    st.lastAction = "launch_app";
    st.lastTap = undefined;
    const fileId = await refreshSimulatorScreen(ownerKey, deviceId, st);
    return {
      exitCode: 0,
      stdout: `Симулятор открыл приложение: ${app}`,
      stderr: "",
      payload: { app, fileId, simulated: true },
      event: { kind: "system", title: "Запуск приложения", body: app },
    };
  }
  if (type === "terminate_app") {
    const app = String(payload.app ?? "");
    if (!app || st.activeApp === app) {
      st.activeApp = "com.pult.launcher";
    }
    st.lastAction = "terminate_app";
    st.lastTap = undefined;
    const fileId = await refreshSimulatorScreen(ownerKey, deviceId, st);
    return {
      exitCode: 0,
      stdout: `Симулятор остановил приложение: ${app}`,
      stderr: "",
      payload: { app, fileId, simulated: true },
      event: { kind: "system", title: "Остановка приложения", body: app },
    };
  }
  if (type === "screenshot") {
    const fileId = await refreshSimulatorScreen(ownerKey, deviceId, st);
    return {
      exitCode: 0,
      stdout: "Снимок виртуального экрана обновлён",
      stderr: "",
      payload: { fileId, format: "png", simulated: true },
    };
  }
  if (type === "open_url") {
    const url = String(payload.url ?? "");
    st.activeApp = "Chrome";
    st.lastAction = "open_url";
    st.lastTap = undefined;
    const fileId = await refreshSimulatorScreen(ownerKey, deviceId, st);
    return {
      exitCode: 0,
      stdout: `Симулятор открыл URL: ${url}`,
      stderr: "",
      payload: { url, fileId, simulated: true },
    };
  }
  if (type === "clipboard_get") {
    const text = clipboard || "Буфер симулятора пуст";
    return {
      exitCode: 0,
      stdout: text,
      stderr: "",
      payload: { text },
      event: { kind: "clipboard", title: "Буфер обмена", body: text },
    };
  }
  if (type === "clipboard_set") {
    const text = String(payload.text ?? "");
    return {
      exitCode: 0,
      stdout: "Буфер обмена обновлён",
      stderr: "",
      payload: { text },
      clipboard: text,
      event: { kind: "clipboard", title: "Буфер обмена записан", body: text },
    };
  }
  if (type === "notify") {
    const title = String(payload.title ?? "Пульт");
    const body = String(payload.body ?? "");
    return {
      exitCode: 0,
      stdout: `Уведомление показано: ${title}`,
      stderr: "",
      payload: { title, body },
      event: { kind: "notification", title, body },
    };
  }
  if (type === "clear_app_data") {
    const app = String(payload.app ?? "");
    return {
      exitCode: 0,
      stdout: `Симулятор очистил данные приложения: ${app}`,
      stderr: "",
      payload: { app, simulated: true },
      event: { kind: "system", title: "Очистка данных", body: app },
    };
  }
  if (type === "uninstall_app") {
    const app = String(payload.app ?? "");
    return {
      exitCode: 0,
      stdout: `Симулятор удалил приложение: ${app}`,
      stderr: "",
      payload: { app, simulated: true },
      event: { kind: "system", title: "Удаление приложения", body: app },
    };
  }
  if (type === "input") {
    const mode = String(payload.mode ?? "");
    if (mode === "tap") {
      const x = Number(payload.x ?? 540);
      const y = Number(payload.y ?? 1200);
      st.lastTap = { x, y };
    } else if (mode === "swipe") {
      const x = Number(payload.x2 ?? payload.x1 ?? 540);
      const y = Number(payload.y2 ?? payload.y1 ?? 1200);
      st.lastTap = { x, y };
    } else if (mode === "keyevent") {
      const key = String(payload.key ?? "").toUpperCase();
      if (key === "HOME" || key === "BACK") {
        st.activeApp = "com.pult.launcher";
        st.lastTap = undefined;
      }
    }
    st.lastAction = "input:" + mode;
    const fileId = await refreshSimulatorScreen(ownerKey, deviceId, st);
    return {
      exitCode: 0,
      stdout: `[симулятор] input ${mode} выполнен`,
      stderr: "",
      payload: { ...payload, fileId, simulated: true },
    };
  }
  if (type === "ring") {
    const durationMs = Number(payload.durationMs ?? 4000);
    st.lastAction = "ring";
    return {
      exitCode: 0,
      stdout: `[симулятор] сигнал воспроизведён (${durationMs} мс)`,
      stderr: "",
      payload: { durationMs, simulated: true },
    };
  }
  if (type === "notifications_list") {
    const notifications = [
      { packageName: "org.telegram.messenger", title: "Пульт", text: "Тестовое уведомление симулятора" },
      { packageName: "com.android.chrome", title: "Загрузка", text: "report.json сохранён" },
    ];
    return {
      exitCode: 0,
      stdout: notifications.map((n) => `${n.packageName} | ${n.title} | ${n.text}`).join("\n"),
      stderr: "",
      payload: { count: notifications.length, notifications, simulated: true },
    };
  }
  if (type === "sms_list") {
    return {
      exitCode: 0,
      stdout: DEMO_SMS.map((m) => `[${m.at}] ${m.sender}: ${m.body}`).join("\n"),
      stderr: "",
      payload: { count: DEMO_SMS.length, messages: DEMO_SMS, simulated: true },
    };
  }
  if (type === "file_list") {
    const dir = normalizeVfsDir(String(payload.path ?? "~"));
    const entries = VFS_DIRS[dir] ?? [];
    const lines = [
      `${dir} (${entries.length})`,
      ...entries.map((e) => (e.dir ? `[dir] ${e.name}` : `[file ${e.size ?? 0} B] ${e.name}`)),
    ];
    return {
      exitCode: 0,
      stdout: lines.join("\n"),
      stderr: "",
      payload: { path: dir, entries, simulated: true },
    };
  }
  if (type === "file_download") {
    const reqPath = normalizeVfsDir(String(payload.path ?? ""));
    const baseName = path.posix.basename(reqPath) || "demo.txt";
    const def = VFS_FILES[reqPath];
    const mime = def ? def.mime : "text/plain; charset=utf-8";
    const content = def
      ? def.content()
      : Buffer.from(`Демо-файл симулятора Пульт: ${reqPath}\n`, "utf8");
    const saved = await saveFile(ownerKey, deviceId, baseName, mime, content);
    return {
      exitCode: 0,
      stdout: `Файл подготовлен: ${baseName} (${content.length} Б)`,
      stderr: "",
      payload: { fileId: saved.id, path: reqPath, sizeBytes: content.length, simulated: true },
    };
  }
  if (type === "ui_tree") {
    const isTg = /telegram/i.test(st.activeApp);
    const lines = isTg
      ? [
          "App: org.telegram.messenger (4 elements)",
          '[1] (540,160) [click] "Поиск" #search_btn [40,110..1040,210]',
          '[2] (540,360) [click,row] "Архив чатов" [0,270..1080,450]',
          '[3] (540,560) [click,row] "Мария — Привет!" [0,470..1080,650]',
          '[4] (540,760) [click,row] "Алексей — До встречи" [0,670..1080,850]',
        ]
      : [
          `App: ${st.activeApp} (2 elements)`,
          `[1] (540,220) [click] "${st.activeApp}" [40,160..1040,280]`,
          '[2] (540,2280) [click] "Назад" [100,2220..980,2340]',
        ];
    const text = lines.join("\n");
    return {
      exitCode: 0,
      stdout: text,
      stderr: "",
      payload: { app: st.activeApp, count: lines.length - 1, text, simulated: true },
    };
  }
  if (
    type === "install_app" ||
    type === "vibrate" ||
    type === "file_upload" ||
    type === "file_write" ||
    type === "sms_send" ||
    type === "list_targets" ||
    type === "shizuku_status" ||
    type === "shizuku_request"
  ) {
    return {
      exitCode: 0,
      stdout: `[лаборатория] ${type} принята симулятором и не выполнялась на телефоне`,
      stderr: "",
      payload: { simulated: true, type },
    };
  }
  if (type === "shell") {
    const command = String(payload.command ?? "");
    const canned = cannedShell(command);
    return {
      exitCode: 0,
      stdout: canned,
      stderr: "",
      payload: { command, simulated: true },
      event: { kind: "system", title: "Команда симулятора", body: command },
    };
  }
  return {
    exitCode: 1,
    stdout: "",
    stderr: `Неизвестная команда: ${type}`,
    payload: {},
  };
}

function cannedShell(command: string): string {
  const trimmed = command.trim();
  if (trimmed === "date") return new Date().toISOString();
  if (trimmed === "uname -a" || trimmed === "uname") {
    return "Linux simulator 6.1.0-pult #1 SMP Android";
  }
  if (trimmed === "whoami") return "u0_simulator";
  if (trimmed === "pwd") return "/sdcard";
  if (trimmed === "df -h") {
    return "Filesystem      Size  Used Avail Use% Mounted on\n/data           125G  107G   18G  86% /sdcard";
  }
  if (trimmed.startsWith("ping")) {
    return "PING 1.1.1.1: 64 bytes from 1.1.1.1: icmp_seq=1 ttl=57 time=18.2 ms";
  }
  return `[симулятор] команда принята и не выполнялась на сервере:\n${trimmed}`;
}

export { toPublicDevice };
