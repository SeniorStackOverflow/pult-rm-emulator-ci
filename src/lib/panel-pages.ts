import { readFile } from "node:fs/promises";
import path from "node:path";
import { hasPanelSession } from "./panel-session";
import { LOGIN_HTML } from "../panel/login-html";

const APP_HTML_PATH = path.join(process.cwd(), "src", "panel", "app.html");

const SECURITY_HEADERS: Record<string, string> = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "private, no-store",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "content-security-policy":
    "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https://pool.img.aptoide.com https://image.winudf.com; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
};

const pageCache = globalThis as unknown as { pultAppHtml?: string };

async function readAppHtml(): Promise<string> {
  if (process.env.NODE_ENV === "production" && pageCache.pultAppHtml) {
    return pageCache.pultAppHtml;
  }
  const content = await readFile(APP_HTML_PATH, "utf8");
  if (process.env.NODE_ENV === "production") {
    pageCache.pultAppHtml = content;
  }
  return content;
}

function html(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: SECURITY_HEADERS,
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
      headers: {
        Location: `${proto}://${host}/login`,
        "cache-control": "private, no-store",
        "x-content-type-options": "nosniff",
        "x-frame-options": "DENY",
        "referrer-policy": "no-referrer",
      },
    });
  }
  return html(await readAppHtml());
}
