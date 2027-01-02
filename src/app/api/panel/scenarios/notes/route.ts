import { requirePanel } from "@/lib/panel-auth";
import { sql } from "@/lib/db";
import { json } from "@/lib/viewer";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const userId = await requirePanel(request);
  if (userId instanceof Response) return userId;
  const rows = await sql(
    `select id, scenario_id, device_id, title, body, created_at
     from scenario_notes where user_id = $1
     order by created_at desc limit 100`,
    [userId],
  );
  return json({ notes: rows });
}
