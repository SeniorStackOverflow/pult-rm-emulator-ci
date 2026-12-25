import { contentDisposition } from "@/lib/panel-session";
import { requirePanel } from "@/lib/panel-auth";
import { errorJson } from "@/lib/viewer";
import { getPatcherJob, outputApkPath } from "@/lib/patcher-jobs";
import { readFile, stat } from "node:fs/promises";

export const dynamic = "force-dynamic";

export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  const key = await requirePanel(request);
  if (key instanceof Response) return key;
  const { id } = await context.params;
  const job = await getPatcherJob(key, id);
  if (!job) return errorJson("Задача не найдена", 404);
  if (job.status !== "done") return errorJson("Сборка ещё не завершена", 409);
  const outPath = await outputApkPath(id);
  const info = await stat(outPath).catch(() => null);
  if (!info) return errorJson("Результат уже удалён", 410);
  const bytes = await readFile(outPath);
  const apkName = (job.apkName || "app.apk").replace(/\.(apk|xapk|apks)$/i, "") + "-pult.apk";
  const headers: Record<string, string> = {
    "content-type": "application/vnd.android.package-archive",
    "content-disposition": contentDisposition(apkName, false),
    "content-length": String(info.size),
    "cache-control": "private, no-store",
    "x-content-type-options": "nosniff",
  };
  if (job.patchedSha256) {
    headers["x-apk-sha256"] = job.patchedSha256;
  }
  return new Response(new Uint8Array(bytes), { headers });
}
