import { readFile, stat } from "node:fs/promises";
import { contentDisposition } from "@/lib/panel-http";
import { getPatcherJobByDownloadToken, outputApkPath } from "@/lib/patcher-jobs";
import { errorJson } from "@/lib/viewer";

export const dynamic = "force-dynamic";

export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  const { id } = await context.params;
  const token = new URL(request.url).searchParams.get("t") || "";
  const job = await getPatcherJobByDownloadToken(id, token);
  if (!job) return errorJson("Ссылка для скачивания недействительна или устарела", 403);
  const outPath = await outputApkPath(job.id);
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
