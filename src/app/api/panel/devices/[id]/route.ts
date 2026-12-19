import {
  deleteDevice,
  getOwnedDevice,
  listCommands,
  listEvents,
  listFiles,
  renameDevice,
  toPublicCommand,
  toPublicDevice,
  toPublicEvent,
  toPublicFile,
} from "@/lib/store";
import { asString, readJson } from "@/lib/validate";
import { requirePanel } from "@/lib/panel-auth";
import { errorJson, json } from "@/lib/viewer";
import { tickSimulator } from "@/lib/simulator";

export const dynamic = "force-dynamic";

export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  const key = await requirePanel(request);
  if (key instanceof Response) return key;
  const { id } = await context.params;
  let device = await getOwnedDevice(key, id);
  if (!device) return errorJson("Устройство не найдено", 404);
  if (device.kind === "simulator") {
    await tickSimulator(key);
    device = (await getOwnedDevice(key, id)) ?? device;
  }
  const [commands, events, files] = await Promise.all([
    listCommands(key, id),
    listEvents(key, id),
    listFiles(key, id),
  ]);
  return json({
    device: toPublicDevice(device),
    commands: commands.map(toPublicCommand),
    events: events.map(toPublicEvent),
    files: files.map(toPublicFile),
  });
}

export async function PATCH(request: Request, context: { params: Promise<{ id: string }> }) {
  const key = await requirePanel(request);
  if (key instanceof Response) return key;
  const { id } = await context.params;
  try {
    const body = (await readJson(request)) as Record<string, unknown>;
    const name = asString(body.name, 80).trim();
    if (!name) return errorJson("Укажите имя", 400);
    const device = await renameDevice(key, id, name);
    if (!device) return errorJson("Устройство не найдено", 404);
    return json({ device: toPublicDevice(device) });
  } catch {
    return errorJson("Не удалось переименовать", 400);
  }
}

export async function DELETE(request: Request, context: { params: Promise<{ id: string }> }) {
  const key = await requirePanel(request);
  if (key instanceof Response) return key;
  const { id } = await context.params;
  const ok = await deleteDevice(key, id);
  if (!ok) return errorJson("Устройство не найдено", 404);
  return json({ ok: true });
}
