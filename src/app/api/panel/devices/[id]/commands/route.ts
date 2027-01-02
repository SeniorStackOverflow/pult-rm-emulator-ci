import { drainLocalCommands } from "@/lib/host-tools";
import { tryDirectP2PCommand } from "@/lib/p2p";
import { enqueueCommand, getOwnedDevice, listCommands, toPublicCommand } from "@/lib/store";
import { asRecord, isCommandType, readJson, validateCommandPayload } from "@/lib/validate";
import { requirePanel } from "@/lib/panel-auth";
import { errorJson, json } from "@/lib/viewer";
import { tickSimulator } from "@/lib/simulator";

export const dynamic = "force-dynamic";

export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  const key = await requirePanel(request);
  if (key instanceof Response) return key;
  await tickSimulator(key);
  const { id } = await context.params;
  const device = await getOwnedDevice(key, id);
  if (!device) return errorJson("Устройство не найдено", 404);
  if (device.kind === "simulator") await tickSimulator(key);
  const commands = await listCommands(key, id);
  return json({ commands: commands.map(toPublicCommand) });
}

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  const key = await requirePanel(request);
  if (key instanceof Response) return key;
  const { id } = await context.params;
  const device = await getOwnedDevice(key, id);
  if (!device) return errorJson("Устройство не найдено", 404);
  try {
    const body = asRecord(await readJson(request, 16_000));
    if (!isCommandType(body.type)) return errorJson("Неизвестный тип команды", 400);
    const payload = validateCommandPayload(body.type, asRecord(body.payload));
    const command = await enqueueCommand(key, id, body.type, payload);
    if (device.kind === "simulator") await tickSimulator(key);
    if (device.kind === "target") await drainLocalCommands(device);
    if (device.kind !== "simulator" && device.kind !== "target" && device.p2p_endpoint) {
      await tryDirectP2PCommand(key, device, command.id, body.type, payload);
    }
    const fresh = (await listCommands(key, id, 1))[0] ?? command;
    return json({ command: toPublicCommand(fresh) }, 201);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Не удалось поставить команду";
    if (message === "payload_too_large") return errorJson("Слишком большой запрос", 413);
    return errorJson(message, 400);
  }
}
