import { isApiRequestAllowed } from "./request-security";
import { isRequestAuthenticated, webAuthRequired } from "./web-auth";

export const historyHeaders = { "Cache-Control": "private, no-store" };
export function guardHistoryRequest(req: Request): Response | undefined {
  if (!isApiRequestAllowed(req)) return Response.json({ error: "Untrusted request" }, { status: 403, headers: historyHeaders });
  if (!isRequestAuthenticated(req)) return webAuthRequired(historyHeaders);
}

/** A reverse proxy that compresses the body may turn our ETag into a weak one. */
export function etagMatches(req: Request, etag: string): boolean {
  return req.headers.get("if-none-match")?.replace(/^W\//, "") === etag;
}
