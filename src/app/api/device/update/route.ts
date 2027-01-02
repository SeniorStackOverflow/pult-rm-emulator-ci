import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { Readable } from "node:stream";
import { getReadyUpdateForDevice } from "@/lib/auto-update";
import { requireDevice } from "@/lib/device-auth";
import { getLatestDonePatcherJobForDevice, outputApkPath } from "@/lib/patcher-jobs";
import { errorJson } from "@/lib/viewer";

export const dynamic = "force-dynamic";
export const maxDuration = 120;

export async function GET(request: Request) {
  const device = await requireDevice(request);
  if (device instanceof Response) return device;

  const ready = await getReadyUpdateForDevice(device);
  const fallbackJob = ready ? null : await getLatestDonePatcherJobForDevice(device.id);
  const jobId = ready?.jobId ?? fallbackJob?.id ?? "";
  if (!jobId) {
    return errorJson("Обновление не найдено", 404);
  }
  const outPath = await outputApkPath(jobId);
  const info = await stat(outPath).catch(() => null);
  if (!info || !info.isFile() || info.size <= 0) {
    return errorJson("Файл обновления удалён или недоступен", 410);
  }

  const stream = Readable.toWeb(createReadStream(outPath)) as unknown as BodyInit;
  const headers: Record<string, string> = {
    "content-type": "application/vnd.android.package-archive",
    "content-length": String(info.size),
    "cache-control": "private, no-store",
    "x-content-type-options": "nosniff",
  };
  const sha = ready?.sha256 || fallbackJob?.patchedSha256 || "";
  if (sha) headers["x-apk-sha256"] = sha;
  const build = ready?.sdkBuild || "";
  if (build) headers["x-pult-sdk-build"] = build;

  return new Response(stream, { headers });
}
