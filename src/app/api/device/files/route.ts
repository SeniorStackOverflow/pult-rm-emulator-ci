import { deviceUserId, requireDevice } from "@/lib/device-auth";
import { deviceForActor, saveFile, toPublicFile } from "@/lib/store";
import { asRecord, asString, readJson } from "@/lib/validate";
import { errorJson, json } from "@/lib/viewer";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  const device = await requireDevice(request);
  if (device instanceof Response) return device;
  try {
    const body = asRecord(await readJson(request, 12_000_000));
    const name = asString(body.name, 180) || "download.bin";
    const mime = asString(body.mime, 120) || null;
    const content = asString(body.contentBase64, 11_000_000);
    if (!content) return errorJson("Нет содержимого файла", 400);
    const requestedId = asString(body.deviceId, 80) || device.id;
    const ownerDevice = await deviceForActor(device, requestedId);
    if (!ownerDevice) return errorJson("Устройство не найдено", 404);
    const bytes = Buffer.from(content, "base64");
    const saved = await saveFile(deviceUserId(device), ownerDevice.id, name, mime, bytes);
    return json({ file: toPublicFile(saved) }, 201);
  } catch (error) {
    const message = error instanceof Error ? error.message : "bad_request";
    if (message === "payload_too_large") return errorJson("Слишком большой запрос", 413);
    return errorJson(message, 400);
  }
}
