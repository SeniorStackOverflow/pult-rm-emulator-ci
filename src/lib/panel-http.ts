export function panelPassword(): string {
  const configured = process.env.PULT_PANEL_PASSWORD?.trim() ?? "";
  if (configured) return configured;
  // The published host never uses a local fallback. This VM does not receive the generated secret.
  const published = (process.env.CURSOR_APP_ID?.trim() ?? "") !== "";
  if (published) return "";
  return process.env.PULT_LOCAL_PANEL_PASSWORD?.trim() ?? "";
}

export function passwordConfigured(): boolean {
  return panelPassword() !== "";
}

export function requestIsHttps(request: Request): boolean {
  const forwarded = request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim();
  if (forwarded) return forwarded === "https";
  try {
    return new URL(request.url).protocol === "https:";
  } catch {
    return false;
  }
}

export function cookieSecure(request: Request): boolean {
  const published = (process.env.CURSOR_APP_ID?.trim() ?? "") !== "";
  return requestIsHttps(request) || published || process.env.PULT_COOKIE_SECURE === "1";
}

const COOKIE = "pult_session";

export function readSessionCookie(request: Request): string {
  const header = request.headers.get("cookie") ?? "";
  for (const part of header.split(";")) {
    const [name, ...rest] = part.trim().split("=");
    if (name === COOKIE) return rest.join("=");
  }
  return "";
}

export function hasSessionCookie(request: Request): boolean {
  return readSessionCookie(request) !== "";
}

export function sessionCookie(request: Request, token: string, maxAge: number): string {
  const secure = cookieSecure(request) ? "; Secure" : "";
  return `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`;
}

export function clearedSessionCookie(request: Request): string {
  const secure = cookieSecure(request) ? "; Secure" : "";
  return `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure}`;
}

export function clientKey(request: Request): string {
  const trustProxy =
    process.env.PULT_TRUST_PROXY === "1" || (process.env.CURSOR_APP_ID?.trim() ?? "") !== "";
  if (!trustProxy) return "local";
  const forwarded = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  return forwarded || request.headers.get("x-real-ip") || "local";
}

export function mutationAllowed(request: Request): boolean {
  const site = request.headers.get("sec-fetch-site");
  if (site) return site === "same-origin" || site === "none";
  return request.headers.get("x-pult-panel") === "1";
}

export function contentDisposition(name: string, inline = false): string {
  const cleaned = name.replace(/[\r\n\0]/g, "").replace(/["\\]/g, "_").trim().slice(0, 180) || "file";
  const ascii = cleaned.replace(/[^\x20-\x7E]/g, "_") || "file";
  const kind = inline ? "inline" : "attachment";
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(cleaned)}`;
}
