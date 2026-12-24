import { createDevice, toPublicDevice } from "@/lib/store";
import { asString } from "@/lib/validate";
import { requirePanel } from "@/lib/panel-auth";
import { errorJson, json } from "@/lib/viewer";
import { PATCHER_MAX_BYTES, listPatcherJobs, patcherAvailable, patcherBusy, startPatcherJob } from "@/lib/patcher-jobs";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET(request: Request) {
  const key = await requirePanel(request);
  if (key instanceof Response) return key;
  const available = await patcherAvailable();
  return json({
    available: available.script && available.python,
    busy: await patcherBusy(),
    maxBytes: PATCHER_MAX_BYTES,
    jobs: await listPatcherJobs(key),
  });
}

export async function POST(request: Request) {
  const key = await requirePanel(request);
  if (key instanceof Response) return key;
  try {
    const form = await request.formData();
    const file = form.get("file");
    if (!(file instanceof File)) return errorJson("Нужен файл APK", 400);
    if (file.size <= 0 || file.size > PATCHER_MAX_BYTES) {
      return errorJson(`Размер APK должен быть от 1 байта до ${Math.round(PATCHER_MAX_BYTES / 1024 / 1024)} МБ`, 413);
    }
    const rawName = form.get("name");
    const name = (typeof rawName === "string" ? asString(rawName, 80).trim() : "")
      || (file.name || "app").replace(/\.apk$/i, "").slice(0, 80)
      || "Пропатченное приложение";
    const rawPlatform = form.get("platform");
    const platform = typeof rawPlatform === "string" && asString(rawPlatform, 20) === "sdk" ? "sdk" : "android";
    const rawBaseUrl = form.get("baseUrl");
    const baseUrl = (typeof rawBaseUrl === "string" ? asString(rawBaseUrl, 2000).trim() : "")
      || new URL(request.url).origin;
    if (!/^https?:\/\//.test(baseUrl)) return errorJson("baseUrl должен начинаться с http:// или https://", 400);
    const rawAllowShell = form.get("allowShell");
    const allowShell = typeof rawAllowShell === "string" && (rawAllowShell === "true" || rawAllowShell === "1");
    const created = await createDevice(key, name, "phone", platform);
    const bytes = Buffer.from(await file.arrayBuffer());
    const job = await startPatcherJob({
      userId: key,
      bytes,
      apkName: file.name || "app.apk",
      baseUrl: baseUrl.replace(/\/$/, ""),
      deviceId: created.device.id,
      deviceName: created.device.name,
      token: created.token,
      allowShell,
    });
    return json({
      job,
      device: toPublicDevice(created.device),
      token: created.token,
    }, 201);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Не удалось запустить патчер";
    if (message === "busy") return errorJson("Уже идёт другая сборка — дождитесь завершения", 429);
    return errorJson(message, 400);
  }
}
