import { parseDefinition } from "@/lib/scenarios";
import { requirePanel } from "@/lib/panel-auth";
import { sql } from "@/lib/db";
import { asBool, asRecord, asString, readJson } from "@/lib/validate";
import { errorJson, json } from "@/lib/viewer";

export const dynamic = "force-dynamic";

type Row = {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
  definition: unknown;
  webhook_token_prefix: string | null;
  last_run_at: string | Date | null;
  last_run_status: string | null;
  updated_at: string | Date;
};

function publicScenario(row: Row) {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    enabled: Boolean(row.enabled),
    definition: parseDefinition(typeof row.definition === "string" ? JSON.parse(row.definition) : row.definition),
    webhookPrefix: row.webhook_token_prefix,
    lastRunAt: row.last_run_at,
    lastRunStatus: row.last_run_status,
    updatedAt: row.updated_at,
  };
}

export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  const userId = await requirePanel(request);
  if (userId instanceof Response) return userId;
  const { id } = await context.params;
  const rows = await sql<Row>(`select * from scenarios where id = $1 and user_id = $2`, [id, userId]);
  if (!rows[0]) return errorJson("Сценарий не найден", 404);
  return json({ scenario: publicScenario(rows[0]) });
}

export async function PATCH(request: Request, context: { params: Promise<{ id: string }> }) {
  const userId = await requirePanel(request);
  if (userId instanceof Response) return userId;
  const { id } = await context.params;
  try {
    const body = asRecord(await readJson(request, 64_000));
    const current = await sql<Row>(`select * from scenarios where id = $1 and user_id = $2`, [id, userId]);
    if (!current[0]) return errorJson("Сценарий не найден", 404);
    const name = body.name === undefined ? current[0].name : asString(body.name, 80).trim() || current[0].name;
    const description = body.description === undefined ? current[0].description : asString(body.description, 400);
    const enabled = body.enabled === undefined ? current[0].enabled : (asBool(body.enabled) ?? current[0].enabled);
    const definition = body.definition === undefined
      ? parseDefinition(typeof current[0].definition === "string" ? JSON.parse(current[0].definition) : current[0].definition)
      : parseDefinition(body.definition);
    const rows = await sql<Row>(
      `update scenarios set name = $3, description = $4, enabled = $5, definition = $6::jsonb, updated_at = now()
       where id = $1 and user_id = $2 returning *`,
      [id, userId, name, description, enabled, JSON.stringify(definition)],
    );
    return json({ scenario: publicScenario(rows[0]) });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Не удалось обновить сценарий";
    return errorJson(message, message === "payload_too_large" ? 413 : 400);
  }
}

export async function DELETE(request: Request, context: { params: Promise<{ id: string }> }) {
  const userId = await requirePanel(request);
  if (userId instanceof Response) return userId;
  const { id } = await context.params;
  const rows = await sql<{ id: string }>(`delete from scenarios where id = $1 and user_id = $2 returning id`, [id, userId]);
  if (!rows[0]) return errorJson("Сценарий не найден", 404);
  await sql(`delete from scenario_runs where scenario_id = $1 and user_id = $2`, [id, userId]);
  return json({ ok: true });
}
