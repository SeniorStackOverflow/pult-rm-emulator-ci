import { ensureOwnerAccount, findUserById } from "./accounts";
import { mutationAllowed, sessionUserId } from "./panel-session";
import { errorJson } from "./viewer";

export async function requirePanel(request: Request): Promise<string | Response> {
  if (request.method !== "GET" && request.method !== "HEAD" && !mutationAllowed(request)) {
    return errorJson("Запрос отклонён", 403);
  }

  const userId = await sessionUserId(request);
  if (!userId) return errorJson("Нужен вход в Пульт", 401);
  await ensureOwnerAccount();
  const user = await findUserById(userId);
  if (!user) return errorJson("Нужен вход в Пульт", 401);
  return user.id;
}

export async function requireOwner(request: Request): Promise<string | Response> {
  const userId = await requirePanel(request);
  if (userId instanceof Response) return userId;
  const user = await findUserById(userId);
  if (!user || user.username !== "owner") return errorJson("Недостаточно прав", 403);
  return user.id;
}
