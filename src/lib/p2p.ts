import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from "node:crypto";
import dgram from "node:dgram";
import os from "node:os";
import { findUserById } from "./accounts";
import { sql } from "./db";
import { discoverHostTargets, hostTools, syncLocalBridge } from "./host-tools";
import { hashesEqual, hashToken, newId } from "./ids";
import { readPublicUrl } from "./public-url";
import { completeCommandDirect, setScreenshot, updateDeviceP2pEndpoint } from "./store";
import type { CommandType, DeviceRow, PublicDevice } from "./types";
import { asRecord, iso, parseJsonField } from "./validate";

export const P2P_DEFAULT_HTTP_PORT = 17654;
export const P2P_DEFAULT_UDP_PORT = 17655;
export const P2P_SERVER_UDP_PORT = Number(process.env.PULT_P2P_SERVER_UDP_PORT || 17656);
const AUTO_DISCOVERY_THROTTLE_MS = 20_000;
const INVITE_PREFIX = "pult-p2p://";

const p2pGlobal = globalThis as unknown as {
  pultServerUdpBeaconStarted?: boolean;
  pultAutoDiscoveryAt?: Map<string, number>;
  pultUnreachableP2pEndpoints?: Map<string, number>;
};

const P2P_UNREACHABLE_TTL_MS = 120_000;

function unreachableMap(): Map<string, number> {
  p2pGlobal.pultUnreachableP2pEndpoints ??= new Map<string, number>();
  return p2pGlobal.pultUnreachableP2pEndpoints;
}

function isEndpointTemporarilyUnreachable(endpoint: string): boolean {
  const map = unreachableMap();
  const until = map.get(endpoint);
  if (!until) return false;
  if (Date.now() < until) return true;
  map.delete(endpoint);
  return false;
}

function markEndpointUnreachable(endpoint: string): void {
  unreachableMap().set(endpoint, Date.now() + P2P_UNREACHABLE_TTL_MS);
}

function clearEndpointUnreachable(endpoint: string): void {
  unreachableMap().delete(endpoint);
}

function parseIpv4Octets(host: string): [number, number, number, number] | null {
  const parts = host.split(".");
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    nums.push(n);
  }
  return [nums[0], nums[1], nums[2], nums[3]];
}

export function isLikelyReachableDirectEndpoint(endpoint: string): boolean {
  let host = "";
  try {
    host = new URL(endpoint).hostname.trim().toLowerCase();
  } catch {
    return false;
  }
  if (!host) return false;
  if (host === "localhost" || host === "127.0.0.1" || host === "::1") return true;
  const target = parseIpv4Octets(host);
  if (!target) return true; // domain names or IPv6

  const [a, b] = target;
  const is192 = a === 192 && b === 168;
  const is10 = a === 10;
  const is172 = a === 172 && b >= 16 && b <= 31;
  const is169 = a === 169 && b === 254;
  const isTailscale = a === 100 && b >= 64 && b <= 127;
  if (!is192 && !is10 && !is172 && !is169 && !isTailscale) {
    return true; // public IPv4
  }

  const ifaces = os.networkInterfaces();
  for (const list of Object.values(ifaces)) {
    if (!list) continue;
    for (const info of list) {
      if (!info || info.internal || info.family !== "IPv4") continue;
      const local = parseIpv4Octets(info.address);
      if (!local) continue;
      if (is192 && local[0] === 192 && local[1] === 168 && local[2] === target[2]) return true;
      if (is10 && local[0] === 10 && local[1] === target[1]) return true;
      if (is172 && local[0] === 172 && local[1] === target[1]) return true;
      if (is169 && local[0] === 169 && local[1] === 254) return true;
      if (isTailscale && local[0] === 100 && local[1] >= 64 && local[1] <= 127) return true;
    }
  }
  return false;
}

type P2pNodeRow = {
  user_id: string;
  node_id: string;
  node_name: string;
  public_url: string;
  secret_hash: string;
  secret_enc: string;
  direct_enabled: boolean;
  relay_fallback: boolean;
  mesh_enabled: boolean;
  updated_at: string | Date;
};

type P2pPeerRow = {
  id: string;
  user_id: string;
  name: string;
  url: string;
  secret_enc: string;
  remote_node_id: string;
  status: string;
  latency_ms: number | null;
  remote_devices_count: number;
  last_seen_at: string | Date | null;
  created_at: string | Date;
};

export type PublicP2pNodeConfig = {
  nodeId: string;
  nodeName: string;
  publicUrl: string;
  lanUrls: string[];
  inviteCode: string;
  directEnabled: boolean;
  relayFallback: boolean;
  meshEnabled: boolean;
  updatedAt: string;
};

export type PublicP2pPeer = {
  id: string;
  name: string;
  url: string;
  remoteNodeId: string;
  status: "online" | "offline" | "unknown";
  latencyMs: number | null;
  remoteDevicesCount: number;
  lastSeenAt: string | null;
  createdAt: string;
};

export type RemotePeerDevice = PublicDevice & {
  peerId: string;
  peerName: string;
  peerUrl: string;
};

function cipherKey(): Buffer {
  const material =
    process.env.PULT_SESSION_SECRET ||
    process.env.PULT_PANEL_PASSWORD ||
    process.env.PULT_LOCAL_PANEL_PASSWORD ||
    "pult-p2p-local-key";
  return createHash("sha256").update(`pult-p2p-aes:${material}`, "utf8").digest();
}

function encryptSecret(plain: string): string {
  if (!plain) return "";
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", cipherKey(), iv);
  const enc = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString("base64url")}.${tag.toString("base64url")}.${enc.toString("base64url")}`;
}

function decryptSecret(encoded: string): string {
  if (!encoded) return "";
  const parts = encoded.split(".");
  if (parts.length !== 3) return "";
  try {
    const iv = Buffer.from(parts[0], "base64url");
    const tag = Buffer.from(parts[1], "base64url");
    const enc = Buffer.from(parts[2], "base64url");
    const decipher = createDecipheriv("aes-256-gcm", cipherKey(), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(enc), decipher.final()]).toString("utf8");
  } catch {
    return "";
  }
}

export function isSafeP2pPeerUrl(raw: string): boolean {
  if (!raw || typeof raw !== "string") return false;
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== "http:" && u.protocol !== "https:") return false;
    if (u.username || u.password) return false;
    const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    if (!host) return false;
    if (host === "0.0.0.0" || host === "::" || host === "metadata.google.internal") return false;
    if (host === "fd00:ec2::254") return false;
    if (host.startsWith("169.254.")) return false;
    return true;
  } catch {
    return false;
  }
}

export function normalizePeerUrl(raw: string): string {
  const u = new URL(raw.trim());
  u.hash = "";
  u.search = "";
  return u.toString().replace(/\/+$/, "");
}

export function detectLocalLanUrls(port = Number(process.env.PORT || 3000)): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const ifaces = os.networkInterfaces();
  for (const list of Object.values(ifaces)) {
    if (!list) continue;
    for (const info of list) {
      if (info.family !== "IPv4" || info.internal) continue;
      if (info.address.startsWith("169.254.")) continue;
      const url = `http://${info.address}:${port}`;
      if (!seen.has(url)) {
        seen.add(url);
        out.push(url);
      }
    }
  }
  out.sort((a, b) => {
    const aLan = a.includes("192.168.") || a.includes("10.") ? 0 : 1;
    const bLan = b.includes("192.168.") || b.includes("10.") ? 0 : 1;
    return aLan - bLan || a.localeCompare(b);
  });
  return out.slice(0, 8);
}

export function buildInviteCode(params: {
  url: string;
  secret: string;
  name: string;
  nodeId: string;
}): string {
  const json = JSON.stringify({
    v: 1,
    url: params.url,
    secret: params.secret,
    name: params.name,
    nodeId: params.nodeId,
  });
  return `${INVITE_PREFIX}${Buffer.from(json, "utf8").toString("base64url")}`;
}

export function parseInviteCode(raw: string): {
  url: string;
  secret: string;
  name: string;
  nodeId: string;
} | null {
  const trimmed = (raw || "").trim();
  if (!trimmed.startsWith(INVITE_PREFIX)) return null;
  try {
    const b64 = trimmed.slice(INVITE_PREFIX.length);
    const parsed = JSON.parse(Buffer.from(b64, "base64url").toString("utf8")) as Record<string, unknown>;
    const url = typeof parsed.url === "string" ? parsed.url.trim() : "";
    const secret = typeof parsed.secret === "string" ? parsed.secret.trim() : "";
    const name = typeof parsed.name === "string" ? parsed.name.trim().slice(0, 80) : "";
    const nodeId = typeof parsed.nodeId === "string" ? parsed.nodeId.trim().slice(0, 64) : "";
    if (!url || !secret || !isSafeP2pPeerUrl(url)) return null;
    return { url: normalizePeerUrl(url), secret, name: name || new URL(url).host, nodeId };
  } catch {
    return null;
  }
}

async function ensureNodeRow(userId: string): Promise<P2pNodeRow> {
  const existing = await sql<P2pNodeRow>(`select * from p2p_nodes where user_id = $1`, [userId]);
  if (existing[0]) return existing[0];
  const nodeId = newId("node");
  const secret = `p2p_${randomBytes(24).toString("base64url")}`;
  const inserted = await sql<P2pNodeRow>(
    `insert into p2p_nodes (user_id, node_id, node_name, public_url, secret_hash, secret_enc)
     values ($1, $2, $3, '', $4, $5)
     on conflict (user_id) do update set updated_at = p2p_nodes.updated_at
     returning *`,
    [userId, nodeId, "Пульт-узел", hashToken(secret), encryptSecret(secret)],
  );
  return inserted[0];
}

function toPublicNodeConfig(row: P2pNodeRow, fallbackOrigin?: string): PublicP2pNodeConfig {
  const lanUrls = detectLocalLanUrls();
  const envPublicUrl = readPublicUrl();
  const effectivePublicUrl = row.public_url || envPublicUrl;
  const preferredUrl =
    (effectivePublicUrl && isSafeP2pPeerUrl(effectivePublicUrl) ? normalizePeerUrl(effectivePublicUrl) : "") ||
    lanUrls[0] ||
    (fallbackOrigin && isSafeP2pPeerUrl(fallbackOrigin) ? normalizePeerUrl(fallbackOrigin) : "http://127.0.0.1:3000");
  const secret = decryptSecret(row.secret_enc);
  return {
    nodeId: row.node_id,
    nodeName: row.node_name,
    publicUrl: effectivePublicUrl,
    lanUrls,
    inviteCode: secret
      ? buildInviteCode({ url: preferredUrl, secret, name: row.node_name, nodeId: row.node_id })
      : "",
    directEnabled: Boolean(row.direct_enabled),
    relayFallback: Boolean(row.relay_fallback),
    meshEnabled: Boolean(row.mesh_enabled),
    updatedAt: iso(row.updated_at) ?? new Date().toISOString(),
  };
}

export async function getNodeConfig(userId: string, fallbackOrigin?: string): Promise<PublicP2pNodeConfig> {
  const row = await ensureNodeRow(userId);
  return toPublicNodeConfig(row, fallbackOrigin);
}

export async function updateNodeConfig(
  userId: string,
  patch: {
    nodeName?: string;
    publicUrl?: string;
    directEnabled?: boolean;
    relayFallback?: boolean;
    meshEnabled?: boolean;
    rotateSecret?: boolean;
  },
  fallbackOrigin?: string,
): Promise<PublicP2pNodeConfig> {
  const cur = await ensureNodeRow(userId);
  const nodeName = patch.nodeName !== undefined ? patch.nodeName.trim().slice(0, 60) || "Пульт-узел" : cur.node_name;
  let publicUrl = cur.public_url;
  if (patch.publicUrl !== undefined) {
    const raw = patch.publicUrl.trim();
    if (!raw) publicUrl = "";
    else if (!isSafeP2pPeerUrl(raw)) throw new Error("Недопустимый URL узла");
    else publicUrl = normalizePeerUrl(raw);
  }
  const directEnabled = patch.directEnabled ?? cur.direct_enabled;
  const relayFallback = patch.relayFallback ?? cur.relay_fallback;
  const meshEnabled = patch.meshEnabled ?? cur.mesh_enabled;
  let secretHash = cur.secret_hash;
  let secretEnc = cur.secret_enc;
  if (patch.rotateSecret) {
    const fresh = `p2p_${randomBytes(24).toString("base64url")}`;
    secretHash = hashToken(fresh);
    secretEnc = encryptSecret(fresh);
  }
  const rows = await sql<P2pNodeRow>(
    `update p2p_nodes
     set node_name = $2,
         public_url = $3,
         secret_hash = $4,
         secret_enc = $5,
         direct_enabled = $6,
         relay_fallback = $7,
         mesh_enabled = $8,
         updated_at = now()
     where user_id = $1
     returning *`,
    [userId, nodeName, publicUrl, secretHash, secretEnc, directEnabled, relayFallback, meshEnabled],
  );
  return toPublicNodeConfig(rows[0], fallbackOrigin);
}

export async function authenticateFederationRequest(
  request: Request,
): Promise<{ userId: string; nodeId: string; nodeName: string } | null> {
  const secret = (request.headers.get("x-pult-node-secret") || "").trim();
  if (!secret || secret.length < 16 || secret.length > 200) return null;
  const hash = hashToken(secret);
  const rows = await sql<P2pNodeRow>(
    `select * from p2p_nodes where secret_hash = $1 and mesh_enabled = true limit 1`,
    [hash],
  );
  const row = rows[0];
  if (!row || !hashesEqual(row.secret_hash, hash)) return null;
  return { userId: row.user_id, nodeId: row.node_id, nodeName: row.node_name };
}

function toPublicPeer(row: P2pPeerRow): PublicP2pPeer {
  const st = row.status === "online" || row.status === "offline" ? row.status : "unknown";
  return {
    id: row.id,
    name: row.name,
    url: row.url,
    remoteNodeId: row.remote_node_id || "",
    status: st,
    latencyMs: row.latency_ms == null ? null : Number(row.latency_ms),
    remoteDevicesCount: Number(row.remote_devices_count || 0),
    lastSeenAt: iso(row.last_seen_at),
    createdAt: iso(row.created_at) ?? new Date().toISOString(),
  };
}

export async function listPeers(userId: string): Promise<PublicP2pPeer[]> {
  const rows = await sql<P2pPeerRow>(
    `select * from p2p_peers where user_id = $1 order by created_at asc`,
    [userId],
  );
  return rows.map(toPublicPeer);
}

export async function getActivePeerUrlsForUser(userId: string): Promise<string[]> {
  const rows = await sql<{ url: string }>(
    `select url from p2p_peers where user_id = $1 and status <> 'offline' order by latency_ms asc nulls last limit 8`,
    [userId],
  );
  return rows.map((r) => r.url).filter((u) => isSafeP2pPeerUrl(u));
}

export async function collectAutoPeerUrls(
  userId: string,
  baseUrl?: string,
  explicit?: string,
): Promise<string[]> {
  const normalizedBase =
    baseUrl && isSafeP2pPeerUrl(baseUrl) ? normalizePeerUrl(baseUrl) : "";
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (raw: string) => {
    const trimmed = (raw || "").trim();
    if (!trimmed || !isSafeP2pPeerUrl(trimmed)) return;
    const norm = normalizePeerUrl(trimmed);
    if (normalizedBase && norm === normalizedBase) return;
    if (seen.has(norm) || out.length >= 12) return;
    seen.add(norm);
    out.push(norm);
  };

  if (explicit) {
    for (const part of explicit.split(/[\s,;]+/)) push(part);
  }
  const publicUrl = readPublicUrl();
  if (publicUrl) push(publicUrl);
  const [activePeers, lanUrls] = await Promise.all([
    getActivePeerUrlsForUser(userId).catch(() => [] as string[]),
    Promise.resolve(detectLocalLanUrls()),
  ]);
  for (const u of activePeers) push(u);
  for (const u of lanUrls) push(u);
  return out;
}

export function ensureServerDiscoveryBeacon(): void {
  if (p2pGlobal.pultServerUdpBeaconStarted) return;
  p2pGlobal.pultServerUdpBeaconStarted = true;
  try {
    const socket = dgram.createSocket({ type: "udp4", reuseAddr: true });
    socket.on("error", () => {
      try {
        socket.close();
      } catch {
        // ignore
      }
      p2pGlobal.pultServerUdpBeaconStarted = false;
    });
    socket.on("message", (msg, rinfo) => {
      const text = msg.toString("utf8").trim();
      const parts = text.split(/\s+/);
      if (parts.length !== 3 || parts[0] !== "PULT_SERVER_DISCOVER") return;
      const tokenPrefix = parts[1];
      const nonce = parts[2];
      if (tokenPrefix.length < 6 || tokenPrefix.length > 20) return;
      if (nonce.length < 8 || nonce.length > 64 || !/^[A-Za-z0-9_-]+$/.test(nonce)) return;
      void (async () => {
        try {
          const rows = await sql<{ token_hash: string }>(
            `select token_hash from devices where token_prefix = $1 and revoked_at is null limit 5`,
            [tokenPrefix],
          );
          if (!rows.length) return;
          const detected = detectLocalLanUrls();
          const urls = detected.length
            ? detected
            : [`http://127.0.0.1:${Number(process.env.PORT || 3000)}`];
          const urlsJoined = urls.join(",");
          for (const row of rows) {
            if (!row.token_hash) continue;
            const proof = createHmac("sha256", row.token_hash)
              .update(`pult-srv:${nonce}:${urlsJoined}`, "utf8")
              .digest("hex");
            const reply = Buffer.from(
              JSON.stringify({ proto: "pult-server-v1", nonce, urls, urlsJoined, proof }),
              "utf8",
            );
            socket.send(reply, rinfo.port, rinfo.address, () => {});
          }
        } catch {
          // stay silent on errors
        }
      })();
    });
    socket.bind(P2P_SERVER_UDP_PORT, () => {
      try {
        socket.unref();
      } catch {
        // ignore
      }
    });
  } catch {
    p2pGlobal.pultServerUdpBeaconStarted = false;
  }
}

export function ensureAutoDiscovery(userId: string): void {
  ensureServerDiscoveryBeacon();
  if (!userId) return;
  if (!p2pGlobal.pultAutoDiscoveryAt) {
    p2pGlobal.pultAutoDiscoveryAt = new Map<string, number>();
  }
  const now = Date.now();
  const last = p2pGlobal.pultAutoDiscoveryAt.get(userId) || 0;
  if (now - last < AUTO_DISCOVERY_THROTTLE_MS) return;
  p2pGlobal.pultAutoDiscoveryAt.set(userId, now);

  void (async () => {
    await Promise.allSettled([
      discoverLanP2PDevices(userId, 1_200).catch(() => {}),
      probeAllPeers(userId).catch(() => {}),
    ]);
    if (process.env.PULT_DISABLE_AUTO_BRIDGE === "1") return;
    try {
      const user = await findUserById(userId);
      if (user?.username !== "owner") return;
      const tools = hostTools();
      if (!tools.adb && !tools.idb) return;
      const targets = await discoverHostTargets();
      if (targets.length > 0) {
        await syncLocalBridge(userId);
      }
    } catch {
      // silent background discovery
    }
  })();
}

export async function addPeer(
  userId: string,
  input: { inviteCode?: string; url?: string; secret?: string; name?: string },
): Promise<PublicP2pPeer> {
  let url = "";
  let secret = "";
  let name = "";
  let remoteNodeId = "";

  if (input.inviteCode && input.inviteCode.trim()) {
    const parsed = parseInviteCode(input.inviteCode);
    if (!parsed) throw new Error("Некорректный инвайт-код (ожидается pult-p2p://...)");
    url = parsed.url;
    secret = parsed.secret;
    name = input.name?.trim() || parsed.name;
    remoteNodeId = parsed.nodeId;
  } else {
    const rawUrl = (input.url || "").trim();
    if (!isSafeP2pPeerUrl(rawUrl)) throw new Error("Некорректный или запрещённый URL узла");
    url = normalizePeerUrl(rawUrl);
    secret = (input.secret || "").trim();
    if (secret.length < 16) throw new Error("Ключ узла слишком короткий (минимум 16 символов)");
    name = (input.name || "").trim().slice(0, 80) || new URL(url).host;
  }

  const count = await sql<{ n: string | number }>(
    `select count(*)::int as n from p2p_peers where user_id = $1`,
    [userId],
  );
  if (Number(count[0]?.n ?? 0) >= 24) throw new Error("Достигнут лимит P2P-узлов (24)");

  const id = newId("peer");
  const rows = await sql<P2pPeerRow>(
    `insert into p2p_peers (id, user_id, name, url, secret_enc, remote_node_id, status)
     values ($1, $2, $3, $4, $5, $6, 'unknown')
     returning *`,
    [id, userId, name, url, encryptSecret(secret), remoteNodeId],
  );
  return probePeerRow(rows[0]);
}

export async function deletePeer(userId: string, peerId: string): Promise<boolean> {
  const rows = await sql<{ id: string }>(
    `delete from p2p_peers where id = $1 and user_id = $2 returning id`,
    [peerId, userId],
  );
  return rows.length > 0;
}

export async function getOwnedPeerRow(userId: string, peerId: string): Promise<P2pPeerRow | null> {
  const rows = await sql<P2pPeerRow>(
    `select * from p2p_peers where id = $1 and user_id = $2 limit 1`,
    [peerId, userId],
  );
  return rows[0] ?? null;
}

async function fetchPeerJson<T>(
  peer: P2pPeerRow,
  path: string,
  init: RequestInit = {},
  timeoutMs = 5_000,
): Promise<T> {
  if (!isSafeP2pPeerUrl(peer.url)) throw new Error("Недопустимый URL P2P-узла");
  const secret = decryptSecret(peer.secret_enc);
  if (!secret) throw new Error("Не удалось расшифровать ключ P2P-узла");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("timeout")), timeoutMs);
  try {
    const res = await fetch(`${peer.url}${path}`, {
      ...init,
      headers: {
        "content-type": "application/json",
        "x-pult-node-secret": secret,
        ...(init.headers || {}),
      },
      signal: controller.signal,
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => "");
      throw new Error(`HTTP ${res.status}${txt ? `: ${txt.slice(0, 160)}` : ""}`);
    }
    return (await res.json()) as T;
  } finally {
    clearTimeout(timer);
  }
}

export async function probePeerRow(peer: P2pPeerRow): Promise<PublicP2pPeer> {
  const started = Date.now();
  try {
    const data = await fetchPeerJson<{
      ok: boolean;
      nodeId?: string;
      nodeName?: string;
      devicesCount?: number;
    }>(peer, "/api/p2p/handshake", { method: "GET" }, 4_000);
    const latency = Date.now() - started;
    const rows = await sql<P2pPeerRow>(
      `update p2p_peers
       set status = 'online',
           latency_ms = $2,
           remote_node_id = coalesce(nullif($3, ''), remote_node_id),
           remote_devices_count = $4,
           last_seen_at = now()
       where id = $1
       returning *`,
      [peer.id, latency, data.nodeId || "", Number(data.devicesCount || 0)],
    );
    return toPublicPeer(rows[0] ?? peer);
  } catch {
    const rows = await sql<P2pPeerRow>(
      `update p2p_peers set status = 'offline', latency_ms = null where id = $1 returning *`,
      [peer.id],
    );
    return toPublicPeer(rows[0] ?? peer);
  }
}

export async function probeAllPeers(userId: string): Promise<PublicP2pPeer[]> {
  const rows = await sql<P2pPeerRow>(`select * from p2p_peers where user_id = $1 order by created_at asc`, [userId]);
  return Promise.all(rows.map((row) => probePeerRow(row)));
}

export async function fetchAllRemoteDevices(userId: string): Promise<RemotePeerDevice[]> {
  const rows = await sql<P2pPeerRow>(
    `select * from p2p_peers where user_id = $1 and status = 'online' order by created_at asc`,
    [userId],
  );
  const lists = await Promise.all(
    rows.map(async (peer) => {
      try {
        const res = await fetchPeerJson<{ devices?: PublicDevice[] }>(
          peer,
          "/api/p2p/devices",
          { method: "GET" },
          4_000,
        );
        return (Array.isArray(res.devices) ? res.devices : []).map((d) => ({
          ...d,
          peerId: peer.id,
          peerName: peer.name,
          peerUrl: peer.url,
        }));
      } catch {
        return [] as RemotePeerDevice[];
      }
    }),
  );
  return lists.flat();
}

export async function proxyPeerCommand(
  userId: string,
  peerId: string,
  deviceId: string,
  type: CommandType,
  payload: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const peer = await getOwnedPeerRow(userId, peerId);
  if (!peer) throw new Error("P2P-узел не найден");
  return fetchPeerJson<Record<string, unknown>>(
    peer,
    "/api/p2p/proxy",
    {
      method: "POST",
      body: JSON.stringify({ deviceId, type, payload }),
    },
    20_000,
  );
}

/**
 * Direct device-to-server P2P execution over Wi-Fi / LAN / Tailscale / ZeroTier.
 * Signed with HMAC-SHA256(device.token_hash, `${ts}:${body}`).
 * Returns delivered=false cleanly if unreachable so the queued command falls back to server relay.
 */
export async function tryDirectP2PCommand(
  userId: string,
  device: DeviceRow,
  commandId: string,
  type: string,
  payload: Record<string, unknown>,
): Promise<{ delivered: boolean; latencyMs?: number }> {
  const endpoint = (device.p2p_endpoint || "").trim().replace(/\/+$/, "");
  if (
    !endpoint ||
    !isSafeP2pPeerUrl(endpoint) ||
    !isLikelyReachableDirectEndpoint(endpoint) ||
    isEndpointTemporarilyUnreachable(endpoint)
  ) {
    return { delivered: false };
  }

  const cfg = await ensureNodeRow(userId);
  if (!cfg.direct_enabled) return { delivered: false };

  const bodyStr = JSON.stringify({ id: commandId, type, payload });
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = createHmac("sha256", device.token_hash).update(`${ts}:${bodyStr}`, "utf8").digest("hex");
  const timeoutMs = type === "screenshot" || type === "ui_tree" || type === "install_app" ? 6_000 : 2_000;
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("p2p_timeout")), timeoutMs);

  try {
    const res = await fetch(`${endpoint}/p2p/exec`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-pult-p2p-ts": ts,
        "x-pult-p2p-sig": sig,
      },
      body: bodyStr,
      signal: controller.signal,
    });
    if (!res.ok) {
      ensureAutoDiscovery(userId);
      return { delivered: false };
    }
    const data = asRecord(await res.json());
    const latencyMs = Date.now() - started;
    const exitCode = typeof data.exitCode === "number" ? data.exitCode : data.ok === false ? 1 : 0;
    const stdout = typeof data.stdout === "string" ? data.stdout : "";
    const stderr = typeof data.stderr === "string" ? data.stderr : "";
    const resultPayload: Record<string, unknown> = {
      ...parseJsonField(data.payload),
      _transport: "p2p_direct",
      _latencyMs: latencyMs,
    };
    await completeCommandDirect(commandId, { exitCode, stdout, stderr, payload: resultPayload });
    clearEndpointUnreachable(endpoint);
    return { delivered: true, latencyMs };
  } catch {
    markEndpointUnreachable(endpoint);
    ensureAutoDiscovery(userId);
    return { delivered: false };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Lightweight direct P2P frame capture for live screen streaming.
 * Does NOT create a row in `commands` so streaming doesn't spam command history.
 */
export async function tryDirectP2PScreenFrame(
  userId: string,
  device: DeviceRow,
  opts?: { quality?: number; maxWidth?: number },
): Promise<{ fileId: string; latencyMs: number } | null> {
  const endpoint = (device.p2p_endpoint || "").trim().replace(/\/+$/, "");
  if (
    !endpoint ||
    !isSafeP2pPeerUrl(endpoint) ||
    !isLikelyReachableDirectEndpoint(endpoint) ||
    isEndpointTemporarilyUnreachable(endpoint)
  ) {
    return null;
  }

  const cfg = await ensureNodeRow(userId);
  if (!cfg.direct_enabled) return null;

  const quality = Math.max(30, Math.min(90, Math.round(Number(opts?.quality) || 55)));
  const maxWidth = Math.max(240, Math.min(1080, Math.round(Number(opts?.maxWidth) || 540)));
  const bodyStr = JSON.stringify({
    id: `live_${Date.now()}`,
    type: "screenshot",
    payload: { format: "jpeg", quality, maxWidth },
  });
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = createHmac("sha256", device.token_hash).update(`${ts}:${bodyStr}`, "utf8").digest("hex");
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("p2p_frame_timeout")), 3_000);

  try {
    const res = await fetch(`${endpoint}/p2p/exec`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-pult-p2p-ts": ts,
        "x-pult-p2p-sig": sig,
      },
      body: bodyStr,
      signal: controller.signal,
    });
    if (!res.ok) {
      ensureAutoDiscovery(userId);
      return null;
    }
    const data = asRecord(await res.json());
    const latencyMs = Date.now() - started;
    const exitCode = typeof data.exitCode === "number" ? data.exitCode : data.ok === false ? 1 : 0;
    const resultPayload = parseJsonField(data.payload);
    const fileId = typeof resultPayload.fileId === "string" ? resultPayload.fileId.trim() : "";
    if (exitCode !== 0 || !fileId) return null;
    await setScreenshot(device.id, fileId);
    await sql(`update devices set last_heartbeat_at = now() where id = $1`, [device.id]);
    clearEndpointUnreachable(endpoint);
    return { fileId, latencyMs };
  } catch {
    markEndpointUnreachable(endpoint);
    ensureAutoDiscovery(userId);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export type DiscoveredLanDevice = {
  deviceId: string;
  name: string;
  p2pUrl: string;
  model: string;
};

/** Sends UDP broadcast discovery on LAN port 17655 to locate Pult P2P Android nodes. */
export async function discoverLanP2PDevices(
  userId: string,
  timeoutMs = 1_500,
): Promise<DiscoveredLanDevice[]> {
  const userDevices = await sql<DeviceRow>(
    `select * from devices where user_id = $1 and revoked_at is null`,
    [userId],
  );
  if (!userDevices.length) return [];
  const byPrefix = new Map<string, DeviceRow>();
  for (const d of userDevices) {
    if (d.token_prefix) byPrefix.set(d.token_prefix, d);
  }

  return new Promise((resolve) => {
    const found = new Map<string, DiscoveredLanDevice>();
    const socket = dgram.createSocket("udp4");
    let closed = false;
    const finish = () => {
      if (closed) return;
      closed = true;
      try {
        socket.close();
      } catch {
        // ignore
      }
      resolve(Array.from(found.values()));
    };

    const timer = setTimeout(finish, timeoutMs);
    socket.on("error", () => {
      clearTimeout(timer);
      finish();
    });
    socket.on("message", (msg) => {
      try {
        const parsed = JSON.parse(msg.toString("utf8")) as Record<string, unknown>;
        if (parsed.proto !== "pult-p2p-v1") return;
        const p2pUrl = typeof parsed.p2pUrl === "string" ? parsed.p2pUrl.trim() : "";
        const prefix = typeof parsed.tokenPrefix === "string" ? parsed.tokenPrefix.trim() : "";
        if (!p2pUrl || !prefix || !isSafeP2pPeerUrl(p2pUrl)) return;
        const dev = byPrefix.get(prefix);
        if (!dev) return;
        if (!found.has(dev.id)) {
          found.set(dev.id, {
            deviceId: dev.id,
            name: dev.name,
            p2pUrl: normalizePeerUrl(p2pUrl),
            model: typeof parsed.model === "string" ? parsed.model : "",
          });
          updateDeviceP2pEndpoint(userId, dev.id, p2pUrl).catch(() => {});
        }
      } catch {
        // ignore malformed LAN broadcast
      }
    });
    socket.bind(0, () => {
      try {
        socket.setBroadcast(true);
        const probe = Buffer.from("PULT_P2P_DISCOVER", "utf8");
        socket.send(probe, P2P_DEFAULT_UDP_PORT, "255.255.255.255", () => {});
      } catch {
        clearTimeout(timer);
        finish();
      }
    });
  });
}
