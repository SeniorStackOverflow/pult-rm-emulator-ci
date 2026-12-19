import { getOwnedDevice, listCommands, listDevices, listEvents, toPublicCommand, toPublicDevice, toPublicEvent } from "@/lib/store";
import { requirePanel } from "@/lib/panel-auth";
import { tickSimulator } from "@/lib/simulator";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function GET(request: Request) {
  const key = await requirePanel(request);
  if (key instanceof Response) return key;
  const url = new URL(request.url);
  const deviceId = url.searchParams.get("deviceId");
  const encoder = new TextEncoder();

  const stream = new ReadableStream({
    async start(controller) {
      const send = (event: string, data: unknown) => {
        controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
      };
      try {
        for (let i = 0; i < 20; i += 1) {
          if (deviceId) {
            let device = await getOwnedDevice(key, deviceId);
            if (device?.kind === "simulator") {
              await tickSimulator(key);
              device = await getOwnedDevice(key, deviceId);
            }
            if (!device) {
              send("error", { error: "Устройство не найдено" });
              break;
            }
            const [commands, events] = await Promise.all([
              listCommands(key, deviceId, 30),
              listEvents(key, deviceId, 20),
            ]);
            send("snapshot", {
              device: toPublicDevice(device),
              commands: commands.map(toPublicCommand),
              events: events.map(toPublicEvent),
            });
          } else {
            const devices = await listDevices(key, { includeSimulator: false });
            send("devices", { devices: devices.map(toPublicDevice) });
          }
          await sleep(1000);
        }
        send("end", { ok: true });
      } catch {
        send("error", { error: "stream_failed" });
      } finally {
        controller.close();
      }
    },
  });

  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream",
      "cache-control": "private, no-store",
      connection: "keep-alive",
    },
  });
}
