import { captureLocalScreenFrame } from "@/lib/host-tools";
import {
  getLatestLiveFrame,
  markStreamViewer,
  publishLiveFrame,
  shouldTriggerStreamStart,
  waitForLiveFrame,
} from "@/lib/live-frames";
import { tryDirectP2PScreenFrame } from "@/lib/p2p";
import { requirePanel } from "@/lib/panel-auth";
import {
  enqueueCommand,
  getOwnedDevice,
  getOwnedFile,
  listCommands,
  toPublicDevice,
} from "@/lib/store";
import { errorJson, json } from "@/lib/viewer";

export const dynamic = "force-dynamic";
export const maxDuration = 20;

function clampInt(raw: string | null, min: number, max: number, fallback: number): number {
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function binaryFrameResponse(
  bytes: Buffer,
  mime: string,
  meta: { transport: string; latencyMs: number; seq?: number; fileId?: string },
): Response {
  const headers: Record<string, string> = {
    "content-type": mime || "image/jpeg",
    "cache-control": "private, no-store",
    "x-pult-transport": meta.transport,
    "x-pult-latency-ms": String(Math.max(1, Math.round(meta.latencyMs))),
    "x-content-type-options": "nosniff",
  };
  if (meta.seq && meta.seq > 0) headers["x-pult-frame-seq"] = String(meta.seq);
  if (meta.fileId) headers["x-pult-file-id"] = meta.fileId;
  return new Response(new Uint8Array(bytes), { status: 200, headers });
}

export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  const key = await requirePanel(request);
  if (key instanceof Response) return key;

  const { id } = await context.params;
  const device = await getOwnedDevice(key, id);
  if (!device) return errorJson("Устройство не найдено", 404);

  if (device.kind === "simulator" || device.kind === "bridge") {
    return errorJson("Стрим экрана недоступен для этого типа устройства", 400);
  }

  const pub = toPublicDevice(device);
  if (!pub.online) {
    return json({ error: "Устройство не в сети", offline: true }, 409);
  }

  const url = new URL(request.url);
  const quality = clampInt(url.searchParams.get("quality"), 30, 90, 55);
  const maxWidth = clampInt(url.searchParams.get("maxWidth"), 240, 1080, 540);
  const afterSeq = clampInt(url.searchParams.get("afterSeq"), 0, 1_000_000_000, 0);
  const started = Date.now();

  markStreamViewer(device.id);

  // Fast path 0: fresh frame already pushed into memory bus
  const latest = getLatestLiveFrame(device.id);
  if (latest && latest.seq > afterSeq && Date.now() - latest.capturedAt < 2500) {
    return binaryFrameResponse(latest.bytes, latest.mime, {
      transport: latest.transport,
      latencyMs: Date.now() - latest.capturedAt,
      seq: latest.seq,
      fileId: latest.fileId,
    });
  }

  // Path 1: local ADB / IDB target — direct binary frame without polluting command history
  if (device.kind === "target") {
    const frame = await captureLocalScreenFrame(device);
    if (frame) {
      const entry = publishLiveFrame(device.id, frame.bytes, frame.mime, {
        transport: "adb_direct",
      });
      return binaryFrameResponse(frame.bytes, frame.mime, {
        transport: "adb_direct",
        latencyMs: Date.now() - started,
        seq: entry?.seq,
      });
    }
  }

  // Path 2: direct P2P SDK node (skips unreachable LAN IPs in 0 ms via subnet check + circuit breaker)
  if (device.p2p_endpoint) {
    const p2pFrame = await tryDirectP2PScreenFrame(key, device, { quality, maxWidth });
    if (p2pFrame) {
      const file = await getOwnedFile(key, p2pFrame.fileId);
      if (file) {
        const bytes = Buffer.from(file.content_b64, "base64");
        const entry = publishLiveFrame(device.id, bytes, file.mime || "image/jpeg", {
          transport: "p2p_direct",
          fileId: p2pFrame.fileId,
        });
        return binaryFrameResponse(bytes, file.mime || "image/jpeg", {
          transport: "p2p_direct",
          latencyMs: p2pFrame.latencyMs,
          seq: entry?.seq,
          fileId: p2pFrame.fileId,
        });
      }
    }
  }

  // Path 3: push-stream or relay command with inline long-poll (1 HTTP request instead of 5)
  const hasStreamPush = pub.capabilities.includes("stream_push");
  const recent = await listCommands(key, id, 10);
  let activeCmdId = "";
  let transport = hasStreamPush ? "stream_push" : "relay";

  if (hasStreamPush) {
    const existingStream = recent.find(
      (c) => c.type === "stream_start" && (c.status === "queued" || c.status === "running"),
    );
    const streamRecentEnough = latest && Date.now() - latest.capturedAt < 2500;
    if (existingStream) {
      activeCmdId = existingStream.id;
    } else if (!streamRecentEnough && shouldTriggerStreamStart(device.id)) {
      const cmd = await enqueueCommand(key, id, "stream_start", { quality, maxWidth });
      activeCmdId = cmd.id;
    }
  } else {
    const existing = recent.find(
      (c) => c.type === "screenshot" && (c.status === "queued" || c.status === "running"),
    );
    const cmd =
      existing ??
      (await enqueueCommand(key, id, "screenshot", {
        format: "jpeg",
        quality,
        maxWidth,
      }));
    activeCmdId = cmd.id;
    transport = "relay";
  }

  const waited = await waitForLiveFrame(device.id, afterSeq, 5_500, request.signal);
  if (waited) {
    return binaryFrameResponse(waited.bytes, waited.mime, {
      transport: waited.transport || transport,
      latencyMs: Date.now() - started,
      seq: waited.seq,
      fileId: waited.fileId,
    });
  }

  return json({ pending: true, commandId: activeCmdId, transport }, 202);
}
