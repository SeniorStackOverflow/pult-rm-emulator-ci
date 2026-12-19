import { hasPanelSession } from "./panel-session";
import { LOGIN_HTML } from "../panel/login-html";
import { PANEL_HTML } from "../panel/panel-html";

function html(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "private, no-store",
    },
  });
}

export function serveLogin(): Response {
  return html(LOGIN_HTML);
}

export async function servePanel(request: Request): Promise<Response> {
  if (!(await hasPanelSession(request))) {
    const host = request.headers.get("host") || new URL(request.url).host;
    const proto = request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim() || new URL(request.url).protocol.replace(":", "");
    return new Response(null, {
      status: 302,
      headers: { Location: `${proto}://${host}/login`, "cache-control": "private, no-store" },
    });
  }
  return html(PANEL_HTML);
}
