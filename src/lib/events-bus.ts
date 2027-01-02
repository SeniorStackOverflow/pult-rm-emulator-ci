import { EventEmitter } from "node:events";
import pg from "pg";
import { sql } from "./db";

const CHANNEL = "pult_events";

type BusPayload = {
  kind: "cmd" | "user";
  target: string;
};

const busState = globalThis as unknown as {
  pultEventEmitter?: EventEmitter;
  pultPgListener?: pg.Client | null;
  pultPgConnecting?: boolean;
  pultPgRetryTimer?: NodeJS.Timeout | null;
  pultPgBackoffMs?: number;
};

function getEmitter(): EventEmitter {
  if (!busState.pultEventEmitter) {
    const emitter = new EventEmitter();
    emitter.setMaxListeners(0);
    busState.pultEventEmitter = emitter;
  }
  return busState.pultEventEmitter;
}

function handleBusPayload(payload: BusPayload): void {
  const emitter = getEmitter();
  if (payload.kind === "cmd") {
    emitter.emit(`cmd:${payload.target}`);
  } else if (payload.kind === "user") {
    emitter.emit(`user:${payload.target}`);
  }
}

function schedulePgReconnect(): void {
  if (busState.pultPgRetryTimer) return;
  const delay = Math.min(30_000, busState.pultPgBackoffMs ?? 1_000);
  busState.pultPgBackoffMs = Math.min(30_000, delay * 2);
  busState.pultPgRetryTimer = setTimeout(() => {
    busState.pultPgRetryTimer = null;
    ensurePgListener();
  }, delay);
  if (typeof busState.pultPgRetryTimer.unref === "function") {
    busState.pultPgRetryTimer.unref();
  }
}

function ensurePgListener(): void {
  const databaseUrl = process.env.DATABASE_URL?.trim() ?? "";
  if (!databaseUrl) return;
  if (busState.pultPgListener || busState.pultPgConnecting) return;

  busState.pultPgConnecting = true;
  const client = new pg.Client({ connectionString: databaseUrl });

  const onDrop = () => {
    if (busState.pultPgListener === client) {
      busState.pultPgListener = null;
    }
    client.removeAllListeners();
    client.end().catch(() => {});
    schedulePgReconnect();
  };

  client.on("error", onDrop);
  client.on("end", onDrop);
  client.on("notification", (msg) => {
    if (msg.channel !== CHANNEL || !msg.payload) return;
    try {
      const parsed = JSON.parse(msg.payload) as Partial<BusPayload>;
      if ((parsed.kind === "cmd" || parsed.kind === "user") && typeof parsed.target === "string") {
        handleBusPayload({ kind: parsed.kind, target: parsed.target });
      }
    } catch {
      // ignore malformed notification
    }
  });

  client
    .connect()
    .then(async () => {
      await client.query(`listen ${CHANNEL}`);
      busState.pultPgListener = client;
      busState.pultPgConnecting = false;
      busState.pultPgBackoffMs = 1_000;
    })
    .catch(() => {
      busState.pultPgConnecting = false;
      client.removeAllListeners();
      client.end().catch(() => {});
      schedulePgReconnect();
    });
}

function notifyPg(payload: BusPayload): void {
  const databaseUrl = process.env.DATABASE_URL?.trim() ?? "";
  if (!databaseUrl) return;
  ensurePgListener();
  sql(`select pg_notify($1, $2)`, [CHANNEL, JSON.stringify(payload)]).catch(() => {});
}

export function emitCommandQueued(deviceId: string, bridgeId?: string | null): void {
  const targets = new Set<string>([deviceId]);
  if (bridgeId) targets.add(bridgeId);
  for (const target of targets) {
    const payload: BusPayload = { kind: "cmd", target };
    handleBusPayload(payload);
    notifyPg(payload);
  }
}

export function emitUserUpdate(userId: string | null | undefined): void {
  if (!userId) return;
  const payload: BusPayload = { kind: "user", target: userId };
  handleBusPayload(payload);
  notifyPg(payload);
}

export function waitForCommandWake(
  keys: string[],
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<void> {
  if (timeoutMs <= 0 || signal?.aborted) return Promise.resolve();
  ensurePgListener();
  const emitter = getEmitter();
  const events = [...new Set(keys.filter(Boolean))].map((k) => `cmd:${k}`);

  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      for (const evt of events) emitter.off(evt, done);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, timeoutMs);
    for (const evt of events) emitter.on(evt, done);
    signal?.addEventListener("abort", done, { once: true });
  });
}

export function subscribeUserUpdates(userId: string, cb: () => void): () => void {
  ensurePgListener();
  const emitter = getEmitter();
  const event = `user:${userId}`;
  emitter.on(event, cb);
  return () => {
    emitter.off(event, cb);
  };
}
