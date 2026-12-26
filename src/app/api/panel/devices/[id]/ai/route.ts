import { runAiAgent } from "@/lib/ai-agent";
import { requirePanel } from "@/lib/panel-auth";
import { getOwnedDevice } from "@/lib/store";
import { asRecord, readJson } from "@/lib/validate";
import { errorJson, json } from "@/lib/viewer";

export const dynamic = "force-dynamic";

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  const userId = await requirePanel(request);
  if (userId instanceof Response) return userId;
  const { id } = await context.params;
  const device = await getOwnedDevice(userId, id);
  if (!device) return errorJson("Устройство не найдено", 404);

  try {
    const body = asRecord(await readJson(request, 16_000));
    const goal = typeof body.goal === "string" ? body.goal : "";
    if (!goal.trim()) {
      return errorJson("Опишите задачу для ИИ-агента", 400);
    }
    const result = await runAiAgent({
      userId,
      device,
      goal,
      dryRun: body.dryRun === true,
      allowDangerous: body.allowDangerous === true,
      maxSteps: typeof body.maxSteps === "number" ? body.maxSteps : 5,
      providerOverride: body.providerOverride,
      baseUrlOverride: body.baseUrlOverride,
      modelOverride: body.modelOverride,
    });
    return json(result);
  } catch (err) {
    const message =
      err instanceof Error ? err.message : "Ошибка выполнения ИИ-агента";
    if (message === "payload_too_large") {
      return errorJson("Слишком большой запрос", 413);
    }
    const isInputError =
      message.includes("Опишите задачу") ||
      message.includes("Неизвестный провайдер") ||
      message.includes("Некорректный адрес API") ||
      message.includes("заблокирован политикой") ||
      message.includes("укажите API-ключ") ||
      message.includes("разрешены только http");
    return errorJson(message, isInputError ? 400 : 502);
  }
}
