import { revokeDevice } from "@/lib/store";
import { requirePanel } from "@/lib/panel-auth";
import { errorJson, json } from "@/lib/viewer";

export const dynamic = "force-dynamic";

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  const key = await requirePanel(request);
  if (key instanceof Response) return key;
  const { id } = await context.params;
  const ok = await revokeDevice(key, id);
  if (!ok) return errorJson("Устройство не найдено", 404);
  return json({ ok: true });
}
