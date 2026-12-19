import { rotateDeviceToken, toPublicDevice } from "@/lib/store";
import { requirePanel } from "@/lib/panel-auth";
import { errorJson, json } from "@/lib/viewer";

export const dynamic = "force-dynamic";

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  const key = await requirePanel(request);
  if (key instanceof Response) return key;
  const { id } = await context.params;
  const rotated = await rotateDeviceToken(key, id);
  if (!rotated) return errorJson("Устройство не найдено", 404);
  return json({ device: toPublicDevice(rotated.device), token: rotated.token });
}
