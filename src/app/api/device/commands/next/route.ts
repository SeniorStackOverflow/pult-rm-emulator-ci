import { requireDevice } from "@/lib/device-auth";
import { claimNextBridgeCommand, claimNextCommand, getDevice, toPublicCommand } from "@/lib/store";
import { json } from "@/lib/viewer";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function GET(request: Request) {
  const device = await requireDevice(request);
  if (device instanceof Response) return device;
  const url = new URL(request.url);
  const waitRaw = Number(url.searchParams.get("wait") ?? "0");
  const waitSec = Number.isFinite(waitRaw) ? Math.min(8, Math.max(0, waitRaw)) : 0;
  const deadline = Date.now() + waitSec * 1000;

  while (true) {
    const command = device.kind === "bridge" ? await claimNextBridgeCommand(device.id) : await claimNextCommand(device.id);
    if (command) {
      const pub = toPublicCommand(command);
      const target = command.device_id === device.id ? device : await getDevice(command.device_id);
      return json({
        command: {
          id: pub.id,
          type: pub.type,
          payload: pub.payload,
          createdAt: pub.createdAt,
          deviceId: command.device_id,
          targetId: target?.target_id ?? null,
          platform: target?.platform ?? device.platform ?? "android",
        },
      });
    }
    if (Date.now() >= deadline) {
      return json({ command: null });
    }
    await sleep(400);
  }
}
