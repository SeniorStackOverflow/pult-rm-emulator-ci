const base = process.env.PULT_URL || "http://127.0.0.1:3000";
const password = process.env.PULT_PANEL_PASSWORD || process.env.PULT_LOCAL_PANEL_PASSWORD || (await import("node:fs/promises").then((fs) => fs.readFile("/tmp/pult-local-panel-password", "utf8")).catch(() => "")).trim();

function assert(cond, message) {
  if (!cond) throw new Error(message);
}

async function call(path, init = {}) {
  const response = await fetch(base + path, { redirect: "manual", ...init });
  const text = await response.text();
  let data = {};
  try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
  return { response, data };
}

const anonymous = await call("/api/panel/devices");
assert(anonymous.response.status === 401, "unauthenticated panel API must be rejected");

const publicRegister = await call("/api/panel/register", {
  method: "POST",
  headers: { "content-type": "application/json", "x-pult-panel": "1" },
  body: JSON.stringify({ username: "intruder_" + Date.now().toString(36), password: "isolation-pass-intruder" }),
});
assert(publicRegister.response.status === 401 || publicRegister.response.status === 404, "public registration must be closed");

assert(password, "local panel password missing");
const ownerLogin = await call("/api/panel/login", {
  method: "POST",
  headers: { "content-type": "application/json", "x-pult-panel": "1" },
  body: JSON.stringify({ username: "owner", password }),
});
assert(ownerLogin.response.status === 200, "owner login failed");
const owner = (ownerLogin.response.headers.get("set-cookie") || "").split(";")[0];

const suffix = Date.now().toString(36);
async function createAndLogin(username) {
  const created = await call("/api/panel/users", {
    method: "POST",
    headers: { cookie: owner, "content-type": "application/json", "x-pult-panel": "1" },
    body: JSON.stringify({ username, password: "isolation-pass-" + username }),
  });
  assert(created.response.status === 201, "owner create " + username + " failed: " + (created.data.error || created.response.status));
  const login = await call("/api/panel/login", {
    method: "POST",
    headers: { "content-type": "application/json", "x-pult-panel": "1" },
    body: JSON.stringify({ username, password: "isolation-pass-" + username }),
  });
  assert(login.response.status === 200, "login " + username + " failed");
  return (login.response.headers.get("set-cookie") || "").split(";")[0];
}

const alice = await createAndLogin("alice_" + suffix);
const bob = await createAndLogin("bob_" + suffix);

const bobCreateDenied = await call("/api/panel/users", {
  method: "POST",
  headers: { cookie: bob, "content-type": "application/json", "x-pult-panel": "1" },
  body: JSON.stringify({ username: "carol_" + suffix, password: "isolation-pass-carol" }),
});
assert(bobCreateDenied.response.status === 403, "non-owner must not create accounts");

const created = await call("/api/panel/devices", {
  method: "POST",
  headers: { cookie: alice, "content-type": "application/json", "x-pult-panel": "1" },
  body: JSON.stringify({ name: "Alice phone" }),
});
assert(created.response.status === 201 && created.data.device?.id, "alice device create failed");
const deviceId = created.data.device.id;
const deviceToken = created.data.token;

const aliceList = await call("/api/panel/devices", { headers: { cookie: alice } });
assert(aliceList.data.devices.some((item) => item.id === deviceId), "alice should see her device");

const bobList = await call("/api/panel/devices", { headers: { cookie: bob } });
assert(bobList.response.status === 200, "bob list failed");
assert(!bobList.data.devices.some((item) => item.id === deviceId), "bob must not see alice device");

const bobGet = await call("/api/panel/devices/" + deviceId, { headers: { cookie: bob } });
assert(bobGet.response.status === 404, "bob must not read alice device");

const bobCommands = await call("/api/panel/devices/" + deviceId + "/commands", { headers: { cookie: bob } });
assert(bobCommands.response.status === 404, "bob must not list alice commands");

const bobCommand = await call("/api/panel/devices/" + deviceId + "/commands", {
  method: "POST",
  headers: { cookie: bob, "content-type": "application/json", "x-pult-panel": "1" },
  body: JSON.stringify({ type: "ping", payload: {} }),
});
assert(bobCommand.response.status === 404, "bob must not command alice device");

const bobDelete = await call("/api/panel/devices/" + deviceId, {
  method: "DELETE",
  headers: { cookie: bob, "x-pult-panel": "1" },
});
assert(bobDelete.response.status === 404, "bob must not delete alice device");

const aliceStill = await call("/api/panel/devices/" + deviceId, { headers: { cookie: alice } });
assert(aliceStill.response.status === 200 && aliceStill.data.device?.id === deviceId, "alice device disappeared");

const beat = await call("/api/device/heartbeat", {
  method: "POST",
  headers: { authorization: "Bearer " + deviceToken, "content-type": "application/json" },
  body: JSON.stringify({ model: "AlicePhone" }),
});
assert(beat.response.status === 200, "alice device token must still work");

// Command cancel isolation
const aliceCmd = await call("/api/panel/devices/" + deviceId + "/commands", {
  method: "POST",
  headers: { cookie: alice, "content-type": "application/json", "x-pult-panel": "1" },
  body: JSON.stringify({ type: "ping", payload: {} }),
});
assert(aliceCmd.response.status === 201 && aliceCmd.data.command?.id, "alice command queue failed");
const cmdId = aliceCmd.data.command.id;

const bobCancel = await call("/api/panel/devices/" + deviceId + "/commands/" + cmdId + "/cancel", {
  method: "POST",
  headers: { cookie: bob, "x-pult-panel": "1" },
});
assert(bobCancel.response.status === 404, "bob must not cancel alice command");

const aliceCancel = await call("/api/panel/devices/" + deviceId + "/commands/" + cmdId + "/cancel", {
  method: "POST",
  headers: { cookie: alice, "x-pult-panel": "1" },
});
assert(aliceCancel.response.status === 200 && aliceCancel.data.command?.status === "failed", "alice must be able to cancel her command");

// Patcher job isolation
const form = new FormData();
form.set("file", new Blob([new Uint8Array([0x50, 0x4b, 0x03, 0x04])], { type: "application/vnd.android.package-archive" }), "alice-test.apk");
form.set("name", "Alice Patcher Test");
form.set("baseUrl", base);
const aliceJobResp = await call("/api/panel/patcher", {
  method: "POST",
  headers: { cookie: alice, "x-pult-panel": "1" },
  body: form,
});
assert(aliceJobResp.response.status === 201 && aliceJobResp.data.job?.id, "alice patcher job create failed: " + (aliceJobResp.data.error || aliceJobResp.response.status));
const jobId = aliceJobResp.data.job.id;
const patcherDeviceId = aliceJobResp.data.device?.id;

const bobJobs = await call("/api/panel/patcher", { headers: { cookie: bob } });
assert(bobJobs.response.status === 200, "bob patcher list failed");
assert(!(bobJobs.data.jobs || []).some((item) => item.id === jobId), "bob must not see alice patcher job");

const bobJobGet = await call("/api/panel/patcher/" + jobId, { headers: { cookie: bob } });
assert(bobJobGet.response.status === 404, "bob must not read alice patcher job");

const bobJobDelete = await call("/api/panel/patcher/" + jobId, {
  method: "DELETE",
  headers: { cookie: bob, "x-pult-panel": "1" },
});
assert(bobJobDelete.response.status === 404, "bob must not delete alice patcher job");

const bobJobDownload = await call("/api/panel/patcher/" + jobId + "/download", { headers: { cookie: bob } });
assert(bobJobDownload.response.status === 404, "bob must not download alice patcher apk");

const aliceJobGet = await call("/api/panel/patcher/" + jobId, { headers: { cookie: alice } });
assert(aliceJobGet.response.status === 200 && aliceJobGet.data.job?.id === jobId, "alice must see her patcher job");

// Wait briefly for the stub APK patcher job to finish before cleaning it up
let jobStatus = aliceJobGet.data.job.status;
const waitUntil = Date.now() + 30000;
while ((jobStatus === "running" || jobStatus === "queued") && Date.now() < waitUntil) {
  await new Promise((resolve) => setTimeout(resolve, 500));
  const poll = await call("/api/panel/patcher/" + jobId, { headers: { cookie: alice } });
  jobStatus = poll.data.job?.status || "failed";
}
if (jobStatus === "done" || jobStatus === "failed") {
  await call("/api/panel/patcher/" + jobId, {
    method: "DELETE",
    headers: { cookie: alice, "x-pult-panel": "1" },
  });
}
if (patcherDeviceId) {
  await call("/api/panel/devices/" + patcherDeviceId, {
    method: "DELETE",
    headers: { cookie: alice, "x-pult-panel": "1" },
  });
}

await call("/api/panel/devices/" + deviceId, {
  method: "DELETE",
  headers: { cookie: alice, "x-pult-panel": "1" },
});

console.log("isolation e2e ok");
