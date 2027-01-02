import { runScenario } from "@/lib/scenario-engine";
import { requirePanel } from "@/lib/panel-auth";
import { asBool, asRecord, asString, readJson } from "@/lib/validate";
import { errorJson, json } from "@/lib/viewer";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  const userId = await requirePanel(request);
  if (userId instanceof Response) return userId;
  const { id } = await context.params;
  try {
    const body = asRecord(await readJson(request, 16_000));
    const eventRaw = asRecord(body.event);
    const event: Record<string, string> = {};
    for (const [key, value] of Object.entries(eventRaw).slice(0, 20)) {
      if (typeof value === "string") event[key.startsWith("event.") ? key : `event.${key}`] = value.slice(0, 500);
    }
    const result = await runScenario({
      userId,
      scenarioId: id,
      deviceId: asString(body.deviceId, 80) || null,
      trigger: "manual",
      event,
      dryRun: asBool(body.dryRun) ?? false,
      recordSkip: true,
    });
    return json({ run: result });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Не удалось запустить сценарий";
    return errorJson(message, message === "Сценарий не найден" || message === "Устройство не найдено" ? 404 : 400);
  }
}
