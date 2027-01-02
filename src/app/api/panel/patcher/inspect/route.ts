import { requirePanel } from "@/lib/panel-auth";
import { errorJson, json } from "@/lib/viewer";
import { PATCHER_MAX_BYTES, inspectApkBuffer, isSupportedPackageFilename } from "@/lib/patcher-jobs";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function POST(request: Request) {
  const key = await requirePanel(request);
  if (key instanceof Response) return key;
  try {
    let form: FormData;
    try {
      form = await request.formData();
    } catch {
      return errorJson(
        `Не удалось прочитать загружаемый файл (возможно, загрузка прервана или превышен лимит ${Math.round(PATCHER_MAX_BYTES / 1024 / 1024)} МБ).`,
        400,
      );
    }
    const file = form.get("file");
    if (!(file instanceof File)) return errorJson("Нужен файл APK, XAPK или APKS", 400);
    if (file.name && !isSupportedPackageFilename(file.name)) {
      return errorJson("Поддерживаются только файлы .apk, .xapk и .apks", 400);
    }
    if (file.size <= 0 || file.size > PATCHER_MAX_BYTES) {
      return errorJson(
        `Размер APK должен быть от 1 байта до ${Math.round(PATCHER_MAX_BYTES / 1024 / 1024)} МБ`,
        413,
      );
    }
    const bytes = Buffer.from(await file.arrayBuffer());
    const inspect = await inspectApkBuffer(bytes, file.name || "app.apk");
    return json({ inspect });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Не удалось проверить APK";
    return errorJson(message, 400);
  }
}
