import { newWebhookToken } from "@/lib/scenario-engine";
import { MAX_SCENARIOS, parseDefinition } from "@/lib/scenarios";
import { requirePanel } from "@/lib/panel-auth";
import { sql } from "@/lib/db";
import { newId } from "@/lib/ids";
import { asRecord, asString, readJson } from "@/lib/validate";
import { errorJson, json } from "@/lib/viewer";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  const userId = await requirePanel(request);
  if (userId instanceof Response) return userId;
  try {
    const body = asRecord(await readJson(request, 64_000));
    const count = await sql<{ n: string | number }>(`select count(*)::int as n from scenarios where user_id = $1`, [userId]);
    if (Number(count[0]?.n ?? 0) >= MAX_SCENARIOS) return errorJson("Достигнут лимит сценариев", 400);
    const definition = parseDefinition(body.definition ?? body);
    const webhook = newWebhookToken();
    const id = newId("scn");
    const rows = await sql(
      `insert into scenarios (id, user_id, name, description, enabled, definition, webhook_token_hash, webhook_token_prefix)
       values ($1,$2,$3,$4,true,$5::jsonb,$6,$7)
       returning id, name`,
      [id, userId, asString(body.name, 80).trim() || "Импортированный сценарий", asString(body.description, 400), JSON.stringify(definition), webhook.hash, webhook.prefix],
    );
    return json({ scenario: rows[0], webhookToken: webhook.token }, 201);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Не удалось импортировать сценарий";
    return errorJson(message, 400);
  }
}
