import { authenticateFederationRequest } from "@/lib/p2p";
import { listDevices, toPublicDevice } from "@/lib/store";
import { errorJson, json } from "@/lib/viewer";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const auth = await authenticateFederationRequest(request);
  if (!auth) return errorJson("Доступ запрещён", 401);
  const devices = await listDevices(auth.userId);
  return json({
    ok: true,
    nodeId: auth.nodeId,
    nodeName: auth.nodeName,
    devices: devices.filter((d) => !d.revoked_at).map(toPublicDevice),
  });
}
