import { deviceUserId, requireDevice } from "@/lib/device-auth";
import { publishLiveFrame } from "@/lib/live-frames";
import { finishCommandForActor, getOwnedFile, insertEvent, setClipboard, setScreenshot, toPublicCommand } from "@/lib/store";
import { asInt, asRecord, asString, readJson } from "@/lib/validate";
import { errorJson, json } from "@/lib/viewer";

export const dynamic = "force-dynamic";

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  const device = await requireDevice(request);
  if (device instanceof Response) return device;
  const { id } = await context.params;
  try {
    const body = asRecord(await readJson(request));
    const exitCode = asInt(body.exitCode ?? body.exit_code, -255, 255) ?? 1;
    const stdout = asString(body.stdout, 32_000);
    const stderr = asString(body.stderr, 32_000);
    const payload = asRecord(body.payload);
    const finished = await finishCommandForActor(device, id, { exitCode, stdout, stderr, payload });
    if (!finished) return errorJson("Команда не найдена", 404);
    const clipboard = asString(payload.text ?? payload.clipboard, 8000);
    if (payload.text !== undefined || payload.clipboard !== undefined || finished.type === "clipboard_get") {
      await setClipboard(finished.device_id, clipboard);
    }
    const screenshotId = asString(payload.fileId, 80);
    if (finished.type === "screenshot" && screenshotId) {
      await setScreenshot(finished.device_id, screenshotId);
      const userId = deviceUserId(device);
      getOwnedFile(userId, screenshotId)
        .then((file) => {
          if (!file || !file.content_b64) return;
          publishLiveFrame(
            finished.device_id,
            Buffer.from(file.content_b64, "base64"),
            file.mime || "image/jpeg",
            { fileId: screenshotId, transport: "relay" },
          );
        })
        .catch(() => {});
    }
    const eventKind = asString(payload.eventKind, 40);
    if (eventKind === "clipboard" || eventKind === "file" || eventKind === "notification") {
      await insertEvent(
        deviceUserId(device),
        finished.device_id,
        eventKind,
        asString(payload.eventTitle, 120) || finished.type,
        asString(payload.eventBody ?? stdout, 1000) || null,
        payload,
      );
    }
    return json({ command: toPublicCommand(finished) });
  } catch (error) {
    const message = error instanceof Error ? error.message : "bad_request";
    if (message === "payload_too_large") return errorJson("Слишком большой запрос", 413);
    return errorJson("Некорректный результат", 400);
  }
}
