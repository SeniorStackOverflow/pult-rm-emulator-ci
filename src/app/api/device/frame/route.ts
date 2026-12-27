import { requireDevice } from "@/lib/device-auth";
import { sql } from "@/lib/db";
import {
  isStreamViewerActive,
  publishLiveFrame,
  shouldTouchDeviceHeartbeat,
} from "@/lib/live-frames";
import { errorJson, json } from "@/lib/viewer";

export const dynamic = "force-dynamic";

const MAX_FRAME_BYTES = 2 * 1024 * 1024;

function parseDim(raw: string | null): number {
  if (!raw) return 0;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0 || n > 20_000) return 0;
  return Math.round(n);
}

export async function POST(request: Request) {
  const device = await requireDevice(request);
  if (device instanceof Response) return device;

  const contentType = (request.headers.get("content-type") || "").toLowerCase();
  const mime = contentType.includes("image/png") ? "image/png" : "image/jpeg";
  const declaredLen = Number(request.headers.get("content-length") || "0");
  if (Number.isFinite(declaredLen) && declaredLen > MAX_FRAME_BYTES) {
    return errorJson("Кадр слишком большой", 413);
  }

  let raw: ArrayBuffer;
  try {
    raw = await request.arrayBuffer();
  } catch {
    return errorJson("Не удалось прочитать кадр", 400);
  }
  const bytes = Buffer.from(raw);
  if (bytes.length === 0) return errorJson("Пустой кадр", 400);
  if (bytes.length > MAX_FRAME_BYTES) return errorJson("Кадр слишком большой", 413);

  const url = new URL(request.url);
  const width = parseDim(url.searchParams.get("w"));
  const height = parseDim(url.searchParams.get("h"));

  const entry = publishLiveFrame(device.id, bytes, mime, {
    width,
    height,
    transport: "stream_push",
  });
  if (!entry) return errorJson("Не удалось сохранить кадр", 400);

  if (shouldTouchDeviceHeartbeat(device.id, 15_000)) {
    sql(`update devices set last_heartbeat_at = now() where id = $1`, [device.id]).catch(() => {});
  }

  return json({
    ok: true,
    seq: entry.seq,
    watching: isStreamViewerActive(device.id),
  });
}
