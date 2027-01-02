import { defaultScenarioDeviceId, findScenarioByWebhookToken, runScenario } from "@/lib/scenario-engine";
import { asRecord, readJson } from "@/lib/validate";
import { errorJson, json } from "@/lib/viewer";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function POST(request: Request, context: { params: Promise<{ token: string }> }) {
  const { token } = await context.params;
  if (!token || token.length < 16 || token.length > 120) return errorJson("Доступ запрещён", 401);
  const scenario = await findScenarioByWebhookToken(token);
  if (!scenario) return errorJson("Доступ запрещён", 401);
  try {
    const body = asRecord(await readJson(request, 16_000));
    const event: Record<string, string> = {};
    for (const [key, value] of Object.entries(body).slice(0, 20)) {
      if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
        event[`event.${key}`] = String(value).slice(0, 500);
      }
    }
    const requested = typeof body.deviceId === "string" ? body.deviceId.slice(0, 80) : "";
    const deviceId = requested || (await defaultScenarioDeviceId(scenario.user_id, scenario.id));
    const result = await runScenario({
      userId: scenario.user_id,
      scenarioId: scenario.id,
      deviceId,
      trigger: "webhook",
      event,
      recordSkip: false,
    });
    return json({ ok: result.status === "success" || result.status === "skipped", run: result });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Не удалось выполнить сценарий";
    return errorJson(message, 400);
  }
}
