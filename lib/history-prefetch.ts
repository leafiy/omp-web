import { HistoryRequestError } from "./history-client-cache";
import type { SessionInfo } from "./types";

/** Conversations fetched ahead, so that switching to them does not wait for the network. */
export const HISTORY_PREFETCH_LIMIT = 10;
const START_DELAY_MS = 2_000;
const GAP_MS = 400;
const BUSY_RETRY_MS = 1_000;
const WEAK_RETRY_MS = 15_000;

/** A conversation is fetched again when its stamp changes. */
export interface PrefetchTarget { id: string; stamp: string }

/**
 * The conversations most likely to be opened next: unread, running, pinned, then
 * the most recent ones (`sessions` is newest first). A running conversation is
 * fetched once, not after every message, and again when it has finished.
 */
export function pickPrefetchTargets(
  sessions: SessionInfo[],
  { selected, unread, running, pinned }: { selected: string | null; unread: Iterable<string>; running: ReadonlySet<string>; pinned: Iterable<string> },
  limit = HISTORY_PREFETCH_LIMIT,
): PrefetchTarget[] {
  const byId = new Map(sessions.map((session) => [session.id, session]));
  const seen = new Set<string | null>([selected]);
  const targets: PrefetchTarget[] = [];
  for (const id of [...unread, ...running, ...pinned, ...byId.keys()]) {
    if (targets.length >= limit) break;
    const session = byId.get(id);
    if (!session || seen.has(id)) continue;
    seen.add(id);
    targets.push({ id, stamp: running.has(id) ? "running" : session.modified });
  }
  return targets;
}

/** Metered, 2G, hidden and offline tabs only load what the user opens. */
export function canPrefetchHistory(): boolean {
  if (document.visibilityState !== "visible" || navigator.onLine === false) return false;
  const connection = (navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } }).connection;
  return !connection?.saveData && !/(?:^|-)2g$/.test(connection?.effectiveType ?? "");
}

export interface HistoryPrefetcher { update(targets: PrefetchTarget[]): void; stop(): void }

/** One request at a time, and only while no opened conversation is waiting for the network. */
export function createHistoryPrefetcher({ load, busy, available }: {
  load: (sessionId: string) => Promise<unknown>;
  busy: () => boolean;
  available: () => boolean;
}): HistoryPrefetcher {
  const fetched = new Map<string, string>();
  let targets: PrefetchTarget[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let working = false, stopped = false;

  const schedule = (ms: number) => {
    if (!stopped && !working && timer === undefined) timer = setTimeout(() => void run(), ms);
  };
  const run = async () => {
    timer = undefined;
    const next = targets.find((target) => fetched.get(target.id) !== target.stamp);
    if (stopped || !next) return;
    if (!available()) { schedule(WEAK_RETRY_MS); return; }
    if (busy()) { schedule(BUSY_RETRY_MS); return; }
    working = true;
    let delay = GAP_MS;
    try {
      await load(next.id);
      fetched.set(next.id, next.stamp);
    } catch (error) {
      // The server's refusal stands until the conversation changes. Anything else
      // is a weak connection, or an opened conversation that took precedence.
      if (error instanceof HistoryRequestError) fetched.set(next.id, next.stamp);
      else delay = WEAK_RETRY_MS;
    }
    working = false;
    schedule(delay);
  };
  return {
    update(next) {
      targets = next;
      if (next.some((target) => fetched.get(target.id) !== target.stamp)) schedule(START_DELAY_MS);
    },
    stop() {
      stopped = true;
      clearTimeout(timer);
      timer = undefined;
    },
  };
}
