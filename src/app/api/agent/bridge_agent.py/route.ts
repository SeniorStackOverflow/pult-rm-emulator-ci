import { readAgentFile } from "@/lib/agent-files";

export const dynamic = "force-dynamic";

export async function GET() {
  const source = await readAgentFile("bridge_agent.py");
  return new Response(source, {
    headers: {
      "content-type": "text/x-python; charset=utf-8",
      "cache-control": "private, no-store",
    },
  });
}
