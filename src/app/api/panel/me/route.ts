import { findUserById } from "@/lib/accounts";
import { detectLocalLanUrls, ensureServerDiscoveryBeacon } from "@/lib/p2p";
import { requirePanel } from "@/lib/panel-auth";
import { sessionUserId } from "@/lib/panel-session";
import { readPublicUrl } from "@/lib/public-url";
import { json } from "@/lib/viewer";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const key = await requirePanel(request);
  if (key instanceof Response) return key;
  ensureServerDiscoveryBeacon();
  const userId = await sessionUserId(request);
  const user = userId ? await findUserById(userId) : null;
  const lanUrls = detectLocalLanUrls();
  const publicUrl = readPublicUrl();
  return json({
    name: user?.username || "Пользователь",
    userId: user?.id || key,
    email: "",
    simulated: false,
    isOwner: user?.username === "owner",
    lanUrls,
    lanOrigin: lanUrls[0] || "",
    publicUrl,
  });
}
