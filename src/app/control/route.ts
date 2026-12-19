import { servePanel } from "@/lib/panel-pages";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  return servePanel(request);
}
