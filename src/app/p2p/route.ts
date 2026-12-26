import { hasPanelSession } from "@/lib/panel-session";

export const dynamic = "force-dynamic";

const HEADERS: Record<string, string> = {
  "cache-control": "private, no-store",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
};

export async function GET(request: Request) {
  const url = new URL(request.url);
  const host = request.headers.get("host") || url.host;
  const proto = request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim() || url.protocol.replace(":", "");
  const target = (await hasPanelSession(request)) ? "/" : "/login";
  return new Response(null, {
    status: 302,
    headers: {
      ...HEADERS,
      Location: `${proto}://${host}${target}`,
    },
  });
}
