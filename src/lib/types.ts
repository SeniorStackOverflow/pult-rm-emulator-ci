export const COMMAND_TYPES = [
  "ping",
  "launch_app",
  "list_apps",
  "install_app",
  "open_url",
  "clipboard_get",
  "clipboard_set",
  "notify",
  "vibrate",
  "ring",
  "shell",
  "sms_list",
  "sms_send",
  "notifications_list",
  "file_list",
  "file_download",
  "file_upload",
  "file_write",
  "terminate_app",
  "clear_app_data",
  "uninstall_app",
  "input",
  "screenshot",
  "list_targets",
  "shizuku_status",
  "shizuku_request",
  "request_permissions",
  "ui_tree",
  "self_update",
  "stream_start",
] as const;

export type CommandType = (typeof COMMAND_TYPES)[number];
export type CommandStatus = "queued" | "running" | "completed" | "failed";
export type EventKind = "clipboard" | "file" | "notification" | "system";

export type DeviceRow = {
  id: string;
  owner_key: string;
  user_id: string | null;
  name: string;
  kind: string;
  token_hash: string;
  token_prefix: string;
  created_at: string | Date;
  revoked_at: string | Date | null;
  last_heartbeat_at: string | Date | null;
  battery_percent: number | null;
  charging: boolean | null;
  network_type: string | null;
  network_detail: string | null;
  storage_free_mb: number | null;
  storage_total_mb: number | null;
  model: string | null;
  os_name: string | null;
  os_version: string | null;
  active_app: string | null;
  apps_count: number | null;
  apps_summary: string | null;
  clipboard_text: string | null;
  simulator_enabled: boolean;
  ip_address: string | null;
  capabilities: string | null;
  agent_version: string | null;
  platform: string | null;
  bridge_id: string | null;
  target_id: string | null;
  companion: string | null;
  screenshot_file_id: string | null;
  screen_width: number | null;
  screen_height: number | null;
  ram_free_mb: number | null;
  ram_total_mb: number | null;
  battery_temp_c: number | null;
  p2p_endpoint: string | null;
  scenario_seen_online?: boolean | null;
  scenario_battery?: number | null;
  scenario_charging?: boolean | null;
  scenario_network?: string | null;
  scenario_app?: string | null;
  host_package: string | null;
  auto_update: boolean;
  token_enc: string | null;
  update_config_json: Record<string, unknown> | string | null;
  pending_update_job_id: string | null;
  pending_update_sdk_build: string | null;
};

export type CommandRow = {
  id: string;
  device_id: string;
  owner_key: string;
  user_id: string | null;
  type: string;
  payload: Record<string, unknown> | string;
  status: CommandStatus;
  created_at: string | Date;
  started_at: string | Date | null;
  finished_at: string | Date | null;
  exit_code: number | null;
  stdout: string | null;
  stderr: string | null;
  result_payload: Record<string, unknown> | string | null;
  scenario_run_id?: string | null;
};

export type EventRow = {
  id: string;
  device_id: string;
  owner_key: string;
  user_id: string | null;
  kind: string;
  title: string | null;
  body: string | null;
  payload: Record<string, unknown> | string;
  created_at: string | Date;
};

export type FileRow = {
  id: string;
  owner_key: string;
  user_id: string | null;
  device_id: string;
  name: string;
  mime: string | null;
  size_bytes: number;
  content_b64: string;
  created_at: string | Date;
};

export type PublicDevice = {
  id: string;
  name: string;
  kind: string;
  tokenPrefix: string;
  createdAt: string;
  revoked: boolean;
  online: boolean;
  lastHeartbeatAt: string | null;
  batteryPercent: number | null;
  charging: boolean | null;
  networkType: string | null;
  networkDetail: string | null;
  ipAddress: string | null;
  storageFreeMb: number | null;
  storageTotalMb: number | null;
  model: string | null;
  osName: string | null;
  osVersion: string | null;
  activeApp: string | null;
  appsCount: number | null;
  appsSummary: string | null;
  clipboardText: string | null;
  p2pEndpoint: string | null;
  capabilities: string[];
  agentVersion: string | null;
  simulatorEnabled: boolean;
  platform: string;
  bridgeId: string | null;
  targetId: string | null;
  companion: string | null;
  screenshotFileId: string | null;
  screenWidth: number | null;
  screenHeight: number | null;
  ramFreeMb: number | null;
  ramTotalMb: number | null;
  batteryTempC: number | null;
  badge: string;
  hostPackage: string | null;
  autoUpdate: boolean;
  sdkBuildCurrent: string;
  updateAvailable: boolean;
  pendingUpdateJobId: string | null;
  pendingUpdateSdkBuild: string | null;
  updateState: "up_to_date" | "outdated" | "building" | "ready" | "error";
  updateError: string | null;
  canAutoRebuild: boolean;
};

export type PublicCommand = {
  id: string;
  deviceId: string;
  type: string;
  payload: Record<string, unknown>;
  status: CommandStatus;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  exitCode: number | null;
  stdout: string | null;
  stderr: string | null;
  resultPayload: Record<string, unknown> | null;
};

export type PublicEvent = {
  id: string;
  deviceId: string;
  kind: string;
  title: string | null;
  body: string | null;
  payload: Record<string, unknown>;
  createdAt: string;
};

export type PublicFile = {
  id: string;
  deviceId: string;
  name: string;
  mime: string | null;
  sizeBytes: number;
  createdAt: string;
};
