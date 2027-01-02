import { drainLocalCommands } from "@/lib/host-tools";
import { authenticateFederationRequest, tryDirectP2PCommand } from "@/lib/p2p";
import { tickSimulator } from "@/lib/simulator";
import { enqueueCommand, getOwnedDevice, listCommands, toPublicCommand } from "@/lib/store";
import { asRecord, asString, isCommandType, readJson, validateCommandPayload } from "@/lib/validate";
import { errorJson, json } from "@/lib/viewer";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  const auth = await authenticateFederationRequest(request);
  if (!auth) return errorJson("Доступ запрещён", 401);
  try {
    const body = asRecord(await readJson(request, 16_000));
    const deviceId = asString(body.deviceId, 80).trim();
    if (!deviceId) return errorJson("Нужен deviceId", 400);
    const device = await getOwnedDevice(auth.userId, deviceId);
    if (!device) return errorJson("Устройство не найдено", 404);
    if (!isCommandType(body.type)) return errorJson("Неизвестный тип команды", 400);
    const payload = validateCommandPayload(body.type, asRecord(body.payload));
    const command = await enqueueCommand(auth.userId, deviceId, body.type, payload);
    if (device.kind === "simulator") await tickSimulator(auth.userId);
    if (device.kind === "target") await drainLocalCommands(device);
    if (device.kind !== "simulator" && device.kind !== "target" && device.p2p_endpoint) {
      await tryDirectP2PCommand(auth.userId, device, command.id, body.type, payload);
    }
    const fresh = (await listCommands(auth.userId, deviceId, 1))[0] ?? command;
    return json({ ok: true, nodeId: auth.nodeId, command: toPublicCommand(fresh) }, 201);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Ошибка выполнения команды на узле";
    return errorJson(message, 400);
  }
}
