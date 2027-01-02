import { loadIntegrations, publicIntegrations, saveIntegrations } from "@/lib/scenario-integrations";
import { requirePanel } from "@/lib/panel-auth";
import { asBool, asInt, asRecord, asString, readJson } from "@/lib/validate";
import { errorJson, json } from "@/lib/viewer";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const userId = await requirePanel(request);
  if (userId instanceof Response) return userId;
  const settings = await loadIntegrations(userId);
  return json({ integrations: publicIntegrations(settings) });
}

export async function PUT(request: Request) {
  const userId = await requirePanel(request);
  if (userId instanceof Response) return userId;
  try {
    const body = asRecord(await readJson(request, 16_000));
    const saved = await saveIntegrations(userId, {
      smtpHost: body.smtpHost === undefined ? undefined : asString(body.smtpHost, 180),
      smtpPort: body.smtpPort === undefined ? undefined : (asInt(body.smtpPort, 1, 65535) ?? 587),
      smtpUser: body.smtpUser === undefined ? undefined : asString(body.smtpUser, 180),
      smtpPass: body.smtpPass === undefined ? undefined : asString(body.smtpPass, 200),
      smtpFrom: body.smtpFrom === undefined ? undefined : asString(body.smtpFrom, 180),
      resendKey: body.resendKey === undefined ? undefined : asString(body.resendKey, 200),
      telegramToken: body.telegramToken === undefined ? undefined : asString(body.telegramToken, 120),
      clearSmtpPass: asBool(body.clearSmtpPass) ?? false,
      clearResendKey: asBool(body.clearResendKey) ?? false,
      clearTelegramToken: asBool(body.clearTelegramToken) ?? false,
    });
    return json({ integrations: publicIntegrations(saved) });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Не удалось сохранить настройки";
    return errorJson(message, message === "payload_too_large" ? 413 : 400);
  }
}
