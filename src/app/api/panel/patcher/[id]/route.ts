import { requirePanel } from "@/lib/panel-auth";
import { errorJson, json } from "@/lib/viewer";
import { getPatcherJob, readLogTail } from "@/lib/patcher-jobs";

export const dynamic = "force-dynamic";

export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  const key = await requirePanel(request);
  if (key instanceof Response) return key;
  const { id } = await context.params;
  const job = getPatcherJob(id);
  if (!job) return errorJson("Задача не найдена (или удалена по возрасту)", 404);
  const log = await readLogTail(id);
  return json({ job, log });
}

export async function DELETE(request: Request, context: { params: Promise<{ id: string }> }) {
  const key = await requirePanel(request);
  if (key instanceof Response) return key;
  const { id } = await context.params;
  const job = getPatcherJob(id);
  if (!job) return errorJson("Задача не найдена", 404);
  if (job.status === "running" || job.status === "queued") {
    return errorJson("Идущую сборку удалить нельзя — дождитесь завершения", 409);
  }
  const { removePatcherJob } = await import("@/lib/patcher-jobs");
  await removePatcherJob(id);
  return json({ ok: true });
}
