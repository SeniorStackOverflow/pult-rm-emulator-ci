import { spawn } from "node:child_process";
import { mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/**
 * Патчер-задачи: приём APK, запуск sdk/patcher/patcher.py в фоне,
 * статус/лог/скачивание результата. Одна задача одновременно.
 * Требования на хосте панели: python3 + JDK (javac/keytool) + ~2 ГБ RAM;
 * apktool/r8/uber-apk-signer патчер докачает сам в sdk/patcher/tools/.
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
  status: PatcherJobStatus;
  createdAt: string;
  updatedAt: string;
  error: string;
  exitCode: number | null;
  patchedBytes: number | null;
  seconds: number | null;
};

const JOBS_ROOT = path.join(os.tmpdir(), "pult-patcher");
const REPO_ROOT = process.cwd();
const PATCHER_SCRIPT = process.env.PULT_PATCHER_SCRIPT || path.join(REPO_ROOT, "sdk", "patcher", "patcher.py");
const JOB_TTL_MS = 6 * 60 * 60 * 1000;
const KEEP_JOBS = 20;

const jobs = new Map<string, PatcherJob>();

function jobDir(id: string) {
  return path.join(JOBS_ROOT, id);
}

function newId() {
  return "pj" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

function runningJob(): PatcherJob | undefined {
  return [...jobs.values()].find((job) => job.status === "running" || job.status === "queued");
}

async function cleanupOld() {
  const now = Date.now();
  for (const job of jobs.values()) {
    if (now - Date.parse(job.createdAt) > JOB_TTL_MS) {
      jobs.delete(job.id);
      await rm(jobDir(job.id), { recursive: true, force: true });
    }
  }
  const ids = [...jobs.values()]
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
    .slice(KEEP_JOBS);
  for (const job of ids) {
    jobs.delete(job.id);
    await rm(jobDir(job.id), { recursive: true, force: true });
  }
}

async function appendLog(id: string, chunk: string) {
  await writeFile(path.join(jobDir(id), "log.txt"), chunk, { flag: "a" }).catch(() => {});
}

export async function readLogTail(id: string, bytes = 4000) {
  const file = path.join(jobDir(id), "log.txt");
  const text = await readFile(file, "utf8").catch(() => "");
  return text.length > bytes ? "…" + text.slice(-bytes) : text;
}

export async function outputApkPath(id: string) {
  return path.join(jobDir(id), "patched.apk");
}

export function listPatcherJobs() {
  return [...jobs.values()]
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
}

export function getPatcherJob(id: string) {
  return jobs.get(id) || null;
}

export async function removePatcherJob(id: string) {
  jobs.delete(id);
  await rm(jobDir(id), { recursive: true, force: true });
}

export function patcherBusy() {
  return Boolean(runningJob());
}

/**
 * Ставит задачу: сохраняет APK в tmp, запускает patcher.py inject в фоне.
 * Токен устройства вшивается в APK; устройство появится в панели,
 * как только пропатченный APK запустят на телефоне.
 */
export async function startPatcherJob(input: {
  bytes: Buffer;
  apkName: string;
  baseUrl: string;
  deviceId: string;
  deviceName: string;
  token: string;
}): Promise<PatcherJob> {
  if (runningJob()) {
    throw new Error("busy");
  }
  await cleanupOld();
  const id = newId();
  const dir = jobDir(id);
  await mkdir(dir, { recursive: true });
  const inputPath = path.join(dir, "input.apk");
  await writeFile(inputPath, input.bytes);
  const outPath = await outputApkPath(id);
  const job: PatcherJob = {
    id,
    deviceId: input.deviceId,
    deviceName: input.deviceName,
    apkName: input.apkName,
    apkBytes: input.bytes.length,
    baseUrl: input.baseUrl,
    status: "running",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    error: "",
    exitCode: null,
    patchedBytes: null,
    seconds: null,
  };
  jobs.set(id, job);
  const started = Date.now();
  const python = process.env.PULT_PATCHER_PYTHON || "python3";
  const child = spawn(python, [
    PATCHER_SCRIPT, "inject", inputPath,
    "--base-url", input.baseUrl,
    "--token", input.token,
    "-o", outPath,
  ], {
    cwd: REPO_ROOT,
    env: process.env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const pump = (stream: NodeJS.ReadableStream, tag: string) => {
    stream.on("data", (chunk: Buffer) => {
      appendLog(id, `[${tag}] ${chunk.toString("utf8")}`).catch(() => {});
    });
  };
  pump(child.stdout, "out");
  pump(child.stderr, "err");
  child.on("error", (error) => {
    job.status = "failed";
    job.error = `не удалось запустить ${python}: ${error.message}`;
    job.updatedAt = new Date().toISOString();
    appendLog(id, `[fatal] ${job.error}\n`).catch(() => {});
  });
  child.on("close", async (code) => {
    job.exitCode = code;
    job.seconds = Math.round((Date.now() - started) / 1000);
    job.updatedAt = new Date().toISOString();
    const info = await stat(outPath).then((s) => s.size).catch(() => null);
    if (code === 0 && info) {
      job.status = "done";
      job.patchedBytes = info;
    } else {
      job.status = "failed";
      job.error = code === 0 ? "патчер не создал APK" : `патчер завершился с кодом ${code}`;
      const tail = await readLogTail(id, 1200).catch(() => "");
      if (tail) job.error += `:\n${tail}`;
    }
  });
  return job;
}

/** Проверка окружения: python3 и патчер-скрипт на месте. */
export async function patcherAvailable() {
  const { access, constants } = await import("node:fs/promises");
  const script = await access(PATCHER_SCRIPT, constants.R_OK).then(() => true, () => false);
  return { script, python: Boolean(process.env.PULT_PATCHER_PYTHON || "python3") };
}
