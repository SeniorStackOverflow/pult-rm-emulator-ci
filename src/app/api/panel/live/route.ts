import { subscribeUserUpdates } from "@/lib/events-bus";
import { ensureAutoDiscovery } from "@/lib/p2p";
import { getOwnedDevice, listCommands, listDevices, listEvents, toPublicCommand, toPublicDevice, toPublicEvent } from "@/lib/store";
import { requirePanel } from "@/lib/panel-auth";
import { tickSimulator } from "@/lib/simulator";
import { ensureScenarioScheduler } from "@/lib/scenario-engine";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

const STREAM_MAX_MS = 25_000;
const KEEPALIVE_MS = 8_000;
const DEBOUNCE_MS = 200;
const SIM_TICK_MS = 2_000;

export async function GET(request: Request) {
  const key = await requirePanel(request);
  if (key instanceof Response) return key;
  ensureAutoDiscovery(key);
  ensureScenarioScheduler();
  const url = new URL(request.url);
  const deviceId = url.searchParams.get("deviceId");
  const encoder = new TextEncoder();

  const stream = new ReadableStream({
    start(controller) {
      let closed = false;
      let dirty = false;
      let sending = false;
      let isSimulator = false;
      let debounceTimer: NodeJS.Timeout | null = null;
      let keepaliveTimer: NodeJS.Timeout | null = null;
      let endTimer: NodeJS.Timeout | null = null;
      let simTimer: NodeJS.Timeout | null = null;
      let unsubscribe: (() => void) | null = null;
      let lastSentEvent = "";
      let lastSentPayload = "";

      const sendRaw = (chunk: string) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(chunk));
        } catch {
          cleanup();
        }
      };

      const send = (event: string, data: unknown) => {
        sendRaw(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      };

      const sendIfChanged = (event: string, data: unknown) => {
        const payload = JSON.stringify(data);
        if (event === lastSentEvent && payload === lastSentPayload) return;
        lastSentEvent = event;
        lastSentPayload = payload;
        sendRaw(`event: ${event}\ndata: ${payload}\n\n`);
      };

      const cleanup = () => {
        if (closed) return;
        closed = true;
        if (debounceTimer) clearTimeout(debounceTimer);
        if (keepaliveTimer) clearInterval(keepaliveTimer);
        if (endTimer) clearTimeout(endTimer);
        if (simTimer) clearInterval(simTimer);
        if (unsubscribe) unsubscribe();
        request.signal.removeEventListener("abort", cleanup);
        try {
          controller.close();
        } catch {
          // already closed
        }
      };

      const pushSnapshot = async () => {
        if (closed || request.signal.aborted) {
          cleanup();
          return;
        }
        if (sending) {
          dirty = true;
          return;
        }
        sending = true;
        try {
          do {
            dirty = false;
            if (closed || request.signal.aborted) break;
            if (deviceId) {
              let device = await getOwnedDevice(key, deviceId);
              if (device?.kind === "simulator") {
                isSimulator = true;
                await tickSimulator(key);
                device = await getOwnedDevice(key, deviceId);
              }
              if (!device) {
                send("error", { error: "Устройство не найдено" });
                cleanup();
                return;
              }
              const [commands, events] = await Promise.all([
                listCommands(key, deviceId, 30),
                listEvents(key, deviceId, 20),
              ]);
              sendIfChanged("snapshot", {
                device: toPublicDevice(device),
                commands: commands.map(toPublicCommand),
                events: events.map(toPublicEvent),
              });
            } else {
              const devices = await listDevices(key, { includeSimulator: false });
              sendIfChanged("devices", { devices: devices.map(toPublicDevice) });
            }
          } while (dirty && !closed && !request.signal.aborted);
        } catch {
          send("error", { error: "stream_failed" });
          cleanup();
        } finally {
          sending = false;
        }
      };

      const trigger = () => {
        if (closed || debounceTimer) return;
        debounceTimer = setTimeout(() => {
          debounceTimer = null;
          pushSnapshot().catch(() => cleanup());
        }, DEBOUNCE_MS);
      };

      if (request.signal.aborted) {
        cleanup();
        return;
      }

      request.signal.addEventListener("abort", cleanup, { once: true });
      unsubscribe = subscribeUserUpdates(key, trigger);

      keepaliveTimer = setInterval(() => {
        sendRaw(": ping\n\n");
      }, KEEPALIVE_MS);

      endTimer = setTimeout(() => {
        send("end", { ok: true });
        cleanup();
      }, STREAM_MAX_MS);

      if (deviceId) {
        simTimer = setInterval(() => {
          if (isSimulator) trigger();
        }, SIM_TICK_MS);
      }

      pushSnapshot().catch(() => cleanup());
    },
  });

  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream",
      "cache-control": "private, no-store",
      connection: "keep-alive",
      "x-content-type-options": "nosniff",
    },
  });
}
