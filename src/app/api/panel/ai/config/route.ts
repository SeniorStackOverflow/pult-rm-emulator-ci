import { getAiConfig, saveAiConfig, toPublicAiConfig } from "@/lib/ai-agent";
import { requirePanel } from "@/lib/panel-auth";
import { asRecord, readJson } from "@/lib/validate";
import { errorJson, json } from "@/lib/viewer";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const userId = await requirePanel(request);
  if (userId instanceof Response) return userId;
  const cfg = await getAiConfig(userId);
  return json(toPublicAiConfig(cfg));
}

export async function PUT(request: Request) {
  const userId = await requirePanel(request);
  if (userId instanceof Response) return userId;
  try {
    const body = asRecord(await readJson(request, 16_000));
    const saved = await saveAiConfig(userId, {
      provider: body.provider,
      baseUrl: body.baseUrl,
      model: body.model,
      apiKey: body.apiKey,
      clearApiKey: body.clearApiKey,
    });
    return json(toPublicAiConfig(saved));
  } catch (err) {
    const message =
      err instanceof Error ? err.message : "Не удалось сохранить настройки ИИ";
    if (message === "payload_too_large") {
      return errorJson("Слишком большой запрос", 413);
    }
    return errorJson(message, 400);
  }
}
