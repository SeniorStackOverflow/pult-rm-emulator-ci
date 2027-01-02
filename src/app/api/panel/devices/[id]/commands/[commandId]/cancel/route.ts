import { cancelCommand, getOwnedDevice, toPublicCommand } from "@/lib/store";
import { requirePanel } from "@/lib/panel-auth";
import { errorJson, json } from "@/lib/viewer";

export const dynamic = "force-dynamic";

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string; commandId: string }> },
) {
  const key = await requirePanel(request);
  if (key instanceof Response) return key;
  const { id, commandId } = await context.params;
  const device = await getOwnedDevice(key, id);
  if (!device) return errorJson("Устройство не найдено", 404);
  const cancelled = await cancelCommand(key, id, commandId);
  if (!cancelled) return errorJson("Команда не найдена или уже завершена", 404);
  return json({ command: toPublicCommand(cancelled) });
}
