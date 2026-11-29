import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { alias: { "@": fileURLToPath(new URL("..", import.meta.url)) } });
const { createHistoryPrefetcher, pickPrefetchTargets } = await jiti.import("./history-prefetch.ts");
const { HistoryRequestError } = await jiti.import("./history-client-cache.ts");
const { browserAgentState } = await jiti.import("./agent-state-http.ts");

const session = (id, modified = `${id}-1`) => ({ id, modified });
const none = { selected: null, unread: [], running: new Set(), pinned: [] };
const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };

test("picks unread, running and pinned conversations before recent ones, never the open one", () => {
  const sessions = ["a", "b", "c", "d", "e", "f"].map((id) => session(id));
  const picked = pickPrefetchTargets(sessions, { selected: "a", unread: ["e"], running: new Set(["d"]), pinned: ["f", "gone", "e"] }, 4);
  assert.deepEqual(picked, [
    { id: "e", stamp: "e-1" }, { id: "d", stamp: "running" }, { id: "f", stamp: "f-1" }, { id: "b", stamp: "b-1" },
  ]);
});

function prefetcher(t, options = {}) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const loads = [];
  const state = { busy: false, available: true, fail: null };
  const item = createHistoryPrefetcher({
    load: async (id) => { loads.push(id); if (state.fail) throw state.fail; },
    busy: () => state.busy, available: () => state.available, ...options,
  });
  t.after(() => item.stop());
  return { loads, state, item, advance: async (ms) => { t.mock.timers.tick(ms); await flush(); } };
}

test("fetches one conversation at a time and again only when it changed", async (t) => {
  const p = prefetcher(t);
  p.item.update(pickPrefetchTargets([session("a"), session("b")], none));
  await p.advance(2_000);
  assert.deepEqual(p.loads, ["a"]);
  await p.advance(400);
  assert.deepEqual(p.loads, ["a", "b"]);
  p.item.update(pickPrefetchTargets([session("a"), session("b")], none));
  await p.advance(60_000);
  assert.deepEqual(p.loads, ["a", "b"]);
  p.item.update(pickPrefetchTargets([session("b", "b-2"), session("a")], none));
  await p.advance(2_000);
  assert.deepEqual(p.loads, ["a", "b", "b"]);
});

test("a running conversation is fetched once, then again when it has finished", async (t) => {
  const p = prefetcher(t), running = { ...none, running: new Set(["a"]) };
  p.item.update(pickPrefetchTargets([session("a")], running));
  await p.advance(2_000);
  for (let i = 2; i < 6; i++) { p.item.update(pickPrefetchTargets([session("a", `a-${i}`)], running)); await p.advance(2_000); }
  assert.deepEqual(p.loads, ["a"]);
  p.item.update(pickPrefetchTargets([session("a", "a-6")], none));
  await p.advance(2_000);
  assert.deepEqual(p.loads, ["a", "a"]);
});

test("waits for opened conversations, hidden tabs and weak connections; a refusal is final", async (t) => {
  const p = prefetcher(t);
  p.state.busy = true;
  p.item.update(pickPrefetchTargets([session("a"), session("b")], none));
  await p.advance(2_000); await p.advance(1_000);
  assert.deepEqual(p.loads, []);
  p.state.busy = false; p.state.available = false;
  await p.advance(1_000);
  assert.deepEqual(p.loads, []);
  p.state.available = true; p.state.fail = new TypeError("Failed to fetch");
  await p.advance(15_000);
  assert.deepEqual(p.loads, ["a"]);
  await p.advance(400);
  assert.deepEqual(p.loads, ["a"], "a weak connection is not retried at once");
  p.state.fail = new HistoryRequestError(404);
  await p.advance(15_000);
  assert.deepEqual(p.loads, ["a", "a"]);
  p.state.fail = null;
  await p.advance(400);
  assert.deepEqual(p.loads, ["a", "a", "b"]);
  p.item.stop();
  p.item.update(pickPrefetchTargets([session("c")], none));
  await p.advance(60_000);
  assert.deepEqual(p.loads, ["a", "a", "b"]);
});

test("polled agent state leaves out tool schemas and, unless asked for, the system prompt", () => {
  const state = { isStreaming: true, systemPrompt: "long", dumpTools: [{ name: "bash" }] };
  assert.deepEqual(browserAgentState(state), { isStreaming: true });
  assert.deepEqual(browserAgentState(state, true), { isStreaming: true, systemPrompt: "long" });
  assert.deepEqual(state.dumpTools, [{ name: "bash" }]);
  assert.equal(browserAgentState(undefined), undefined);
});
