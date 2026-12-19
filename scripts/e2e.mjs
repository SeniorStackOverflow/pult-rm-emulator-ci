const base = process.env.PULT_URL || "http://127.0.0.1:3000";
const password = process.env.PULT_LOCAL_PANEL_PASSWORD || "";
let cookie = "";

async function login() {
  const local = password || (await import("node:fs/promises").then((fs) => fs.readFile("/tmp/pult-local-panel-password", "utf8")).catch(() => ""));
  const response = await fetch(base + "/api/panel/login", {
    method: "POST",
    headers: { "content-type": "application/json", "x-pult-panel": "1" },
    body: JSON.stringify({ username: "owner", password: local.trim() }),
  });
  if (!response.ok) throw new Error("login failed");
  cookie = (response.headers.get("set-cookie") || "").split(";")[0];
}

await login();
const existing = await req("/api/panel/devices");
for (const device of existing.devices || []) {
  if (device.kind === "target") continue;
  await req("/api/panel/devices/" + device.id, { method: "DELETE" });
}

async function req(path, init = {}) {
  const headers = Object.assign({ cookie, "x-pult-panel": "1" }, init.headers || {});
  const response = await fetch(base + path, { ...init, headers });
  const text = await response.text();
  let data = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { raw: text };
  }
  if (!response.ok) {
    throw new Error(`${path} -> ${response.status} ${text}`);
  }
  return data;
}

function assert(cond, message) {
  if (!cond) throw new Error(message);
}

const created = await req("/api/panel/devices", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ name: "E2E Phone" }),
});
assert(created.token && created.device?.id, "device token missing");
const token = created.token;
const deviceId = created.device.id;
const auth = { authorization: `Bearer ${token}`, "content-type": "application/json" };

const listed = await req("/api/panel/devices");
assert(listed.devices.some((item) => item.id === deviceId), "created device missing from list");
assert(listed.devices.every((item) => item.kind !== "simulator"), "simulator leaked into main device list");

await req("/api/device/heartbeat", {
  method: "POST",
  headers: auth,
  body: JSON.stringify({
    battery: { percent: 77, charging: true },
    network: { type: "wifi", ssid: "Lab", ip: "192.168.1.20" },
    storage: { freeMb: 1000, totalMb: 8000 },
    model: "E2E Device",
    os: { name: "Android", version: "15" },
    activeApp: "com.example.app",
    installedApps: { count: 2, summary: "a, b" },
    capabilities: ["shell"],
    agentVersion: "e2e",
  }),
});

const afterBeat = await req(`/api/panel/devices/${deviceId}`);
assert(afterBeat.device.online === true, "device should be online after heartbeat");
assert(afterBeat.device.batteryPercent === 77, "battery not stored");
assert(afterBeat.device.model === "E2E Device", "model not stored");

const queued = await req(`/api/panel/devices/${deviceId}/commands`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ type: "ping", payload: {} }),
});
assert(queued.command.status === "queued" || queued.command.status === "running", "command not queued");

const next = await req("/api/device/commands/next?wait=1", { headers: { authorization: `Bearer ${token}` } });
assert(next.command?.type === "ping", "phone did not receive ping");

await req(`/api/device/commands/${next.command.id}/result`, {
  method: "POST",
  headers: auth,
  body: JSON.stringify({ exitCode: 0, stdout: "pong-e2e", stderr: "", payload: { ok: true } }),
});

const done = await req(`/api/panel/devices/${deviceId}`);
const ping = done.commands.find((item) => item.id === next.command.id);
assert(ping?.status === "completed", "command not completed");
assert(ping?.stdout === "pong-e2e", "stdout not stored");

const renamed = await req(`/api/panel/devices/${deviceId}`, {
  method: "PATCH",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ name: "E2E Renamed" }),
});
assert(renamed.device.name === "E2E Renamed", "rename failed");

const denied = await fetch(base + "/api/device/heartbeat", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: "{}",
});
assert(denied.status === 401, "device API must reject missing token");

console.log("e2e api ok", deviceId);
