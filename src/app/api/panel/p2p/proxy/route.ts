import { requirePanel } from "@/lib/panel-auth";
import { proxyPeerCommand } from "@/lib/p2p";
import { asRecord, asString, isCommandType, readJson, validateCommandPayload } from "@/lib/validate";
import { errorJson, json } from "@/lib/viewer";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  const key = await requirePanel(request);
  if (key instanceof Response) return key;
  try {
    const body = asRecord(await readJson(request, 16_000));
    const peerId = asString(body.peerId, 80).trim();
    const deviceId = asString(body.deviceId, 80).trim();
    if (!peerId || !deviceId) return errorJson("Укажите peerId и deviceId", 400);
    if (!isCommandType(body.type)) return errorJson("Неизвестный тип команды", 400);
    const payload = validateCommandPayload(body.type, asRecord(body.payload));
    const result = await proxyPeerCommand(key, peerId, deviceId, body.type, payload);
    return json(result);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Ошибка проксирования команды";
    return errorJson(message, 400);
  }
}
