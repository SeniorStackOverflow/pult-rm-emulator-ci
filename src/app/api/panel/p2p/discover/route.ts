import { requirePanel } from "@/lib/panel-auth";
import { discoverLanP2PDevices, fetchAllRemoteDevices, probeAllPeers } from "@/lib/p2p";
import { json } from "@/lib/viewer";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  const key = await requirePanel(request);
  if (key instanceof Response) return key;
  const [discovered, peers] = await Promise.all([
    discoverLanP2PDevices(key, 1_500).catch(() => []),
    probeAllPeers(key).catch(() => []),
  ]);
  const remoteDevices = await fetchAllRemoteDevices(key).catch(() => []);
  return json({ ok: true, discovered, peers, remoteDevices });
}
