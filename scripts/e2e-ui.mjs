import { readFile } from "node:fs/promises";
import path from "node:path";

const base = (process.env.PULT_URL || "http://127.0.0.1:3000").replace(/\/$/, "");
const password =
  process.env.PULT_PANEL_PASSWORD ||
  process.env.PULT_LOCAL_PANEL_PASSWORD ||
  (await readFile("/tmp/pult-local-panel-password", "utf8").catch(() => "")).trim();

function assert(cond, message) {
  if (!cond) throw new Error(message);
}

function hexToRgb(hex) {
  const clean = hex.trim().replace(/^#/, "");
  const full = clean.length === 3 ? clean.split("").map((c) => c + c).join("") : clean;
  return [
    parseInt(full.slice(0, 2), 16),
    parseInt(full.slice(2, 4), 16),
    parseInt(full.slice(4, 6), 16),
  ];
}

function luminance([r, g, b]) {
  const ch = [r, g, b].map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
}

function contrastRatio(fgHex, bgHex) {
  const l1 = luminance(hexToRgb(fgHex));
  const l2 = luminance(hexToRgb(bgHex));
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function extractThemeTokens(html, theme) {
  const re = new RegExp(
    `:root:has\\(> head > meta\\[name="color-scheme"\\]\\[content="${theme}"\\]\\)\\s*\\{([^}]+)\\}`,
  );
  const m = html.match(re);
  assert(m, `missing explicit ${theme} theme CSS block`);
  const tokens = {};
  for (const line of m[1].matchAll(/(--[a-z0-9-]+)\s*:\s*(#[0-9a-fA-F]{3,6})/g)) {
    tokens[line[1]] = line[2];
  }
  return tokens;
}

function checkContrastPairs(name, html, pairs) {
  for (const theme of ["light", "dark"]) {
    const tokens = extractThemeTokens(html, theme);
    for (const [fg, bg] of pairs) {
      assert(tokens[fg] && tokens[bg], `${name} (${theme}): missing token ${fg} or ${bg}`);
      const ratio = contrastRatio(tokens[fg], tokens[bg]);
      assert(
        ratio >= 4.5,
        `${name} (${theme}): low contrast ${fg} (${tokens[fg]}) on ${bg} (${tokens[bg]}) = ${ratio.toFixed(2)}:1`,
      );
    }
  }
}

function checkScriptsSyntax(name, html) {
  const matches = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)];
  assert(matches.length > 0, `${name}: expected inline scripts`);
  for (let i = 0; i < matches.length; i += 1) {
    const code = matches[i][1];
    try {
      // Validate JS syntax without executing it
      new Function(code);
    } catch (err) {
      throw new Error(`${name}: inline script #${i + 1} syntax error: ${err.message}`);
    }
    assert(!/\b(?:alert|confirm|prompt)\s*\(/.test(code), `${name}: forbidden blocking dialog call in script #${i + 1}`);
  }
}

function checkFormLabels(name, html) {
  const forIds = new Set([...html.matchAll(/<label\b[^>]*\bfor=["']([^"']+)["']/gi)].map((m) => m[1]));
  const wrappedSegments = [...html.matchAll(/<label\b[^>]*>([\s\S]*?)<\/label>/gi)].map((m) => m[1]);
  const controls = [...html.matchAll(/<(input|select|textarea)\b([^>]*)>/gi)];
  assert(controls.length > 0, `${name}: expected form controls`);
  for (const match of controls) {
    const full = match[0];
    const attrs = match[2];
    const idMatch = attrs.match(/\bid=["']([^"']+)["']/i);
    const id = idMatch ? idMatch[1] : "";
    const hasFor = id && forIds.has(id);
    const hasAria = /\baria-label(?:ledby)?=["'][^"']+["']/i.test(attrs);
    const isWrapped = wrappedSegments.some((seg) => seg.includes(full));
    assert(hasFor || hasAria || isWrapped, `${name}: orphaned form control without label: ${full}`);
  }
}

async function readSseEvent(reader, decoder, bufferRef, expectedEvent, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const sep = bufferRef.text.indexOf("\n\n");
    if (sep >= 0) {
      const block = bufferRef.text.slice(0, sep);
      bufferRef.text = bufferRef.text.slice(sep + 2);
      const lines = block.split(/\r?\n/);
      let event = "";
      let data = "";
      for (const line of lines) {
        if (line.startsWith("event:")) event = line.slice(6).trim();
        else if (line.startsWith("data:")) data += line.slice(5).trim();
      }
      if (event === expectedEvent) {
        return JSON.parse(data);
      }
      continue;
    }
    const readPromise = reader.read();
    const timeoutPromise = new Promise((_, reject) =>
      setTimeout(() => reject(new Error(`timeout waiting for SSE event ${expectedEvent}`)), Math.max(200, deadline - Date.now())),
    );
    const { value, done } = await Promise.race([readPromise, timeoutPromise]);
    if (done) throw new Error(`SSE stream closed before event ${expectedEvent}`);
    bufferRef.text += decoder.decode(value, { stream: true });
  }
  throw new Error(`timeout waiting for SSE event ${expectedEvent}`);
}

async function raw(pathname, init = {}) {
  return fetch(base + pathname, { redirect: "manual", ...init });
}

async function jsonApi(pathname, cookie, init = {}) {
  const headers = Object.assign({ cookie, "x-pult-panel": "1" }, init.headers || {});
  if (init.body && !(init.body instanceof FormData) && !headers["content-type"]) {
    headers["content-type"] = "application/json";
  }
  const response = await fetch(base + pathname, { ...init, headers });
  const text = await response.text();
  let data = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { raw: text };
  }
  return { response, data };
}

function checkSecurityHeaders(label, response) {
  assert(response.headers.get("content-security-policy"), `${label}: missing Content-Security-Policy`);
  assert(response.headers.get("x-content-type-options") === "nosniff", `${label}: missing X-Content-Type-Options: nosniff`);
  assert(response.headers.get("x-frame-options") === "DENY", `${label}: missing X-Frame-Options: DENY`);
  assert(response.headers.get("referrer-policy") === "no-referrer", `${label}: missing Referrer-Policy: no-referrer`);
}

// 1. Unauthenticated checks & login HTML audit
for (const page of ["/", "/control", "/pair", "/patcher", "/lab", "/scenarios"]) {
  const res = await raw(page);
  assert(res.status === 302 || res.status === 307, `unauthenticated ${page} must redirect, got ${res.status}`);
}

const loginRes = await raw("/login");
assert(loginRes.status === 200, `GET /login failed: ${loginRes.status}`);
checkSecurityHeaders("/login", loginRes);
const loginHtml = await loginRes.text();
assert(loginHtml.includes('lang="ru"'), "login missing lang=ru");
assert(loginHtml.includes('name="viewport"'), "login missing viewport meta");
assert(loginHtml.includes('name="color-scheme" content="light dark"'), "login missing color-scheme meta");
assert(loginHtml.includes("Вход в Пульт"), "login missing heading");
assert(!loginHtml.includes("Новый пользователь") && !loginHtml.includes("/api/panel/register"), "login leaked registration");
assert(loginHtml.includes(":focus-visible"), "login missing :focus-visible styles");
assert(loginHtml.includes("[hidden] { display: none !important; }"), "login missing [hidden] override");
assert(loginHtml.includes('setAttribute("hidden"'), "login must toggle SVG hidden attribute instead of .hidden IDL");
assert(loginHtml.includes("prefers-reduced-motion"), "login missing prefers-reduced-motion");
assert(loginHtml.includes("forced-colors"), "login missing forced-colors");
assert(loginHtml.includes('role="alert"'), "login missing accessible error region");
checkScriptsSyntax("login", loginHtml);
checkFormLabels("login", loginHtml);
checkContrastPairs("login", loginHtml, [
  ["--ink", "--bg"],
  ["--ink", "--bg-elev"],
  ["--muted", "--bg-elev"],
  ["--accent-ink", "--accent"],
  ["--danger", "--bg-elev"],
]);

// 2. Authenticate and verify all panel pages
assert(password, "panel password missing");
const loginAttempt = await raw("/api/panel/login", {
  method: "POST",
  headers: { "content-type": "application/json", "x-pult-panel": "1" },
  body: JSON.stringify({ username: "owner", password }),
});
assert(loginAttempt.status === 200, `owner login failed: ${loginAttempt.status}`);
const cookie = (loginAttempt.headers.get("set-cookie") || "").split(";")[0];

const me = await jsonApi("/api/panel/me", cookie);
assert(me.response.status === 200 && me.data.name === "owner", `GET /api/panel/me failed: ${JSON.stringify(me.data)}`);
assert(me.data.isOwner === true, `GET /api/panel/me missing isOwner=true for owner: ${JSON.stringify(me.data)}`);

let appHtml = "";
for (const page of ["/", "/control", "/pair", "/patcher", "/lab", "/scenarios"]) {
  const res = await raw(page, { headers: { cookie } });
  assert(res.status === 200, `authenticated ${page} failed: ${res.status}`);
  checkSecurityHeaders(page, res);
  const html = await res.text();
  assert(html.includes("Пульт") && html.includes("Выйти") && html.includes("Устройства"), `${page} missing core shell text`);
  if (page === "/") appHtml = html;
}

// 3. Static, A11y, Contrast, and JS syntax checks on Panel HTML
assert(appHtml.includes('lang="ru"'), "panel missing lang=ru");
assert(appHtml.includes('name="viewport"'), "panel missing viewport meta");
assert(appHtml.includes('name="color-scheme" content="light dark"'), "panel missing color-scheme meta");
assert(appHtml.includes("skip-link"), "panel missing skip-link");
assert(appHtml.includes("<main"), "panel missing <main> landmark");
assert(appHtml.includes("<nav"), "panel missing <nav> landmark");
assert(appHtml.includes("<dialog"), "panel missing native <dialog> modals");
assert(appHtml.includes('role="region"') && appHtml.includes("toast-region"), "panel missing accessible toast region");
assert(appHtml.includes('aria-live="polite"'), "panel missing aria-live status region");
assert(appHtml.includes(":focus-visible"), "panel missing :focus-visible styles");
assert(appHtml.includes("[hidden] { display: none !important; }"), "panel missing [hidden] override");
assert(appHtml.includes('.search-wrap input:not([type="checkbox"]):not([type="file"])'), "panel missing specific search input padding");
assert(appHtml.includes("prefers-reduced-motion"), "panel missing prefers-reduced-motion");
assert(appHtml.includes("forced-colors"), "panel missing forced-colors");
assert(appHtml.includes("overscroll-behavior: contain"), "panel missing dialog scroll containment");
assert(appHtml.includes("EventSource"), "panel missing live SSE EventSource integration");
checkScriptsSyntax("panel", appHtml);
const rawAppSource = await readFile(path.join(process.cwd(), "src", "panel", "app.html"), "utf8");
checkScriptsSyntax("panel-source", rawAppSource);
checkFormLabels("panel", rawAppSource);
checkContrastPairs("panel", rawAppSource, [
  ["--ink", "--bg"],
  ["--ink", "--bg-elev"],
  ["--muted", "--bg-elev"],
  ["--accent-ink", "--accent"],
  ["--danger", "--bg-elev"],
  ["--ok", "--bg-elev"],
  ["--warn", "--bg-elev"],
]);

// 3b. M4 UI feature & strict CSP checks
assert(!/<script\b[^>]*\bsrc=["']https?:\/\//i.test(rawAppSource), "panel must not load external scripts (CSP)");
assert(!/<link\b[^>]*\bhref=["']https?:\/\//i.test(rawAppSource), "panel must not load external stylesheets (CSP)");
assert(rawAppSource.includes("screenWidth") && rawAppSource.includes("ramFreeMb") && rawAppSource.includes("batteryTempC") && rawAppSource.includes("activeApp"), "panel missing R1.5 extended telemetry display");
assert(rawAppSource.includes('draggable="false"') && rawAppSource.includes("touch-action: none") && rawAppSource.includes("user-select: none") && rawAppSource.includes("cursor: crosshair"), "panel missing interactive screenshot CSS/attrs");
for (const keyName of ["BACK", "HOME", "RECENTS", "VOLUME_DOWN", "VOLUME_UP", "POWER"]) {
  assert(rawAppSource.includes(`data-keyevent="${keyName}"`), `panel missing Android nav button ${keyName}`);
}
assert(rawAppSource.includes('id="ctrl-input-text"') && rawAppSource.includes('id="live-screen-toggle"') && rawAppSource.includes("liveScreenInFlightCmdId"), "panel missing interactive text input or live screen toggle");
assert(rawAppSource.includes('id="ctrl-file-browser"') && rawAppSource.includes('id="ctrl-fb-dropzone"') && rawAppSource.includes("data-fb-cd=") && rawAppSource.includes("data-fb-download="), "panel missing visual file manager");
assert(rawAppSource.includes('id="ctrl-app-manager"') && rawAppSource.includes('id="app-list-search"') && rawAppSource.includes("clear_app_data") && rawAppSource.includes("uninstall_app"), "panel missing visual app manager");
assert(rawAppSource.includes("function qrSvg(") && rawAppSource.includes('shape-rendering="crispEdges"') && rawAppSource.includes("#ffffff") && rawAppSource.includes("#000000"), "panel missing pure inline SVG QR code generator");
assert(rawAppSource.includes("data-dev-select=") && rawAppSource.includes("Проверить связь на всех") && rawAppSource.includes("Установить APK на выбранные") && rawAppSource.includes("Отправить уведомление"), "panel missing bulk device selection toolbar");
assert(rawAppSource.includes('id="dlg-bulk-install"') && rawAppSource.includes('id="dlg-bulk-notify"') && rawAppSource.includes('id="dlg-user-pass"'), "panel missing native <dialog> modals for bulk actions / accounts");
assert(rawAppSource.includes("Аккаунты") && rawAppSource.includes("/api/panel/users"), "panel missing owner Accounts management UI");
assert(rawAppSource.includes('accept=".apk,.xapk,.apks') && rawAppSource.includes("bundleExtractable"), "panel missing .xapk/.apks bundle inspect UI");
assert(rawAppSource.includes('id="p-foreground"') && rawAppSource.includes('id="p-autostart"') && rawAppSource.includes('id="p-keystore"') && rawAppSource.includes('id="p-ks-alias"') && rawAppSource.includes('id="p-ks-pass"') && rawAppSource.includes('id="p-key-pass"'), "panel missing foreground/autostart/keystore UI options");
assert(rawAppSource.includes('data-ctab="ai"') && rawAppSource.includes('id="ai-goal"') && rawAppSource.includes('id="ai-provider"') && rawAppSource.includes('id="ai-trace"') && rawAppSource.includes("/api/panel/ai/config"), "panel missing experimental AI Agent tab UI");
assert(rawAppSource.includes("function replaceHtmlIfChanged") && rawAppSource.includes("data-card-menu=") && rawAppSource.includes("devicesLiveDeferred") && rawAppSource.includes('id="p-progress-card"'), "panel missing live DOM preservation guards for popup menus and patcher progress");
assert(rawAppSource.includes("function patcherPhoneDownloadUrl") && rawAppSource.includes('"/dl/"') && rawAppSource.includes("job.downloadToken"), "panel missing public signed /dl/ QR download link helper");
assert(rawAppSource.includes('id="ctrl-stream-hud"') && rawAppSource.includes('id="toggle-live-stream"') && rawAppSource.includes("/frame?quality=") && rawAppSource.includes("setupPhoneStageVisibilityObserver") && rawAppSource.includes("IntersectionObserver"), "panel missing zero-flicker live screen stream UI");
assert(rawAppSource.includes('href="/scenarios"') && rawAppSource.includes('id="dlg-scn-blocks"') && rawAppSource.includes('id="dlg-scn-import"'), "panel missing visual scenario builder UI");

// 4. Live SSE wakeup check (/api/panel/live)
{
  const ac = new AbortController();
  const sseRes = await fetch(base + "/api/panel/live", { headers: { cookie }, signal: ac.signal });
  assert(sseRes.status === 200, `SSE /api/panel/live failed: ${sseRes.status}`);
  assert((sseRes.headers.get("content-type") || "").includes("text/event-stream"), "SSE missing text/event-stream");
  const reader = sseRes.body.getReader();
  const bufferRef = { text: "" };
  const devicesEvt = await readSseEvent(reader, new TextDecoder(), bufferRef, "devices");
  assert(Array.isArray(devicesEvt.devices), "SSE devices payload invalid");
  ac.abort();
}

// 5. Device CRUD + live device SSE command push + cancel + file upload/download
const created = await jsonApi("/api/panel/devices", cookie, {
  method: "POST",
  body: JSON.stringify({ name: "UI Test Device", platform: "android" }),
});
assert(created.response.status === 201 && created.data.device?.id, "create device failed");
const devId = created.data.device.id;

try {
  const renamed = await jsonApi(`/api/panel/devices/${devId}`, cookie, {
    method: "PATCH",
    body: JSON.stringify({ name: "UI Test Renamed" }),
  });
  assert(renamed.response.status === 200 && renamed.data.device?.name === "UI Test Renamed", "rename failed");

  const rotated = await jsonApi(`/api/panel/devices/${devId}/token`, cookie, { method: "POST", body: "{}" });
  assert(rotated.response.status === 200 && rotated.data.token && rotated.data.token !== created.data.token, "token rotate failed");

  // File upload + download
  const fileForm = new FormData();
  fileForm.set("file", new Blob(["pult-ui-test-file"], { type: "text/plain" }), "note.txt");
  const up = await jsonApi(`/api/panel/devices/${devId}/files`, cookie, { method: "POST", body: fileForm });
  assert(up.response.status === 201 && up.data.file?.id, "file upload failed");
  const dl = await raw(`/api/panel/files/${up.data.file.id}`, { headers: { cookie } });
  assert(dl.status === 200, "file download failed");
  assert(dl.headers.get("x-content-type-options") === "nosniff", "file download missing nosniff");
  assert((await dl.text()) === "pult-ui-test-file", "file download content mismatch");

  // Device SSE snapshot receives newly queued command in real time
  const ac = new AbortController();
  const sseRes = await fetch(`${base}/api/panel/live?deviceId=${encodeURIComponent(devId)}`, {
    headers: { cookie },
    signal: ac.signal,
  });
  assert(sseRes.status === 200, "device SSE failed");
  const reader = sseRes.body.getReader();
  const decoder = new TextDecoder();
  const bufferRef = { text: "" };
  const initialSnap = await readSseEvent(reader, decoder, bufferRef, "snapshot");
  assert(initialSnap.device?.id === devId, "initial snapshot device mismatch");

  const queued = await jsonApi(`/api/panel/devices/${devId}/commands`, cookie, {
    method: "POST",
    body: JSON.stringify({ type: "ping", payload: {} }),
  });
  assert(queued.response.status === 201 && queued.data.command?.id, "queue ping failed");
  const cmdId = queued.data.command.id;

  const updatedSnap = await readSseEvent(reader, decoder, bufferRef, "snapshot");
  assert(
    (updatedSnap.commands || []).some((c) => c.id === cmdId),
    "SSE did not push queued command snapshot update",
  );
  ac.abort();

  const cancelled = await jsonApi(`/api/panel/devices/${devId}/commands/${cmdId}/cancel`, cookie, {
    method: "POST",
    body: "{}",
  });
  assert(cancelled.response.status === 200 && cancelled.data.command?.status === "failed", "command cancel failed");

  // Interactive input command validation (tap/swipe/keyevent/text)
  const tapCmd = await jsonApi(`/api/panel/devices/${devId}/commands`, cookie, {
    method: "POST",
    body: JSON.stringify({ type: "input", payload: { mode: "tap", x: 120, y: 340 } }),
  });
  assert(tapCmd.response.status === 201 && tapCmd.data.command?.type === "input", `input tap queue failed: ${JSON.stringify(tapCmd.data)}`);

  const badKey = await jsonApi(`/api/panel/devices/${devId}/commands`, cookie, {
    method: "POST",
    body: JSON.stringify({ type: "input", payload: { mode: "keyevent", key: "INVALID_KEY" } }),
  });
  assert(badKey.response.status === 400, `invalid keyevent must return 400, got ${badKey.response.status}`);

  const revoked = await jsonApi(`/api/panel/devices/${devId}/revoke`, cookie, { method: "POST", body: "{}" });
  assert(revoked.response.status === 200, "revoke failed");
} finally {
  await jsonApi(`/api/panel/devices/${devId}`, cookie, { method: "DELETE" });
}

// 6. Simulator full flow (/lab)
const simOn = await jsonApi("/api/panel/simulator", cookie, {
  method: "POST",
  body: JSON.stringify({ enabled: true }),
});
assert(simOn.response.status === 200 && simOn.data.device?.id, "simulator enable failed");
const simId = simOn.data.device.id;

// Live stream frame endpoint auth & simulator guard checks
{
  const unauthFrame = await fetch(`${base}/api/panel/devices/${simId}/frame`);
  assert(unauthFrame.status === 401, `expected unauth /frame 401, got ${unauthFrame.status}`);
  const simFrame = await fetch(`${base}/api/panel/devices/${simId}/frame`, {
    headers: { cookie, "x-pult-panel": "1" },
  });
  assert(simFrame.status === 400, `expected simulator /frame 400, got ${simFrame.status}`);
}

for (const cmdType of ["ping", "list_apps"]) {
  const res = await jsonApi(`/api/panel/devices/${simId}/commands`, cookie, {
    method: "POST",
    body: JSON.stringify({ type: cmdType, payload: {} }),
  });
  assert(res.response.status === 201 && res.data.command?.status === "completed", `simulator ${cmdType} did not complete`);
  assert((res.data.command?.stdout || "").length > 0, `simulator ${cmdType} stdout empty`);
}

const simOff = await jsonApi("/api/panel/simulator", cookie, {
  method: "POST",
  body: JSON.stringify({ enabled: false }),
});
assert(simOff.response.status === 200 && simOff.data.device?.simulatorEnabled === false, "simulator disable failed");

// 7. Patcher API validation, doctor & inspect checks
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i];
    for (let k = 0; k < 8; k += 1) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
  }
  return (c ^ 0xffffffff) >>> 0;
}
function makeMinimalApk(entries = { "AndroidManifest.xml": "m", "classes.dex": "dex\n035\0" }) {
  const locals = [];
  const cds = [];
  let offset = 0;
  for (const [name, content] of Object.entries(entries)) {
    const nb = Buffer.from(name, "utf8");
    const db = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
    const crc = crc32(db);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(db.length, 18);
    lh.writeUInt32LE(db.length, 22);
    lh.writeUInt16LE(nb.length, 26);
    locals.push(lh, nb, db);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(db.length, 20);
    ch.writeUInt32LE(db.length, 24);
    ch.writeUInt16LE(nb.length, 28);
    ch.writeUInt32LE(offset, 42);
    cds.push(ch, nb);
    offset += lh.length + nb.length + db.length;
  }
  const cdBuf = Buffer.concat(cds);
  const eocd = Buffer.alloc(22);
  const count = Object.keys(entries).length;
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(count, 8);
  eocd.writeUInt16LE(count, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cdBuf, eocd]);
}

const patcherList = await jsonApi("/api/panel/patcher", cookie);
assert(
  patcherList.response.status === 200 &&
    Array.isArray(patcherList.data.jobs) &&
    patcherList.data.maxBytes > 0 &&
    typeof patcherList.data.canInspect === "boolean" &&
    "doctor" in patcherList.data,
  "patcher GET missing v2 fields",
);

const validApkBytes = makeMinimalApk();
const inspOkForm = new FormData();
inspOkForm.set("file", new Blob([validApkBytes], { type: "application/vnd.android.package-archive" }), "ok.apk");
const inspOk = await jsonApi("/api/panel/patcher/inspect", cookie, { method: "POST", body: inspOkForm });
assert(inspOk.response.status === 200 && inspOk.data.inspect?.valid === true, `inspect valid failed: ${JSON.stringify(inspOk.data)}`);

const inspBadForm = new FormData();
inspBadForm.set("file", new Blob([Buffer.from("not-an-apk")], { type: "application/octet-stream" }), "bad.apk");
const inspBad = await jsonApi("/api/panel/patcher/inspect", cookie, { method: "POST", body: inspBadForm });
assert(inspBad.response.status === 200 && inspBad.data.inspect?.valid === false, `inspect invalid should return valid=false: ${JSON.stringify(inspBad.data)}`);

const emptyForm = new FormData();
const noFile = await jsonApi("/api/panel/patcher", cookie, { method: "POST", body: emptyForm });
assert(noFile.response.status === 400, `patcher missing file should return 400, got ${noFile.response.status}`);

const badUrlForm = new FormData();
badUrlForm.set("file", new Blob([validApkBytes], { type: "application/vnd.android.package-archive" }), "bad.apk");
badUrlForm.set("baseUrl", "ftp://invalid.example");
const badUrl = await jsonApi("/api/panel/patcher", cookie, { method: "POST", body: badUrlForm });
assert(badUrl.response.status === 400, `patcher bad baseUrl should return 400, got ${badUrl.response.status}`);

const devsBeforeBadRules = await jsonApi("/api/panel/devices", cookie);
const badRulesForm = new FormData();
badRulesForm.set("file", new Blob([validApkBytes], { type: "application/vnd.android.package-archive" }), "bad.apk");
badRulesForm.set("baseUrl", base);
badRulesForm.set("rules", "{not json");
const badRules = await jsonApi("/api/panel/patcher", cookie, { method: "POST", body: badRulesForm });
assert(badRules.response.status === 400, `patcher bad rules JSON should return 400, got ${badRules.response.status}`);

const evilRulesForm = new FormData();
evilRulesForm.set("file", new Blob([validApkBytes], { type: "application/vnd.android.package-archive" }), "bad.apk");
evilRulesForm.set("baseUrl", base);
evilRulesForm.set("rules", JSON.stringify({ file_add: [{ path: "assets/x", with: "/etc/passwd" }] }));
const evilRules = await jsonApi("/api/panel/patcher", cookie, { method: "POST", body: evilRulesForm });
assert(evilRules.response.status === 400, `patcher file_add with must return 400, got ${evilRules.response.status}`);

const devsAfterBadRules = await jsonApi("/api/panel/devices", cookie);
assert(
  devsAfterBadRules.data.devices.length === devsBeforeBadRules.data.devices.length,
  "rejected patcher rules must not leave orphan device",
);

// 7b. XAPK bundle inspect check
const xapkBytes = makeMinimalApk({ "base.apk": validApkBytes, "split_config.arm64_v8a.apk": validApkBytes });
const inspXapkForm = new FormData();
inspXapkForm.set("file", new Blob([xapkBytes], { type: "application/octet-stream" }), "sample.xapk");
const inspXapk = await jsonApi("/api/panel/patcher/inspect", cookie, { method: "POST", body: inspXapkForm });
assert(
  inspXapk.response.status === 200 &&
    inspXapk.data.inspect?.valid === false &&
    inspXapk.data.inspect?.bundleExtractable === true &&
    inspXapk.data.inspect?.baseApkEntry === "base.apk",
  `xapk inspect failed: ${JSON.stringify(inspXapk.data)}`,
);

// 7c. Large APK (>10MB default Next.js middleware limit) inspect check
const bigApkBytes = makeMinimalApk({
  "AndroidManifest.xml": "m",
  "classes.dex": "dex\n035\0",
  "assets/pad.bin": Buffer.alloc(12 * 1024 * 1024, 0x41),
});
const inspBigForm = new FormData();
inspBigForm.set("file", new Blob([bigApkBytes], { type: "application/vnd.android.package-archive" }), "large.apk");
const inspBig = await jsonApi("/api/panel/patcher/inspect", cookie, { method: "POST", body: inspBigForm });
assert(
  inspBig.response.status === 200 && inspBig.data.inspect?.valid === true,
  `large >10MB apk inspect failed: ${inspBig.response.status} ${JSON.stringify(inspBig.data)}`,
);

// 8. Owner Accounts API check (/api/panel/users GET/POST/PATCH/DELETE)
const usersList = await jsonApi("/api/panel/users", cookie);
assert(usersList.response.status === 200 && Array.isArray(usersList.data.users), "GET /api/panel/users failed");
const tmpUserName = `ui_tmp_${Date.now().toString(36)}`;
const createdUser = await jsonApi("/api/panel/users", cookie, {
  method: "POST",
  body: JSON.stringify({ username: tmpUserName, password: "ui-test-password-123" }),
});
assert(createdUser.response.status === 201 && createdUser.data.userId, `POST /api/panel/users failed: ${JSON.stringify(createdUser.data)}`);
try {
  const patchedUser = await jsonApi("/api/panel/users", cookie, {
    method: "PATCH",
    body: JSON.stringify({ userId: createdUser.data.userId, password: "ui-test-password-456" }),
  });
  assert(patchedUser.response.status === 200, "PATCH /api/panel/users failed");
} finally {
  const deletedUser = await jsonApi("/api/panel/users", cookie, {
    method: "DELETE",
    body: JSON.stringify({ userId: createdUser.data.userId }),
  });
  assert(deletedUser.response.status === 200, "DELETE /api/panel/users failed");
}

// Built-in app catalog API auth, validation, SSRF protection & UI markers
const catUnauthGet = await raw("/api/panel/patcher/catalog?q=youtube", { headers: { "x-pult-panel": "1" } });
assert(catUnauthGet.status === 401, `catalog GET unauth expected 401, got ${catUnauthGet.status}`);
const dlNoToken = await raw("/dl/pjfake123456");
assert(dlNoToken.status === 403, `/dl/ without token expected 403, got ${dlNoToken.status}`);
const dlBadToken = await raw("/dl/pjfake123456?t=invalidtoken1234567890");
assert(dlBadToken.status === 403, `/dl/ with bad token expected 403, got ${dlBadToken.status}`);
const panelDlUnauth = await raw("/api/panel/patcher/pjfake123456/download");
assert(panelDlUnauth.status === 401, `/api/panel/patcher/.../download unauth expected 401, got ${panelDlUnauth.status}`);
const catUnauthPost = await raw("/api/panel/patcher/catalog", {
  method: "POST",
  headers: { "x-pult-panel": "1", "content-type": "application/json" },
  body: JSON.stringify({ packageName: "org.fossify.math" }),
});
assert(catUnauthPost.status === 401, `catalog POST unauth expected 401, got ${catUnauthPost.status}`);
const catShortQ = await jsonApi("/api/panel/patcher/catalog?q=a", cookie);
assert(catShortQ.response.status === 400, `catalog short q expected 400, got ${catShortQ.response.status}`);
const catBadPkg = await jsonApi("/api/panel/patcher/catalog", cookie, {
  method: "POST",
  body: JSON.stringify({ packageName: "../bad" }),
});
assert(catBadPkg.response.status === 400, `catalog bad packageName expected 400, got ${catBadPkg.response.status}`);
const catSsrf = await jsonApi("/api/panel/patcher/catalog", cookie, {
  method: "POST",
  body: JSON.stringify({ packageName: "org.fossify.math", fallbackUrl: "http://169.254.169.254/latest/meta-data/" }),
});
assert(catSsrf.response.status === 400, `catalog SSRF fallbackUrl expected 400, got ${catSsrf.response.status}`);
const patcherPageHtml = await (await raw("/patcher", { headers: { cookie } })).text();
assert(patcherPageHtml.includes("p-src-catalog") && patcherPageHtml.includes("Найти в каталоге"), "patcher HTML missing catalog search UI");

console.log("ui e2e ok (pages, a11y, contrast, SSE, device/file lifecycle, simulator, patcher v2 + catalog + bundle + accounts)");
