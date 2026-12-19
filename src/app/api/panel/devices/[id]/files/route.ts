import { getOwnedDevice, listFiles, saveFile, toPublicFile } from "@/lib/store";
import { requirePanel } from "@/lib/panel-auth";
import { errorJson, json } from "@/lib/viewer";

export const dynamic = "force-dynamic";

export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  const key = await requirePanel(request);
  if (key instanceof Response) return key;
  const { id } = await context.params;
  const device = await getOwnedDevice(key, id);
  if (!device) return errorJson("Устройство не найдено", 404);
  const files = await listFiles(key, id);
  return json({ files: files.map(toPublicFile) });
}

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  const key = await requirePanel(request);
  if (key instanceof Response) return key;
  const { id } = await context.params;
  const device = await getOwnedDevice(key, id);
  if (!device) return errorJson("Устройство не найдено", 404);
  const form = await request.formData().catch(() => null);
  const file = form?.get("file");
  if (!(file instanceof File)) return errorJson("Прикрепите файл", 400);
  const packageFile = /\.(apk|ipa)$/i.test(file.name || "");
  if (file.size > (packageFile ? 8_000_000 : 1_500_000)) {
    return errorJson(packageFile ? "Пакет больше 8 МБ" : "Файл больше 1,5 МБ", 413);
  }
  const bytes = Buffer.from(await file.arrayBuffer());
  try {
    const saved = await saveFile(key, id, file.name || "upload.bin", file.type || null, bytes);
    return json({ file: toPublicFile(saved) }, 201);
  } catch (error) {
    return errorJson(error instanceof Error ? error.message : "Не удалось сохранить файл", 400);
  }
}
