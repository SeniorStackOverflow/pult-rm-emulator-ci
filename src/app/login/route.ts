import { serveLogin } from "@/lib/panel-pages";

export const dynamic = "force-dynamic";

export async function GET() {
  return serveLogin();
}
