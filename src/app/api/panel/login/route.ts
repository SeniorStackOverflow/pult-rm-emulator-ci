import {
  clearLoginFailures,
  ensureOwnerAccount,
  findUserByUsername,
  loginBlocked,
  normalizeUsername,
  recordLoginFailure,
  verifyUserPassword,
} from "@/lib/accounts";
import { clientKey, createSessionCookie, mutationAllowed, panelPassword } from "@/lib/panel-session";
import { asRecord, asString, readJson } from "@/lib/validate";
import { errorJson, json } from "@/lib/viewer";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  if (!mutationAllowed(request)) return errorJson("Запрос отклонён", 403);
  if (!panelPassword()) return errorJson("Пароль панели не задан", 503);
  const ipKey = `login:${clientKey(request)}`;
  if (await loginBlocked(ipKey)) {
    return errorJson("Слишком много попыток. Подождите 15 минут.", 429);
  }
  let userKey: string | null = null;
  try {
    await ensureOwnerAccount();
    const body = asRecord(await readJson(request, 4_000));
    const username = normalizeUsername(asString(body.username, 40) || "owner");
    userKey = `login:user:${username}`;
    if (await loginBlocked(userKey)) {
      return errorJson("Слишком много попыток. Подождите 15 минут.", 429);
    }
    const password = asString(body.password, 500);
    const user = await findUserByUsername(username);
    const ok = user ? await verifyUserPassword(user, password) : false;
    if (!user || !ok) {
      await recordLoginFailure(ipKey);
      await recordLoginFailure(userKey);
      return errorJson("Неверное имя или пароль", 401);
    }
    await clearLoginFailures(ipKey);
    await clearLoginFailures(userKey);
    const response = json({ ok: true, username: user.username });
    response.headers.append("set-cookie", await createSessionCookie(request, user.id));
    return response;
  } catch {
    await recordLoginFailure(ipKey);
    if (userKey) await recordLoginFailure(userKey);
    return errorJson("Неверное имя или пароль", 401);
  }
}
