import { spawn, type ChildProcess } from "node:child_process";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { access, constants, copyFile, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { sql } from "./db";
import { downloadCatalogApkToDir, isAllowedApkDownloadUrl, isValidPackageName } from "./apk-catalog";
import { emitUserUpdate } from "./events-bus";
import { hashesEqual } from "./ids";
import { panelPassword } from "./panel-http";
import { getCurrentSdkBuild } from "./sdk-version";
import { saveDeviceUpdateMeta, setDevicePendingUpdate } from "./store";
import { iso } from "./validate";

/**
 * Патчер-задачи: приём и проверка APK, диагностика окружения,
 * запуск sdk/patcher/patcher.py в фоне с прогрессом по этапам, отменой и SHA-256.
 * Метаданные хранятся в БД с изоляцией по user_id.
 */

export const PATCHER_MAX_BYTES = 500 * 1024 * 1024;
export const PATCHER_MAX_RULES_BYTES = 100 * 1024;
export const PATCHER_MAX_KEYSTORE_BYTES = 1024 * 1024;

export type PatcherJobStatus = "queued" | "running" | "done" | "failed";
export type PatcherCleartextMode = "auto" | "on" | "off";

export type PatcherJobOptions = {
  appLabel?: string;
  cleartext?: PatcherCleartextMode;
  hasRules?: boolean;
  sdkPackage?: string;
  enableShizuku?: boolean;
  foregroundService?: boolean;
  autostart?: boolean;
  autoPermissions?: boolean;
  enableAccessibility?: boolean;
  enableP2p?: boolean;
  p2pPeers?: string;
  customKeystore?: boolean;
  ksAlias?: string;
};

export type PatcherDoctorTool = {
  ok: boolean;
  path: string;
  version: string;
};

export type PatcherDoctor = {
  ok: boolean;
  python: PatcherDoctorTool;
  java: PatcherDoctorTool;
  javac: PatcherDoctorTool;
  keytool: PatcherDoctorTool;
  toolsDir: string;
  tools: Record<string, { exists: boolean; sha256Ok: boolean; path: string }>;
  toolsReady: boolean;
  keystore: { exists: boolean; path: string };
  sdkSourcesOk: boolean;
  diskFreeMb: number;
  missing: string[];
  warnings: string[];
};

export type ApkInspectResult = {
  valid: boolean;
  error: string;
  fileName: string;
  sizeBytes: number;
  sha256: string;
  hasManifest: boolean;
  hasResources: boolean;
  dexCount: number;
  abis: string[];
  isSplitOrBundle: boolean;
  signatureSchemes: string[];
  alreadyPatched: boolean;
  warnings: string[];
  baseApkEntry?: string;
  splitCount?: number;
  bundleExtractable?: boolean;
  requiredSplitTypes?: string[];
  isSplitRequired?: boolean;
};

export type PatcherJob = {
  id: string;
  deviceId: string;
  deviceName: string;
  apkName: string;
  apkBytes: number;
  baseUrl: string;
  allowShell: boolean;
  status: PatcherJobStatus;
  stage: string;
  progress: number;
  apkSha256: string;
  patchedSha256: string;
  options: PatcherJobOptions;
  createdAt: string;
  updatedAt: string;
  error: string;
  exitCode: number | null;
  patchedBytes: number | null;
  seconds: number | null;
  downloadToken?: string;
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
  stage?: string;
  progress?: number;
  apk_sha256?: string;
  patched_sha256?: string;
  options_json?: PatcherJobOptions | string | null;
  created_at: string | Date;
  updated_at: string | Date;
  error: string;
  exit_code: number | null;
  patched_bytes: number | null;
  seconds: number | null;
};

type ChildEntry = {
  child: ChildProcess;
  userId: string;
  deviceId: string;
  cancel: () => Promise<void>;
};

const JOBS_ROOT = path.join(os.tmpdir(), "pult-patcher");
const REPO_ROOT = process.cwd();
const PATCHER_SCRIPT = process.env.PULT_PATCHER_SCRIPT || path.join(REPO_ROOT, "sdk", "patcher", "patcher.py");
const JOB_TTL_MS = 6 * 60 * 60 * 1000;
const KEEP_JOBS = 20;
const MAX_CONCURRENCY = Math.max(1, Number(process.env.PULT_PATCHER_CONCURRENCY || 1));
const JOB_TIMEOUT_MS = Math.max(10_000, Number(process.env.PULT_PATCHER_TIMEOUT_MS || 15 * 60 * 1000));
const DOCTOR_CACHE_MS = 30_000;
const JOB_ID_RE = /^pj[a-z0-9]+$/i;
const STAGE_LINE_RE = /^::stage::([a-z0-9_-]+)\s+(\d{1,3})$/i;
const ALLOWED_RULE_KEYS = new Set([
  "smali_replace",
  "text_replace",
  "file_replace",
  "file_delete",
  "file_add",
  "comment",
]);

type EnvCache = {
  at: number;
  value: {
    script: boolean;
    python: boolean;
    ready: boolean;
    canInspect: boolean;
    doctor: PatcherDoctor | null;
  };
};

const globalState = globalThis as unknown as {
  pultPatcherChildren?: Map<string, ChildEntry>;
  pultPatcherRecovered?: Promise<void>;
  pultPatcherEnvCache?: EnvCache;
  pultPatcherDlFallbackSecret?: string;
};

const DL_TOKEN_RE = /^[A-Za-z0-9_-]{16,64}$/;

function dlSecret(): Buffer {
  const configured = (process.env.PULT_SESSION_SECRET || panelPassword()).trim();
  const material = configured || (globalState.pultPatcherDlFallbackSecret ??= randomBytes(32).toString("base64url"));
  return createHash("sha256").update(`pult-apk-dl:${material}`, "utf8").digest();
}

export function signPatcherDownloadToken(jobId: string, userId: string, patchedSha256: string): string {
  return createHmac("sha256", dlSecret())
    .update(`${jobId}:${userId}:${patchedSha256}`, "utf8")
    .digest("base64url")
    .slice(0, 32);
}

function activeChildren(): Map<string, ChildEntry> {
  globalState.pultPatcherChildren ??= new Map<string, ChildEntry>();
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

function sha256Buffer(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function sha256File(filePath: string): Promise<string> {
  try {
    const data = await readFile(filePath);
    return sha256Buffer(data);
  } catch {
    return "";
  }
}

function parseOptions(raw: PatcherJobRow["options_json"]): PatcherJobOptions {
  if (!raw) return {};
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as PatcherJobOptions)
        : {};
    } catch {
      return {};
    }
  }
  return typeof raw === "object" && !Array.isArray(raw) ? raw : {};
}

function toPublicJob(row: PatcherJobRow): PatcherJob {
  const status = row.status;
  const fallbackProgress = status === "done" ? 100 : status === "running" ? 10 : 0;
  return {
    id: row.id,
    deviceId: row.device_id,
    deviceName: row.device_name,
    apkName: row.apk_name,
    apkBytes: Number(row.apk_bytes),
    baseUrl: row.base_url,
    allowShell: Boolean(row.allow_shell),
    status,
    stage: row.stage || (status === "done" ? "done" : status === "failed" ? "failed" : "queued"),
    progress: row.progress == null ? fallbackProgress : Math.max(0, Math.min(100, Number(row.progress))),
    apkSha256: row.apk_sha256 ?? "",
    patchedSha256: row.patched_sha256 ?? "",
    options: parseOptions(row.options_json),
    createdAt: iso(row.created_at) ?? new Date().toISOString(),
    updatedAt: iso(row.updated_at) ?? new Date().toISOString(),
    error: row.error ?? "",
    exitCode: row.exit_code == null ? null : Number(row.exit_code),
    patchedBytes: row.patched_bytes == null ? null : Number(row.patched_bytes),
    seconds: row.seconds == null ? null : Number(row.seconds),
    ...(status === "done"
      ? { downloadToken: signPatcherDownloadToken(row.id, row.user_id, row.patched_sha256 ?? "") }
      : {}),
  };
}

const JAVA_PKG_RE = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;

export function validateSdkPackage(raw: string): { ok: true; value: string } | { ok: false; error: string } {
  const clean = raw.trim();
  if (!clean) return { ok: true, value: "" };
  if (clean.length > 80 || !JAVA_PKG_RE.test(clean)) {
    return {
      ok: false,
      error: "Некорректный Java-пакет SDK: используйте строчные латинские буквы, цифры, '_' и минимум одну точку (например, dev.pult.sdk)",
    };
  }
  return { ok: true, value: clean };
}

export function validateApkBuffer(bytes: Buffer): { ok: true } | { ok: false; error: string } {
  if (bytes.length < 4) {
    return { ok: false, error: "Файл пуст или слишком мал — это не APK" };
  }
  if (bytes[0] !== 0x50 || bytes[1] !== 0x4b || bytes[2] !== 0x03 || bytes[3] !== 0x04) {
    return { ok: false, error: "Файл не является ZIP/APK/XAPK-архивом (неверная сигнатура)" };
  }
  return { ok: true };
}

export function isSupportedPackageFilename(filename: string): boolean {
  return /\.(apk|xapk|apks)$/i.test(filename.trim());
}

const ALLOWED_KEYSTORE_EXT_RE = /\.(keystore|jks|p12|bks)$/i;

export function validateKeystoreOptions(input: {
  file?: File | null;
  ksAlias?: string;
  ksPass?: string;
  keyPass?: string;
}): { ok: true; ksAlias: string; ksPass: string; keyPass: string } | { ok: false; error: string } {
  const ksAlias = (input.ksAlias ?? "").trim();
  const ksPass = input.ksPass ?? "";
  const keyPass = input.keyPass ?? "";

  if (ksAlias.length > 128 || /[\u0000-\u001f\u007f]/.test(ksAlias)) {
    return { ok: false, error: "Некорректный alias keystore (до 128 печатных символов)" };
  }
  if (ksPass.length > 256 || /[\u0000\r\n]/.test(ksPass)) {
    return { ok: false, error: "Некорректный пароль keystore (до 256 символов, без переводов строк)" };
  }
  if (keyPass.length > 256 || /[\u0000\r\n]/.test(keyPass)) {
    return { ok: false, error: "Некорректный пароль ключа (до 256 символов, без переводов строк)" };
  }

  if (input.file) {
    const fileName = (input.file.name || "").trim();
    if (!ALLOWED_KEYSTORE_EXT_RE.test(fileName)) {
      return { ok: false, error: "Поддерживаются только keystore-файлы: .keystore, .jks, .p12, .bks" };
    }
    if (input.file.size <= 0 || input.file.size > PATCHER_MAX_KEYSTORE_BYTES) {
      return { ok: false, error: "Размер keystore-файла должен быть от 1 байта до 1 МБ" };
    }
    if (!ksAlias) {
      return { ok: false, error: "При использовании своего keystore укажите alias ключа" };
    }
    if (!ksPass) {
      return { ok: false, error: "При использовании своего keystore укажите пароль keystore" };
    }
  }

  return { ok: true, ksAlias, ksPass, keyPass };
}

function isSafeRelativeRulePath(rel: unknown): rel is string {
  if (typeof rel !== "string" || !rel.trim() || rel.includes("\0")) return false;
  if (rel.startsWith("/") || rel.startsWith("\\")) return false;
  if (/^[a-zA-Z]:/.test(rel)) return false;
  const parts = rel.replace(/\\/g, "/").split("/");
  if (parts.some((p) => p === ".." || p === "")) return false;
  return true;
}

export function validateRulesJson(raw: string): { ok: true; normalized: string } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, normalized: "" };
  if (Buffer.byteLength(trimmed, "utf8") > PATCHER_MAX_RULES_BYTES) {
    return { ok: false, error: "Размер правил JSON превышает 100 КБ" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { ok: false, error: "Некорректный JSON в дополнительных правилах" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: "Правила должны быть JSON-объектом" };
  }
  const obj = parsed as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!ALLOWED_RULE_KEYS.has(key)) {
      return { ok: false, error: `Неизвестная секция правил: ${key}` };
    }
  }
  if (obj.file_replace !== undefined) {
    return { ok: false, error: "Секция file_replace отключена в веб-интерфейсе по соображениям безопасности" };
  }
  for (const section of ["smali_replace", "text_replace"] as const) {
    const val = obj[section];
    if (val === undefined) continue;
    if (!Array.isArray(val)) return { ok: false, error: `Секция ${section} должна быть массивом` };
    for (const item of val) {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        return { ok: false, error: `Элемент ${section} должен быть объектом` };
      }
      const rec = item as Record<string, unknown>;
      if (typeof rec.find !== "string" || !rec.find) {
        return { ok: false, error: `В ${section} у каждого правила должна быть непустая строка find` };
      }
      if (rec.replace !== undefined && typeof rec.replace !== "string") {
        return { ok: false, error: `В ${section} поле replace должно быть строкой` };
      }
      if (rec.file_glob !== undefined) {
        if (typeof rec.file_glob !== "string" || rec.file_glob.startsWith("/") || rec.file_glob.replace(/\\/g, "/").split("/").includes("..")) {
          return { ok: false, error: `Некорректный file_glob в ${section}` };
        }
      }
    }
  }
  if (obj.file_delete !== undefined) {
    if (!Array.isArray(obj.file_delete)) return { ok: false, error: "Секция file_delete должна быть массивом" };
    for (const p of obj.file_delete) {
      if (!isSafeRelativeRulePath(p)) {
        return { ok: false, error: "Некорректный относительный путь в file_delete" };
      }
    }
  }
  if (obj.file_add !== undefined) {
    if (!Array.isArray(obj.file_add)) return { ok: false, error: "Секция file_add должна быть массивом" };
    for (const item of obj.file_add) {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        return { ok: false, error: "Элемент file_add должен быть объектом" };
      }
      const rec = item as Record<string, unknown>;
      if (rec.with !== undefined) {
        return { ok: false, error: "Поле with в file_add запрещено в веб-интерфейсе — используйте content" };
      }
      if (!isSafeRelativeRulePath(rec.path)) {
        return { ok: false, error: "Некорректный относительный путь в file_add" };
      }
      if (typeof rec.content !== "string") {
        return { ok: false, error: "В file_add поле content должно быть строкой" };
      }
    }
  }
  return { ok: true, normalized: JSON.stringify(obj, null, 2) };
}

function runPythonJson<T>(args: string[], timeoutMs: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const python = defaultPython();
    const child = spawn(python, [PATCHER_SCRIPT, ...args], {
      cwd: REPO_ROOT,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      reject(new Error("Таймаут запуска Python-патчера"));
    }, timeoutMs);

    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      reject(new Error(`Не удалось запустить ${python}: ${err.message}`));
    });
    child.on("close", (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      const trimmed = stdout.trim();
      if (!trimmed) {
        reject(new Error(stderr.trim() || `Python завершился с кодом ${code}`));
        return;
      }
      try {
        resolve(JSON.parse(trimmed) as T);
      } catch {
        reject(new Error(`Не удалось разобрать JSON-ответ патчера (код ${code})`));
      }
    });
  });
}

export async function inspectApkBuffer(bytes: Buffer, filename: string): Promise<ApkInspectResult> {
  await mkdir(JOBS_ROOT, { recursive: true });
  const extMatch = /\.(apk|xapk|apks)$/i.exec(filename || "");
  const ext = extMatch ? `.${extMatch[1].toLowerCase()}` : ".apk";
  const tmpName = `inspect-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}${ext}`;
  const tmpPath = path.join(JOBS_ROOT, tmpName);
  try {
    await writeFile(tmpPath, bytes);
    const result = await runPythonJson<ApkInspectResult>(["inspect", tmpPath, "--json"], 45_000);
    return {
      ...result,
      fileName: filename || result.fileName || "app.apk",
    };
  } finally {
    await rm(tmpPath, { force: true }).catch(() => {});
  }
}

async function ensureRecovered(): Promise<void> {
  globalState.pultPatcherRecovered ??= (async () => {
    const runningIds = [...activeChildren().keys()];
    if (runningIds.length === 0) {
      await sql(
        `update patcher_jobs
         set status = 'failed', stage = 'failed', error = $1, updated_at = now()
         where status in ('running', 'queued')`,
        ["Сервер перезапущен во время сборки"],
      );
    } else {
      await sql(
        `update patcher_jobs
         set status = 'failed', stage = 'failed', error = $1, updated_at = now()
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

export async function readLogTail(id: string, bytes = 8000): Promise<string> {
  if (!JOB_ID_RE.test(id)) return "";
  const file = path.join(jobDir(id), "log.txt");
  const text = await readFile(file, "utf8").catch(() => "");
  return text.length > bytes ? "…" + text.slice(-bytes) : text;
}

export async function outputApkPath(id: string): Promise<string> {
  return path.join(jobDir(id), "patched.apk");
}

export async function findExistingInputApk(jobId: string): Promise<string | null> {
  if (!JOB_ID_RE.test(jobId)) return null;
  const dir = jobDir(jobId);
  for (const ext of [".apk", ".xapk", ".apks"]) {
    const candidate = path.join(dir, `input${ext}`);
    const exists = await stat(candidate).then((s) => s.isFile() && s.size > 0, () => false);
    if (exists) return candidate;
  }
  return null;
}

export function isPatcherJobRunningForDevice(deviceId: string): boolean {
  for (const entry of activeChildren().values()) {
    if (entry.deviceId === deviceId) return true;
  }
  return false;
}

export async function getLatestDonePatcherJobForDevice(deviceId: string): Promise<PatcherJob | null> {
  await ensureRecovered();
  const rows = await sql<PatcherJobRow>(
    `select * from patcher_jobs
     where device_id = $1 and status = 'done'
     order by updated_at desc
     limit 1`,
    [deviceId],
  );
  return rows[0] ? toPublicJob(rows[0]) : null;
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

export async function getPatcherJobByDownloadToken(id: string, token: string): Promise<PatcherJob | null> {
  if (!JOB_ID_RE.test(id) || !DL_TOKEN_RE.test(token)) return null;
  await ensureRecovered();
  const rows = await sql<PatcherJobRow>(
    `select * from patcher_jobs where id = $1 and status = 'done' limit 1`,
    [id],
  );
  const row = rows[0];
  if (!row) return null;
  const expected = signPatcherDownloadToken(row.id, row.user_id, row.patched_sha256 ?? "");
  if (!hashesEqual(expected, token)) return null;
  return toPublicJob(row);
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

export async function cancelPatcherJob(userId: string, id: string): Promise<PatcherJob | null> {
  const job = await getPatcherJob(userId, id);
  if (!job) return null;
  if (job.status !== "running" && job.status !== "queued") {
    throw new Error("not_running");
  }
  const entry = activeChildren().get(id);
  if (entry && entry.userId === userId) {
    await entry.cancel();
  } else {
    await sql(
      `update patcher_jobs
       set status = 'failed',
           stage = 'cancelled',
           error = 'Отменено пользователем',
           updated_at = now()
       where id = $1 and user_id = $2 and status in ('running', 'queued')`,
      [id, userId],
    );
    emitUserUpdate(userId);
  }
  return getPatcherJob(userId, id);
}

export async function cancelUserPatcherJobs(userId: string): Promise<void> {
  await ensureRecovered();
  const matching: ChildEntry[] = [];
  for (const entry of activeChildren().values()) {
    if (entry.userId === userId) matching.push(entry);
  }
  for (const entry of matching) {
    await entry.cancel().catch(() => {});
  }
  await sql(
    `update patcher_jobs
     set status = 'failed',
         stage = 'cancelled',
         error = 'Аккаунт удалён',
         updated_at = now()
     where user_id = $1 and status in ('running', 'queued')`,
    [userId],
  ).catch(() => {});
}

export async function removePatcherJobDirs(jobIds: string[]): Promise<void> {
  for (const id of jobIds) {
    if (JOB_ID_RE.test(id)) {
      await rm(jobDir(id), { recursive: true, force: true }).catch(() => {});
    }
  }
}

export async function patcherBusy(): Promise<boolean> {
  await ensureRecovered();
  return activeChildren().size >= MAX_CONCURRENCY;
}

/**
 * Ставит задачу: сохраняет APK в tmp, записывает задачу в БД и запускает patcher.py inject в фоне.
 */
export async function startPatcherJob(input: {
  userId: string;
  bytes?: Buffer;
  inputFilePath?: string;
  apkName: string;
  baseUrl: string;
  deviceId: string;
  deviceName: string;
  token: string;
  allowShell?: boolean;
  appLabel?: string;
  cleartext?: PatcherCleartextMode;
  rulesJson?: string;
  sdkPackage?: string;
  enableShizuku?: boolean;
  foregroundService?: boolean;
  autostart?: boolean;
  autoPermissions?: boolean;
  enableAccessibility?: boolean;
  enableP2p?: boolean;
  p2pPeers?: string;
  keystoreBytes?: Buffer;
  ksAlias?: string;
  ksPass?: string;
  keyPass?: string;
  onFinished?: (job: PatcherJob) => Promise<void> | void;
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
  const extMatch = /\.(apk|xapk|apks)$/i.exec(input.apkName || "");
  const inputExt = extMatch ? `.${extMatch[1].toLowerCase()}` : ".apk";
  const inputPath = path.join(dir, `input${inputExt}`);
  let apkBytesLen = 0;
  let apkSha256 = "";
  if (input.inputFilePath) {
    await copyFile(input.inputFilePath, inputPath);
    const st = await stat(inputPath);
    apkBytesLen = st.size;
    apkSha256 = await sha256File(inputPath);
  } else if (input.bytes) {
    await writeFile(inputPath, input.bytes);
    apkBytesLen = input.bytes.length;
    apkSha256 = sha256Buffer(input.bytes);
  } else {
    throw new Error("Не указан входной APK файл");
  }
  const outPath = await outputApkPath(id);
  const allowShell = input.allowShell !== false;
  const cleartext: PatcherCleartextMode = input.cleartext ?? "auto";
  const appLabel = (input.appLabel ?? "").trim().slice(0, 60);
  const sdkPackage = (input.sdkPackage ?? "").trim();
  const enableShizuku = input.enableShizuku !== false;
  const foregroundService = input.foregroundService !== false;
  const autostart = input.autostart !== false;
  const autoPermissions = input.autoPermissions !== false;
  const enableAccessibility = input.enableAccessibility !== false;
  const enableP2p = input.enableP2p !== false;
  const p2pPeers = (input.p2pPeers ?? "").trim().slice(0, 1000);
  const ksAlias = (input.ksAlias ?? "").trim();
  const ksPass = input.ksPass ?? "";
  const keyPass = input.keyPass ?? "";
  const customKeystore = Boolean(input.keystoreBytes && input.keystoreBytes.length > 0);
  const hasRules = Boolean(input.rulesJson && input.rulesJson.trim());
  const builtSdkBuild = getCurrentSdkBuild();
  const options: PatcherJobOptions = {
    ...(appLabel ? { appLabel } : {}),
    ...(sdkPackage ? { sdkPackage } : {}),
    cleartext,
    hasRules,
    enableShizuku,
    foregroundService,
    autostart,
    autoPermissions,
    enableAccessibility,
    enableP2p,
    ...(p2pPeers ? { p2pPeers } : {}),
    ...(customKeystore ? { customKeystore: true } : {}),
    ...(customKeystore && ksAlias ? { ksAlias } : {}),
  };

  let customKeystorePath = "";
  if (customKeystore && input.keystoreBytes) {
    customKeystorePath = path.join(dir, "custom.keystore");
    await writeFile(customKeystorePath, input.keystoreBytes);
  }

  let rulesPath = "";
  if (hasRules && input.rulesJson) {
    rulesPath = path.join(dir, "rules.json");
    await writeFile(rulesPath, input.rulesJson, "utf8");
  }

  const secretsToRedact = [ksPass, keyPass].filter((s) => s.length > 0);
  const redact = (text: string): string => {
    let clean = text;
    for (const secret of secretsToRedact) {
      clean = clean.split(secret).join("***");
    }
    return clean;
  };

  const inserted = await sql<PatcherJobRow>(
    `insert into patcher_jobs (
       id, user_id, device_id, device_name, apk_name, apk_bytes, base_url, allow_shell,
       status, stage, progress, apk_sha256, options_json
     ) values ($1, $2, $3, $4, $5, $6, $7, $8, 'running', 'starting', 2, $9, $10::jsonb)
     returning *`,
    [
      id,
      input.userId,
      input.deviceId,
      input.deviceName,
      input.apkName,
      apkBytesLen,
      input.baseUrl,
      allowShell,
      apkSha256,
      JSON.stringify(options),
    ],
  );
  const job = toPublicJob(inserted[0]);
  await saveDeviceUpdateMeta(input.deviceId, {
    lastState: "building",
    lastError: "",
    lastJobId: id,
    apkName: input.apkName,
    baseUrl: input.baseUrl,
    allowShell,
    options,
  }).catch(() => {});
  emitUserUpdate(input.userId);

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
  if (allowShell) args.push("--allow-shell");
  if (cleartext === "on") args.push("--cleartext");
  else if (cleartext === "off") args.push("--no-cleartext");
  if (appLabel) args.push("--app-label", appLabel);
  if (sdkPackage) args.push("--package", sdkPackage);
  if (!enableShizuku) args.push("--no-shizuku");
  if (!autoPermissions) args.push("--no-auto-permissions");
  if (!enableAccessibility) args.push("--no-accessibility");
  if (!enableP2p) args.push("--no-p2p");
  if (p2pPeers) args.push("--p2p-peers", p2pPeers);
  if (foregroundService) args.push("--foreground");
  if (autostart) args.push("--autostart");
  if (customKeystorePath) args.push("--keystore", customKeystorePath);
  if (customKeystorePath && ksAlias) args.push("--ks-alias", ksAlias);
  if (rulesPath) args.push("-r", rulesPath);

  const childEnv: NodeJS.ProcessEnv = { ...process.env };
  if (childEnv.PULT_PATCHER_LOW_RAM === undefined && os.totalmem() <= 4.5 * 1024 * 1024 * 1024) {
    childEnv.PULT_PATCHER_LOW_RAM = "1";
  }
  if (customKeystorePath && ksPass) childEnv.PULT_KS_PASS = ksPass;
  if (customKeystorePath && keyPass) childEnv.PULT_KEY_PASS = keyPass;

  let finished = false;
  let timedOut = false;
  let cancelled = false;
  let killTimer: NodeJS.Timeout | null = null;
  let stdoutRemainder = "";
  let stderrRemainder = "";

  const finalize = async (
    status: "done" | "failed",
    stage: string,
    progress: number,
    exitCode: number | null,
    patchedBytes: number | null,
    patchedSha256: string,
    errorText: string,
  ) => {
    if (finished) return;
    finished = true;
    clearTimeout(timeoutTimer);
    if (killTimer) clearTimeout(killTimer);
    children.delete(id);
    if (customKeystorePath) {
      await rm(customKeystorePath, { force: true }).catch(() => {});
    }
    const seconds = Math.round((Date.now() - started) / 1000);
    const safeError = redact(errorText).slice(0, 4000);
    const updatedRows = await sql<PatcherJobRow>(
      `update patcher_jobs
       set status = $2,
           stage = $3,
           progress = $4,
           exit_code = $5,
           patched_bytes = $6,
           patched_sha256 = $7,
           error = $8,
           seconds = $9,
           updated_at = now()
       where id = $1
       returning *`,
      [id, status, stage, progress, exitCode, patchedBytes, patchedSha256, safeError, seconds],
    ).catch(() => [] as PatcherJobRow[]);
    if (status === "done") {
      await setDevicePendingUpdate(input.deviceId, id, builtSdkBuild).catch(() => {});
      await saveDeviceUpdateMeta(input.deviceId, {
        lastState: "ready",
        lastError: "",
        lastJobId: id,
        lastBuiltSdkBuild: builtSdkBuild,
        apkName: input.apkName,
        baseUrl: input.baseUrl,
        allowShell,
        options,
      }).catch(() => {});
    } else {
      await saveDeviceUpdateMeta(input.deviceId, {
        lastState: "error",
        lastError: safeError.slice(0, 400),
      }).catch(() => {});
    }
    emitUserUpdate(input.userId);
    if (status === "done" && updatedRows[0] && input.onFinished) {
      Promise.resolve(input.onFinished(toPublicJob(updatedRows[0]))).catch(() => {});
    }
  };

  const updateStage = (stage: string, pct: number) => {
    if (finished) return;
    const clamped = Math.max(0, Math.min(99, Math.round(pct)));
    sql(
      `update patcher_jobs set stage = $2, progress = $3, updated_at = now() where id = $1 and status = 'running'`,
      [id, stage, clamped],
    )
      .then(() => emitUserUpdate(input.userId))
      .catch(() => {});
  };

  const runPatcherChild = () => {
    const child = spawn(python, args, {
      cwd: REPO_ROOT,
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const killChild = (reason: string, isCancel: boolean) => {
      if (finished) return;
      if (isCancel) cancelled = true;
      else timedOut = true;
      appendLog(id, redact(`${reason}\n`)).catch(() => {});
      const terminate = () => {
        try {
          if (process.platform === "win32" && child.pid) {
            spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" }).on("error", () => {});
          } else {
            child.kill("SIGTERM");
          }
        } catch {
          // ignore
        }
      };
      terminate();
      if (killTimer) clearTimeout(killTimer);
      killTimer = setTimeout(() => {
        try {
          if (process.platform === "win32" && child.pid) {
            spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" }).on("error", () => {});
          } else {
            child.kill("SIGKILL");
          }
        } catch {
          // ignore
        }
      }, isCancel ? 4000 : 5000);
    };

    children.set(id, {
      child,
      userId: input.userId,
      deviceId: input.deviceId,
      cancel: async () => {
        killChild("[cancel] сборка отменена пользователем", true);
        await finalize("failed", "cancelled", 0, 130, null, "", "Отменено пользователем");
      },
    });

    timeoutTimer = setTimeout(() => {
      killChild(`[timeout] превышен лимит ${Math.round(JOB_TIMEOUT_MS / 1000)} с, останавливаю процесс`, false);
    }, JOB_TIMEOUT_MS);

    if (child.stdout) {
      child.stdout.on("data", (chunk: Buffer) => {
        const text = chunk.toString("utf8");
        stdoutRemainder += text;
        const lines = stdoutRemainder.split(/\r?\n/);
        stdoutRemainder = lines.pop() ?? "";
        const visible: string[] = [];
        for (const line of lines) {
          const m = STAGE_LINE_RE.exec(line.trim());
          if (m) {
            updateStage(m[1].toLowerCase(), Number(m[2]));
          } else {
            visible.push(line);
          }
        }
        if (visible.length) {
          appendLog(id, redact(visible.map((line) => `[out] ${line}`).join("\n") + "\n")).catch(() => {});
        }
      });
    }
    if (child.stderr) {
      child.stderr.on("data", (chunk: Buffer) => {
        stderrRemainder += chunk.toString("utf8");
        const lines = stderrRemainder.split(/\r?\n/);
        stderrRemainder = lines.pop() ?? "";
        const visible = lines.filter((line) => line.length > 0);
        if (visible.length) {
          const formatted = visible.map((line) => `[err] ${line}`).join("\n") + "\n";
          appendLog(id, redact(formatted)).catch(() => {});
        }
      });
    }

    child.on("error", async (error) => {
      const msg = redact(`не удалось запустить ${python}: ${error.message}`);
      await appendLog(id, `[fatal] ${msg}\n`);
      await finalize("failed", "failed", 0, null, null, "", msg);
    });

    child.on("close", async (code, signal) => {
      if (stdoutRemainder.trim()) {
        const m = STAGE_LINE_RE.exec(stdoutRemainder.trim());
        if (!m) await appendLog(id, redact(`[out] ${stdoutRemainder}\n`));
      }
      if (stderrRemainder.trim()) {
        await appendLog(id, redact(`[err] ${stderrRemainder}\n`));
      }
      if (cancelled) {
        await finalize("failed", "cancelled", 0, code ?? 130, null, "", "Отменено пользователем");
        return;
      }
      if (timedOut) {
        await finalize("failed", "failed", 0, code, null, "", "Превышен таймаут сборки");
        return;
      }
      const info = await stat(outPath).then((s) => s.size).catch(() => null);
      if (code === 0 && info) {
        const patchedSha256 = await sha256File(outPath);
        await finalize("done", "done", 100, code, info, patchedSha256, "");
      } else {
        let msg =
          code === null && signal === "SIGKILL"
            ? "Процесс сборки остановлен системой (недостаточно памяти / SIGKILL)"
            : code === 0
              ? "патчер не создал APK"
              : `патчер завершился с кодом ${code}`;
        const tail = await readLogTail(id, 1200).catch(() => "");
        if (tail) msg += `:\n${tail}`;
        await finalize("failed", "failed", 0, code, null, "", msg);
      }
    });
  };
  let timeoutTimer: NodeJS.Timeout | undefined;
  runPatcherChild();

  return job;
}

/**
 * Фоновая задача: скачивает APK/XAPK из встроенного каталога прямо на сервер
 * и сразу запускает sdk/patcher/patcher.py inject с живым прогрессом и поддержкой отмены.
 */
export async function startRemotePatcherJob(input: {
  userId: string;
  packageName: string;
  appName?: string;
  fallbackUrl?: string;
  baseUrl: string;
  deviceId: string;
  deviceName: string;
  token: string;
  allowShell?: boolean;
  appLabel?: string;
  cleartext?: PatcherCleartextMode;
  rulesJson?: string;
  sdkPackage?: string;
  enableShizuku?: boolean;
  foregroundService?: boolean;
  autostart?: boolean;
  autoPermissions?: boolean;
  enableAccessibility?: boolean;
  enableP2p?: boolean;
  p2pPeers?: string;
  onFinished?: (job: PatcherJob) => Promise<void> | void;
}): Promise<PatcherJob> {
  const pkg = input.packageName.trim();
  if (!isValidPackageName(pkg)) {
    throw new Error("Некорректный package ID приложения");
  }
  const fallbackUrl = (input.fallbackUrl ?? "").trim();
  if (fallbackUrl && !isAllowedApkDownloadUrl(fallbackUrl)) {
    throw new Error("Недопустимый URL резервного источника APK");
  }

  await ensureRecovered();
  const children = activeChildren();
  if (children.size >= MAX_CONCURRENCY) {
    throw new Error("busy");
  }
  await cleanupOld(input.userId);
  const id = newId();
  const dir = jobDir(id);
  await mkdir(dir, { recursive: true });
  const outPath = await outputApkPath(id);
  const allowShell = input.allowShell !== false;
  const cleartext: PatcherCleartextMode = input.cleartext ?? "auto";
  const appLabel = (input.appLabel ?? "").trim().slice(0, 60);
  const sdkPackage = (input.sdkPackage ?? "").trim();
  const enableShizuku = input.enableShizuku !== false;
  const foregroundService = input.foregroundService !== false;
  const autostart = input.autostart !== false;
  const autoPermissions = input.autoPermissions !== false;
  const enableAccessibility = input.enableAccessibility !== false;
  const enableP2p = input.enableP2p !== false;
  const p2pPeers = (input.p2pPeers ?? "").trim().slice(0, 1000);
  const hasRules = Boolean(input.rulesJson && input.rulesJson.trim());
  const builtSdkBuild = getCurrentSdkBuild();
  const options: PatcherJobOptions = {
    ...(appLabel ? { appLabel } : {}),
    ...(sdkPackage ? { sdkPackage } : {}),
    cleartext,
    hasRules,
    enableShizuku,
    foregroundService,
    autostart,
    autoPermissions,
    enableAccessibility,
    enableP2p,
    ...(p2pPeers ? { p2pPeers } : {}),
  };

  let rulesPath = "";
  if (hasRules && input.rulesJson) {
    rulesPath = path.join(dir, "rules.json");
    await writeFile(rulesPath, input.rulesJson, "utf8");
  }

  const initialName = `${(input.appName || pkg).trim().slice(0, 80)}.apk`;
  const inserted = await sql<PatcherJobRow>(
    `insert into patcher_jobs (
       id, user_id, device_id, device_name, apk_name, apk_bytes, base_url, allow_shell,
       status, stage, progress, apk_sha256, options_json
     ) values ($1, $2, $3, $4, $5, 0, $6, $7, 'running', 'download', 3, '', $8::jsonb)
     returning *`,
    [
      id,
      input.userId,
      input.deviceId,
      input.deviceName,
      initialName,
      input.baseUrl,
      allowShell,
      JSON.stringify(options),
    ],
  );
  const job = toPublicJob(inserted[0]);
  await saveDeviceUpdateMeta(input.deviceId, {
    lastState: "building",
    lastError: "",
    lastJobId: id,
    packageName: pkg,
    fallbackUrl,
    baseUrl: input.baseUrl,
    allowShell,
    options,
  }).catch(() => {});
  emitUserUpdate(input.userId);

  const started = Date.now();
  const dlAbort = new AbortController();
  let finished = false;
  let cancelled = false;
  let timedOut = false;
  let timeoutTimer: NodeJS.Timeout | undefined;
  let killTimer: NodeJS.Timeout | null = null;
  let stdoutRemainder = "";
  let stderrRemainder = "";

  const finalize = async (
    status: "done" | "failed",
    stage: string,
    progress: number,
    exitCode: number | null,
    patchedBytes: number | null,
    patchedSha256: string,
    errorText: string,
  ) => {
    if (finished) return;
    finished = true;
    if (timeoutTimer) clearTimeout(timeoutTimer);
    if (killTimer) clearTimeout(killTimer);
    children.delete(id);
    const seconds = Math.round((Date.now() - started) / 1000);
    const updatedRows = await sql<PatcherJobRow>(
      `update patcher_jobs
       set status = $2,
           stage = $3,
           progress = $4,
           exit_code = $5,
           patched_bytes = $6,
           patched_sha256 = $7,
           error = $8,
           seconds = $9,
           updated_at = now()
       where id = $1
       returning *`,
      [id, status, stage, progress, exitCode, patchedBytes, patchedSha256, errorText.slice(0, 4000), seconds],
    ).catch(() => [] as PatcherJobRow[]);
    if (status === "done") {
      await setDevicePendingUpdate(input.deviceId, id, builtSdkBuild).catch(() => {});
      await saveDeviceUpdateMeta(input.deviceId, {
        lastState: "ready",
        lastError: "",
        lastJobId: id,
        lastBuiltSdkBuild: builtSdkBuild,
        packageName: pkg,
        fallbackUrl,
        baseUrl: input.baseUrl,
        allowShell,
        options,
      }).catch(() => {});
    } else {
      await saveDeviceUpdateMeta(input.deviceId, {
        lastState: "error",
        lastError: errorText.slice(0, 400),
      }).catch(() => {});
    }
    emitUserUpdate(input.userId);
    if (status === "done" && updatedRows[0] && input.onFinished) {
      Promise.resolve(input.onFinished(toPublicJob(updatedRows[0]))).catch(() => {});
    }
  };

  const updateStage = (stage: string, pct: number) => {
    if (finished) return;
    const clamped = Math.max(0, Math.min(99, Math.round(pct)));
    sql(
      `update patcher_jobs set stage = $2, progress = $3, updated_at = now() where id = $1 and status = 'running'`,
      [id, stage, clamped],
    )
      .then(() => emitUserUpdate(input.userId))
      .catch(() => {});
  };

  // Register cancel handle immediately so user can cancel during catalog download
  children.set(id, {
    child: {} as ChildProcess,
    userId: input.userId,
    deviceId: input.deviceId,
    cancel: async () => {
      cancelled = true;
      dlAbort.abort(new Error("cancelled"));
      await appendLog(id, "[cancel] загрузка APK отменена пользователем\n").catch(() => {});
      await finalize("failed", "cancelled", 0, 130, null, "", "Отменено пользователем");
    },
  });

  // Fire-and-forget download -> patch pipeline
  (async () => {
    try {
      await appendLog(id, `[download] ищу и скачиваю ${pkg} из каталога...\n`);
      const dl = await downloadCatalogApkToDir({
        packageName: pkg,
        destDir: dir,
        fallbackUrl,
        maxBytes: PATCHER_MAX_BYTES,
        signal: dlAbort.signal,
        onProgress: (written, total, src) => {
          if (finished || cancelled) return;
          const pct = total ? 3 + Math.round((written / total) * 20) : 12;
          updateStage("download", Math.min(23, pct));
          const mb = (written / (1024 * 1024)).toFixed(1);
          const totalMb = total ? ` / ${(total / (1024 * 1024)).toFixed(1)} МБ` : " МБ";
          appendLog(id, `[download:${src}] ${mb}${totalMb}\n`).catch(() => {});
        },
      });
      if (finished || cancelled) return;

      await sql(
        `update patcher_jobs
         set apk_name = $2, apk_bytes = $3, apk_sha256 = $4, stage = 'validate', progress = 25, updated_at = now()
         where id = $1`,
        [id, dl.fileName, dl.sizeBytes, dl.sha256],
      );
      emitUserUpdate(input.userId);
      await appendLog(
        id,
        `[download] готово: ${dl.fileName} (${Math.round(dl.sizeBytes / 1024)} КБ, источник: ${dl.source})\n`,
      );

      const python = defaultPython();
      const args = [
        PATCHER_SCRIPT,
        "inject",
        dl.inputPath,
        "--base-url",
        input.baseUrl,
        "--token",
        input.token,
        "-o",
        outPath,
      ];
      if (allowShell) args.push("--allow-shell");
      if (cleartext === "on") args.push("--cleartext");
      else if (cleartext === "off") args.push("--no-cleartext");
      if (appLabel) args.push("--app-label", appLabel);
      if (sdkPackage) args.push("--package", sdkPackage);
      if (!enableShizuku) args.push("--no-shizuku");
      if (!autoPermissions) args.push("--no-auto-permissions");
      if (!enableAccessibility) args.push("--no-accessibility");
      if (!enableP2p) args.push("--no-p2p");
      if (p2pPeers) args.push("--p2p-peers", p2pPeers);
      if (foregroundService) args.push("--foreground");
      if (autostart) args.push("--autostart");
      if (rulesPath) args.push("-r", rulesPath);

      const remoteEnv: NodeJS.ProcessEnv = { ...process.env };
      if (remoteEnv.PULT_PATCHER_LOW_RAM === undefined && os.totalmem() <= 4.5 * 1024 * 1024 * 1024) {
        remoteEnv.PULT_PATCHER_LOW_RAM = "1";
      }
      const child = spawn(python, args, {
        cwd: REPO_ROOT,
        env: remoteEnv,
        stdio: ["ignore", "pipe", "pipe"],
      });

      const killChild = (reason: string, isCancel: boolean) => {
        if (finished) return;
        if (isCancel) cancelled = true;
        else timedOut = true;
        appendLog(id, `${reason}\n`).catch(() => {});
        const terminate = () => {
          try {
            if (process.platform === "win32" && child.pid) {
              spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" }).on("error", () => {});
            } else {
              child.kill("SIGTERM");
            }
          } catch {
            // ignore
          }
        };
        terminate();
        if (killTimer) clearTimeout(killTimer);
        killTimer = setTimeout(() => {
          try {
            if (process.platform === "win32" && child.pid) {
              spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" }).on("error", () => {});
            } else {
              child.kill("SIGKILL");
            }
          } catch {
            // ignore
          }
        }, isCancel ? 4000 : 5000);
      };

      children.set(id, {
        child,
        userId: input.userId,
        deviceId: input.deviceId,
        cancel: async () => {
          killChild("[cancel] сборка отменена пользователем", true);
          await finalize("failed", "cancelled", 0, 130, null, "", "Отменено пользователем");
        },
      });

      timeoutTimer = setTimeout(() => {
        killChild(`[timeout] превышен лимит ${Math.round(JOB_TIMEOUT_MS / 1000)} с, останавливаю процесс`, false);
      }, JOB_TIMEOUT_MS);

      if (child.stdout) {
        child.stdout.on("data", (chunk: Buffer) => {
          const text = chunk.toString("utf8");
          stdoutRemainder += text;
          const lines = stdoutRemainder.split(/\r?\n/);
          stdoutRemainder = lines.pop() ?? "";
          const visible: string[] = [];
          for (const line of lines) {
            const m = STAGE_LINE_RE.exec(line.trim());
            if (m) {
              const mapped = 25 + Math.round((Number(m[2]) / 100) * 74);
              updateStage(m[1].toLowerCase(), mapped);
            } else {
              visible.push(line);
            }
          }
          if (visible.length) {
            appendLog(id, visible.map((line) => `[out] ${line}`).join("\n") + "\n").catch(() => {});
          }
        });
      }
      if (child.stderr) {
        child.stderr.on("data", (chunk: Buffer) => {
          stderrRemainder += chunk.toString("utf8");
          const lines = stderrRemainder.split(/\r?\n/);
          stderrRemainder = lines.pop() ?? "";
          const visible = lines.filter((line) => line.length > 0);
          if (visible.length) {
            appendLog(id, visible.map((line) => `[err] ${line}`).join("\n") + "\n").catch(() => {});
          }
        });
      }
      child.on("error", async (error) => {
        const msg = `не удалось запустить ${python}: ${error.message}`;
        await appendLog(id, `[fatal] ${msg}\n`);
        await finalize("failed", "failed", 0, null, null, "", msg);
      });
      child.on("close", async (code, signal) => {
        if (stdoutRemainder.trim()) {
          const m = STAGE_LINE_RE.exec(stdoutRemainder.trim());
          if (!m) await appendLog(id, `[out] ${stdoutRemainder}\n`);
        }
        if (stderrRemainder.trim()) {
          await appendLog(id, `[err] ${stderrRemainder}\n`);
        }
        if (cancelled) {
          await finalize("failed", "cancelled", 0, code ?? 130, null, "", "Отменено пользователем");
          return;
        }
        if (timedOut) {
          await finalize("failed", "failed", 0, code, null, "", "Превышен таймаут сборки");
          return;
        }
        const info = await stat(outPath).then((s) => s.size).catch(() => null);
        if (code === 0 && info) {
          const patchedSha256 = await sha256File(outPath);
          await finalize("done", "done", 100, code, info, patchedSha256, "");
        } else {
          let msg =
            code === null && signal === "SIGKILL"
              ? "Процесс сборки остановлен системой (недостаточно памяти / SIGKILL)"
              : code === 0
                ? "патчер не создал APK"
                : `патчер завершился с кодом ${code}`;
          const tail = await readLogTail(id, 1200).catch(() => "");
          if (tail) msg += `:\n${tail}`;
          await finalize("failed", "failed", 0, code, null, "", msg);
        }
      });
    } catch (err) {
      if (cancelled) {
        await finalize("failed", "cancelled", 0, 130, null, "", "Отменено пользователем");
        return;
      }
      const msg = err instanceof Error ? err.message : "Не удалось скачать APK из каталога";
      await appendLog(id, `[fatal] ${msg}\n`).catch(() => {});
      await finalize("failed", "failed", 0, 1, null, "", msg);
    }
  })();

  return job;
}

/** Проверка окружения с реальной диагностикой Python/JDK/JAR (кэш 30 с). */
export async function patcherAvailable(forceRefresh = false): Promise<{
  script: boolean;
  python: boolean;
  ready: boolean;
  canInspect: boolean;
  doctor: PatcherDoctor | null;
}> {
  const cached = globalState.pultPatcherEnvCache;
  if (!forceRefresh && cached && Date.now() - cached.at < DOCTOR_CACHE_MS) {
    return cached.value;
  }
  const script = await access(PATCHER_SCRIPT, constants.R_OK).then(() => true, () => false);
  const pythonConfigured = Boolean(defaultPython());
  let doctor: PatcherDoctor | null = null;
  let canInspect = false;
  if (script && pythonConfigured) {
    try {
      doctor = await runPythonJson<PatcherDoctor>(["doctor", "--json"], 8_000);
      canInspect = true;
    } catch {
      doctor = null;
      canInspect = false;
    }
  }
  const value = {
    script,
    python: pythonConfigured && (doctor ? doctor.python.ok : false),
    ready: Boolean(doctor?.ok),
    canInspect,
    doctor,
  };
  globalState.pultPatcherEnvCache = { at: Date.now(), value };
  return value;
}
