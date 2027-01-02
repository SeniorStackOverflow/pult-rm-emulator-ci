import { NextResponse, type NextRequest } from "next/server";
import { hasSessionCookie } from "./lib/panel-http";

const PANEL_PAGES = new Set(["/", "/control", "/pair", "/lab", "/patcher", "/p2p", "/scenarios"]);

function isPublic(pathname: string): boolean {
  if (pathname === "/login" || pathname === "/favicon.ico") return true;
  if (pathname.startsWith("/api/device/")) return true;
  if (pathname.startsWith("/api/agent/")) return true;
  if (pathname.startsWith("/api/p2p/")) return true;
  if (pathname.startsWith("/dl/")) return true;
  if (pathname === "/api/panel/login") return true;
  if (pathname.startsWith("/api/scenarios/webhook/")) return true;
  if (pathname.startsWith("/_next/")) return true;
  return false;
}

function withSecurityHeaders(response: NextResponse): NextResponse {
  response.headers.set("X-Content-Type-Options", "nosniff");
  response.headers.set("X-Frame-Options", "DENY");
  response.headers.set("Referrer-Policy", "no-referrer");
  return response;
}

export async function middleware(request: NextRequest) {
  const { pathname } = request.nextUrl;
  if (isPublic(pathname)) return withSecurityHeaders(NextResponse.next());

  const signedIn = hasSessionCookie(request);
  if (pathname.startsWith("/api/panel/")) {
    if (!signedIn) {
      return withSecurityHeaders(
        NextResponse.json(
          { error: "Нужен вход в Пульт" },
          { status: 401, headers: { "cache-control": "private, no-store" } },
        ),
      );
    }
    return withSecurityHeaders(NextResponse.next());
  }

  if (PANEL_PAGES.has(pathname) && !signedIn) {
    const host = request.headers.get("host") || request.nextUrl.host;
    const proto = request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim() || request.nextUrl.protocol.replace(":", "");
    return withSecurityHeaders(NextResponse.redirect(`${proto}://${host}/login`, 302));
  }

  return withSecurityHeaders(NextResponse.next());
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|api/panel/patcher).*)"],
};
