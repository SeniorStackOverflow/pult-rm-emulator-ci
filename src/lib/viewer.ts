import { requireIdentity } from "../../cursor/identity.js";

export type Viewer = {
  verified: true;
  sub: string;
  email: string;
  name: string;
  kind: "person" | "key";
  stage: "production" | "preview";
  simulated: boolean;
  appVisibility: string;
};

export async function requireViewer(request: Request): Promise<Viewer | Response> {
  const identity = await requireIdentity(request);
  if (identity instanceof Response) return identity;
  const viewer = identity as Viewer;
  return viewer;
}

export function ownerKey(viewer: Viewer): string {
  const stage = viewer.stage === "preview" ? "preview" : "production";
  return `${stage}:${viewer.sub}`;
}

export function json(data: unknown, status = 200): Response {
  return Response.json(data, {
    status,
    headers: {
      "cache-control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "no-referrer",
    },
  });
}

export function errorJson(message: string, status: number): Response {
  return json({ error: message }, status);
}
