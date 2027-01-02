import { requirePanel } from "@/lib/panel-auth";
import { sql } from "@/lib/db";
import { errorJson, json } from "@/lib/viewer";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const userId = await requirePanel(request);
  if (userId instanceof Response) return userId;
  const scenarioId = new URL(request.url).searchParams.get("scenarioId") || "";
  const rows = scenarioId
    ? await sql(`select * from scenario_runs where user_id = $1 and scenario_id = $2 order by started_at desc limit 50`, [userId, scenarioId])
    : await sql(`select * from scenario_runs where user_id = $1 order by started_at desc limit 50`, [userId]);
  return json({ runs: rows });
}

export async function POST() {
  return errorJson("Метод не поддерживается", 405);
}
