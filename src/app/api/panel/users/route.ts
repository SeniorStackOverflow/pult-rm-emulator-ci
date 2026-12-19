import { createUser } from "@/lib/accounts";
import { requireOwner } from "@/lib/panel-auth";
import { asRecord, asString, readJson } from "@/lib/validate";
import { errorJson, json } from "@/lib/viewer";

export const dynamic = "force-dynamic";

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
