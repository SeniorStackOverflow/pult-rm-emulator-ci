import { randomBytes, scrypt as scryptCallback, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { sql } from "./db";
import { newId } from "./ids";
import { panelPassword } from "./panel-http";

const scrypt = promisify(scryptCallback);

export type PanelUser = {
  id: string;
  username: string;
  password_salt: string;
  password_hash: string;
  owner_key: string;
};

const bootstrap = globalThis as unknown as { pultOwnerReady?: Promise<void> };

export function normalizeUsername(value: string): string {
  return value.trim().toLowerCase();
}

export function validUsername(value: string): boolean {
  return /^[a-z0-9_]{3,40}$/.test(value);
}

async function hashPassword(password: string, salt: string): Promise<string> {
  const hash = (await scrypt(password, salt, 32)) as Buffer;
  return hash.toString("base64");
}

async function passwordMatches(password: string, salt: string, expected: string): Promise<boolean> {
  const actual = Buffer.from(await hashPassword(password, salt), "base64");
  const wanted = Buffer.from(expected, "base64");
  if (actual.length !== wanted.length) return false;
  return timingSafeEqual(actual, wanted);
}

export async function ensureOwnerAccount(): Promise<void> {
  bootstrap.pultOwnerReady ??= bootstrapOwner().catch((error: unknown) => {
    bootstrap.pultOwnerReady = undefined;
    throw error;
  });
  await bootstrap.pultOwnerReady;
}

async function bootstrapOwner(): Promise<void> {
  const password = panelPassword();
  if (!password) return;
  const salt = randomBytes(16).toString("base64");
  const hash = await hashPassword(password, salt);
  const existing = await sql<PanelUser>(`select * from panel_users where username = 'owner'`);
  let owner = existing[0];
  if (!owner) {
    const id = newId("usr");
    const rows = await sql<PanelUser>(
      `insert into panel_users (id, username, password_salt, password_hash, owner_key)
       values ($1, 'owner', $2, $3, $4)
       returning *`,
      [id, salt, hash, `user:${id}`],
    );
    owner = rows[0];
  } else if (!(await passwordMatches(password, owner.password_salt, owner.password_hash))) {
    await sql(`update panel_users set password_salt = $2, password_hash = $3 where id = $1`, [owner.id, salt, hash]);
  }
}

export async function findUserByUsername(username: string): Promise<PanelUser | null> {
  const rows = await sql<PanelUser>(`select * from panel_users where username = $1`, [normalizeUsername(username)]);
  return rows[0] ?? null;
}

export async function findUserById(id: string): Promise<PanelUser | null> {
  const rows = await sql<PanelUser>(`select * from panel_users where id = $1`, [id]);
  return rows[0] ?? null;
}

export async function verifyUserPassword(user: PanelUser, password: string): Promise<boolean> {
  return passwordMatches(password, user.password_salt, user.password_hash);
}

export async function createUser(username: string, password: string): Promise<PanelUser> {
  const name = normalizeUsername(username);
  if (!validUsername(name)) throw new Error("Имя: 3–40 символов, латиница, цифры или _");
  if (password.length < 10) throw new Error("Пароль должен быть не короче 10 символов");
  if (name === "owner") throw new Error("Это имя занято");
  const salt = randomBytes(16).toString("base64");
  const hash = await hashPassword(password, salt);
  const id = newId("usr");
  try {
    const rows = await sql<PanelUser>(
      `insert into panel_users (id, username, password_salt, password_hash, owner_key)
       values ($1, $2, $3, $4, $5)
       returning *`,
      [id, name, salt, hash, `user:${id}`],
    );
    return rows[0];
  } catch {
    throw new Error("Это имя уже занято");
  }
}

export async function loginBlocked(key: string): Promise<boolean> {
  const rows = await sql<{ count: number; reset_at: string | Date }>(
    `select count, reset_at from login_attempts where key = $1`,
    [key],
  );
  const row = rows[0];
  if (!row) return false;
  if (new Date(row.reset_at).getTime() <= Date.now()) return false;
  return Number(row.count) >= 5;
}

export async function recordLoginFailure(key: string): Promise<void> {
  const rows = await sql<{ count: number; reset_at: string | Date }>(
    `select count, reset_at from login_attempts where key = $1`,
    [key],
  );
  const row = rows[0];
  const reset = new Date(Date.now() + 15 * 60 * 1000).toISOString();
  if (!row || new Date(row.reset_at).getTime() <= Date.now()) {
    await sql(
      `insert into login_attempts (key, count, reset_at) values ($1, 1, $2)
       on conflict (key) do update set count = 1, reset_at = excluded.reset_at`,
      [key, reset],
    );
    return;
  }
  await sql(`update login_attempts set count = count + 1 where key = $1`, [key]);
}

export async function clearLoginFailures(key: string): Promise<void> {
  await sql(`delete from login_attempts where key = $1`, [key]);
}
