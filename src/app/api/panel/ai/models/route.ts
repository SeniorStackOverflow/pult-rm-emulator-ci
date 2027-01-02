import {
  discoverAiModels,
  getAiConfig,
  getProviderMeta,
  isAiProviderId,
} from "@/lib/ai-agent";
import { requirePanel } from "@/lib/panel-auth";
import { asRecord, readJson } from "@/lib/validate";
import { errorJson, json } from "@/lib/viewer";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  const userId = await requirePanel(request);
  if (userId instanceof Response) return userId;
  try {
    const body = asRecord(await readJson(request, 16_000));
    const saved = await getAiConfig(userId);
    const provider =
      body.provider !== undefined
        ? isAiProviderId(body.provider)
          ? body.provider
          : (() => {
              throw new Error("Неизвестный провайдер ИИ");
            })()
        : saved.provider;
    const meta = getProviderMeta(provider);
    const baseUrl =
      typeof body.baseUrl === "string" && body.baseUrl.trim() !== ""
        ? body.baseUrl.trim()
        : saved.provider === provider && saved.baseUrl
          ? saved.baseUrl
          : meta.defaultBaseUrl;
    const apiKey =
      typeof body.apiKey === "string" && body.apiKey.trim() !== ""
        ? body.apiKey.trim()
        : saved.provider === provider
          ? saved.apiKey
          : "";
    const result = await discoverAiModels({ provider, baseUrl, apiKey });
    return json(result);
  } catch (err) {
    const message =
      err instanceof Error ? err.message : "Не удалось получить список моделей";
    if (message === "payload_too_large") {
      return errorJson("Слишком большой запрос", 413);
    }
    return errorJson(message, 400);
  }
}
