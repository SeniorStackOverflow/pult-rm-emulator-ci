import { deviceUserId, requireDevice } from "@/lib/device-auth";
import { insertEvent, toPublicEvent } from "@/lib/store";
import { asRecord, asString, readJson } from "@/lib/validate";
import { errorJson, json } from "@/lib/viewer";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  const device = await requireDevice(request);
  if (device instanceof Response) return device;
  try {
    const body = asRecord(await readJson(request, 16_000));
    const kind = asString(body.kind, 40);
    if (kind !== "clipboard" && kind !== "file" && kind !== "notification" && kind !== "system") {
      return errorJson("Неизвестный тип события", 400);
    }
    const event = await insertEvent(
      deviceUserId(device),
      device.id,
      kind,
      asString(body.title, 120) || null,
      asString(body.body, 1000) || null,
      asRecord(body.payload),
    );
    return json({ event: toPublicEvent(event) }, 201);
  } catch (error) {
    const message = error instanceof Error ? error.message : "bad_request";
    if (message === "payload_too_large") return errorJson("Слишком большой запрос", 413);
    return errorJson("Некорректное событие", 400);
  }
}
