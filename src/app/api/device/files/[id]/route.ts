import { requireDevice } from "@/lib/device-auth";
import { getFileForActor } from "@/lib/store";
import { errorJson, json } from "@/lib/viewer";

export const dynamic = "force-dynamic";

export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  const device = await requireDevice(request);
  if (device instanceof Response) return device;
  const { id } = await context.params;
  const file = await getFileForActor(device, id);
  if (!file) return errorJson("Файл не найден", 404);
  return json({
    id: file.id,
    name: file.name,
    mime: file.mime,
    sizeBytes: file.size_bytes,
    contentBase64: file.content_b64,
  });
}
