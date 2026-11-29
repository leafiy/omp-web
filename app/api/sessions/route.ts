import { createHash } from "node:crypto";
import { NextResponse } from "next/server";
import { etagMatches } from "@/lib/history-http";
import { listAllSessions } from "@/lib/session-reader";
import { getRunningRpcSessionIds, getWaitingRpcSessionIds } from "@/lib/rpc-manager";
import { sessionPinState } from "@/lib/session-pin-state";
import type { SessionInfo } from "@/lib/types";
import { summarizeUserMessage } from "@/lib/user-message-content";

export const dynamic = "force-dynamic";

// Every open page refreshes this list every 15 seconds. Titles and the sidebar
// filter only need the start of the first prompt, not a whole pasted document.
const FIRST_MESSAGE_MAX_CHARS = 500;
const clippedFirstMessages = new WeakMap<SessionInfo, string>();

function listItem(session: SessionInfo): SessionInfo {
  if ((session.firstMessage?.length ?? 0) <= FIRST_MESSAGE_MAX_CHARS) return session;
  let firstMessage = clippedFirstMessages.get(session);
  if (firstMessage === undefined) {
    firstMessage = summarizeUserMessage(session.firstMessage).slice(0, FIRST_MESSAGE_MAX_CHARS);
    clippedFirstMessages.set(session, firstMessage);
  }
  return { ...session, firstMessage };
}

export async function GET(req: Request) {
  try {
    const sessions = (await listAllSessions()).map(listItem);
    const body = JSON.stringify({ sessions, runningSessionIds: getRunningRpcSessionIds(), waitingSessionIds: getWaitingRpcSessionIds(), pinState: sessionPinState().snapshot() });
    const etag = `"${createHash("sha256").update(body).digest("hex")}"`;
    const headers = { "Cache-Control": "no-store", ETag: etag };
    if (etagMatches(req, etag)) return new Response(null, { status: 304, headers });
    return new Response(body, { headers: { ...headers, "Content-Type": "application/json" } });
  } catch (error) {
    return NextResponse.json(
      { error: String(error) },
      { status: 500 }
    );
  }
}
