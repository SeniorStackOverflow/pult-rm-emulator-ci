import { readSdkFile } from "@/lib/agent-files";

export const dynamic = "force-dynamic";

export async function GET() {
  const source = await readSdkFile("PultClient.java");
  return new Response(source, {
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "private, no-store",
    },
  });
}
