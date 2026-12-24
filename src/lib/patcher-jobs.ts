import { spawn, type ChildProcess } from "node:child_process";
import { access, constants, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { sql } from "./db";
import { iso } from "./validate";

/**
 * Патчер-задачи: приём APK, запуск sdk/patcher/patcher.py в фоне,
 * статус/лог/скачивание результата. Метаданные хранятся в БД с изоляцией по user_id.
 */

export const PATCHER_MAX_BYTES = 250 * 1024 * 1024;

export type PatcherJobStatus = "queued" | "running" | "done" | "failed";

export type PatcherJob = {
  id: string;
  deviceId: string;
  deviceName: string;
  apkName: string;
  apkBytes: number;
  baseUrl: string;
  allowShell: boolean;
  status: PatcherJobStatus;
  createdAt: string;
  updatedAt: string;
  error: string;
  exitCode: number | null;
  patchedBytes: number | null;
  seconds: number | null;
};

type PatcherJobRow = {
  id: string;
  user_id: string;
  device_id: string;
  device_name: string;
  apk_name: string;
  apk_bytes: number;
  base_url: string;
  allow_shell: boolean;
  status: PatcherJobStatus;
  created_at: string | Date;
  updated_at: string | Date;
  error: string;
  exit_code: number | null;
  patched_bytes: number | null;
  seconds: number | null;
};

const JOBS_ROOT = path.join(os.tmpdir(), "pult-patcher");
const REPO_ROOT = process.cwd();
const PATCHER_SCRIPT = process.env.PULT_PATCHER_SCRIPT || path.join(REPO_ROOT, "sdk", "patcher", "patcher.py");
const JOB_TTL_MS = 6 * 60 * 60 * 1000;
const KEEP_JOBS = 20;
const MAX_CONCURRENCY = Math.max(1, Number(process.env.PULT_PATCHER_CONCURRENCY || 1));
const JOB_TIMEOUT_MS = Math.max(10_000, Number(process.env.PULT_PATCHER_TIMEOUT_MS || 5 * 60 * 1000));
const JOB_ID_RE = /^pj[a-z0-9]+$/i;

const globalState = globalThis as unknown as {
  pultPatcherChildren?: Map<string, ChildProcess>;
  pultPatcherRecovered?: Promise<void>;
};

function activeChildren(): Map<string, ChildProcess> {
  globalState.pultPatcherChildren ??= new Map<string, ChildProcess>();
  return globalState.pultPatcherChildren;
}

function defaultPython(): string {
  return process.env.PULT_PATCHER_PYTHON || (process.platform === "win32" ? "python" : "python3");
}

function assertSafeJobId(id: string): string {
  if (!JOB_ID_RE.test(id)) throw new Error("Некорректный ID задачи");
  return id;
}

function jobDir(id: string): string {
  return path.join(JOBS_ROOT, assertSafeJobId(id));
}

function newId(): string {
  return "pj" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

function toPublicJob(row: PatcherJobRow): PatcherJob {
  return {
    id: row.id,
    deviceId: row.device_id,
    deviceName: row.device_name,
    apkName: row.apk_name,
    apkBytes: Number(row.apk_bytes),
    baseUrl: row.base_url,
    allowShell: Boolean(row.allow_shell),
    status: row.status,
    createdAt: iso(row.created_at) ?? new Date().toISOString(),
    updatedAt: iso(row.updated_at) ?? new Date().toISOString(),
    error: row.error ?? "",
    exitCode: row.exit_code == null ? null : Number(row.exit_code),
    patchedBytes: row.patched_bytes == null ? null : Number(row.patched_bytes),
    seconds: row.seconds == null ? null : Number(row.seconds),
  };
}

async function ensureRecovered(): Promise<void> {
  globalState.pultPatcherRecovered ??= (async () => {
    const runningIds = [...activeChildren().keys()];
    if (runningIds.length === 0) {
      await sql(
        `update patcher_jobs
         set status = 'failed', error = $1, updated_at = now()
         where status in ('running', 'queued')`,
        ["Сервер перезапущен во время сборки"],
      );
    } else {
      await sql(
        `update patcher_jobs
         set status = 'failed', error = $1, updated_at = now()
         where status in ('running', 'queued') and not (id = any($2::text[]))`,
        ["Сервер перезапущен во время сборки", runningIds],
      );
    }
  })().catch((error: unknown) => {
    globalState.pultPatcherRecovered = undefined;
    throw error;
  });
  await globalState.pultPatcherRecovered;
}

async function cleanupOld(userId: string): Promise<void> {
  const cutoff = new Date(Date.now() - JOB_TTL_MS).toISOString();
  const expired = await sql<{ id: string }>(
    `delete from patcher_jobs
     where user_id = $1
       and status in ('done', 'failed')
       and created_at < $2
     returning id`,
    [userId, cutoff],
  );
  for (const row of expired) {
    if (JOB_ID_RE.test(row.id)) {
      await rm(jobDir(row.id), { recursive: true, force: true }).catch(() => {});
    }
  }
  const overflow = await sql<{ id: string }>(
    `delete from patcher_jobs
     where user_id = $1
       and status in ('done', 'failed')
       and id not in (
         select id from patcher_jobs
         where user_id = $1
         order by created_at desc
         limit $2
       )
     returning id`,
    [userId, KEEP_JOBS],
  );
  for (const row of overflow) {
    if (JOB_ID_RE.test(row.id)) {
      await rm(jobDir(row.id), { recursive: true, force: true }).catch(() => {});
    }
  }
}

async function appendLog(id: string, chunk: string): Promise<void> {
  await writeFile(path.join(jobDir(id), "log.txt"), chunk, { flag: "a" }).catch(() => {});
}

export async function readLogTail(id: string, bytes = 4000): Promise<string> {
  if (!JOB_ID_RE.test(id)) return "";
  const file = path.join(jobDir(id), "log.txt");
  const text = await readFile(file, "utf8").catch(() => "");
  return text.length > bytes ? "…" + text.slice(-bytes) : text;
}

export async function outputApkPath(id: string): Promise<string> {
  return path.join(jobDir(id), "patched.apk");
}

export async function listPatcherJobs(userId: string): Promise<PatcherJob[]> {
  await ensureRecovered();
  const rows = await sql<PatcherJobRow>(
    `select * from patcher_jobs where user_id = $1 order by created_at desc limit $2`,
    [userId, KEEP_JOBS],
  );
  return rows.map(toPublicJob);
}

export async function getPatcherJob(userId: string, id: string): Promise<PatcherJob | null> {
  if (!JOB_ID_RE.test(id)) return null;
  await ensureRecovered();
  const rows = await sql<PatcherJobRow>(
    `select * from patcher_jobs where id = $1 and user_id = $2`,
    [id, userId],
  );
  return rows[0] ? toPublicJob(rows[0]) : null;
}

export async function removePatcherJob(userId: string, id: string): Promise<boolean> {
  if (!JOB_ID_RE.test(id)) return false;
  await ensureRecovered();
  const rows = await sql<{ id: string }>(
    `delete from patcher_jobs
     where id = $1 and user_id = $2 and status in ('done', 'failed')
     returning id`,
    [id, userId],
  );
  if (rows.length === 0) return false;
  await rm(jobDir(id), { recursive: true, force: true }).catch(() => {});
  return true;
}

export async function patcherBusy(): Promise<boolean> {
  await ensureRecovered();
  return activeChildren().size >= MAX_CONCURRENCY;
}

/**
 * Ставит задачу: сохраняет APK в tmp, записывает задачу в БД и запускает patcher.py inject в фоне.
 * Токен устройства вшивается в APK; устройство появится в панели,
 * как только пропатченный APK запустят на телефоне.
 */
export async function startPatcherJob(input: {
  userId: string;
  bytes: Buffer;
  apkName: string;
  baseUrl: string;
  deviceId: string;
  deviceName: string;
  token: string;
  allowShell?: boolean;
}): Promise<PatcherJob> {
  await ensureRecovered();
  const children = activeChildren();
  if (children.size >= MAX_CONCURRENCY) {
    throw new Error("busy");
  }
  await cleanupOld(input.userId);
  const id = newId();
  const dir = jobDir(id);
  await mkdir(dir, { recursive: true });
  const inputPath = path.join(dir, "input.apk");
  await writeFile(inputPath, input.bytes);
  const outPath = await outputApkPath(id);
  const allowShell = Boolean(input.allowShell);

  const inserted = await sql<PatcherJobRow>(
    `insert into patcher_jobs (
       id, user_id, device_id, device_name, apk_name, apk_bytes, base_url, allow_shell, status
     ) values ($1, $2, $3, $4, $5, $6, $7, $8, 'running')
     returning *`,
    [
      id,
      input.userId,
      input.deviceId,
      input.deviceName,
      input.apkName,
      input.bytes.length,
      input.baseUrl,
      allowShell,
    ],
  );
  const job = toPublicJob(inserted[0]);
  const started = Date.now();
  const python = defaultPython();
  const args = [
    PATCHER_SCRIPT,
    "inject",
    inputPath,
    "--base-url",
    input.baseUrl,
    "--token",
    input.token,
    "-o",
    outPath,
  ];
  if (allowShell) {
    args.push("--allow-shell");
  }

  let finished = false;
  let timedOut = false;
  let killTimer: NodeJS.Timeout | null = null;
  const finalize = async (
    status: "done" | "failed",
    exitCode: number | null,
    patchedBytes: number | null,
    errorText: string,
  ) => {
    if (finished) return;
    finished = true;
    clearTimeout(timeoutTimer);
    if (killTimer) clearTimeout(killTimer);
    children.delete(id);
    const seconds = Math.round((Date.now() - started) / 1000);
    await sql(
      `update patcher_jobs
       set status = $2,
           exit_code = $3,
           patched_bytes = $4,
           error = $5,
           seconds = $6,
           updated_at = now()
       where id = $1`,
      [id, status, exitCode, patchedBytes, errorText.slice(0, 4000), seconds],
    ).catch(() => {});
  };

  const child = spawn(python, args, {
    cwd: REPO_ROOT,
    env: process.env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.set(id, child);

  const timeoutTimer = setTimeout(() => {
    if (finished) return;
    timedOut = true;
    appendLog(id, `[timeout] превышен лимит ${Math.round(JOB_TIMEOUT_MS / 1000)} с, останавливаю процесс\n`).catch(() => {});
    try {
      child.kill("SIGTERM");
    } catch {
      // ignore
    }
    killTimer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
    }, 5000);
  }, JOB_TIMEOUT_MS);

  const pump = (stream: NodeJS.ReadableStream, tag: string) => {
    stream.on("data", (chunk: Buffer) => {
      appendLog(id, `[${tag}] ${chunk.toString("utf8")}`).catch(() => {});
    });
  };
  if (child.stdout) pump(child.stdout, "out");
  if (child.stderr) pump(child.stderr, "err");

  child.on("error", async (error) => {
    const msg = `не удалось запустить ${python}: ${error.message}`;
    await appendLog(id, `[fatal] ${msg}\n`);
    await finalize("failed", null, null, msg);
  });

  child.on("close", async (code) => {
    if (timedOut) {
      await finalize("failed", code, null, "Превышен таймаут сборки");
      return;
    }
    const info = await stat(outPath).then((s) => s.size).catch(() => null);
    if (code === 0 && info) {
      await finalize("done", code, info, "");
    } else {
      let msg = code === 0 ? "патчер не создал APK" : `патчер завершился с кодом ${code}`;
      const tail = await readLogTail(id, 1200).catch(() => "");
      if (tail) msg += `:\n${tail}`;
      await finalize("failed", code, null, msg);
    }
  });

  return job;
}

/** Проверка окружения: python и патчер-скрипт на месте. */
export async function patcherAvailable() {
  const script = await access(PATCHER_SCRIPT, constants.R_OK).then(() => true, () => false);
  return { script, python: Boolean(defaultPython()) };
}
