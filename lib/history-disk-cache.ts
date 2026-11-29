import type { SessionData } from "../hooks/useAgentSession";
import { readHistoryDiskEnabled } from "./history-disk-preference";
import { HISTORY_FORMAT } from "./history-turns";
import type { SessionInfo } from "./types";

/** One conversation as `history-client-cache` holds it. */
export interface StoredHistory {
  data?: SessionData; etag?: string; bytes: number;
  view?: SessionData; viewBytes: number;
}
/** The sidebar as the server last listed it. */
export interface StoredSessionList { etag: string | null; sessions: SessionInfo[]; pinnedSessionIds: string[] }

interface Usage { bytes: number; usedAt: number }
interface UsageRecord extends Usage { key: string }

const DB_NAME = "omp-web-history";
const DB_VERSION = 1;
const STORES = ["snapshots", "usage", "list"];
const LIST_KEY = "sessions";
/** Same unit as the in-memory budget: about three bytes per character. */
const MAX_BYTES = 240 * 1024 * 1024;
const MAX_RECORD_BYTES = 48 * 1024 * 1024;
const MAX_ENTRIES = 150;
/** After a read that timed out, do not make the next conversations wait as well. */
const READ_PAUSE_MS = 30_000;
/** The server's list can lag behind a conversation that has just been created. */
const RETAIN_RECENT_MS = 10 * 60_000;

function settled(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    // A failed request aborts the transaction; only then does `tx.error` say why.
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction failed"));
  });
}

function isSnapshot(value: unknown, key: string): value is SessionData {
  const data = value as SessionData | undefined;
  return Boolean(data) && typeof data!.sessionId === "string" && key.startsWith(`/api/sessions/${encodeURIComponent(data!.sessionId)}?`)
    && Array.isArray(data!.context?.messages) && Array.isArray(data!.context.entryIds) && Array.isArray(data!.tree);
}

/**
 * Conversations and the session list on this browser's disk (IndexedDB), so a
 * reload shows them before the network answers. Strictly a cache for display:
 * every read is revalidated with the server, and any failure here only costs
 * network time. Nothing is read or written while the setting is off.
 */
export function createHistoryDisk({
  factory = () => globalThis.indexedDB as IDBFactory | undefined,
  enabled: preference = readHistoryDiskEnabled,
  writeDelayMs = 1_000,
  timeoutMs = 1_500,
  maxEntries = MAX_ENTRIES,
  maxBytes = MAX_BYTES,
}: {
  factory?: () => IDBFactory | undefined;
  enabled?: () => boolean;
  writeDelayMs?: number;
  timeoutMs?: number;
  maxEntries?: number;
  maxBytes?: number;
} = {}) {
  const queue = new Map<string, StoredHistory>();
  let queuedList: StoredSessionList | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let opening: Promise<IDBDatabase> | undefined;
  let generation = 0;
  let suspended = false, skipReadsUntil = 0;

  function available(): boolean {
    if (suspended || !preference()) return false;
    try { return Boolean(factory()); } catch { return false; }
  }
  function open(): Promise<IDBDatabase> {
    const attempt: Promise<IDBDatabase> = opening ??= new Promise<IDBDatabase>((resolve, reject) => {
      const source = factory();
      if (!source) throw new Error("IndexedDB is unavailable");
      const request = source.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        for (const name of Array.from(db.objectStoreNames)) db.deleteObjectStore(name);
        for (const name of STORES) db.createObjectStore(name);
      };
      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => { db.close(); opening = undefined; };
        db.onclose = () => { opening = undefined; };
        resolve(db);
      };
      request.onerror = () => reject(request.error ?? new Error("IndexedDB could not be opened"));
    });
    attempt.catch(() => { if (opening === attempt) opening = undefined; });
    return attempt;
  }
  async function begin(stores: string | string[], mode: IDBTransactionMode = "readonly"): Promise<IDBTransaction> {
    const db = await open();
    try { return db.transaction(stores, mode); }
    catch {
      // Browsers may drop the connection, e.g. while a phone sleeps.
      opening = undefined;
      return (await open()).transaction(stores, mode);
    }
  }
  /** Undefined when the work fails or takes too long; opening a conversation must not wait for a slow disk. */
  async function bounded<T>(work: Promise<T>): Promise<T | undefined> {
    let limit: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<undefined>((resolve) => {
      limit = setTimeout(() => { skipReadsUntil = Date.now() + READ_PAUSE_MS; resolve(undefined); }, timeoutMs);
    });
    try { return await Promise.race([work.catch(() => undefined), late]); }
    finally { clearTimeout(limit); }
  }
  async function get<T>(store: string, key: string): Promise<T | undefined> {
    const tx = await begin(store);
    return new Promise<T | undefined>((resolve, reject) => {
      const request = tx.objectStore(store).get(key);
      request.onsuccess = () => resolve(request.result as T | undefined);
      request.onerror = () => reject(request.error);
    });
  }
  async function removeSelected(select: (records: UsageRecord[]) => string[]): Promise<void> {
    const tx = await begin(["snapshots", "usage"], "readwrite");
    const usage = tx.objectStore("usage"), snapshots = tx.objectStore("snapshots");
    // Requests of one transaction finish in order, so the keys are there by then.
    const keys = usage.getAllKeys(), values = usage.getAll();
    values.onsuccess = () => {
      const records = (keys.result as string[]).map((key, index) => ({ key, ...(values.result[index] as Usage) }));
      for (const key of select(records)) { usage.delete(key); snapshots.delete(key); }
    };
    await settled(tx);
  }
  function overBudget(entries: number, bytes: number) {
    return (records: UsageRecord[]): string[] => {
      let total = records.reduce((sum, record) => sum + record.bytes, 0), count = records.length;
      const drop: string[] = [];
      for (const record of [...records].sort((a, b) => a.usedAt - b.usedAt)) {
        if (count <= entries && total <= bytes) break;
        drop.push(record.key); count--; total -= record.bytes;
      }
      return drop;
    };
  }
  async function flush(): Promise<void> {
    clearTimeout(timer);
    timer = undefined;
    const writes = [...queue], list = queuedList, started = generation;
    queue.clear();
    queuedList = undefined;
    if ((!writes.length && !list) || !available()) return;
    try {
      const tx = await begin(STORES, "readwrite"), usedAt = Date.now();
      const committed = settled(tx);
      committed.catch(() => {});
      // Turned off, signed out or cleared meanwhile: these must not reappear.
      if (generation !== started || !available()) return;
      for (const [key, value] of writes) {
        tx.objectStore("snapshots").put({ ...value, format: HISTORY_FORMAT }, key);
        tx.objectStore("usage").put({ bytes: value.bytes + value.viewBytes, usedAt } satisfies Usage, key);
      }
      if (list) tx.objectStore("list").put({ ...list, format: HISTORY_FORMAT }, LIST_KEY);
      await committed;
      if (writes.length) await removeSelected(overBudget(maxEntries, maxBytes));
    } catch (error) {
      // No space left: make room for the next write.
      if ((error as { name?: string } | null)?.name === "QuotaExceededError") {
        await removeSelected(overBudget(Math.floor(maxEntries / 4), Math.floor(maxBytes / 4))).catch(() => {});
      }
    }
  }
  function schedule() {
    timer ??= setTimeout(() => void flush(), writeDelayMs);
  }
  async function clear(): Promise<void> {
    generation++;
    queue.clear();
    queuedList = undefined;
    clearTimeout(timer);
    timer = undefined;
    await bounded((async () => {
      const tx = await begin(STORES, "readwrite");
      const committed = settled(tx);
      for (const name of STORES) tx.objectStore(name).clear();
      await committed;
    })());
  }
  return {
    async read(key: string): Promise<StoredHistory | undefined> {
      if (!available()) return undefined;
      const queued = queue.get(key);
      if (queued) return queued;
      if (Date.now() < skipReadsUntil) return undefined;
      const started = generation;
      const stored = await bounded(get<StoredHistory & { format?: number }>("snapshots", key));
      if (!stored || stored.format !== HISTORY_FORMAT || generation !== started || !available()) return undefined;
      const data = isSnapshot(stored.data, key) && stored.data.context.messages.length === stored.data.context.entryIds.length ? stored.data : undefined;
      const view = isSnapshot(stored.view, key) ? stored.view : undefined;
      if (!data && !view) return undefined;
      const bytes = data ? stored.bytes : 0, viewBytes = view ? stored.viewBytes : 0;
      void begin("usage", "readwrite").then((tx) => {
        if (generation === started) tx.objectStore("usage").put({ bytes: bytes + viewBytes, usedAt: Date.now() } satisfies Usage, key);
      }).catch(() => {});
      return { data, etag: data ? stored.etag : undefined, bytes, view, viewBytes };
    },
    write(key: string, value: StoredHistory): void {
      if (!available() || value.bytes + value.viewBytes > MAX_RECORD_BYTES) return;
      queue.set(key, value);
      schedule();
    },
    /** Every stored form of one conversation. */
    remove(prefix: string): void {
      for (const key of [...queue.keys()]) if (key.startsWith(prefix)) queue.delete(key);
      if (!available()) return;
      void removeSelected((records) => records.filter((record) => record.key.startsWith(prefix)).map((record) => record.key)).catch(() => {});
    },
    async readList(): Promise<StoredSessionList | undefined> {
      if (!available() || Date.now() < skipReadsUntil) return undefined;
      const started = generation;
      const stored = await bounded(get<StoredSessionList & { format?: number }>("list", LIST_KEY));
      if (!stored || stored.format !== HISTORY_FORMAT || generation !== started || !available()) return undefined;
      if (!Array.isArray(stored.sessions) || !stored.sessions.every((session) => typeof session?.id === "string" && typeof session.modified === "string")) return undefined;
      return {
        etag: typeof stored.etag === "string" ? stored.etag : null,
        sessions: stored.sessions,
        pinnedSessionIds: Array.isArray(stored.pinnedSessionIds) ? stored.pinnedSessionIds : [],
      };
    },
    /** Saves the list and drops conversations the server no longer has. */
    writeList(list: StoredSessionList): void {
      if (!available()) return;
      queuedList = list;
      schedule();
      const known = new Set(list.sessions.map((session) => `/api/sessions/${encodeURIComponent(session.id)}?`));
      const recent = Date.now() - RETAIN_RECENT_MS;
      void removeSelected((records) => records
        .filter((record) => record.usedAt < recent && !known.has(record.key.split("?")[0] + "?"))
        .map((record) => record.key)).catch(() => {});
    },
    /** Write now what is waiting: the page may not live much longer. */
    flush,
    clear,
    /** Signed out: delete everything, and write nothing more from this page. */
    async suspend(): Promise<void> {
      suspended = true;
      await clear();
    },
  };
}

export type HistoryDisk = ReturnType<typeof createHistoryDisk>;
export const historyDisk = createHistoryDisk();
