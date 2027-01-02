import { stat } from "node:fs/promises";
import os from "node:os";
import { isValidPackageName } from "./apk-catalog";
import { collectAutoPeerUrls } from "./p2p";
import {
  findExistingInputApk,
  getLatestDonePatcherJobForDevice,
  isPatcherJobRunningForDevice,
  outputApkPath,
  patcherAvailable,
  patcherBusy,
  startPatcherJob,
  startRemotePatcherJob,
  type PatcherCleartextMode,
  type PatcherJob,
  type PatcherJobOptions,
} from "./patcher-jobs";
import { getCurrentSdkBuild } from "./sdk-version";
import { decryptDeviceSecret } from "./secret-box";
import { enqueueCommand, getOwnedDevice, saveDeviceUpdateMeta } from "./store";
import type { DeviceRow } from "./types";
import { asRecord, parseJsonField } from "./validate";

export type ReadyUpdateInfo = {
  jobId: string;
  sdkBuild: string;
  downloadPath: string;
  sha256: string;
  sizeBytes: number;
  packageName: string | null;
};

export type RebuildTriggerResult =
  | { status: "ready"; jobId: string; sdkBuild: string; commandQueued: boolean }
  | { status: "building"; sdkBuild: string; jobId?: string }
  | { status: "busy"; sdkBuild: string }
  | { status: "started"; sdkBuild: string; job: PatcherJob; source: "cached_input" | "catalog" }
  | { status: "need_apk"; sdkBuild: string; error: string }
  | { status: "not_found"; error: string };

const AUTO_REBUILD_COOLDOWN_MS = 30 * 60 * 1000;
const AUTO_REBUILD_MIN_UPTIME_MS = 20_000;

const g = globalThis as unknown as {
  pultAutoRebuildAttempts?: Map<string, number>;
  pultAutoUpdateBootAt?: number;
};

g.pultAutoUpdateBootAt ??= Date.now();

function attemptMap(): Map<string, number> {
  g.pultAutoRebuildAttempts ??= new Map<string, number>();
  return g.pultAutoRebuildAttempts;
}

function isSdkDeviceRow(device: DeviceRow): boolean {
  if (device.kind === "simulator" || device.kind === "bridge") return false;
  if (device.platform === "sdk") return true;
  const caps = (device.capabilities ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return caps.includes("sdk");
}

export async function getReadyUpdateForDevice(device: DeviceRow): Promise<ReadyUpdateInfo | null> {
  const currentBuild = getCurrentSdkBuild();
  const jobId = device.pending_update_job_id?.trim() || "";
  if (!jobId) return null;
  if (device.pending_update_sdk_build && device.pending_update_sdk_build !== currentBuild) {
    return null;
  }
  const outPath = await outputApkPath(jobId).catch(() => "");
  if (!outPath) return null;
  const st = await stat(outPath).catch(() => null);
  if (!st || !st.isFile() || st.size <= 0) return null;
  const meta = parseJsonField(device.update_config_json);
  const job = await getLatestDonePatcherJobForDevice(device.id).catch(() => null);
  const sha256 = job && job.id === jobId ? job.patchedSha256 : "";
  const packageName =
    device.host_package ||
    (typeof meta.packageName === "string" && meta.packageName ? meta.packageName : null);
  return {
    jobId,
    sdkBuild: device.pending_update_sdk_build || currentBuild,
    downloadPath: "/api/device/update",
    sha256,
    sizeBytes: st.size,
    packageName,
  };
}

async function queueSelfUpdateCommand(
  userId: string,
  deviceId: string,
  job: PatcherJob,
  sdkBuild: string,
  force: boolean,
): Promise<boolean> {
  try {
    await enqueueCommand(userId, deviceId, "self_update", {
      jobId: job.id,
      sdkBuild,
      downloadPath: "/api/device/update",
      sha256: job.patchedSha256 || "",
      sizeBytes: job.patchedBytes || 0,
      force,
    });
    return true;
  } catch {
    return false;
  }
}

export async function triggerDeviceUpdateRebuild(
  userId: string,
  deviceId: string,
  opts: { force?: boolean; baseUrl?: string; pushCommand?: boolean } = {},
): Promise<RebuildTriggerResult> {
  const device = await getOwnedDevice(userId, deviceId);
  if (!device) {
    return { status: "not_found", error: "Устройство не найдено" };
  }
  const sdkBuild = getCurrentSdkBuild();

  if (isPatcherJobRunningForDevice(device.id)) {
    return { status: "building", sdkBuild };
  }

  // If a fresh APK for the current SDK build is already on disk, push it right away.
  const ready = await getReadyUpdateForDevice(device);
  if (ready && ready.sdkBuild === sdkBuild) {
    let commandQueued = false;
    if (opts.pushCommand && device.user_id) {
      try {
        await enqueueCommand(device.user_id, device.id, "self_update", {
          jobId: ready.jobId,
          sdkBuild: ready.sdkBuild,
          downloadPath: ready.downloadPath,
          sha256: ready.sha256,
          sizeBytes: ready.sizeBytes,
          force: opts.force === true,
        });
        commandQueued = true;
      } catch {
        commandQueued = false;
      }
    }
    return { status: "ready", jobId: ready.jobId, sdkBuild: ready.sdkBuild, commandQueued };
  }

  if (await patcherBusy()) {
    return { status: "busy", sdkBuild };
  }

  const token = decryptDeviceSecret(device.token_enc);
  if (!token) {
    return {
      status: "need_apk",
      sdkBuild,
      error: "Откройте приложение на телефоне один раз (или загрузите APK в патчер), чтобы сервер сохранил параметры обновления.",
    };
  }

  const env = await patcherAvailable();
  if (!env.ready) {
    return {
      status: "need_apk",
      sdkBuild,
      error: "Окружение сборки на сервере не готово (Java/JDK/инструменты патчера).",
    };
  }

  const meta = parseJsonField(device.update_config_json);
  const savedOpts = asRecord(meta.options) as PatcherJobOptions;
  const latestJob = await getLatestDonePatcherJobForDevice(device.id).catch(() => null);
  const lastJobId =
    (typeof meta.lastJobId === "string" && meta.lastJobId.trim()) || latestJob?.id || "";

  const baseUrl = (
    (typeof meta.baseUrl === "string" && meta.baseUrl.trim()) ||
    latestJob?.baseUrl ||
    opts.baseUrl ||
    ""
  ).replace(/\/+$/, "");

  if (!/^https?:\/\//i.test(baseUrl)) {
    return {
      status: "need_apk",
      sdkBuild,
      error: "Не указан адрес сервера для сборки — загрузите APK через патчер.",
    };
  }

  const allowShell = meta.allowShell !== undefined ? meta.allowShell !== false : latestJob?.allowShell !== false;
  const cleartext: PatcherCleartextMode =
    savedOpts.cleartext === "on" || savedOpts.cleartext === "off" || savedOpts.cleartext === "auto"
      ? savedOpts.cleartext
      : "auto";
  const appLabel = typeof savedOpts.appLabel === "string" ? savedOpts.appLabel : "";
  const sdkPackage = typeof savedOpts.sdkPackage === "string" ? savedOpts.sdkPackage : "";
  const enableShizuku = savedOpts.enableShizuku !== false;
  const foregroundService = savedOpts.foregroundService !== false;
  const autostart = savedOpts.autostart !== false;
  const autoPermissions = savedOpts.autoPermissions !== false;
  const enableAccessibility = savedOpts.enableAccessibility !== false;
  const enableP2p = savedOpts.enableP2p !== false;
  const explicitPeers = typeof savedOpts.p2pPeers === "string" ? savedOpts.p2pPeers : "";
  const p2pPeers = (await collectAutoPeerUrls(userId, baseUrl, explicitPeers).catch(() => [])).join(",");

  const onFinished = async (finishedJob: PatcherJob) => {
    if (opts.pushCommand || device.auto_update !== false) {
      await queueSelfUpdateCommand(userId, device.id, finishedJob, sdkBuild, opts.force === true);
    }
  };

  // Strategy 1: reuse previous input APK on disk (zero download, zero RAM buffer copy!)
  if (lastJobId) {
    const existingInput = await findExistingInputApk(lastJobId);
    if (existingInput) {
      const apkName =
        (typeof meta.apkName === "string" && meta.apkName.trim()) ||
        latestJob?.apkName ||
        `${device.host_package || device.name}.apk`;
      const job = await startPatcherJob({
        userId,
        inputFilePath: existingInput,
        apkName,
        baseUrl,
        deviceId: device.id,
        deviceName: device.name,
        token,
        allowShell,
        appLabel,
        cleartext,
        sdkPackage,
        enableShizuku,
        foregroundService,
        autostart,
        autoPermissions,
        enableAccessibility,
        enableP2p,
        p2pPeers,
        onFinished,
      });
      return { status: "started", sdkBuild, job, source: "cached_input" };
    }
  }

  // Strategy 2: re-download original APK from catalog by package name
  const pkg = (
    (device.host_package && device.host_package.trim()) ||
    (typeof meta.packageName === "string" ? meta.packageName.trim() : "")
  );
  if (pkg && isValidPackageName(pkg)) {
    const fallbackUrl = typeof meta.fallbackUrl === "string" ? meta.fallbackUrl : "";
    const job = await startRemotePatcherJob({
      userId,
      packageName: pkg,
      appName: device.name,
      fallbackUrl,
      baseUrl,
      deviceId: device.id,
      deviceName: device.name,
      token,
      allowShell,
      appLabel,
      cleartext,
      sdkPackage,
      enableShizuku,
      foregroundService,
      autostart,
      autoPermissions,
      enableAccessibility,
      enableP2p,
      p2pPeers,
      onFinished,
    });
    return { status: "started", sdkBuild, job, source: "catalog" };
  }

  await saveDeviceUpdateMeta(device.id, {
    lastState: "error",
    lastError: "Нет исходного APK или package ID — загрузите APK вручную в патчере.",
  }).catch(() => {});
  return {
    status: "need_apk",
    sdkBuild,
    error: "Нет исходного APK или package ID — загрузите APK вручную в патчере.",
  };
}

export function maybeScheduleAutoRebuildFromHeartbeat(device: DeviceRow, origin: string): void {
  if (process.env.PULT_AUTO_UPDATE_REBUILD === "0") return;
  if (process.env.NODE_ENV === "test") return;
  if (Date.now() - (g.pultAutoUpdateBootAt ?? 0) < AUTO_REBUILD_MIN_UPTIME_MS) return;
  if (!device.user_id || device.auto_update === false) return;
  if (!isSdkDeviceRow(device)) return;
  if (!device.token_enc) return;

  const currentBuild = getCurrentSdkBuild();
  if (device.agent_version === currentBuild) return;
  if (device.pending_update_sdk_build === currentBuild && device.pending_update_job_id) return;
  if (isPatcherJobRunningForDevice(device.id)) return;

  const key = `${device.id}:${currentBuild}`;
  const attempts = attemptMap();
  const lastAt = attempts.get(key) ?? 0;
  if (Date.now() - lastAt < AUTO_REBUILD_COOLDOWN_MS) return;

  // Respect low-RAM VPS: skip if less than 250 MB free memory right now? Only rely on patcherBusy().
  if (os.freemem() < 128 * 1024 * 1024) return;

  attempts.set(key, Date.now());
  const userId = device.user_id;
  void triggerDeviceUpdateRebuild(userId, device.id, {
    force: false,
    baseUrl: origin,
    pushCommand: false,
  })
    .then((res) => {
      if (res.status === "busy") {
        // Retry on a future heartbeat once patcher becomes free.
        attempts.delete(key);
      }
    })
    .catch(() => {
      // Keep cooldown so broken catalog/input doesn't loop forever.
    });
}
