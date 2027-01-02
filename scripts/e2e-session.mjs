const base = process.env.PULT_URL || "http://127.0.0.1:3000";
const password = process.env.PULT_PANEL_PASSWORD || process.env.PULT_LOCAL_PANEL_PASSWORD || (await import("node:fs/promises").then((fs) => fs.readFile("/tmp/pult-local-panel-password", "utf8")).catch(() => "")).trim();

function assert(cond, message) {
  if (!cond) throw new Error(message);
}

assert(password, "local panel password missing");

const login = await fetch(base + "/api/panel/login", {
  method: "POST",
  headers: { "content-type": "application/json", "x-pult-panel": "1" },
  body: JSON.stringify({ username: "owner", password }),
});
assert(login.status === 200, "login failed");
const setCookie = login.headers.get("set-cookie") || "";
assert(setCookie.toLowerCase().includes("httponly"), "cookie must be HttpOnly");
assert(setCookie.toLowerCase().includes("samesite=lax"), "cookie must be SameSite=Lax");
if (base.startsWith("http://")) {
  assert(!/;\s*secure\b/i.test(setCookie), "cookie over plain HTTP LAN must not set Secure flag");
}
const session = setCookie.split(";")[0];
const token = session.slice("pult_session=".length);
assert(token && !token.startsWith("v1.") && !token.startsWith("v2."), "session token must be opaque");
assert(!token.includes("owner") && !token.includes("usr_"), "session token must not embed account data");

const httpsLogin = await fetch(base + "/api/panel/login", {
  method: "POST",
  headers: {
    "content-type": "application/json",
    "x-pult-panel": "1",
    "x-forwarded-proto": "https",
  },
  body: JSON.stringify({ username: "owner", password }),
});
assert(httpsLogin.status === 200, "https-forwarded login failed");
const httpsSetCookie = httpsLogin.headers.get("set-cookie") || "";
assert(/;\s*secure\b/i.test(httpsSetCookie), "cookie over HTTPS must set Secure flag");
const httpsSession = httpsSetCookie.split(";")[0];
await fetch(base + "/api/panel/logout", {
  method: "POST",
  headers: { cookie: httpsSession, "x-pult-panel": "1", "sec-fetch-site": "same-origin" },
});

const unlocked = await fetch(base + "/api/panel/devices", { headers: { cookie: session } });
assert(unlocked.status === 200, "fresh session must work");

const logout = await fetch(base + "/api/panel/logout", {
  method: "POST",
  headers: { cookie: session, "x-pult-panel": "1", "sec-fetch-site": "same-origin" },
});
assert(logout.status === 200, "logout failed");

const reused = await fetch(base + "/api/panel/devices", { headers: { cookie: session } });
assert(reused.status === 401, "revoked session must be rejected");

const forged = await fetch(base + "/api/panel/devices", { headers: { cookie: "pult_session=" + "a".repeat(43) } });
assert(forged.status === 401, "unknown session token must be rejected");

console.log("session e2e ok");
