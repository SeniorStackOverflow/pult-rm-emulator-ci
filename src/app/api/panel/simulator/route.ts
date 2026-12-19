import { createDevice, findSimulator, setSimulatorEnabled, toPublicDevice } from "@/lib/store";
import { asBool, asRecord, readJson } from "@/lib/validate";
import { requirePanel } from "@/lib/panel-auth";
import { errorJson, json } from "@/lib/viewer";
import { tickSimulator } from "@/lib/simulator";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const key = await requirePanel(request);
  if (key instanceof Response) return key;
  await tickSimulator(key);
  const device = await findSimulator(key);
  return json({ device: device ? toPublicDevice(device) : null });
}

export async function POST(request: Request) {
  const key = await requirePanel(request);
  if (key instanceof Response) return key;
  try {
    const body = asRecord(await readJson(request));
    const enabled = asBool(body.enabled);
    if (enabled === null) return errorJson("Укажите enabled", 400);
    let device = await findSimulator(key);
    if (!device && enabled) {
      const created = await createDevice(key, "Симулятор телефона", "simulator");
      device = created.device;
    }
    if (!device) return json({ device: null });
    const updated = await setSimulatorEnabled(key, device.id, enabled);
    if (enabled) await tickSimulator(key);
    const fresh = await findSimulator(key);
    return json({ device: fresh ? toPublicDevice(fresh) : updated ? toPublicDevice(updated) : null });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Не удалось переключить симулятор";
    return errorJson(message, 400);
  }
}
