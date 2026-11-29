import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { createHistoryDisk } = await jiti.import("./history-disk-cache.ts");
const { readHistoryDiskEnabled, subscribeHistoryDiskEnabled, writeHistoryDiskEnabled } = await jiti.import("./history-disk-preference.ts");
const { HISTORY_FORMAT } = await jiti.import("./history-turns.ts");

/**
 * Just enough IndexedDB for this module: requests run in order, one macrotask
 * after the transaction starts, and the transaction completes after them.
 */
function fakeIndexedDB() {
  const stores = new Map();
  const state = { stores, quotaErrors: 0, hang: false, closed: false, opened: 0 };
  const transaction = () => {
    if (state.closed) { state.closed = false; throw new DOMException("closed", "InvalidStateError"); }
    const tx = {}, steps = [];
    const request = (run) => { const item = {}; steps.push(() => { item.result = run(); item.onsuccess?.(); }); return item; };
    tx.objectStore = (name) => {
      const store = stores.get(name), keys = () => [...store.keys()].sort();
      return {
        get: (key) => request(() => structuredClone(store.get(key))),
        getAllKeys: () => request(() => keys()),
        getAll: () => request(() => keys().map((key) => structuredClone(store.get(key)))),
        put: (value, key) => request(() => {
          if (name === "snapshots" && state.quotaErrors > 0) { state.quotaErrors--; throw new DOMException("full", "QuotaExceededError"); }
          store.set(key, structuredClone(value));
        }),
        delete: (key) => request(() => { store.delete(key); }),
        clear: () => request(() => { store.clear(); }),
      };
    };
    setImmediate(() => {
      try { while (steps.length) steps.shift()(); tx.oncomplete?.(); }
      catch (error) { tx.error = error; tx.onabort?.(); }
    });
    return tx;
  };
  const factory = {
    open() {
      state.opened++;
      const request = {};
      if (!state.hang) setImmediate(() => {
        request.result = {
          objectStoreNames: [...stores.keys()], transaction,
          createObjectStore: (name) => { stores.set(name, new Map()); }, deleteObjectStore: (name) => { stores.delete(name); }, close() {},
        };
        if (stores.size === 0) request.onupgradeneeded?.();
        request.onsuccess?.();
      });
      return request;
    },
  };
  return { state, factory: () => factory };
}
const url = (id) => `/api/sessions/${encodeURIComponent(id)}?window=1&deferThinking=1`;
const prefix = (id) => `/api/sessions/${encodeURIComponent(id)}?`;
const record = (id, bytes = 10) => ({
  data: { sessionId: id, tree: [], leafId: "e0", context: { messages: [{ role: "user", content: id }], entryIds: ["e0"] } },
  etag: '"1"', bytes, view: undefined, viewBytes: 0,
});
const listed = (...ids) => ({ etag: '"list"', sessions: ids.map((id) => ({ id, modified: "2026-01-01" })), pinnedSessionIds: ids.slice(0, 1) });
const settle = async () => { for (let i = 0; i < 12; i++) await new Promise((done) => setImmediate(done)); };
function setup(options = {}) {
  const idb = fakeIndexedDB(), setting = { on: true };
  const make = () => createHistoryDisk({ factory: idb.factory, enabled: () => setting.on, writeDelayMs: 0, timeoutMs: 50, ...options });
  return { ...idb, setting, make, disk: make(), keys: () => [...(idb.state.stores.get("snapshots")?.keys() ?? [])] };
}

test("stores a conversation and the list for the next page, and only of the current format", async () => {
  const s = setup();
  s.disk.write(url("pi:a"), record("pi:a"));
  assert.equal((await s.disk.read(url("pi:a"))).data.context.messages[0].content, "pi:a", "readable before it is written");
  s.disk.writeList(listed("pi:a"));
  await s.disk.flush(); await settle();
  const page = s.make();
  const stored = await page.read(url("pi:a"));
  assert.deepEqual([stored.data.sessionId, stored.etag, stored.bytes, stored.view], ["pi:a", '"1"', 10, undefined]);
  assert.deepEqual(await page.readList(), listed("pi:a"));
  assert.equal(await page.read(url("pi:b")), undefined);
  for (const store of ["snapshots", "list"]) for (const value of s.state.stores.get(store).values()) value.format = HISTORY_FORMAT - 1;
  assert.equal(await page.read(url("pi:a")), undefined);
  assert.equal(await page.readList(), undefined);
});

test("damaged records are ignored", async () => {
  const s = setup();
  s.disk.write(url("a"), record("other"));
  s.disk.write(url("b"), { ...record("b"), data: { ...record("b").data, context: { messages: [], entryIds: ["e0"] } } });
  await s.disk.flush(); await settle();
  assert.equal(await s.make().read(url("a")), undefined);
  assert.equal(await s.make().read(url("b")), undefined);
});

test("nothing is read or written while the setting is off, and turning it off deletes everything", async () => {
  const s = setup();
  s.disk.write(url("a"), record("a")); s.disk.writeList(listed("a"));
  await s.disk.flush(); await settle();
  s.disk.write(url("b"), record("b"));
  s.setting.on = false;
  await s.disk.clear(); await settle();
  assert.deepEqual(s.keys(), []);
  assert.equal(s.state.stores.get("list").size, 0);
  s.disk.write(url("c"), record("c")); await s.disk.flush(); await settle();
  assert.deepEqual(s.keys(), []);
  assert.equal(await s.disk.read(url("a")), undefined);
  s.setting.on = true;
  s.disk.write(url("d"), record("d")); await s.disk.flush(); await settle();
  assert.deepEqual(s.keys(), [url("d")], "works again once turned on");
});

test("a write under way when the cache is cleared does not bring content back", async () => {
  const s = setup();
  s.disk.write(url("a"), record("a"));
  const writing = s.disk.flush(), clearing = s.disk.clear();
  await Promise.all([writing, clearing]); await settle();
  assert.deepEqual(s.keys(), []);
});

test("signing out deletes everything and stops this page from writing", async () => {
  const s = setup();
  s.disk.write(url("a"), record("a")); await s.disk.flush(); await settle();
  await s.disk.suspend(); await settle();
  s.disk.write(url("b"), record("b")); s.disk.writeList(listed("b"));
  await s.disk.flush(); await settle();
  assert.deepEqual(s.keys(), []);
  assert.equal(await s.make().readList(), undefined);
});

test("removes one conversation without touching another whose ID starts alike", async () => {
  const s = setup();
  for (const id of ["a", "ab"]) s.disk.write(url(id), record(id));
  await s.disk.flush(); await settle();
  s.disk.remove(prefix("a")); await settle();
  assert.deepEqual(s.keys(), [url("ab")]);
});

test("a new list drops conversations the server no longer has, but not recently used ones", async () => {
  const s = setup();
  for (const id of ["kept", "gone", "new"]) s.disk.write(url(id), record(id));
  await s.disk.flush(); await settle();
  for (const id of ["kept", "gone"]) s.state.stores.get("usage").get(url(id)).usedAt -= 60 * 60_000;
  s.disk.writeList(listed("kept")); await settle();
  assert.deepEqual(s.keys().sort(), [url("kept"), url("new")].sort());
});

test("keeps the most recently used conversations within its budget", async () => {
  const s = setup({ maxEntries: 2, maxBytes: 1_000 });
  for (const [index, id] of ["a", "b", "c"].entries()) {
    s.disk.write(url(id), record(id)); await s.disk.flush(); await settle();
    const usage = s.state.stores.get("usage").get(url(id));
    if (usage) usage.usedAt = index + 1;
  }
  s.disk.write(url("d"), record("d")); await s.disk.flush(); await settle();
  assert.deepEqual(s.keys().sort(), [url("c"), url("d")].sort());
  s.state.stores.get("usage").get(url("d")).usedAt = 4;
  s.disk.write(url("big"), record("big", 995)); await s.disk.flush(); await settle();
  assert.deepEqual(s.keys(), [url("big")]);
});

test("a full disk, a lost connection and a hanging database only cost the cache", async () => {
  const s = setup({ maxEntries: 4 });
  for (const id of ["a", "b", "c"]) s.disk.write(url(id), record(id));
  await s.disk.flush(); await settle();
  s.state.quotaErrors = 1;
  s.disk.write(url("d"), record("d")); await s.disk.flush(); await settle();
  assert.equal(s.keys().length, 1, "made room for the next write");
  s.state.closed = true;
  const left = s.keys()[0], id = left.match(/sessions\/(\w)/)[1];
  assert.equal((await s.disk.read(left))?.data.sessionId, id, "reopens a dropped connection");

  const hanging = setup({ timeoutMs: 20 });
  hanging.state.hang = true;
  assert.equal(await hanging.disk.read(url("a")), undefined);
  const before = hanging.state.opened;
  assert.equal(await hanging.disk.readList(), undefined);
  assert.equal(hanging.state.opened, before, "the next conversation does not wait for it again");

  const none = createHistoryDisk({ factory: () => undefined, enabled: () => true });
  none.write(url("a"), record("a"));
  assert.equal(await none.read(url("a")), undefined);
  assert.equal(await none.readList(), undefined);
  await none.suspend();
});

test("the setting is on by default, remembered per browser and shared with other tabs", (t) => {
  const values = new Map(), target = new EventTarget();
  const storage = { getItem: (key) => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) };
  for (const [key, value] of Object.entries({ window: target, localStorage: storage })) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => original ? Object.defineProperty(globalThis, key, original) : Reflect.deleteProperty(globalThis, key));
  }
  let changes = 0;
  const unsubscribe = subscribeHistoryDiskEnabled(() => changes++);
  assert.equal(readHistoryDiskEnabled(), true);
  writeHistoryDiskEnabled(false);
  assert.equal(readHistoryDiskEnabled(), false);
  assert.equal(values.get("omp-web:history-disk-cache"), "false");
  values.set("omp-web:history-disk-cache", "true");
  target.dispatchEvent(Object.assign(new Event("storage"), { key: "omp-web:history-disk-cache" }));
  assert.equal(readHistoryDiskEnabled(), true);
  assert.equal(changes, 2);
  unsubscribe();
  writeHistoryDiskEnabled(true);
  assert.equal(changes, 2);
});
