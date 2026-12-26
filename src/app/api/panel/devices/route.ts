import { ensureAutoDiscovery } from "@/lib/p2p";
import { createDevice, listDevices, toPublicDevice } from "@/lib/store";
import { asString, readJson } from "@/lib/validate";
import { requirePanel } from "@/lib/panel-auth";
import { errorJson, json } from "@/lib/viewer";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const key = await requirePanel(request);
  if (key instanceof Response) return key;
  ensureAutoDiscovery(key);
  const devices = await listDevices(key, { includeSimulator: false });
  return json({ devices: devices.map(toPublicDevice) });
}

export async function POST(request: Request) {
  const key = await requirePanel(request);
  if (key instanceof Response) return key;
  try {
    const body = (await readJson(request)) as Record<string, unknown>;
    const name = asString(body.name, 80).trim() || "Мой телефон";
    const requested = asString(body.platform, 20) || "android";
    const platform = requested === "sdk" || requested === "bridge" ? requested : "android";
    const kind = platform === "bridge" ? "bridge" : "phone";
    const created = await createDevice(key, name, kind, platform);
    return json({ device: toPublicDevice(created.device), token: created.token }, 201);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Не удалось создать устройство";
    const status = message === "payload_too_large" ? 413 : 400;
    return errorJson(message === "payload_too_large" ? "Слишком большой запрос" : message, status);
  }
}
