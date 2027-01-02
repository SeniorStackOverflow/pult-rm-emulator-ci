import { newWebhookToken } from "@/lib/scenario-engine";
import { MAX_SCENARIOS, parseDefinition } from "@/lib/scenarios";
import { requirePanel } from "@/lib/panel-auth";
import { sql } from "@/lib/db";
import { newId } from "@/lib/ids";
import { errorJson, json } from "@/lib/viewer";

export const dynamic = "force-dynamic";

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  const userId = await requirePanel(request);
  if (userId instanceof Response) return userId;
  const { id } = await context.params;
  const current = await sql<{ name: string; description: string; definition: unknown }>(
    `select name, description, definition from scenarios where id = $1 and user_id = $2`,
    [id, userId],
  );
  if (!current[0]) return errorJson("Сценарий не найден", 404);
  const count = await sql<{ n: string | number }>(`select count(*)::int as n from scenarios where user_id = $1`, [userId]);
  if (Number(count[0]?.n ?? 0) >= MAX_SCENARIOS) return errorJson("Достигнут лимит сценариев", 400);
  const definition = parseDefinition(typeof current[0].definition === "string" ? JSON.parse(current[0].definition) : current[0].definition);
  const webhook = newWebhookToken();
  const copyId = newId("scn");
  await sql(
    `insert into scenarios (id, user_id, name, description, enabled, definition, webhook_token_hash, webhook_token_prefix)
     values ($1,$2,$3,$4,false,$5::jsonb,$6,$7)`,
    [copyId, userId, `${current[0].name} (копия)`.slice(0, 80), current[0].description, JSON.stringify(definition), webhook.hash, webhook.prefix],
  );
  return json({ id: copyId, webhookToken: webhook.token }, 201);
}
