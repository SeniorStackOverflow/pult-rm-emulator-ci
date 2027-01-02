import { triggerDeviceUpdateRebuild } from "@/lib/auto-update";
import { requirePanel } from "@/lib/panel-auth";
import { errorJson, json } from "@/lib/viewer";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  const key = await requirePanel(request);
  if (key instanceof Response) return key;
  const { id } = await context.params;
  const baseUrl = new URL(request.url).origin;

  const result = await triggerDeviceUpdateRebuild(key, id, {
    force: true,
    baseUrl,
    pushCommand: true,
  });

  if (result.status === "not_found") return errorJson(result.error, 404);
  if (result.status === "busy") {
    return json({ ok: false, ...result, message: "Патчер сейчас занят другой сборкой" }, 409);
  }
  if (result.status === "need_apk") {
    return json({ ok: false, ...result }, 422);
  }
  return json({ ok: true, ...result }, result.status === "started" ? 202 : 200);
}
