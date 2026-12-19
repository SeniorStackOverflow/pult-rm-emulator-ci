import { clearSessionCookie, mutationAllowed } from "@/lib/panel-session";
import { errorJson, json } from "@/lib/viewer";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  if (!mutationAllowed(request)) return errorJson("Запрос отклонён", 403);
  const response = json({ ok: true });
  response.headers.append("set-cookie", await clearSessionCookie(request));
  return response;
}
