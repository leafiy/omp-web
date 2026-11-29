import type { SessionData } from "../hooks/useAgentSession";
import type { AgentMessage } from "./types";
import { historyDisk, type StoredHistory } from "./history-disk-cache";
import type { HistoryDelta } from "./history-page";
import { HISTORY_CURSOR_HEADER, type HistoryTurnSummary } from "./history-turns";

export class HistoryRequestError extends Error { constructor(readonly status: number) { super(`History HTTP ${status}`); } }
/** Nothing arrived for too long; the request was dropped so that a new one can start. */
export class HistoryStalledError extends Error { constructor() { super("History request timed out"); this.name = "HistoryStalledError"; } }

interface Pending {
  promise: Promise<SessionData>;
  controller: AbortController;
  /** Conversations on screen that wait for this response. Prefetches and chats left behind do not count. */
  waiters: number;
  /** Its response may predate a newer message, so it must not be cached or shared. */
  detached: boolean;
  received: number;
  listeners: Set<HistoryLoadOptions>;
}
/**
 * `data` is the last server snapshot and `etag` its validator. `view` is what the
 * conversation showed when it was left, when that is newer than `data`.
 */
interface Entry extends StoredHistory { pending?: Pending }
/** The part of the disk cache used here; every method is safe to call when it is off. */
export interface HistoryStore {
  read(key: string): Promise<StoredHistory | undefined>;
  write(key: string, value: StoredHistory): void;
  remove(prefix: string): void;
}
export interface HistoryLoadOptions {
  /** Aborting stops waiting. The download itself goes on for the cache unless something else needs it dropped. */
  signal?: AbortSignal;
  /** A prefetch: low priority, and dropped when an opened conversation has nothing to show. */
  background?: boolean;
  onProgress?: (bytes: number) => void;
  /** Called before the network answers when this browser's disk knows the conversation. */
  onSnapshot?: (data: SessionData) => void;
}

const superseded = () => new DOMException("History request superseded", "AbortError");
const prefixOf = (url: string) => url.split("?")[0] + "?";
const sessionPrefix = (sessionId: string) => `/api/sessions/${encodeURIComponent(sessionId)}?`;

async function readBody(response: Response, onChunk: (bytes: number) => void): Promise<string> {
  if (!response.body) return response.text();
  const reader = response.body.getReader(), decoder = new TextDecoder();
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    onChunk(value.byteLength);
    text += decoder.decode(value, { stream: true });
  }
}

/** Null when the delta does not continue the snapshot it is meant for. */
function mergeDelta(base: SessionData | undefined, response: SessionData, delta: HistoryDelta): SessionData | null {
  if (!base?.page || base.page.prefix.totalMessages + base.context.messages.length !== delta.from) return null;
  const grew = response.context.messages.length > 0;
  return {
    ...response,
    page: { ...base.page, version: delta.version, total: delta.total, cursor: delta.cursor },
    context: {
      ...response.context,
      // An unchanged list keeps its identity, so nothing re-renders or scrolls.
      messages: grew ? [...base.context.messages, ...response.context.messages] : base.context.messages,
      entryIds: grew ? [...base.context.entryIds, ...response.context.entryIds] : base.context.entryIds,
    },
  };
}

/**
 * Bounded RAM per tab, backed by the optional disk cache. No credentials or runtime state.
 *
 * A snapshot stays displayable after newer messages arrive: opening a conversation
 * shows what is known at once and revalidates it. Invalidating only guarantees that
 * the next load asks the server again instead of sharing an older response. Callers
 * already awaiting that older response still get it (aborting it surfaced as
 * "AbortError" chat failures when a title update raced a reload); it is aborted only
 * once nobody waits for it, so it cannot hold up the connection.
 */
export function createHistoryClientCache(
  fetcher: typeof fetch = (...args) => fetch(...args),
  maxBytes = 64 * 1024 * 1024,
  maxEntries = 48,
  timeouts = { firstByte: 25_000, idle: 15_000 },
  disk?: HistoryStore,
) {
  const cache = new Map<string, Entry>();
  const inFlight = new Set<Pending>();
  const deleted = new Set<string>();

  function detach(entry: Entry) {
    const pending = entry.pending;
    if (!pending) return;
    entry.pending = undefined;
    pending.detached = true;
    if (pending.waiters === 0) pending.controller.abort(superseded());
  }
  function remove(key: string) {
    const entry = cache.get(key);
    if (!entry) return;
    cache.delete(key);
    detach(entry);
  }
  /** Only the conversation itself is stored, not the branches previewed in it. */
  const stored = (url: string) => disk && !url.includes("leafId=") ? disk : undefined;
  function save(url: string, entry: Entry) {
    if (!entry.data && !entry.view) return;
    stored(url)?.write(url, { data: entry.data, etag: entry.etag, bytes: entry.bytes, view: entry.view, viewBytes: entry.viewBytes });
  }
  function clear(prefix = "") { for (const key of [...cache.keys()]) if (key.startsWith(prefix)) remove(key); }
  function touch(key: string, entry: Entry) { cache.delete(key); cache.set(key, entry); }
  function dropEmpty(key: string, entry: Entry) {
    if (cache.get(key) === entry && !entry.pending && !entry.data && !entry.view) cache.delete(key);
  }
  function trim() {
    let bytes = [...cache.values()].reduce((n, entry) => n + entry.bytes + entry.viewBytes, 0);
    for (const [key, entry] of [...cache]) {
      // The most recent conversation is always kept, or it could never be revalidated.
      if (cache.size <= 1 || (cache.size <= maxEntries && bytes <= maxBytes)) break;
      bytes -= entry.bytes + entry.viewBytes; remove(key);
    }
  }
  /** An opened conversation with nothing to show gets the connection to itself. */
  function preemptUnwanted(keep?: Entry) {
    for (const [key, entry] of [...cache]) {
      if (entry === keep || !entry.pending || entry.pending.waiters > 0) continue;
      detach(entry);
      dropEmpty(key, entry);
    }
  }
  function join(pending: Pending, options: HistoryLoadOptions): Promise<SessionData> {
    const { signal, background, onProgress } = options;
    if (background || signal?.aborted) return pending.promise;
    pending.waiters++;
    pending.listeners.add(options);
    if (pending.received) onProgress?.(pending.received);
    signal?.addEventListener("abort", () => {
      pending.waiters--;
      pending.listeners.delete(options);
      if (pending.detached && pending.waiters === 0) pending.controller.abort(superseded());
    }, { once: true });
    return pending.promise;
  }
  /** A conversation this tab does not hold may still be on disk, with its validators. */
  async function restore(url: string, entry: Entry, pending: Pending, store: HistoryStore): Promise<void> {
    const found = await store.read(url);
    if (!found || pending.detached || entry.data || cache.get(url) !== entry) return;
    entry.data = found.data; entry.etag = found.etag; entry.bytes = found.bytes;
    if (!entry.view) { entry.view = found.view; entry.viewBytes = found.viewBytes; }
    touch(url, entry);
    trim();
    const shown = entry.view ?? entry.data;
    if (shown) for (const listener of [...pending.listeners]) listener.onSnapshot?.(shown);
  }
  async function request(url: string, entry: Entry, pending: Pending, background: boolean): Promise<SessionData> {
    const { controller } = pending, store = stored(url);
    if (store && !entry.data && !deleted.has(prefixOf(url))) await restore(url, entry, pending, store);
    if (pending.waiters > 0 && !entry.data && !entry.view) preemptUnwanted(entry);
    const base = entry.data;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const watch = (ms: number) => { clearTimeout(timer); timer = setTimeout(() => controller.abort(new HistoryStalledError()), ms); };
    const aborted = new Promise<never>((_, reject) => controller.signal.addEventListener("abort", () => reject(controller.signal.reason), { once: true }));
    aborted.catch(() => {});
    try {
      if (controller.signal.aborted) throw controller.signal.reason;
      watch(timeouts.firstByte);
      const headers: Record<string, string> = {};
      if (base && entry.etag) headers["If-None-Match"] = entry.etag;
      if (base?.page?.cursor) headers[HISTORY_CURSOR_HEADER] = base.page.cursor;
      const response = await Promise.race([fetcher(url, {
        cache: "no-store", headers, signal: controller.signal, ...(background ? { priority: "low" as const } : {}),
      }), aborted]);
      if ([401, 403].includes(response.status)) { clear(); throw new HistoryRequestError(response.status); }
      if (response.status === 404) { clear(prefixOf(url)); disk?.remove(prefixOf(url)); throw new HistoryRequestError(404); }
      if (response.status === 304 && base) return base;
      if (!response.ok) throw new HistoryRequestError(response.status);
      watch(timeouts.idle);
      const text = await Promise.race([readBody(response, (bytes) => {
        watch(timeouts.idle);
        pending.received += bytes;
        for (const listener of pending.listeners) listener.onProgress?.(pending.received);
      }), aborted]);
      const { delta, ...received } = JSON.parse(text) as SessionData & { delta?: HistoryDelta };
      const expectedId = decodeURIComponent(new URL(url, "http://history.local").pathname.split("/").at(-1)!);
      if (received.sessionId !== expectedId || !Array.isArray(received.context?.messages) || received.context.messages.length !== received.context.entryIds?.length) throw new Error("Invalid history response");
      const data = delta ? mergeDelta(base, received, delta) : received;
      if (!data) {
        entry.data = undefined; entry.etag = undefined; entry.bytes = 0;
        disk?.remove(prefixOf(url));
        throw new Error("Invalid history response");
      }
      // An unwritten live session has no snapshot to keep or revalidate.
      if (cache.get(url) === entry && !pending.detached && !data.unpersisted) {
        entry.data = data; entry.etag = response.headers.get("etag") ?? undefined;
        entry.bytes = (delta ? entry.bytes : 0) + text.length * 3;
        entry.view = undefined; entry.viewBytes = 0;
        deleted.delete(prefixOf(url));
        save(url, entry);
        trim();
      }
      return data;
    } finally { clearTimeout(timer); }
  }
  return {
    /** What to show right away: the conversation as it was left, else its last snapshot. */
    peek(url: string): SessionData | undefined {
      const entry = cache.get(url), shown = entry?.view ?? entry?.data;
      if (entry && shown) touch(url, entry);
      return shown;
    },
    /** Newer content exists: keep showing what is known, but ask the server again. */
    invalidate(sessionId?: string) {
      const prefix = sessionId ? sessionPrefix(sessionId) : "";
      for (const [key, entry] of [...cache]) if (key.startsWith(prefix)) { detach(entry); dropEmpty(key, entry); }
    },
    /** The content itself is gone (deleted, or rewound): nothing old may be shown again. */
    forget(sessionId: string) {
      clear(sessionPrefix(sessionId));
      disk?.remove(sessionPrefix(sessionId));
      deleted.add(sessionPrefix(sessionId));
    },
    /** Keep what a conversation shows when it is left, including messages its snapshot does not have yet. */
    remember(url: string, view: SessionData) {
      if (deleted.has(prefixOf(url))) return;
      const entry = cache.get(url) ?? { bytes: 0, viewBytes: 0 };
      const known = new Set(entry.data?.context.messages);
      const added = view.context.messages.filter((message) => !known.has(message));
      const unchanged = added.length === 0 && view.context.messages.length === known.size;
      const hadView = Boolean(entry.view);
      entry.view = unchanged ? undefined : view;
      entry.viewBytes = unchanged ? 0 : JSON.stringify(added).length * 3;
      if (!entry.view && !entry.data) return;
      touch(url, entry);
      if (entry.view || hadView) save(url, entry);
      trim();
    },
    /** Put what this tab holds on disk, after the disk cache has been turned on. */
    persist() { for (const [key, entry] of cache) save(key, entry); },
    /** A conversation on screen is waiting for the network. */
    busy(): boolean {
      for (const pending of inFlight) if (pending.waiters > 0) return true;
      return false;
    },
    load(url: string, options: HistoryLoadOptions = {}): Promise<SessionData> {
      const previous = cache.get(url);
      if (previous?.pending) {
        if (!options.background && !previous.data && !previous.view) preemptUnwanted(previous);
        touch(url, previous);
        return join(previous.pending, options);
      }
      const entry: Entry = previous ?? { bytes: 0, viewBytes: 0 };
      touch(url, entry);
      const pending: Pending = {
        promise: undefined as unknown as Promise<SessionData>,
        controller: new AbortController(), waiters: 0, detached: false, received: 0, listeners: new Set(),
      };
      pending.promise = Promise.resolve().then(() => request(url, entry, pending, options.background === true)).finally(() => {
        inFlight.delete(pending);
        if (entry.pending === pending) entry.pending = undefined;
        dropEmpty(url, entry);
      });
      // A caller that stopped waiting must not turn a dropped download into an unhandled rejection.
      pending.promise.catch(() => {});
      inFlight.add(pending);
      entry.pending = pending;
      trim();
      return join(pending, options);
    },
  };
}
export const historyClientCache = createHistoryClientCache(undefined, undefined, undefined, undefined, historyDisk);
export function historyUrl(id: string, extra: Record<string, string> = {}): string {
  return `/api/sessions/${encodeURIComponent(id)}?${new URLSearchParams({ window: "1", deferThinking: "1", ...extra })}`;
}

export interface HistoryTurnData { sessionId: string; leafId: string | null; turn: HistoryTurnSummary; messages: AgentMessage[]; entryIds: string[] }

/**
 * Fetch one whole collapsed turn. Not added to the LRU above: the chat view
 * keeps expanded turns, and the response must match the outline it came from.
 */
export async function fetchHistoryTurn(sessionId: string, turn: HistoryTurnSummary, leafId: string | null, fetcher: typeof fetch = (...args) => fetch(...args)): Promise<HistoryTurnData> {
  const query = new URLSearchParams({ deferThinking: "1", leafId: leafId ?? "" });
  const response = await fetcher(`/api/sessions/${encodeURIComponent(sessionId)}/entries/${encodeURIComponent(turn.id)}/turn?${query}`, { cache: "no-store" });
  if (!response.ok) throw new HistoryRequestError(response.status);
  const data = await response.json() as HistoryTurnData;
  if (data.sessionId !== sessionId || !Array.isArray(data.messages) || !Array.isArray(data.entryIds)
    || data.messages.length !== turn.count || data.entryIds.length !== turn.count
    || data.entryIds[0] !== turn.id || data.entryIds.at(-1) !== turn.lastId) throw new HistoryRequestError(409);
  return data;
}
