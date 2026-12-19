import { getDeviceByToken } from "./store";
import { errorJson } from "./viewer";
import type { DeviceRow } from "./types";

export async function requireDevice(request: Request): Promise<DeviceRow | Response> {
  const header = request.headers.get("authorization") ?? "";
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  if (!match) return errorJson("Нужен токен устройства", 401);
  const device = await getDeviceByToken(match[1]);
  if (!device || !device.user_id) return errorJson("Недействительный токен устройства", 401);
  return device;
}

export function deviceUserId(device: DeviceRow): string {
  if (!device.user_id) throw new Error("device owner missing");
  return device.user_id;
}
