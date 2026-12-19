import { hostTools, syncLocalBridge } from "@/lib/host-tools";
import { requirePanel } from "@/lib/panel-auth";
import { toPublicDevice } from "@/lib/store";
import { json } from "@/lib/viewer";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const key = await requirePanel(request);
  if (key instanceof Response) return key;
  const tools = hostTools();
  return json({
    tools,
    available: tools.adb || tools.idb,
    note: tools.adb || tools.idb
      ? "На этом сервере найдены adb или idb."
      : "На облачном сервере нет adb и idb. Запустите bridge_agent.py на компьютере, к которому подключены телефоны.",
  });
}

export async function POST(request: Request) {
  const key = await requirePanel(request);
  if (key instanceof Response) return key;
  const synced = await syncLocalBridge(key);
  return json({
    tools: synced.tools,
    available: Boolean(synced.bridge),
    bridge: synced.bridge ? toPublicDevice(synced.bridge) : null,
    targets: synced.targets,
  });
}
