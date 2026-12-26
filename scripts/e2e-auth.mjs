const base = process.env.PULT_URL || "http://127.0.0.1:3000";
const password = process.env.PULT_PANEL_PASSWORD || process.env.PULT_LOCAL_PANEL_PASSWORD || (await import("node:fs/promises").then((fs) => fs.readFile("/tmp/pult-local-panel-password", "utf8")).catch(() => "")).trim();

function assert(cond, message) {
  if (!cond) throw new Error(message);
}

async function raw(path, init = {}) {
  return fetch(base + path, { redirect: "manual", ...init });
}

const home = await raw("/");
assert(home.status === 307 || home.status === 302, `unauthenticated / should redirect, got ${home.status}`);
assert((home.headers.get("location") || "").includes("/login"), "redirect should go to /login");

for (const path of ["/lab", "/control", "/pair", "/patcher"]) {
  const response = await raw(path);
  assert(response.status === 307 || response.status === 302, `${path} should redirect`);
}

const loginPage = await raw("/login");
const loginHtml = await loginPage.text();
assert(loginPage.status === 200 && loginHtml.includes("Вход в Пульт"), "login page missing");
assert(!loginHtml.includes("Новый пользователь") && !loginHtml.includes("/api/panel/register"), "public registration must stay off the login page");
assert(loginPage.headers.get("x-content-type-options") === "nosniff", "login missing X-Content-Type-Options: nosniff");
assert(loginPage.headers.get("x-frame-options") === "DENY", "login missing X-Frame-Options: DENY");

const panelApi = await raw("/api/panel/devices");
assert(panelApi.status === 401, "panel API must reject missing session");
assert(panelApi.headers.get("x-content-type-options") === "nosniff", "api missing X-Content-Type-Options: nosniff");
assert(panelApi.headers.get("x-frame-options") === "DENY", "api missing X-Frame-Options: DENY");

const wrong = await raw("/api/panel/login", {
  method: "POST",
  headers: { "content-type": "application/json", "x-pult-panel": "1" },
  body: JSON.stringify({ username: "owner", password: "definitely-wrong-password" }),
});
assert(wrong.status === 401, "wrong password must be rejected");

assert(password, "local panel password missing");
const login = await raw("/api/panel/login", {
  method: "POST",
  headers: { "content-type": "application/json", "x-pult-panel": "1" },
  body: JSON.stringify({ username: "owner", password }),
});
assert(login.status === 200, "correct password should log in");
const cookie = login.headers.get("set-cookie") || "";
assert(cookie.includes("pult_session="), "session cookie missing");
assert(cookie.toLowerCase().includes("httponly"), "cookie must be HttpOnly");
assert(cookie.toLowerCase().includes("samesite=lax"), "cookie must be SameSite=Lax");
const session = cookie.split(";")[0];

const unlocked = await raw("/", { headers: { cookie: session } });
const unlockedHtml = await unlocked.text();
assert(unlocked.status === 200 && unlockedHtml.includes("Выйти"), "panel should unlock after login");
assert(unlockedHtml.includes("Устройства"), "panel content missing");

const devices = await raw("/api/panel/devices", { headers: { cookie: session, "sec-fetch-site": "same-origin" } });
assert(devices.status === 200, "panel API should work with session");

const created = await raw("/api/panel/devices", {
  method: "POST",
  headers: { cookie: session, "content-type": "application/json", "sec-fetch-site": "same-origin", "x-pult-panel": "1" },
  body: JSON.stringify({ name: "Auth E2E" }),
});
const createdBody = await created.json();
assert(created.status === 201 && createdBody.token, "device create failed");

const missing = await raw("/api/device/heartbeat", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: "{}",
});
assert(missing.status === 401, "device API must reject missing token");

const bad = await raw("/api/device/heartbeat", {
  method: "POST",
  headers: { authorization: "Bearer pc_invalid", "content-type": "application/json" },
  body: "{}",
});
assert(bad.status === 401, "device API must reject invalid token");

const beat = await raw("/api/device/heartbeat", {
  method: "POST",
  headers: { authorization: `Bearer ${createdBody.token}`, "content-type": "application/json" },
  body: JSON.stringify({ model: "AuthPhone", os: { name: "Android", version: "15" } }),
});
assert(beat.status === 200, "device API must accept valid token without panel cookie");

await raw(`/api/panel/devices/${createdBody.device.id}`, {
  method: "DELETE",
  headers: { cookie: session, "sec-fetch-site": "same-origin" },
});

const logout = await raw("/api/panel/logout", {
  method: "POST",
  headers: { cookie: session, "sec-fetch-site": "same-origin" },
});
assert(logout.status === 200, "logout failed");
const cleared = logout.headers.get("set-cookie") || "";
assert(cleared.includes("Max-Age=0"), "logout must clear cookie");

const afterHome = await raw("/");
assert(afterHome.status === 307 || afterHome.status === 302, "panel locked again without cookie");
const afterApi = await raw("/api/panel/devices");
assert(afterApi.status === 401, "panel API locked again without cookie");

console.log("auth e2e ok");
