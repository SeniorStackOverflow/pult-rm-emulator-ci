import { findUserById } from "@/lib/accounts";
import { requirePanel } from "@/lib/panel-auth";
import { sessionUserId } from "@/lib/panel-session";
import { json } from "@/lib/viewer";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const key = await requirePanel(request);
  if (key instanceof Response) return key;
  const userId = await sessionUserId(request);
  const user = userId ? await findUserById(userId) : null;
  return json({
    name: user?.username || "Пользователь",
    userId: user?.id || key,
    email: "",
    simulated: false,
    isOwner: user?.username === "owner",
  });
}
