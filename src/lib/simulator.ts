import {
  applyHeartbeat,
  claimNextCommand,
  findSimulator,
  finishCommand,
  insertEvent,
  setClipboard,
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

export async function tickSimulator(ownerKey: string): Promise<DeviceRow | null> {
  const device = await findSimulator(ownerKey);
  if (!device || !device.simulator_enabled) return device;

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
    activeApp: "com.pult.simulator",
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

  for (let i = 0; i < 5; i += 1) {
    const command = await claimNextCommand(device.id);
    if (!command) break;
    const payload = parseJsonField(command.payload);
    const result = runSimulated(command.type, payload, device.clipboard_text ?? "");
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

  return findSimulator(ownerKey);
}

function runSimulated(
  type: string,
  payload: Record<string, unknown>,
  clipboard: string,
): {
  exitCode: number;
  stdout: string;
  stderr: string;
  payload: Record<string, unknown>;
  clipboard?: string;
  event?: { kind: string; title: string; body: string };
} {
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
    const app = String(payload.app ?? "");
    return {
      exitCode: 0,
      stdout: `Симулятор открыл приложение: ${app}`,
      stderr: "",
      payload: { app },
      event: { kind: "system", title: "Запуск приложения", body: app },
    };
  }
  if (type === "open_url") {
    const url = String(payload.url ?? "");
    return {
      exitCode: 0,
      stdout: `Симулятор открыл URL: ${url}`,
      stderr: "",
      payload: { url },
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
  if (type === "terminate_app") {
    const app = String(payload.app ?? "");
    return {
      exitCode: 0,
      stdout: `Симулятор остановил приложение: ${app}`,
      stderr: "",
      payload: { app, simulated: true },
      event: { kind: "system", title: "Остановка приложения", body: app },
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
    return {
      exitCode: 0,
      stdout: `[симулятор] input ${mode} выполнен`,
      stderr: "",
      payload: { ...payload, simulated: true },
    };
  }
  if (type === "ring") {
    const durationMs = Number(payload.durationMs ?? 4000);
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
    ];
    return {
      exitCode: 0,
      stdout: notifications.map((n) => `${n.packageName} | ${n.title} | ${n.text}`).join("\n"),
      stderr: "",
      payload: { count: notifications.length, notifications, simulated: true },
    };
  }
  if (
    type === "install_app" ||
    type === "vibrate" ||
    type === "sms_list" ||
    type === "file_list" ||
    type === "file_download" ||
    type === "file_upload" ||
    type === "screenshot" ||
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
  if (trimmed === "pwd") return "/data/data/com.pult.simulator";
  return `[симулятор] команда принята и не выполнялась на сервере:\n${trimmed}`;
}

export { toPublicDevice };
