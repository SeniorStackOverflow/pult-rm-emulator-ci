import { EventEmitter } from "node:events";

export type LiveFrameEntry = {
  bytes: Buffer;
  mime: string;
  seq: number;
  capturedAt: number;
  width: number;
  height: number;
  transport: string;
  fileId?: string;
};

const MAX_FRAME_BYTES = 2 * 1024 * 1024;
const MAX_CACHED_DEVICES = 32;
const FRAME_EVICT_MS = 2 * 60 * 1000;
const VIEWER_ACTIVE_TTL_MS = 12_000;
const STREAM_START_COOLDOWN_MS = 5_000;

type FrameBusState = {
  frames: Map<string, LiveFrameEntry>;
  seqByDevice: Map<string, number>;
  viewers: Map<string, number>;
  lastStreamStartAt: Map<string, number>;
  lastHeartbeatTouchAt: Map<string, number>;
  emitter: EventEmitter;
};

const g = globalThis as unknown as { pultLiveFrameBus?: FrameBusState };

function bus(): FrameBusState {
  if (!g.pultLiveFrameBus) {
    const emitter = new EventEmitter();
    emitter.setMaxListeners(0);
    g.pultLiveFrameBus = {
      frames: new Map(),
      seqByDevice: new Map(),
      viewers: new Map(),
      lastStreamStartAt: new Map(),
      lastHeartbeatTouchAt: new Map(),
      emitter,
    };
  }
  return g.pultLiveFrameBus;
}

function pruneStaleFrames(state: FrameBusState, now: number): void {
  if (state.frames.size <= MAX_CACHED_DEVICES) return;
  for (const [deviceId, entry] of state.frames.entries()) {
    if (now - entry.capturedAt > FRAME_EVICT_MS) {
      state.frames.delete(deviceId);
    }
  }
}

export function publishLiveFrame(
  deviceId: string,
  bytes: Buffer,
  mime: string,
  meta: { width?: number; height?: number; transport?: string; fileId?: string } = {},
): LiveFrameEntry | null {
  if (!deviceId || !bytes || bytes.length === 0 || bytes.length > MAX_FRAME_BYTES) {
    return null;
  }
  const state = bus();
  const now = Date.now();
  const seq = (state.seqByDevice.get(deviceId) ?? 0) + 1;
  state.seqByDevice.set(deviceId, seq);
  const entry: LiveFrameEntry = {
    bytes,
    mime: mime || "image/jpeg",
    seq,
    capturedAt: now,
    width: meta.width && meta.width > 0 ? Math.round(meta.width) : 0,
    height: meta.height && meta.height > 0 ? Math.round(meta.height) : 0,
    transport: meta.transport || "relay",
    ...(meta.fileId ? { fileId: meta.fileId } : {}),
  };
  state.frames.set(deviceId, entry);
  pruneStaleFrames(state, now);
  state.emitter.emit(`frame:${deviceId}`, entry);
  return entry;
}

export function getLatestLiveFrame(deviceId: string): LiveFrameEntry | null {
  return bus().frames.get(deviceId) ?? null;
}

export function waitForLiveFrame(
  deviceId: string,
  afterSeq: number,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<LiveFrameEntry | null> {
  const state = bus();
  const current = state.frames.get(deviceId);
  if (current && current.seq > afterSeq) {
    return Promise.resolve(current);
  }
  if (timeoutMs <= 0 || signal?.aborted) {
    return Promise.resolve(null);
  }
  const event = `frame:${deviceId}`;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (entry: LiveFrameEntry | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      state.emitter.off(event, onFrame);
      signal?.removeEventListener("abort", onAbort);
      resolve(entry);
    };
    const onFrame = (entry: LiveFrameEntry) => {
      if (entry.seq > afterSeq) finish(entry);
    };
    const onAbort = () => finish(null);
    const timer = setTimeout(() => finish(null), timeoutMs);
    state.emitter.on(event, onFrame);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function markStreamViewer(deviceId: string): void {
  if (!deviceId) return;
  bus().viewers.set(deviceId, Date.now());
}

export function isStreamViewerActive(deviceId: string): boolean {
  const at = bus().viewers.get(deviceId) ?? 0;
  return at > 0 && Date.now() - at < VIEWER_ACTIVE_TTL_MS;
}

export function shouldTriggerStreamStart(deviceId: string): boolean {
  const state = bus();
  const now = Date.now();
  const last = state.lastStreamStartAt.get(deviceId) ?? 0;
  if (now - last < STREAM_START_COOLDOWN_MS) return false;
  state.lastStreamStartAt.set(deviceId, now);
  return true;
}

export function shouldTouchDeviceHeartbeat(deviceId: string, minIntervalMs = 15_000): boolean {
  const state = bus();
  const now = Date.now();
  const last = state.lastHeartbeatTouchAt.get(deviceId) ?? 0;
  if (now - last < minIntervalMs) return false;
  state.lastHeartbeatTouchAt.set(deviceId, now);
  return true;
}
