import { clearedSessionCookie, readSessionCookie, sessionCookie } from "./panel-http";
import { createSession, lookupSession, revokeSession, sessionMaxAgeSec } from "./sessions";

export {
  clientKey,
  contentDisposition,
  hasSessionCookie,
  mutationAllowed,
  panelPassword,
  passwordConfigured,
  requestIsHttps,
} from "./panel-http";

export async function createSessionCookie(request: Request, userId: string): Promise<string> {
  const token = await createSession(userId);
  return sessionCookie(request, token, sessionMaxAgeSec());
}

export async function clearSessionCookie(request: Request): Promise<string> {
  await revokeSession(readSessionCookie(request));
  return clearedSessionCookie(request);
}

export async function sessionUserId(request: Request): Promise<string | null> {
  return lookupSession(readSessionCookie(request));
}

export async function hasPanelSession(request: Request): Promise<boolean> {
  return (await sessionUserId(request)) !== null;
}
