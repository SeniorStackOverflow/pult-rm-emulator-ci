import { randomBytes } from "node:crypto";
import { sql } from "./db";
import { hashToken } from "./ids";

const MAX_AGE_SEC = 60 * 60 * 24 * 7;

export async function createSession(userId: string): Promise<string> {
  const token = randomBytes(32).toString("base64url");
  const expires = new Date(Date.now() + MAX_AGE_SEC * 1000).toISOString();
  await sql(
    `insert into panel_sessions (token_hash, user_id, expires_at)
     values ($1, $2, $3)`,
    [hashToken(token), userId, expires],
  );
  return token;
}

export async function lookupSession(token: string): Promise<string | null> {
  if (!token || token.length < 32 || token.length > 128) return null;
  const rows = await sql<{ user_id: string }>(
    `select user_id from panel_sessions
     where token_hash = $1
       and revoked_at is null
       and expires_at > now()`,
    [hashToken(token)],
  );
  return rows[0]?.user_id ?? null;
}

export async function revokeSession(token: string): Promise<void> {
  if (!token) return;
  await sql(
    `update panel_sessions set revoked_at = now()
     where token_hash = $1 and revoked_at is null`,
    [hashToken(token)],
  );
}

export function sessionMaxAgeSec(): number {
  return MAX_AGE_SEC;
}
