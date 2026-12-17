import assert from "node:assert/strict";
import { test } from "node:test";
import { callOp, getCacheAccess, getLastLiveNetworkAt, getPrincipalSelf, invalidateOpCache, recordLiveNetworkActivity, resetPrincipalCache } from "./api.ts";
import { makeCacheKey } from "./idb-cache.ts";

test("RPC reads require confirmed identity and responses from a prior login cannot populate caches", async (t) => {
  resetPrincipalCache();
  t.after(resetPrincipalCache);
  let active = { principal: "alice", workspace: "workspace-a" };
  let release!: (response: Response) => void;
  let reads = 0;
  t.mock.method(globalThis, "fetch", (url: string) => {
    if (url.endsWith("principal.whoami")) return Promise.resolve(Response.json({ principal: { id: active.principal } }));
    if (url.endsWith("workspace.getAgentsFrozen")) return Promise.resolve(Response.json({ workspaceId: active.workspace }));
    reads += 1;
    if (reads === 1) return new Promise<Response>((resolve) => { release = resolve; });
    return Promise.resolve(Response.json({ spaces: [active.principal] }));
  });

  assert.equal(getCacheAccess("cookie"), null);
  await getPrincipalSelf("cookie");
  const alice = getCacheAccess("cookie")!;
  const oldRead = callOp("space.list", {}, "cookie");
  resetPrincipalCache();
  assert.equal(alice.signal.aborted, true);
  active = { principal: "bob", workspace: "workspace-b" };
  await getPrincipalSelf("cookie");
  const bob = getCacheAccess("cookie")!;
  assert.notEqual(makeCacheKey(alice, "space.list", {}), makeCacheKey(bob, "space.list", {}));
  assert.notEqual(makeCacheKey(bob, "space.list", {}), makeCacheKey({ ...bob, workspaceId: alice.workspaceId }, "space.list", {}));
  assert.notEqual(makeCacheKey(bob, "space.list", {}), makeCacheKey({ ...bob, principalId: alice.principalId }, "space.list", {}));
  const aliceRejection = assert.rejects(oldRead, { code: "unauthorized" });
  assert.deepEqual(await callOp("space.list", {}, "cookie"), { spaces: ["bob"] });
  release(Response.json({ spaces: ["alice"] }));
  await aliceRejection;
  assert.deepEqual(await callOp("space.list", {}, "cookie"), { spaces: ["bob"] });
  assert.equal(reads, 2);
});

test("offline reload restores only the verified partition for the same saved token or Cookie generation", async (t) => {
  const storage = () => {
    const entries = new Map<string, string>();
    return { getItem: (key: string) => entries.get(key) ?? null, setItem: (key: string, value: string) => entries.set(key, value), removeItem: (key: string) => entries.delete(key) };
  };
  t.mock.method(globalThis, "fetch", async (url: string) => url.endsWith("principal.whoami")
    ? Response.json({ principal: { id: "alice", kind: "human", handle: "alice", displayName: "Alice", email: "private@example.com" } })
    : Response.json({ workspaceId: "workspace-a" }));
  const properties = ["sessionStorage", "localStorage", "navigator"] as const;
  const descriptors = properties.map((name) => Object.getOwnPropertyDescriptor(globalThis, name));
  const online = { onLine: true };
  Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: storage() });
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: storage() });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: online });
  t.after(() => {
    resetPrincipalCache();
    properties.forEach((name, i) => {
      const descriptor = descriptors[i];
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    });
  });
  const { notifyCookieSessionChanged, readSession, writeSession } = await import("./app-session.ts");
  const bearer = "syno_pat_example";
  writeSession({ token: bearer });
  assert.equal(sessionStorage.getItem("syno_token"), bearer);
  await getPrincipalSelf(bearer);
  assert.equal(sessionStorage.getItem("syno_token"), bearer);
  const scope = sessionStorage.getItem("syno_session_scope");
  assert.ok(scope);
  assert.ok(!scope.includes(bearer));
  // The OAuth consent page can independently replace the raw token.
  const replacement = "syno_pat_replacement";
  sessionStorage.setItem("syno_token", replacement);
  assert.deepEqual(readSession(), { token: replacement });
  assert.equal(sessionStorage.getItem("syno_session_scope"), null);
  resetPrincipalCache();
  writeSession({ token: "cookie" });
  await getPrincipalSelf("cookie");
  assert.equal(sessionStorage.getItem("syno_token"), "cookie");
  const stored = readSession()!;
  assert.equal(stored.identity?.workspaceId, "workspace-a");
  assert.equal(stored.identity?.principal.email, undefined);
  resetPrincipalCache();
  assert.equal(readSession()?.identity, undefined);
  writeSession(stored);
  online.onLine = false;
  assert.equal((await getPrincipalSelf("cookie")).id, "alice");
  assert.equal(getCacheAccess("cookie")?.workspaceId, "workspace-a");
  assert.equal(getCacheAccess("another-token"), null);
  notifyCookieSessionChanged();
  assert.equal(getCacheAccess("cookie"), null);
  writeSession(null);
  assert.equal(sessionStorage.getItem("syno_token"), null);
  assert.equal(sessionStorage.getItem("syno_session_scope"), null);
});

test("a fresh collection query starts independently of a pre-creation request", async (t) => {
  let finishOld!: (response: Response) => void;
  let reads = 0;
  t.mock.method(globalThis, "fetch", () => {
    reads++;
    if (reads === 1) return new Promise<Response>((resolve) => { finishOld = resolve; });
    return Promise.resolve(Response.json({ rows: [{ id: "new-record" }] }));
  });
  const query = { collectionId: "collection-1" };
  const beforeCreate = callOp("collection.query", query, "test");
  const afterCreate = await callOp("collection.query", query, "test", { fresh: true });
  assert.deepEqual(afterCreate, { rows: [{ id: "new-record" }] });
  finishOld(Response.json({ rows: [] }));
  assert.deepEqual(await beforeCreate, { rows: [] });
  assert.equal(reads, 2);
});

test("a successful write invalidates in-flight reads of the same cursor", async (t) => {
  let finishBefore!: (response: Response) => void;
  let finishAfter!: (response: Response) => void;
  const before = new Promise<Response>((resolve) => { finishBefore = resolve; });
  const after = new Promise<Response>((resolve) => { finishAfter = resolve; });
  let reads = 0;
  t.mock.method(globalThis, "fetch", (url: string) => {
    if (url.endsWith("record.create")) return Promise.resolve(Response.json({ ok: true }, {
      headers: { "x-syno-op-mutated": "1" },
    }));
    return ++reads === 1 ? before : after;
  });
  const query = { collectionId: "collection-1", after: { sortKey: "A", id: "previous-record" } };
  const first = callOp("collection.query", query, "test");
  await callOp("record.create", { collectionId: "collection-1" }, "test");
  const next = callOp("collection.query", query, "test");
  assert.notEqual(first, next);
  finishBefore(Response.json({ rows: [] }));
  await first;
  assert.equal(callOp("collection.query", query, "test"), next);
  finishAfter(Response.json({ rows: [{ id: "new-record" }] }));
  assert.deepEqual(await next, { rows: [{ id: "new-record" }] });
  assert.equal(reads, 2);
});

test("concurrent read-only calls preserve node.get deduplication and its IndexedDB write", async (t) => {
  resetPrincipalCache();
  const writes = new Map<string, unknown>();
  const db = {
    onclose: () => {},
    transaction() {
      const tx = {
        oncomplete: () => {},
        objectStore: () => ({
          count: () => ({}),
          put: ({ key, data }: { key: string; data: unknown }) => writes.set(key, data),
        }),
      };
      queueMicrotask(() => tx.oncomplete());
      return tx;
    },
  };
  const original = Object.getOwnPropertyDescriptor(globalThis, "indexedDB");
  Object.defineProperty(globalThis, "indexedDB", { configurable: true, value: { open() {
    const request = { result: db, onsuccess: () => {} };
    queueMicrotask(() => request.onsuccess());
    return request;
  } } });
  t.after(() => {
    db.onclose();
    if (original) Object.defineProperty(globalThis, "indexedDB", original);
    else Reflect.deleteProperty(globalThis, "indexedDB");
    resetPrincipalCache();
  });

  let finishNode!: (response: Response) => void;
  const pendingNode = new Promise<Response>((resolve) => { finishNode = resolve; });
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url.endsWith("principal.whoami")) return Response.json({ principal: { id: "alice" } });
    if (url.endsWith("workspace.getAgentsFrozen")) return Response.json({ workspaceId: "workspace-a" });
    if (url.endsWith("node.get")) return pendingNode;
    return Response.json({});
  });
  const token = "test";
  await getPrincipalSelf(token);
  const query = { nodeId: "node-1" };
  const first = callOp("node.get", query, token);
  await Promise.all(["search", "space.list", "node.listTrash"].map((name) => callOp(name, {}, token)));
  assert.equal(callOp("node.get", query, token), first);
  const result = { node: { id: "node-1" } };
  finishNode(Response.json(result));
  await first;
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(writes.get(makeCacheKey(getCacheAccess(token)!, "node.get", query)), result);
});

test("whoami shares a session singleton across direct and higher-level callers", async (t) => {
  resetPrincipalCache();
  t.after(resetPrincipalCache);
  let reads = 0;
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url.endsWith("principal.whoami")) return Response.json({ principal: { id: `principal-${++reads}` } });
    if (url.endsWith("workspace.getAgentsFrozen")) return Response.json({ workspaceId: "workspace" });
    return Response.json({}, { headers: { "x-syno-op-mutated": "1" } });
  });
  const token = "test";
  const first = callOp("principal.whoami", {}, token);
  assert.equal(first, callOp("principal.whoami", {}, token));
  assert.equal((await getPrincipalSelf(token)).id, "principal-1");
  await callOp("node.create", {}, token);
  assert.deepEqual(await callOp("principal.whoami", {}, token, { fresh: true }), await first);
  assert.equal(reads, 1);
  resetPrincipalCache();
  assert.equal((await getPrincipalSelf(token)).id, "principal-2");
});

test("short-TTL operation reads dedupe at cold startup and invalidate after related writes", async (t) => {
  resetPrincipalCache();
  t.after(resetPrincipalCache);
  const calls = new Map<string, number>();
  t.mock.method(globalThis, "fetch", async (url: string) => {
    const op = url.slice(url.lastIndexOf("/") + 1);
    calls.set(op, (calls.get(op) ?? 0) + 1);
    const mutated = op === "node.updateTitle" || op === "agent.updateTask";
    return Response.json({ call: calls.get(op) }, { headers: mutated ? { "x-syno-op-mutated": "1" } : {} });
  });
  const ops = ["node.list", "agent.list", "agent.listTasks", "inbox.summary"];
  const token = "test";
  for (const op of ops) {
    const first = callOp(op, { limit: 1 }, token);
    assert.equal(callOp(op, { limit: 1 }, token), first);
    await first;
    assert.deepEqual(await callOp(op, { limit: 1 }, token), { call: 1 });
  }
  await callOp("node.updateTitle", { nodeId: "x" }, token);
  assert.deepEqual(await callOp("node.list", { limit: 1 }, token), { call: 2 });
  assert.deepEqual(await callOp("agent.listTasks", { limit: 1 }, token), { call: 1 });
  assert.deepEqual(await callOp("inbox.summary", { limit: 1 }, token), { call: 2 });
  await callOp("agent.updateTask", { taskId: "task" }, token);
  assert.deepEqual(await callOp("agent.listTasks", { limit: 1 }, token), { call: 2 });
  assert.deepEqual(await callOp("agent.list", { limit: 1 }, token), { call: 1 });
  assert.deepEqual(await callOp("inbox.summary", { limit: 1 }, token), { call: 3 });
  assert.deepEqual(await callOp("node.list", { limit: 1 }, token), { call: 2 });
});

test("a fresh read replaces the cached value and supersedes an older pending read", async (t) => {
  resetPrincipalCache();
  t.after(resetPrincipalCache);
  t.mock.timers.enable({ apis: ["Date"], now: new Date() });
  const replies: Array<(result: Response) => void> = [];
  let reads = 0;
  t.mock.method(globalThis, "fetch", () => {
    if (++reads === 1) return Promise.resolve(Response.json("v1"));
    return new Promise<Response>((resolve) => { replies.push(resolve); });
  });
  const read = (fresh = false) => callOp<string>("node.list", { limit: 1 }, "fresh-cache", { fresh });
  assert.equal(await read(), "v1");
  const update = read(true);
  assert.equal(read(), update);
  replies[0]!(Response.json("v2"));
  assert.equal(await update, "v2");
  assert.equal(await read(), "v2");
  t.mock.timers.tick(8_001);
  const staleRead = read();
  const latestRead = read(true);
  assert.equal(read(), latestRead);
  assert.equal(reads, 4);
  replies[2]!(Response.json("v3"));
  assert.equal(await latestRead, "v3");
  replies[1]!(Response.json("v2"));
  await staleRead;
  assert.equal(await read(), "v3");
});

test("RPC writes and an HTTP import invalidate their dependent reads", async (t) => {
  resetPrincipalCache();
  t.after(resetPrincipalCache);
  const writes = new Set(["template.instantiate", "session.undo", "session.fail", "agent.update", "automation.run"]);
  const versions = new Map<string, number>();
  t.mock.method(globalThis, "fetch", async (url: string) => {
    const op = url.slice(url.lastIndexOf("/") + 1);
    if (writes.has(op)) return Response.json({}, { headers: { "x-syno-op-mutated": "1" } });
    const version = (versions.get(op) ?? 0) + 1;
    versions.set(op, version);
    return Response.json(version);
  });
  const token = "invalidation-test";
  const read = (op: string) => callOp<number>(op, {}, token);
  const ops = ["node.list", "node.graph", "space.list", "inbox.summary", "inbox.list", "agent.listTasks"];
  const readAll = () => Promise.all(ops.map(read));
  assert.deepEqual(await readAll(), [1, 1, 1, 1, 1, 1]);
  await callOp("template.instantiate", {}, token);
  assert.deepEqual(await readAll(), [2, 2, 1, 2, 2, 1]);
  await callOp("session.undo", {}, token);
  assert.deepEqual(await readAll(), [3, 3, 1, 3, 3, 1]);
  await callOp("session.fail", {}, token);
  assert.deepEqual(await readAll(), [3, 3, 1, 4, 4, 1]);
  await callOp("agent.update", {}, token);
  assert.deepEqual(await readAll(), [3, 3, 1, 4, 4, 2]);
  invalidateOpCache(token, ["node.list", "space.list"]);
  assert.deepEqual(await readAll(), [4, 4, 2, 4, 4, 2]);
  await callOp("automation.run", {}, token);
  assert.deepEqual(await readAll(), [5, 5, 2, 5, 5, 2]);
});


test("workspace identity, ancestor batches and revision lists dedupe and refresh after writes", async (t) => {
  resetPrincipalCache();
  t.after(resetPrincipalCache);
  const reads = new Map<string, number>();
  const readOps = ["workspace.get", "node.getBatch", "node.listRevisions"] as const;
  t.mock.method(globalThis, "fetch", async (url: string) => {
    const op = url.slice(url.lastIndexOf("/") + 1);
    if (!(readOps as readonly string[]).includes(op)) {
      return Response.json({}, { headers: { "x-syno-op-mutated": "1" } });
    }
    const value = (reads.get(op) ?? 0) + 1;
    reads.set(op, value);
    return Response.json(value);
  });
  const token = "shell-cache-test";
  const bodies = [{}, { nodeIds: ["leaf"], includeAncestors: true }, { nodeId: "leaf", limit: 50 }];
  const read = (op: typeof readOps[number], index: number) => callOp<number>(op, bodies[index], token);
  const readAll = () => Promise.all(readOps.map(read));
  for (const [index, op] of readOps.entries()) {
    const pending = read(op, index);
    assert.equal(read(op, index), pending);
    assert.equal(await pending, 1);
  }
  assert.deepEqual(await readAll(), [1, 1, 1]);
  for (const [write, expected] of [
    ["workspace.update", [2, 1, 1]],
    ["node.setBlocks", [2, 2, 2]],
    ["node.patchBlocks", [2, 3, 3]],
    ["node.createRevision", [2, 4, 4]],
    ["node.restoreRevision", [2, 5, 5]],
    ["space.archive", [3, 6, 6]],
    ["space.restore", [4, 7, 7]],
    ["space.delete", [5, 8, 8]],
    ["principal.invite", [6, 8, 8]],
    ["principal.setStatus", [7, 9, 9]],
    ["grant.revoke", [7, 10, 10]],
  ] as const) {
    await callOp(write, write.startsWith("node.") ? { nodeId: "leaf" } : {}, token);
    assert.deepEqual(await readAll(), expected, write);
  }
});


test("heavy read RPCs dedupe in flight and expire at their own TTL", async (t) => {
  resetPrincipalCache();
  t.after(resetPrincipalCache);
  t.mock.timers.enable({ apis: ["Date"], now: 100_000 });
  const fetcher = t.mock.method(globalThis, "fetch", async () => Response.json({}));
  for (const [op, ttl] of [["change.list", 8_000], ["inbox.list", 5_000], ["node.graph", 15_000], ["memory.list", 8_000]] as const) {
    const read = (filter = 1, token = "ttl") => callOp(op, { filter }, token);
    const before = fetcher.mock.callCount();
    const pending = read();
    assert.equal(read(), pending);
    await pending;
    await read(2);
    await read(1, "other-token");
    t.mock.timers.tick(ttl - 1);
    await read();
    assert.equal(fetcher.mock.callCount() - before, 3, op);
    t.mock.timers.tick(1);
    await read();
    assert.equal(fetcher.mock.callCount() - before, 4, op);
  }
});

test("heavy read RPCs invalidate on mutated responses from each write family", async (t) => {
  resetPrincipalCache();
  t.after(resetPrincipalCache);
  const ops = ["change.list", "inbox.list", "node.graph", "memory.list"];
  const reads = new Map<string, number>();
  let mutated = false;
  t.mock.method(globalThis, "fetch", async (url: string) => {
    const op = url.slice(url.lastIndexOf("/") + 1);
    if (!ops.includes(op)) return Response.json({}, { headers: { "x-syno-op-mutated": mutated ? "1" : "0" } });
    const count = (reads.get(op) ?? 0) + 1;
    reads.set(op, count);
    return Response.json(count);
  });
  const token = "writes";
  const readAll = () => Promise.all(ops.map((op) => callOp<number>(op, {}, token)));
  let expected = await readAll();
  await callOp("grant.revoke", {}, token);
  assert.deepEqual(await readAll(), expected);
  mutated = true;
  for (const [write, inbox, graph, memory] of [
    ["appearance.set", 0, 0, 0],
    ["node.delete", 1, 1, 1],
    ["record.update", 1, 1, 0],
    ["collection.create", 1, 1, 0],
    ["space.delete", 1, 1, 1],
    ["grant.revoke", 1, 1, 1],
    ["blockAcl.upsert", 1, 1, 0],
    ["proposal.approve", 1, 1, 1],
    ["tag.rename", 1, 1, 1],
    ["template.instantiate", 1, 1, 0],
    ["session.undo", 1, 1, 1],
    ["change.undo", 1, 1, 1],
    ["memory.promoteToNode", 1, 1, 1],
    ["memory.review", 1, 0, 1],
    ["inbox.markMentionRead", 1, 0, 0],
    ["inbox.reverifyStale", 1, 1, 0],
    ["comment.create", 1, 0, 0],
    ["session.fail", 1, 0, 0],
    ["agent.updateTask", 1, 0, 0],
    ["principal.setStatus", 1, 1, 1],
  ] as const) {
    await callOp(write, {}, token);
    expected = expected.map((version, i) => version + [1, inbox, graph, memory][i]!);
    assert.deepEqual(await readAll(), expected, write);
  }
});

test("a graph request started before an ACL mutation cannot refill the cache", async (t) => {
  resetPrincipalCache();
  t.after(resetPrincipalCache);
  let finishOld!: (reply: Response) => void;
  let reads = 0;
  t.mock.method(globalThis, "fetch", (url: string) => {
    if (url.endsWith("grant.revoke")) return Promise.resolve(Response.json({}, { headers: { "x-syno-op-mutated": "1" } }));
    if (++reads === 1) return new Promise<Response>((resolve) => { finishOld = resolve; });
    return Promise.resolve(Response.json({ nodes: [] }));
  });
  const read = () => callOp("node.graph", {}, "acl");
  const old = read();
  await callOp("grant.revoke", {}, "acl");
  assert.deepEqual(await read(), { nodes: [] });
  finishOld(Response.json({ nodes: ["removed"] }));
  await old;
  assert.deepEqual(await read(), { nodes: [] });
  assert.equal(reads, 2);
});

test("reopening trust status after a proposal rejection reads independently of a pending request", async (t) => {
  resetPrincipalCache();
  t.after(resetPrincipalCache);
  let finishOld!: (reply: Response) => void;
  let reads = 0;
  t.mock.method(globalThis, "fetch", (url: string) => {
    if (url.endsWith("proposal.reject")) {
      return Promise.resolve(Response.json({}, { headers: { "x-syno-op-mutated": "1" } }));
    }
    assert.ok(url.endsWith("agent.trustStatus"));
    if (++reads === 1) return new Promise<Response>((resolve) => { finishOld = resolve; });
    return Promise.resolve(Response.json({ status: { rejections: 1 } }));
  });
  const token = "trust-race";
  const read = () => callOp("agent.trustStatus", { agentId: "agent", includeSpaces: true }, token);
  const old = read();
  await callOp("proposal.reject", { proposalId: "proposal" }, token);
  const current = read();
  const reused = current === old;
  finishOld(Response.json({ status: { rejections: 0 } }));
  assert.equal(reused, false);
  assert.equal(reads, 2);
  assert.deepEqual(await current, { status: { rejections: 1 } });
  assert.deepEqual(await old, { status: { rejections: 0 } });
  assert.deepEqual(await read(), { status: { rejections: 1 } });
  assert.equal(reads, 3);
});

test("only live RPC responses below 500 and explicit health reports record network activity", async (t) => {
  resetPrincipalCache();
  t.after(resetPrincipalCache);
  t.mock.timers.enable({ apis: ["Date"], now: 100_000 });
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url.endsWith("missing")) return Response.json({ error: { code: "not_found" } }, { status: 404 });
    if (url.endsWith("unavailable")) return Response.json({}, { status: 503 });
    if (url.endsWith("disconnected")) throw new TypeError("fetch failed");
    return Response.json({});
  });
  assert.equal(getLastLiveNetworkAt(), 0);
  await callOp("memory.list", {}, "live");
  assert.equal(getLastLiveNetworkAt(), 100_000);
  t.mock.timers.tick(1_000);
  await callOp("memory.list", {}, "live");
  assert.equal(getLastLiveNetworkAt(), 100_000);
  await assert.rejects(callOp("missing", {}, "live"), { status: 404 });
  assert.equal(getLastLiveNetworkAt(), 101_000);
  t.mock.timers.tick(1_000);
  await assert.rejects(callOp("unavailable", {}, "live"), { status: 503 });
  await assert.rejects(callOp("disconnected", {}, "live"), TypeError);
  assert.equal(getLastLiveNetworkAt(), 101_000);
  recordLiveNetworkActivity();
  assert.equal(getLastLiveNetworkAt(), 102_000);
  recordLiveNetworkActivity(103_000);
  assert.equal(getLastLiveNetworkAt(), 103_000);
  resetPrincipalCache();
  assert.equal(getLastLiveNetworkAt(), 0);
});
