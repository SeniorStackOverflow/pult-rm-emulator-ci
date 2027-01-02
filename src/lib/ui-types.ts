export type Device = {
  id: string;
  name: string;
  kind: string;
  tokenPrefix: string;
  createdAt: string;
  online: boolean;
  lastHeartbeatAt: string | null;
  batteryPercent: number | null;
  charging: boolean | null;
  networkType: string | null;
  networkDetail: string | null;
  ipAddress: string | null;
  storageFreeMb: number | null;
  storageTotalMb: number | null;
  model: string | null;
  osName: string | null;
  osVersion: string | null;
  activeApp: string | null;
  appsCount: number | null;
  appsSummary: string | null;
  clipboardText: string | null;
  capabilities: string[];
  agentVersion: string | null;
  simulatorEnabled: boolean;
  screenWidth: number | null;
  screenHeight: number | null;
  ramFreeMb: number | null;
  ramTotalMb: number | null;
  batteryTempC: number | null;
};

export type Command = {
  id: string;
  deviceId: string;
  type: string;
  payload: Record<string, unknown>;
  status: "queued" | "running" | "completed" | "failed";
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  exitCode: number | null;
  stdout: string | null;
  stderr: string | null;
  resultPayload: Record<string, unknown> | null;
};

export type DeviceEvent = {
  id: string;
  kind: string;
  title: string | null;
  body: string | null;
  createdAt: string;
};

export type TransferFile = {
  id: string;
  name: string;
  sizeBytes: number;
  createdAt: string;
};

export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    ...init,
    headers: {
      ...(init?.body instanceof FormData ? {} : { "content-type": "application/json" }),
      ...(init?.headers ?? {}),
    },
  });
  const data = (await response.json().catch(() => ({}))) as T & { error?: string };
  if (!response.ok) throw new Error(data.error || `Ошибка ${response.status}`);
  return data;
}

export function formatWhen(value: string | null): string {
  if (!value) return "нет сигнала";
  const date = new Date(value);
  return date.toLocaleString("ru-RU");
}

export const COMMAND_LABELS: Record<string, string> = {
  ping: "Пинг",
  launch_app: "Запуск приложения",
  list_apps: "Список приложений",
  install_app: "Установка APK",
  open_url: "Открыть URL",
  clipboard_get: "Прочитать буфер",
  clipboard_set: "Записать буфер",
  notify: "Уведомление",
  vibrate: "Вибрация",
  ring: "Сигнал",
  shell: "Команда",
  sms_list: "SMS",
  sms_send: "Отправить SMS",
  notifications_list: "Уведомления телефона",
  file_list: "Список файлов",
  file_download: "Скачать файл",
  file_upload: "Загрузить файл",
  file_write: "Записать файл",
  terminate_app: "Остановить приложение",
  clear_app_data: "Очистить данные",
  uninstall_app: "Удалить приложение",
  input: "Ввод (экран/кнопки)",
  screenshot: "Скриншот",
  list_targets: "Список устройств",
  shizuku_status: "Статус Shizuku",
  shizuku_request: "Запрос Shizuku",
};
