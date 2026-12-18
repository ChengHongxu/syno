import assert from "node:assert/strict";
import { test } from "node:test";
import { callOp, resetPrincipalCache, subscribeOpInvalidation } from "../lib/api.ts";
import { getOpQuery } from "./queryStore.ts";

test("shares query snapshots, auto-refreshes after writes, and ignores older results", async (t) => {
  resetPrincipalCache();
  t.after(resetPrincipalCache);
  let firstReply!: (response: Response) => void;
  let count = 0;
  t.mock.method(globalThis, "fetch", (url: string) => {
    if (url.endsWith("node.updateTitle")) return Promise.resolve(Response.json({}, { headers: { "x-syno-op-mutated": "1" } }));
    if (++count === 1) return new Promise<Response>((resolve) => { firstReply = resolve; });
    return Promise.resolve(Response.json({ nodes: ["new"] }));
  });
  const token = "query-test";
  const query = getOpQuery<{ nodes: string[] }>("node.list", { limit: 20, spaceId: "a" }, token);
  const second = getOpQuery("node.list", { spaceId: "a", limit: 20 }, token);
  assert.equal(query, second);
  const unsubscribeA = query.subscribe(() => {});
  const unsubscribeB = second.subscribe(() => {});
  t.after(unsubscribeA);
  t.after(unsubscribeB);
  assert.equal(query.getSnapshot().loading, true);
  const old = query.refresh();
  assert.equal(count, 1);
  await callOp("node.updateTitle", { nodeId: "node", title: "new" }, token);
  await query.refresh();
  assert.equal(count, 2);
  assert.deepEqual(query.getSnapshot(), { data: { nodes: ["new"] }, loading: false });
  firstReply(Response.json({ nodes: ["old"] }));
  await old;
  assert.deepEqual(query.getSnapshot().data, { nodes: ["new"] });
  resetPrincipalCache();
  assert.deepEqual(query.getSnapshot(), { loading: false });
  assert.notEqual(query, getOpQuery("node.list", { limit: 20, spaceId: "a" }, token));
});

test("keeps previous data when refreshing fails", async (t) => {
  resetPrincipalCache();
  t.after(resetPrincipalCache);
  let online = true;
  t.mock.method(globalThis, "fetch", async () => {
    if (!online) throw new TypeError("failed to fetch");
    return Response.json({ tasks: ["task"] });
  });
  const query = getOpQuery<{ tasks: string[] }>("agent.listTasks", {}, "query-test");
  await query.refresh();
  online = false;
  await query.refresh({ fresh: true });
  assert.deepEqual(query.getSnapshot().data, { tasks: ["task"] });
  assert.equal(query.getSnapshot().loading, false);
  assert.ok(query.getSnapshot().error instanceof TypeError);
});

test("a query can refresh during a pending read without reverting to its result", async (t) => {
  resetPrincipalCache();
  t.after(resetPrincipalCache);
  let oldReply!: (response: Response) => void;
  let requests = 0;
  t.mock.method(globalThis, "fetch", () => {
    if (++requests === 1) return new Promise<Response>((resolve) => { oldReply = resolve; });
    return Promise.resolve(Response.json("new"));
  });
  const query = getOpQuery<string>("node.list", {}, "query-test");
  const old = query.refresh();
  await query.refresh({ fresh: true });
  oldReply(Response.json("old"));
  await old;
  await query.refresh();
  assert.equal(query.getSnapshot().data, "new");
  assert.equal(requests, 2);
});

test("a write while a query is unobserved invalidates its pending result", async (t) => {
  resetPrincipalCache();
  t.after(resetPrincipalCache);
  let oldReply!: (response: Response) => void;
  let requests = 0;
  t.mock.method(globalThis, "fetch", (url: string) => {
    if (url.endsWith("template.instantiate")) return Promise.resolve(Response.json({}, { headers: { "x-syno-op-mutated": "1" } }));
    if (++requests === 1) return new Promise<Response>((resolve) => { oldReply = resolve; });
    return Promise.resolve(Response.json("after write"));
  });
  const token = "query-test";
  const query = getOpQuery<string>("node.list", {}, token);
  const stop = query.subscribe(() => {});
  const old = query.refresh();
  stop();
  await callOp("template.instantiate", {}, token);
  assert.equal(requests, 1);
  const unsubscribe = query.subscribe(() => {});
  t.after(unsubscribe);
  await query.refresh();
  oldReply(Response.json("before write"));
  await old;
  assert.equal(query.getSnapshot().data, "after write");
  assert.equal(requests, 2);
});

test("refreshes observed journal preferences and calendar results after moving a node", { timeout: 2000 }, async (t) => {
  resetPrincipalCache();
  t.after(resetPrincipalCache);
  let moved = false;
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url.endsWith("node.move")) {
      moved = true;
      return Response.json({}, { headers: { "x-syno-op-mutated": "1" } });
    }
    if (url.endsWith("journal.listRange")) return Response.json(moved ? [] : ["journal"]);
    assert.ok(url.endsWith("journal.getConfig"));
    return Response.json(moved ? "new-space" : "old-space");
  });
  const token = "journal-move-test";
  const config = getOpQuery<string>("journal.getConfig", {}, token);
  const range = getOpQuery<string[]>("journal.listRange", { spaceId: "old-space" }, token);
  let resolveInitial!: () => void;
  let resolveRefreshed!: () => void;
  const initial = new Promise<void>((resolve) => { resolveInitial = resolve; });
  const refreshed = new Promise<void>((resolve) => { resolveRefreshed = resolve; });
  function observe() {
    const prefs = config.getSnapshot();
    const days = range.getSnapshot();
    if (prefs.loading || days.loading) return;
    if (prefs.data === "old-space" && days.data?.[0] === "journal") resolveInitial();
    if (prefs.data === "new-space" && days.data?.length === 0) resolveRefreshed();
  }
  t.after(config.subscribe(observe));
  t.after(range.subscribe(observe));
  await initial;
  await callOp("node.move", { nodeId: "journal", spaceId: "new-space" }, token);
  await refreshed;
});

test("journal initialization, migration and record writes invalidate calendar data", async (t) => {
  resetPrincipalCache();
  t.after(resetPrincipalCache);
  let invalidated = new Set<string>();
  t.after(subscribeOpInvalidation((_scope, names) => { invalidated = new Set(names); }));
  t.mock.method(globalThis, "fetch", async () => Response.json({}, { headers: { "x-syno-op-mutated": "1" } }));
  for (const op of ["journal.initJournalDb", "journal.migrateLegacy"]) {
    invalidated.clear();
    await callOp(op, {}, "journal-mutation-test");
    for (const read of ["journal.getConfig", "journal.listRange", "node.list", "collection.query", "tag.list"]) {
      assert.ok(invalidated.has(read), `${op} must invalidate ${read}`);
    }
    if (op === "journal.migrateLegacy") assert.ok(invalidated.has("node.get"));
  }
  for (const op of ["record.create", "record.update", "record.delete", "journal.updateConfig"]) {
    invalidated.clear();
    await callOp(op, {}, "journal-mutation-test");
    assert.ok(invalidated.has("journal.listRange"), `${op} must invalidate journal.listRange`);
  }
});
