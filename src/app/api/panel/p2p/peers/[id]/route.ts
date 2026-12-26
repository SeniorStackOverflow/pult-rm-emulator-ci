import { requirePanel } from "@/lib/panel-auth";
import { deletePeer, getOwnedPeerRow, probePeerRow } from "@/lib/p2p";
import { errorJson, json } from "@/lib/viewer";

export const dynamic = "force-dynamic";

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  const key = await requirePanel(request);
  if (key instanceof Response) return key;
  const { id } = await context.params;
  const row = await getOwnedPeerRow(key, id);
  if (!row) return errorJson("P2P-узел не найден", 404);
  const peer = await probePeerRow(row);
  return json({ peer });
}

export async function DELETE(request: Request, context: { params: Promise<{ id: string }> }) {
  const key = await requirePanel(request);
  if (key instanceof Response) return key;
  const { id } = await context.params;
  const deleted = await deletePeer(key, id);
  if (!deleted) return errorJson("P2P-узел не найден", 404);
  return json({ ok: true });
}
