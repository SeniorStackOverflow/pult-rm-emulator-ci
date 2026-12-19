import { readAgentFile, readSdkFile } from "@/lib/agent-files";
import { requirePanel } from "@/lib/panel-auth";
import { json } from "@/lib/viewer";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const key = await requirePanel(request);
  if (key instanceof Response) return key;
  const [agent, installer, bridge, sdk, sdkReadme] = await Promise.all([
    readAgentFile("pult_agent.py"),
    readAgentFile("install.sh"),
    readAgentFile("bridge_agent.py"),
    readSdkFile("PultClient.java"),
    readSdkFile("README.md"),
  ]);
  return json({ agent, installer, bridge, sdk, sdkReadme, version: "2.0.0" });
}
