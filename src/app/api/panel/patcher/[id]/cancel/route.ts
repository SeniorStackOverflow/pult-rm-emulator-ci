import { requirePanel } from "@/lib/panel-auth";
import { errorJson, json } from "@/lib/viewer";
import { cancelPatcherJob } from "@/lib/patcher-jobs";

export const dynamic = "force-dynamic";

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  const key = await requirePanel(request);
  if (key instanceof Response) return key;
  const { id } = await context.params;
  try {
    const job = await cancelPatcherJob(key, id);
    if (!job) return errorJson("Задача не найдена", 404);
    return json({ job });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Не удалось отменить сборку";
    if (message === "not_running") {
      return errorJson("Сборка уже завершена — отменять нечего", 409);
    }
    return errorJson(message, 400);
  }
}
