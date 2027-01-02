import { sql } from "./db";
import { emitCommandQueued, emitUserUpdate } from "./events-bus";
import { clip, hashToken, newDeviceToken, newId } from "./ids";
import { getCurrentSdkBuild } from "./sdk-version";
import { encryptDeviceSecret } from "./secret-box";
import {
  type CommandRow,
  type CommandStatus,
  type DeviceRow,
  type EventRow,
  type FileRow,
  type PublicCommand,
  type PublicDevice,
  type PublicEvent,
  type PublicFile,
} from "./types";
import { iso, isOnline, parseJsonField } from "./validate";

const MAX_DEVICES = 20;
const MAX_QUEUED = 40;
const MAX_OUTPUT = 32_000;
const COMMAND_TIMEOUT_MS = Math.max(30_000, Number(process.env.PULT_COMMAND_TIMEOUT_MS || 5 * 60 * 1000));
const COMMAND_QUEUE_TTL_MS = Math.max(60_000, Number(process.env.PULT_COMMAND_QUEUE_TTL_MS || 30 * 60 * 1000));
const FILE_TTL_DAYS = Math.max(1, Number(process.env.PULT_FILE_TTL_DAYS || 7));
const EXPIRE_THROTTLE_MS = 30_000;

const storeState = globalThis as unknown as { pultLastExpireAt?: number };

export async function expireStaleCommands(force = false): Promise<void> {
  const now = Date.now();
  if (!force && storeState.pultLastExpireAt && now - storeState.pultLastExpireAt < EXPIRE_THROTTLE_MS) {
    return;
  }
  storeState.pultLastExpireAt = now;
  const runCutoff = new Date(now - COMMAND_TIMEOUT_MS).toISOString();
  const queueCutoff = new Date(now - COMMAND_QUEUE_TTL_MS).toISOString();
  const expiredRunning = await sql<{ user_id: string | null }>(
    `update commands
     set status = 'failed',
         finished_at = now(),
         exit_code = 124,
         stderr = coalesce(nullif(stderr, ''), 'Команда истекла по таймауту')
     where status = 'running' and started_at is not null and started_at < $1
     returning user_id`,
    [runCutoff],
  );
  const expiredQueued = await sql<{ user_id: string | null }>(
    `update commands
     set status = 'failed',
         finished_at = now(),
         exit_code = 124,
         stderr = coalesce(nullif(stderr, ''), 'Команда истекла в очереди')
     where status = 'queued' and created_at < $1
     returning user_id`,
    [queueCutoff],
  );
  const affectedUsers = new Set<string>();
  for (const row of [...expiredRunning, ...expiredQueued]) {
    if (row.user_id) affectedUsers.add(row.user_id);
  }
  for (const userId of affectedUsers) {
    emitUserUpdate(userId);
  }
}

export function deviceBadge(row: Pick<DeviceRow, "kind" | "platform">): string {
  if (row.kind === "simulator") return "Симулятор";
  if (row.kind === "bridge" && row.platform === "local") return "Локальный мост";
  if (row.kind === "bridge") return "Мост";
  if (row.platform === "ios") return "iOS (IDB)";
  if (row.platform === "adb") return "Android (ADB Host)";
  if (row.platform === "sdk") return "Android (SDK)";
  return "Android";
}

export function toPublicDevice(row: DeviceRow): PublicDevice {
  const capabilities = (row.capabilities ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  const platform = row.platform || (row.kind === "bridge" ? "bridge" : "android");
  const isSdkDevice =
    row.kind !== "simulator" &&
    row.kind !== "bridge" &&
    (platform === "sdk" || capabilities.includes("sdk"));
  const sdkBuildCurrent = getCurrentSdkBuild();
  const updateMeta = parseJsonField(row.update_config_json);
  const updateStateRaw = typeof updateMeta.lastState === "string" ? updateMeta.lastState : "";
  const updateError = typeof updateMeta.lastError === "string" && updateMeta.lastError ? updateMeta.lastError : null;
  const pendingMatchesCurrent =
    Boolean(row.pending_update_job_id) && row.pending_update_sdk_build === sdkBuildCurrent;
  const updateAvailable = isSdkDevice && (row.agent_version ?? "") !== sdkBuildCurrent;
  let updateState: PublicDevice["updateState"] = "up_to_date";
  if (isSdkDevice) {
    if (updateStateRaw === "building") {
      updateState = "building";
    } else if (updateAvailable && pendingMatchesCurrent) {
      updateState = "ready";
    } else if (updateAvailable && updateStateRaw === "error") {
      updateState = "error";
    } else if (updateAvailable) {
      updateState = "outdated";
    }
  }
  const hasPkg = Boolean(
    (row.host_package && row.host_package.trim()) ||
    (typeof updateMeta.packageName === "string" && updateMeta.packageName.trim()) ||
    (typeof updateMeta.lastJobId === "string" && updateMeta.lastJobId.trim()),
  );
  const canAutoRebuild = isSdkDevice && Boolean(row.token_enc) && hasPkg;

  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    tokenPrefix: row.token_prefix,
    createdAt: iso(row.created_at) ?? new Date().toISOString(),
    revoked: Boolean(row.revoked_at),
    online: !row.revoked_at && isOnline(row.last_heartbeat_at),
    lastHeartbeatAt: iso(row.last_heartbeat_at),
    batteryPercent: row.battery_percent,
    charging: row.charging,
    networkType: row.network_type,
    networkDetail: row.network_detail,
    ipAddress: row.ip_address ?? null,
    storageFreeMb: row.storage_free_mb,
    storageTotalMb: row.storage_total_mb,
    model: row.model,
    osName: row.os_name,
    osVersion: row.os_version,
    activeApp: row.active_app,
    appsCount: row.apps_count,
    appsSummary: row.apps_summary,
    clipboardText: row.clipboard_text,
    p2pEndpoint: row.p2p_endpoint ?? null,
    capabilities,
    agentVersion: row.agent_version ?? null,
    simulatorEnabled: Boolean(row.simulator_enabled),
    platform,
    bridgeId: row.bridge_id ?? null,
    targetId: row.target_id ?? null,
    companion: row.companion ?? null,
    screenshotFileId: row.screenshot_file_id ?? null,
    screenWidth: row.screen_width ?? null,
    screenHeight: row.screen_height ?? null,
    ramFreeMb: row.ram_free_mb ?? null,
    ramTotalMb: row.ram_total_mb ?? null,
    batteryTempC: row.battery_temp_c == null ? null : Number(row.battery_temp_c),
    badge: deviceBadge(row),
    hostPackage: row.host_package ?? null,
    autoUpdate: row.auto_update !== false,
    sdkBuildCurrent,
    updateAvailable,
    pendingUpdateJobId: pendingMatchesCurrent ? row.pending_update_job_id : null,
    pendingUpdateSdkBuild: pendingMatchesCurrent ? row.pending_update_sdk_build : null,
    updateState,
    updateError,
    canAutoRebuild,
  };
}

export function toPublicFile(row: FileRow): PublicFile {
  return {
    id: row.id,
    deviceId: row.device_id,
    name: row.name,
    mime: row.mime,
    sizeBytes: row.size_bytes,
    createdAt: iso(row.created_at) ?? new Date().toISOString(),
  };
}

export function toPublicCommand(row: CommandRow): PublicCommand {
  return {
    id: row.id,
    deviceId: row.device_id,
    type: row.type,
    payload: parseJsonField(row.payload),
    status: row.status,
    createdAt: iso(row.created_at) ?? new Date().toISOString(),
    startedAt: iso(row.started_at),
    finishedAt: iso(row.finished_at),
    exitCode: row.exit_code,
    stdout: row.stdout,
    stderr: row.stderr,
    resultPayload: row.result_payload == null ? null : parseJsonField(row.result_payload),
  };
}

export function toPublicEvent(row: EventRow): PublicEvent {
  return {
    id: row.id,
    deviceId: row.device_id,
    kind: row.kind,
    title: row.title,
    body: row.body,
    payload: parseJsonField(row.payload),
    createdAt: iso(row.created_at) ?? new Date().toISOString(),
  };
}

export async function listDevices(
  ownerKey: string,
  options: { includeSimulator?: boolean } = {},
): Promise<DeviceRow[]> {
  if (options.includeSimulator) {
    return sql<DeviceRow>(
      `select * from devices where user_id = $1 and revoked_at is null order by created_at desc`,
      [ownerKey],
    );
  }
  return sql<DeviceRow>(
    `select * from devices where user_id = $1 and revoked_at is null and kind <> 'simulator' order by created_at desc`,
    [ownerKey],
  );
}

export async function getOwnedDevice(ownerKey: string, id: string): Promise<DeviceRow | null> {
  const rows = await sql<DeviceRow>(
    `select * from devices where id = $1 and user_id = $2 and revoked_at is null`,
    [id, ownerKey],
  );
  return rows[0] ?? null;
}

export async function getDeviceByToken(token: string): Promise<DeviceRow | null> {
  const rows = await sql<DeviceRow>(
    `select * from devices where token_hash = $1 and revoked_at is null`,
    [hashToken(token)],
  );
  return rows[0] ?? null;
}

export async function createDevice(
  ownerKey: string,
  name: string,
  kind: "phone" | "simulator" | "bridge",
  platform = kind === "bridge" ? "bridge" : "android",
): Promise<{ device: DeviceRow; token: string }> {
  const count = await sql<{ n: string | number }>(
    `select count(*)::int as n from devices where user_id = $1 and revoked_at is null and kind <> 'target'`,
    [ownerKey],
  );
  if (Number(count[0]?.n ?? 0) >= MAX_DEVICES) {
    throw new Error("Достигнут лимит устройств");
  }
  const { token, hash, prefix } = newDeviceToken();
  const tokenEnc = encryptDeviceSecret(token);
  const id = newId("dev");
  const rows = await sql<DeviceRow>(
    `insert into devices (id, owner_key, user_id, name, kind, token_hash, token_prefix, token_enc, simulator_enabled, platform)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     returning *`,
    [id, `user:${ownerKey}`, ownerKey, name, kind, hash, prefix, tokenEnc, kind === "simulator", platform],
  );
  emitUserUpdate(ownerKey);
  return { device: rows[0], token };
}

export async function renameDevice(ownerKey: string, id: string, name: string): Promise<DeviceRow | null> {
  const rows = await sql<DeviceRow>(
    `update devices set name = $3
     where id = $1 and user_id = $2 and revoked_at is null
     returning *`,
    [id, ownerKey, name],
  );
  if (rows[0]) emitUserUpdate(ownerKey);
  return rows[0] ?? null;
}

export async function setDeviceAutoUpdate(
  ownerKey: string,
  id: string,
  enabled: boolean,
): Promise<DeviceRow | null> {
  const rows = await sql<DeviceRow>(
    `update devices set auto_update = $3
     where id = $1 and user_id = $2 and revoked_at is null
     returning *`,
    [id, ownerKey, enabled],
  );
  if (rows[0]) emitUserUpdate(ownerKey);
  return rows[0] ?? null;
}

export async function saveDeviceUpdateMeta(
  deviceId: string,
  patch: Record<string, unknown>,
): Promise<void> {
  const rows = await sql<{ user_id: string | null }>(
    `update devices
     set update_config_json = coalesce(update_config_json, '{}'::jsonb) || $2::jsonb
     where id = $1
     returning user_id`,
    [deviceId, JSON.stringify(patch)],
  );
  if (rows[0]?.user_id) emitUserUpdate(rows[0].user_id);
}

export async function setDevicePendingUpdate(
  deviceId: string,
  jobId: string | null,
  sdkBuild: string | null,
): Promise<void> {
  const rows = await sql<{ user_id: string | null }>(
    `update devices
     set pending_update_job_id = $2,
         pending_update_sdk_build = $3
     where id = $1
     returning user_id`,
    [deviceId, jobId, sdkBuild],
  );
  if (rows[0]?.user_id) emitUserUpdate(rows[0].user_id);
}

export async function revokeDevice(ownerKey: string, id: string): Promise<boolean> {
  const rows = await sql<{ id: string }>(
    `update devices set revoked_at = now(), simulator_enabled = false
     where id = $1 and user_id = $2 and revoked_at is null
     returning id`,
    [id, ownerKey],
  );
  if (rows.length > 0) emitUserUpdate(ownerKey);
  return rows.length > 0;
}

async function purgeDevice(ownerKey: string, id: string): Promise<void> {
  await sql(`delete from transfer_files where device_id = $1 and user_id = $2`, [id, ownerKey]);
  await sql(`delete from events where device_id = $1 and user_id = $2`, [id, ownerKey]);
  await sql(`delete from commands where device_id = $1 and user_id = $2`, [id, ownerKey]);
  await sql(`delete from devices where id = $1 and user_id = $2`, [id, ownerKey]);
}

export async function deleteDevice(ownerKey: string, id: string): Promise<boolean> {
  const device = await getOwnedDevice(ownerKey, id);
  if (!device) return false;
  if (device.kind === "bridge") {
    const children = await sql<{ id: string }>(
      `select id from devices where user_id = $1 and bridge_id = $2`,
      [ownerKey, id],
    );
    for (const child of children) await purgeDevice(ownerKey, child.id);
  }
  await purgeDevice(ownerKey, id);
  emitUserUpdate(ownerKey);
  return true;
}

export async function rotateDeviceToken(
  ownerKey: string,
  id: string,
): Promise<{ device: DeviceRow; token: string } | null> {
  const { token, hash, prefix } = newDeviceToken();
  const tokenEnc = encryptDeviceSecret(token);
  const rows = await sql<DeviceRow>(
    `update devices set token_hash = $3, token_prefix = $4, token_enc = $5
     where id = $1 and user_id = $2 and revoked_at is null
     returning *`,
    [id, ownerKey, hash, prefix, tokenEnc],
  );
  if (!rows[0]) return null;
  return { device: rows[0], token };
}

export async function applyHeartbeat(
  deviceId: string,
  data: {
    batteryPercent: number | null;
    charging: boolean | null;
    networkType: string | null;
    networkDetail: string | null;
    storageFreeMb: number | null;
    storageTotalMb: number | null;
    model: string | null;
    osName: string | null;
    osVersion: string | null;
    activeApp: string | null;
    appsCount: number | null;
    appsSummary: string | null;
    clipboardText: string | null;
    ipAddress?: string | null;
    capabilities?: string | null;
    agentVersion?: string | null;
    screenWidth?: number | null;
    screenHeight?: number | null;
    ramFreeMb?: number | null;
    ramTotalMb?: number | null;
    batteryTempC?: number | null;
    p2pEndpoint?: string | null;
    hostPackage?: string | null;
    rawToken?: string | null;
  },
): Promise<void> {
  const safeP2p =
    data.p2pEndpoint && /^https?:\/\/[^\s/]+(?::\d+)?$/i.test(data.p2pEndpoint.trim())
      ? data.p2pEndpoint.trim().replace(/\/+$/, "")
      : null;
  const safeHostPkg =
    data.hostPackage && /^[a-zA-Z0-9._]{2,180}$/.test(data.hostPackage.trim())
      ? data.hostPackage.trim()
      : null;
  const tokenEncFallback = data.rawToken ? encryptDeviceSecret(data.rawToken) : null;
  const rows = await sql<{ user_id: string | null }>(
    `update devices set
      last_heartbeat_at = now(),
      battery_percent = coalesce($2, battery_percent),
      charging = coalesce($3, charging),
      network_type = coalesce($4, network_type),
      network_detail = coalesce($5, network_detail),
      storage_free_mb = coalesce($6, storage_free_mb),
      storage_total_mb = coalesce($7, storage_total_mb),
      model = coalesce($8, model),
      os_name = coalesce($9, os_name),
      os_version = coalesce($10, os_version),
      active_app = coalesce($11, active_app),
      apps_count = coalesce($12, apps_count),
      apps_summary = coalesce($13, apps_summary),
      clipboard_text = coalesce($14, clipboard_text),
      ip_address = coalesce($15, ip_address),
      capabilities = coalesce($16, capabilities),
      agent_version = coalesce($17, agent_version),
      screen_width = coalesce($18, screen_width),
      screen_height = coalesce($19, screen_height),
      ram_free_mb = coalesce($20, ram_free_mb),
      ram_total_mb = coalesce($21, ram_total_mb),
      battery_temp_c = coalesce($22, battery_temp_c),
      p2p_endpoint = coalesce($23, p2p_endpoint),
      host_package = coalesce($24, host_package),
      token_enc = case when coalesce(token_enc, '') = '' and nullif($25::text, '') is not null then $25::text else token_enc end
     where id = $1
     returning user_id`,
    [
      deviceId,
      data.batteryPercent,
      data.charging,
      data.networkType,
      data.networkDetail,
      data.storageFreeMb,
      data.storageTotalMb,
      data.model,
      data.osName,
      data.osVersion,
      data.activeApp,
      data.appsCount,
      data.appsSummary,
      data.clipboardText,
      data.ipAddress ?? null,
      data.capabilities ?? null,
      data.agentVersion ?? null,
      data.screenWidth ?? null,
      data.screenHeight ?? null,
      data.ramFreeMb ?? null,
      data.ramTotalMb ?? null,
      data.batteryTempC ?? null,
      safeP2p,
      safeHostPkg,
      tokenEncFallback,
    ],
  );
  emitUserUpdate(rows[0]?.user_id);
}

export async function updateDeviceP2pEndpoint(
  ownerKey: string,
  deviceId: string,
  endpoint: string | null,
): Promise<boolean> {
  const clean = endpoint && /^https?:\/\/[^\s/]+(?::\d+)?$/i.test(endpoint.trim())
    ? endpoint.trim().replace(/\/+$/, "")
    : null;
  const rows = await sql<{ id: string }>(
    `update devices set p2p_endpoint = $3 where id = $1 and user_id = $2 and p2p_endpoint is distinct from $3 returning id`,
    [deviceId, ownerKey, clean],
  );
  if (rows.length > 0) emitUserUpdate(ownerKey);
  return rows.length > 0;
}

export async function completeCommandDirect(
  commandId: string,
  result: {
    exitCode: number;
    stdout: string;
    stderr: string;
    payload: Record<string, unknown>;
  },
): Promise<CommandRow | null> {
  const status: CommandStatus = result.exitCode === 0 ? "completed" : "failed";
  const rows = await sql<CommandRow>(
    `update commands
     set status = $2,
         started_at = coalesce(started_at, now()),
         finished_at = now(),
         exit_code = $3,
         stdout = $4,
         stderr = $5,
         result_payload = $6::jsonb
     where id = $1
     returning *`,
    [
      commandId,
      status,
      result.exitCode,
      clip(result.stdout, MAX_OUTPUT),
      clip(result.stderr, MAX_OUTPUT),
      JSON.stringify(result.payload),
    ],
  );
  const row = rows[0] ?? null;
  if (row) {
    const fileId = typeof result.payload.fileId === "string" ? result.payload.fileId.trim() : "";
    const hasClipboard =
      row.type === "clipboard_get" ||
      result.payload.text !== undefined ||
      result.payload.clipboard !== undefined;
    if (row.type === "screenshot" && fileId) {
      await sql(
        `update devices set last_heartbeat_at = now(), screenshot_file_id = $2 where id = $1`,
        [row.device_id, fileId],
      );
    } else if (hasClipboard) {
      const clipText = String(result.payload.text ?? result.payload.clipboard ?? "").slice(0, 8000);
      await sql(
        `update devices set last_heartbeat_at = now(), clipboard_text = $2 where id = $1`,
        [row.device_id, clipText],
      );
    } else {
      await sql(`update devices set last_heartbeat_at = now() where id = $1`, [row.device_id]);
    }
    if (row.user_id) emitUserUpdate(row.user_id);
    if (row.user_id && !row.scenario_run_id) {
      void import("./scenario-engine").then((mod) => mod.onCommandFinished(row)).catch(() => undefined);
    }
  }
  return row;
}

export async function enqueueCommand(
  ownerKey: string,
  deviceId: string,
  type: string,
  payload: Record<string, unknown>,
  scenarioRunId?: string | null,
): Promise<CommandRow> {
  const [queued, targetRows] = await Promise.all([
    sql<{ n: string | number }>(
      `select count(*)::int as n from commands where device_id = $1 and status in ('queued', 'running')`,
      [deviceId],
    ),
    sql<{ bridge_id: string | null }>(`select bridge_id from devices where id = $1`, [deviceId]),
  ]);
  if (Number(queued[0]?.n ?? 0) >= MAX_QUEUED) {
    throw new Error("Очередь команд переполнена");
  }
  const id = newId("cmd");
  const rows = await sql<CommandRow>(
    `insert into commands (id, device_id, owner_key, user_id, type, payload, status, scenario_run_id)
     values ($1, $2, $3, $4, $5, $6::jsonb, 'queued', $7)
     returning *`,
    [id, deviceId, `user:${ownerKey}`, ownerKey, type, JSON.stringify(payload), scenarioRunId ?? null],
  );
  emitCommandQueued(deviceId, targetRows[0]?.bridge_id ?? null);
  emitUserUpdate(ownerKey);
  return rows[0];
}

export async function cancelCommand(
  ownerKey: string,
  deviceId: string,
  commandId: string,
): Promise<CommandRow | null> {
  const rows = await sql<CommandRow>(
    `update commands
     set status = 'failed',
         finished_at = now(),
         exit_code = 130,
         stderr = 'Отменено пользователем'
     where id = $1 and device_id = $2 and user_id = $3 and status in ('queued', 'running')
     returning *`,
    [commandId, deviceId, ownerKey],
  );
  if (rows[0]) emitUserUpdate(ownerKey);
  return rows[0] ?? null;
}

export async function listCommands(ownerKey: string, deviceId: string, limit = 40): Promise<CommandRow[]> {
  await expireStaleCommands();
  return sql<CommandRow>(
    `select * from commands where user_id = $1 and device_id = $2 order by created_at desc limit $3`,
    [ownerKey, deviceId, limit],
  );
}

export async function getOwnedCommand(ownerKey: string, id: string): Promise<CommandRow | null> {
  const rows = await sql<CommandRow>(`select * from commands where id = $1 and user_id = $2`, [id, ownerKey]);
  return rows[0] ?? null;
}

export async function claimNextCommand(deviceId: string): Promise<CommandRow | null> {
  await expireStaleCommands();
  const rows = await sql<CommandRow>(
    `update commands
     set status = 'running', started_at = now()
     where id = (
       select id from commands
       where device_id = $1 and status = 'queued'
       order by created_at asc
       limit 1
     )
     and status = 'queued'
     returning *`,
    [deviceId],
  );
  if (rows[0]) emitUserUpdate(rows[0].user_id);
  return rows[0] ?? null;
}

export async function claimNextBridgeCommand(bridgeId: string): Promise<CommandRow | null> {
  await expireStaleCommands();
  const rows = await sql<CommandRow>(
    `update commands
     set status = 'running', started_at = now()
     where id = (
       select c.id from commands c
       join devices d on d.id = c.device_id
       where c.status = 'queued'
         and d.revoked_at is null
         and d.user_id = (select user_id from devices where id = $1)
         and (
           c.device_id = $1
           or (
             d.bridge_id = $1
             and d.last_heartbeat_at is not null
             and d.last_heartbeat_at > now() - interval '90 seconds'
           )
         )
       order by c.created_at asc
       limit 1
     )
     and status = 'queued'
     returning *`,
    [bridgeId],
  );
  if (rows[0]) emitUserUpdate(rows[0].user_id);
  return rows[0] ?? null;
}

export async function finishCommand(
  deviceId: string,
  commandId: string,
  result: {
    exitCode: number;
    stdout: string;
    stderr: string;
    payload: Record<string, unknown>;
  },
): Promise<CommandRow | null> {
  const status: CommandStatus = result.exitCode === 0 ? "completed" : "failed";
  const rows = await sql<CommandRow>(
    `update commands
     set status = $3,
         finished_at = now(),
         exit_code = $4,
         stdout = $5,
         stderr = $6,
         result_payload = $7::jsonb
     where id = $1 and device_id = $2 and status in ('queued', 'running')
     returning *`,
    [
      commandId,
      deviceId,
      status,
      result.exitCode,
      clip(result.stdout, MAX_OUTPUT),
      clip(result.stderr, MAX_OUTPUT),
      JSON.stringify(result.payload),
    ],
  );
  if (rows[0]) {
    emitUserUpdate(rows[0].user_id);
    if (!rows[0].scenario_run_id) {
      void import("./scenario-engine").then((mod) => mod.onCommandFinished(rows[0]!)).catch(() => undefined);
    }
  }
  return rows[0] ?? null;
}

export async function finishCommandForActor(
  actor: DeviceRow,
  commandId: string,
  result: {
    exitCode: number;
    stdout: string;
    stderr: string;
    payload: Record<string, unknown>;
  },
): Promise<CommandRow | null> {
  const status: CommandStatus = result.exitCode === 0 ? "completed" : "failed";
  const rows = await sql<CommandRow>(
    `update commands
     set status = $3,
         finished_at = now(),
         exit_code = $4,
         stdout = $5,
         stderr = $6,
         result_payload = $7::jsonb
     where id = $1
       and status in ('queued', 'running')
       and (
         device_id = $2
         or device_id in (select id from devices where bridge_id = $2 and user_id = $8)
       )
     returning *`,
    [
      commandId,
      actor.id,
      status,
      result.exitCode,
      clip(result.stdout, MAX_OUTPUT),
      clip(result.stderr, MAX_OUTPUT),
      JSON.stringify(result.payload),
      actor.user_id,
    ],
  );
  if (rows[0]) {
    emitUserUpdate(rows[0].user_id);
    if (!rows[0].scenario_run_id) {
      void import("./scenario-engine").then((mod) => mod.onCommandFinished(rows[0]!)).catch(() => undefined);
    }
  }
  return rows[0] ?? null;
}

export async function insertEvent(
  ownerKey: string,
  deviceId: string,
  kind: string,
  title: string | null,
  body: string | null,
  payload: Record<string, unknown>,
): Promise<EventRow> {
  const id = newId("evt");
  const rows = await sql<EventRow>(
    `insert into events (id, device_id, owner_key, user_id, kind, title, body, payload)
     values ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)
     returning *`,
    [id, deviceId, `user:${ownerKey}`, ownerKey, kind, title, body, JSON.stringify(payload)],
  );
  await sql(
    `delete from events where device_id = $1 and id not in (
       select id from events where device_id = $1 order by created_at desc limit 200
     )`,
    [deviceId],
  );
  emitUserUpdate(ownerKey);
  if (kind === "notification") {
    void import("./scenario-engine").then((mod) => mod.onNotification(rows[0])).catch(() => undefined);
  } else if (kind === "clipboard") {
    void import("./scenario-engine").then((mod) => mod.onClipboardEvent(rows[0])).catch(() => undefined);
  }
  return rows[0];
}

export async function listEvents(ownerKey: string, deviceId: string, limit = 40): Promise<EventRow[]> {
  return sql<EventRow>(
    `select * from events where user_id = $1 and device_id = $2 order by created_at desc limit $3`,
    [ownerKey, deviceId, limit],
  );
}

export async function setSimulatorEnabled(ownerKey: string, id: string, enabled: boolean): Promise<DeviceRow | null> {
  const rows = await sql<DeviceRow>(
    `update devices set simulator_enabled = $3
     where id = $1 and user_id = $2 and revoked_at is null and kind = 'simulator'
     returning *`,
    [id, ownerKey, enabled],
  );
  return rows[0] ?? null;
}

export async function findSimulator(ownerKey: string): Promise<DeviceRow | null> {
  const rows = await sql<DeviceRow>(
    `select * from devices
     where user_id = $1 and kind = 'simulator' and revoked_at is null
     order by created_at desc limit 1`,
    [ownerKey],
  );
  return rows[0] ?? null;
}

export async function setClipboard(deviceId: string, text: string): Promise<void> {
  await sql(`update devices set clipboard_text = $2 where id = $1`, [deviceId, clip(text, 8000)]);
}

export const MAX_FILE_BYTES = 1_500_000;
export const MAX_SCREENSHOT_BYTES = 4_000_000;
export const MAX_PACKAGE_BYTES = 8_000_000;
const MAX_FILES_PER_DEVICE = 50;

export async function saveFile(
  ownerKey: string,
  deviceId: string,
  name: string,
  mime: string | null,
  content: Buffer,
): Promise<FileRow> {
  if (content.length === 0) throw new Error("Пустой файл");
  const packageFile = /\.(apk|ipa)$/i.test(name);
  const imageFile = !packageFile && (Boolean(mime?.startsWith("image/")) || /\.(png|jpe?g|webp)$/i.test(name));
  const limit = packageFile ? MAX_PACKAGE_BYTES : imageFile ? MAX_SCREENSHOT_BYTES : MAX_FILE_BYTES;
  if (content.length > limit) {
    throw new Error(packageFile ? "Пакет больше 8 МБ" : imageFile ? "Изображение больше 4 МБ" : "Файл больше 1,5 МБ");
  }
  const ttlCutoff = new Date(Date.now() - FILE_TTL_DAYS * 24 * 60 * 60 * 1000).toISOString();
  await sql(
    `delete from transfer_files
     where device_id = $1
       and created_at < $2
       and id <> coalesce((select screenshot_file_id from devices where id = $1), '')`,
    [deviceId, ttlCutoff],
  );
  const id = newId("file");
  const rows = await sql<FileRow>(
    `insert into transfer_files (id, owner_key, user_id, device_id, name, mime, size_bytes, content_b64)
     values ($1, $2, $3, $4, $5, $6, $7, $8)
     returning id, owner_key, user_id, device_id, name, mime, size_bytes, content_b64, created_at`,
    [id, `user:${ownerKey}`, ownerKey, deviceId, clip(name, 180) || "file", mime, content.length, content.toString("base64")],
  );
  await sql(
    `delete from transfer_files
     where device_id = $1
       and id <> coalesce((select screenshot_file_id from devices where id = $1), '')
       and id not in (
         select id from transfer_files
         where device_id = $1
         order by created_at desc
         limit $2
       )`,
    [deviceId, MAX_FILES_PER_DEVICE],
  );
  emitUserUpdate(ownerKey);
  return rows[0];
}

export async function listFiles(ownerKey: string, deviceId: string): Promise<FileRow[]> {
  return sql<FileRow>(
    `select id, owner_key, user_id, device_id, name, mime, size_bytes, '' as content_b64, created_at
     from transfer_files where user_id = $1 and device_id = $2
     order by created_at desc limit 20`,
    [ownerKey, deviceId],
  );
}

export async function getOwnedFile(ownerKey: string, id: string): Promise<FileRow | null> {
  const rows = await sql<FileRow>(`select * from transfer_files where id = $1 and user_id = $2`, [id, ownerKey]);
  return rows[0] ?? null;
}

export async function getDeviceFile(deviceId: string, id: string): Promise<FileRow | null> {
  const rows = await sql<FileRow>(`select * from transfer_files where id = $1 and device_id = $2`, [id, deviceId]);
  return rows[0] ?? null;
}

export async function getFileForActor(actor: DeviceRow, id: string): Promise<FileRow | null> {
  const rows = await sql<FileRow>(
    `select * from transfer_files
     where id = $1 and user_id = $2
       and (
         device_id = $3
         or device_id in (select id from devices where bridge_id = $3 and user_id = $2)
       )`,
    [id, actor.user_id, actor.id],
  );
  return rows[0] ?? null;
}

export async function deviceForActor(actor: DeviceRow, deviceId: string): Promise<DeviceRow | null> {
  if (actor.id === deviceId) return actor;
  if (actor.kind !== "bridge") return null;
  const rows = await sql<DeviceRow>(
    `select * from devices where id = $1 and bridge_id = $2 and user_id = $3 and revoked_at is null`,
    [deviceId, actor.id, actor.user_id],
  );
  return rows[0] ?? null;
}

export async function setScreenshot(deviceId: string, fileId: string): Promise<void> {
  const rows = await sql<{ user_id: string | null }>(
    `update devices set screenshot_file_id = $2 where id = $1 returning user_id`,
    [deviceId, fileId],
  );
  if (rows[0]?.user_id) emitUserUpdate(rows[0].user_id);
}

export type BridgeTarget = {
  targetId: string;
  name: string;
  platform: "ios" | "adb";
  model: string | null;
  osName: string | null;
  osVersion: string | null;
  state: string | null;
  companion: string | null;
  online: boolean;
};

export async function syncBridgeTargets(bridge: DeviceRow, targets: BridgeTarget[]): Promise<DeviceRow[]> {
  const seen = new Set<string>();
  const saved: DeviceRow[] = [];
  for (const target of targets.slice(0, 20)) {
    const targetId = target.targetId.trim().slice(0, 120);
    if (!targetId) continue;
    seen.add(targetId);
    const existing = await sql<DeviceRow>(
      `select * from devices where user_id = $1 and bridge_id = $2 and target_id = $3 and revoked_at is null`,
      [bridge.user_id, bridge.id, targetId],
    );
    const online = target.online;
    if (existing[0]) {
      const rows = await sql<DeviceRow>(
        `update devices set
           name = coalesce(nullif($3, ''), name),
           platform = $4,
           model = coalesce($5, model),
           os_name = coalesce($6, os_name),
           os_version = coalesce($7, os_version),
           companion = $8,
           network_detail = $9,
           last_heartbeat_at = case when $10 then now() else null end
         where id = $1 and user_id = $2
         returning *`,
        [
          existing[0].id,
          bridge.user_id,
          target.name.slice(0, 80),
          target.platform,
          target.model,
          target.osName,
          target.osVersion,
          target.companion,
          target.state,
          online,
        ],
      );
      if (!online) await failRunningCommands(existing[0].id, "устройство отключено");
      if (rows[0]) saved.push(rows[0]);
      continue;
    }
    const { hash, prefix } = newDeviceToken();
    const id = newId("dev");
    const rows = await sql<DeviceRow>(
      `insert into devices (
         id, owner_key, user_id, name, kind, token_hash, token_prefix, simulator_enabled, platform,
         bridge_id, target_id, companion, model, os_name, os_version, network_detail, last_heartbeat_at
       ) values ($1,$2,$3,$4,'target',$5,$6,false,$7,$8,$9,$10,$11,$12,$13,$14, case when $15 then now() else null end)
       returning *`,
      [
        id,
        bridge.owner_key,
        bridge.user_id,
        target.name.slice(0, 80) || targetId,
        hash,
        prefix,
        target.platform,
        bridge.id,
        targetId,
        target.companion,
        target.model,
        target.osName,
        target.osVersion,
        target.state,
        online,
      ],
    );
    if (rows[0]) saved.push(rows[0]);
  }
  const known = await sql<DeviceRow>(
    `select * from devices where user_id = $1 and bridge_id = $2 and revoked_at is null`,
    [bridge.user_id, bridge.id],
  );
  for (const row of known) {
    if (row.target_id && !seen.has(row.target_id)) {
      await sql(`update devices set last_heartbeat_at = null where id = $1`, [row.id]);
      await failRunningCommands(row.id, "устройство отключено");
    }
  }
  emitUserUpdate(bridge.user_id);
  return saved;
}

export async function failRunningCommands(deviceId: string, reason: string): Promise<void> {
  const rows = await sql<{ user_id: string | null }>(
    `update commands
     set status = 'failed', finished_at = now(), exit_code = 1, stderr = $2
     where device_id = $1 and status = 'running'
     returning user_id`,
    [deviceId, reason],
  );
  const users = new Set<string>();
  for (const row of rows) {
    if (row.user_id) users.add(row.user_id);
  }
  for (const userId of users) {
    emitUserUpdate(userId);
  }
}

export async function findLocalBridge(ownerKey: string): Promise<DeviceRow | null> {
  const rows = await sql<DeviceRow>(
    `select * from devices
     where user_id = $1 and kind = 'bridge' and platform = 'local' and revoked_at is null
     order by created_at desc limit 1`,
    [ownerKey],
  );
  return rows[0] ?? null;
}

export async function getDevice(id: string): Promise<DeviceRow | null> {
  const rows = await sql<DeviceRow>(`select * from devices where id = $1 and revoked_at is null`, [id]);
  return rows[0] ?? null;
}
