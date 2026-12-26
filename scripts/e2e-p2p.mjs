import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import http from "node:http";

const base = process.env.PULT_URL || "http://127.0.0.1:3000";
const password =
  process.env.PULT_PANEL_PASSWORD ||
  process.env.PULT_LOCAL_PANEL_PASSWORD ||
  (
    await import("node:fs/promises").then((fs) =>
      fs.readFile("/tmp/pult-local-panel-password", "utf8").catch(() => ""),
    )
  ).trim();

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

async function raw(path, init = {}) {
  return fetch(base + path, { redirect: "manual", ...init });
}

function makeHeaders(cookie, extra = {}) {
  return {
    "content-type": "application/json",
    "x-pult-panel": "1",
    "sec-fetch-site": "same-origin",
    cookie,
    ...extra,
  };
}

// 1. Unauthenticated checks
assert((await raw("/api/panel/p2p")).status === 401, "/api/panel/p2p unauth must return 401");
assert((await raw("/api/p2p/handshake")).status === 401, "/api/p2p/handshake without secret must return 401");
assert(
  (
    await raw("/api/p2p/handshake", {
      headers: { "x-pult-node-secret": "invalid_secret_value_1234567890" },
    })
  ).status === 401,
  "/api/p2p/handshake wrong secret must return 401",
);

// 2. Login as owner
assert(password, "panel password missing");
const loginRes = await raw("/api/panel/login", {
  method: "POST",
  headers: { "content-type": "application/json", "x-pult-panel": "1" },
  body: JSON.stringify({ username: "owner", password }),
});
assert(loginRes.status === 200, "login failed: " + loginRes.status);
const cookie = (loginRes.headers.get("set-cookie") || "").split(";")[0];
const h = makeHeaders(cookie);

// 3. /p2p page renders cleanly
const p2pHtmlRes = await raw("/p2p", { headers: { cookie } });
assert(p2pHtmlRes.status === 200, "/p2p HTML failed: " + p2pHtmlRes.status);
const p2pHtml = await p2pHtmlRes.text();
assert(p2pHtml.includes("p2p-invite-code") && p2pHtml.includes("p2p-discover-btn"), "/p2p UI markers missing");

// 4. Node config & SSRF protection
const getRes = await raw("/api/panel/p2p", { headers: h });
assert(getRes.status === 200, "GET /api/panel/p2p failed");
const initData = await getRes.json();
assert(initData.node?.nodeId?.startsWith("node_"), "nodeId missing");
assert(initData.node?.inviteCode?.startsWith("pult-p2p://"), "inviteCode missing");

const ssrfRes = await raw("/api/panel/p2p", {
  method: "POST",
  headers: h,
  body: JSON.stringify({ url: "http://169.254.169.254/latest/meta-data/", secret: "0123456789abcdef01234567" }),
});
assert(ssrfRes.status === 400, "SSRF peer URL must be rejected with 400");

// 5. Direct P2P Device Execution (HMAC-SHA256) + Automatic Relay Fallback
const devRes = await raw("/api/panel/devices", {
  method: "POST",
  headers: h,
  body: JSON.stringify({ name: "p2p-e2e-phone", kind: "phone", platform: "sdk" }),
});
assert(devRes.status === 201, "create device failed: " + devRes.status);
const created = await devRes.json();
const deviceId = created.device.id;
const deviceToken = created.token;
const tokenHashHex = createHash("sha256").update(deviceToken, "utf8").digest("hex");

let directCalls = 0;
const mockPeer = http.createServer((req, res) => {
  if (req.method === "POST" && req.url === "/p2p/exec") {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const ts = String(req.headers["x-pult-p2p-ts"] || "");
      const sig = String(req.headers["x-pult-p2p-sig"] || "");
      const expected = createHmac("sha256", tokenHashHex).update(`${ts}:${body}`, "utf8").digest("hex");
      const ok =
        sig.length === expected.length &&
        timingSafeEqual(Buffer.from(sig, "utf8"), Buffer.from(expected, "utf8"));
      if (!ok) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "bad_sig" }));
        return;
      }
      directCalls++;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          exitCode: 0,
          stdout: "pong direct p2p",
          stderr: "",
          payload: { transport: "p2p_direct" },
        }),
      );
    });
    return;
  }
  res.writeHead(404);
  res.end();
});

await new Promise((resolve) => mockPeer.listen(0, "127.0.0.1", resolve));
const mockPort = mockPeer.address().port;
const mockEndpoint = `http://127.0.0.1:${mockPort}`;

// Send device heartbeat advertising p2pEndpoint
const hbRes = await raw("/api/device/heartbeat", {
  method: "POST",
  headers: {
    "content-type": "application/json",
    authorization: `Bearer ${deviceToken}`,
  },
  body: JSON.stringify({
    model: "P2P E2E Mock",
    p2pEndpoint: mockEndpoint,
    capabilities: ["sdk", "android", "p2p_direct"],
  }),
});
assert(hbRes.status === 200, "device heartbeat failed");
const hbJson = await hbRes.json();
assert(Array.isArray(hbJson.peers), "heartbeat response missing peers array");

// Command must complete synchronously via direct P2P!
const cmdDirectRes = await raw(`/api/panel/devices/${deviceId}/commands`, {
  method: "POST",
  headers: h,
  body: JSON.stringify({ type: "ping", payload: {} }),
});
assert(cmdDirectRes.status === 201, "direct command failed: " + cmdDirectRes.status);
const cmdDirect = (await cmdDirectRes.json()).command;
assert(directCalls === 1, `expected 1 direct P2P call, got ${directCalls}`);
assert(cmdDirect.status === "completed", `expected completed direct cmd, got ${cmdDirect.status}`);
assert(cmdDirect.stdout === "pong direct p2p", `unexpected stdout: ${cmdDirect.stdout}`);
assert(cmdDirect.resultPayload?._transport === "p2p_direct", "missing _transport=p2p_direct marker");

// Shut down mock P2P peer -> command MUST transparently fall back to server relay queue!
await new Promise((resolve) => mockPeer.close(resolve));
const cmdFallbackRes = await raw(`/api/panel/devices/${deviceId}/commands`, {
  method: "POST",
  headers: h,
  body: JSON.stringify({ type: "ping", payload: {} }),
});
assert(cmdFallbackRes.status === 201, "fallback command failed");
const cmdFallback = (await cmdFallbackRes.json()).command;
assert(cmdFallback.status === "queued", `expected relay fallback status=queued, got ${cmdFallback.status}`);

// 6. Server <-> Server P2P Mesh Federation (loopback via own invite code)
const origInviteRaw = initData.node.inviteCode.slice("pult-p2p://".length);
const origParsed = JSON.parse(Buffer.from(origInviteRaw, "base64url").toString("utf8"));
const loopInvite =
  "pult-p2p://" +
  Buffer.from(JSON.stringify({ ...origParsed, url: base, name: "Loopback Peer" }), "utf8").toString("base64url");

const addPeerRes = await raw("/api/panel/p2p", {
  method: "POST",
  headers: h,
  body: JSON.stringify({ inviteCode: loopInvite }),
});
assert(addPeerRes.status === 201, "add loopback peer failed: " + addPeerRes.status);
const peer = (await addPeerRes.json()).peer;
assert(peer.status === "online", `expected loopback peer online, got ${peer.status}`);

const fullP2p = await (await raw("/api/panel/p2p", { headers: h })).json();
assert(
  (fullP2p.remoteDevices || []).some((d) => d.id === deviceId),
  "remoteDevices missing loopback device",
);

// Proxy command across federated node!
const proxyRes = await raw("/api/panel/p2p/proxy", {
  method: "POST",
  headers: h,
  body: JSON.stringify({ peerId: peer.id, deviceId, type: "ping", payload: {} }),
});
assert(proxyRes.status === 200, "federated proxy command failed: " + proxyRes.status);
const proxyJson = await proxyRes.json();
assert(proxyJson.ok === true && proxyJson.command?.id, "federated proxy missing command");

// Cleanup temp peer & device
assert((await raw(`/api/panel/p2p/peers/${peer.id}`, { method: "DELETE", headers: h })).status === 200, "delete peer failed");
assert((await raw(`/api/panel/devices/${deviceId}`, { method: "DELETE", headers: h })).status === 200, "delete device failed");

console.log("p2p e2e ok (auth, SSRF, direct HMAC P2P, relay fallback, mesh federation + proxy, /p2p UI)");
