import { createUser, deleteUser, listUsers, updateUserPassword } from "@/lib/accounts";
import { requireOwner } from "@/lib/panel-auth";
import { asRecord, asString, readJson } from "@/lib/validate";
import { errorJson, json } from "@/lib/viewer";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const ownerId = await requireOwner(request);
  if (ownerId instanceof Response) return ownerId;
  const users = await listUsers();
  return json({ users });
}

export async function POST(request: Request) {
  const ownerId = await requireOwner(request);
  if (ownerId instanceof Response) return ownerId;
  try {
    const body = asRecord(await readJson(request, 4_000));
    const user = await createUser(asString(body.username, 40), asString(body.password, 500));
    return json({ ok: true, username: user.username, userId: user.id }, 201);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Не удалось создать аккаунт";
    return errorJson(message, 400);
  }
}

export async function PATCH(request: Request) {
  const ownerId = await requireOwner(request);
  if (ownerId instanceof Response) return ownerId;
  try {
    const body = asRecord(await readJson(request, 4_000));
    const userId = asString(body.userId, 80).trim();
    const username = asString(body.username, 40).trim();
    if (!userId && !username) {
      return errorJson("Укажите userId или username", 400);
    }
    const password = typeof body.password === "string" ? body.password : "";
    await updateUserPassword({ userId, username }, password);
    return json({ ok: true });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Не удалось обновить пароль";
    return errorJson(message, message === "Пользователь не найден" ? 404 : 400);
  }
}

export async function DELETE(request: Request) {
  const ownerId = await requireOwner(request);
  if (ownerId instanceof Response) return ownerId;
  try {
    const url = new URL(request.url);
    const queryUserId = asString(url.searchParams.get("userId"), 80).trim();
    const queryUsername = asString(url.searchParams.get("username"), 40).trim();
    let bodyUserId = "";
    let bodyUsername = "";
    if (!queryUserId && !queryUsername) {
      const body = asRecord(await readJson(request, 4_000));
      bodyUserId = asString(body.userId, 80).trim();
      bodyUsername = asString(body.username, 40).trim();
    }
    const userId = queryUserId || bodyUserId;
    const username = queryUsername || bodyUsername;
    if (!userId && !username) {
      return errorJson("Укажите userId или username", 400);
    }
    await deleteUser({ userId, username });
    return json({ ok: true });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Не удалось удалить пользователя";
    return errorJson(message, message === "Пользователь не найден" ? 404 : 400);
  }
}
