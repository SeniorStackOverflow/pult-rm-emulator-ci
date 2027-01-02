import { ensureScenarioScheduler, newWebhookToken } from "@/lib/scenario-engine";
import { MAX_SCENARIOS, parseDefinition, scenarioTemplates } from "@/lib/scenarios";
import { requirePanel } from "@/lib/panel-auth";
import { sql } from "@/lib/db";
import { newId } from "@/lib/ids";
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

export async function GET(request: Request) {
  const userId = await requirePanel(request);
  if (userId instanceof Response) return userId;
  ensureScenarioScheduler();
  const rows = await sql<Row>(`select * from scenarios where user_id = $1 order by updated_at desc`, [userId]);
  return json({ scenarios: rows.map(publicScenario), templates: scenarioTemplates() });
}

export async function POST(request: Request) {
  const userId = await requirePanel(request);
  if (userId instanceof Response) return userId;
  try {
    const body = asRecord(await readJson(request, 64_000));
    const count = await sql<{ n: string | number }>(`select count(*)::int as n from scenarios where user_id = $1`, [userId]);
    if (Number(count[0]?.n ?? 0) >= MAX_SCENARIOS) return errorJson("Достигнут лимит сценариев", 400);
    const name = asString(body.name, 80).trim() || "Новый сценарий";
    const description = asString(body.description, 400);
    const definition = parseDefinition(body.definition ?? {});
    const enabled = asBool(body.enabled) ?? true;
    const webhook = newWebhookToken();
    const id = newId("scn");
    const rows = await sql<Row>(
      `insert into scenarios (id, user_id, name, description, enabled, definition, webhook_token_hash, webhook_token_prefix)
       values ($1,$2,$3,$4,$5,$6::jsonb,$7,$8)
       returning *`,
      [id, userId, name, description, enabled, JSON.stringify(definition), webhook.hash, webhook.prefix],
    );
    return json({ scenario: publicScenario(rows[0]), webhookToken: webhook.token }, 201);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Не удалось сохранить сценарий";
    return errorJson(message, message === "payload_too_large" ? 413 : 400);
  }
}
