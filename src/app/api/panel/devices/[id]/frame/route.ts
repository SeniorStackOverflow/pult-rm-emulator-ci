import { captureLocalScreenFrame } from "@/lib/host-tools";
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

function clampInt(raw: string | null, min: number, max: number, fallback: number): number {
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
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

  if (!toPublicDevice(device).online) {
    return json({ error: "Устройство не в сети", offline: true }, 409);
  }

  const url = new URL(request.url);
  const quality = clampInt(url.searchParams.get("quality"), 30, 90, 60);
  const maxWidth = clampInt(url.searchParams.get("maxWidth"), 240, 1080, 640);

  // Path 1: local ADB / IDB target — direct binary frame without polluting command history
  if (device.kind === "target") {
    const started = Date.now();
    const frame = await captureLocalScreenFrame(device);
    if (frame) {
      const latencyMs = Date.now() - started;
      return new Response(new Uint8Array(frame.bytes), {
        status: 200,
        headers: {
          "content-type": frame.mime,
          "cache-control": "private, no-store",
          "x-pult-transport": "adb_direct",
          "x-pult-latency-ms": String(latencyMs),
          "x-content-type-options": "nosniff",
        },
      });
    }
  }

  // Path 2: direct P2P SDK node over LAN / Wi-Fi / Tailscale
  if (device.p2p_endpoint) {
    const p2pFrame = await tryDirectP2PScreenFrame(key, device, { quality, maxWidth });
    if (p2pFrame) {
      const file = await getOwnedFile(key, p2pFrame.fileId);
      if (file) {
        const bytes = Buffer.from(file.content_b64, "base64");
        return new Response(new Uint8Array(bytes), {
          status: 200,
          headers: {
            "content-type": file.mime || "image/jpeg",
            "cache-control": "private, no-store",
            "x-pult-transport": "p2p_direct",
            "x-pult-file-id": p2pFrame.fileId,
            "x-pult-latency-ms": String(p2pFrame.latencyMs),
            "x-content-type-options": "nosniff",
          },
        });
      }
    }
  }

  // Path 3: relay fallback via command queue (deduplicate active screenshot command)
  const recent = await listCommands(key, id, 10);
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

  return json({ pending: true, commandId: cmd.id, transport: "relay" }, 202);
}
