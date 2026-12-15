import assert from "node:assert/strict";
import { test } from "node:test";
import { callOp, getCacheAccess, getPrincipalSelf, invalidateOpCache, resetPrincipalCache } from "./api.ts";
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
  const writes = new Set(["template.instantiate", "session.undo", "session.fail", "agent.update"]);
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
  const ops = ["node.list", "space.list", "inbox.summary", "agent.listTasks"];
  const readAll = () => Promise.all(ops.map(read));
  assert.deepEqual(await readAll(), [1, 1, 1, 1]);
  await callOp("template.instantiate", {}, token);
  assert.deepEqual(await readAll(), [2, 1, 1, 1]);
  await callOp("session.undo", {}, token);
  assert.deepEqual(await readAll(), [3, 1, 1, 1]);
  await callOp("session.fail", {}, token);
  assert.deepEqual(await readAll(), [3, 1, 2, 1]);
  await callOp("agent.update", {}, token);
  assert.deepEqual(await readAll(), [3, 1, 2, 2]);
  invalidateOpCache(token, ["node.list", "space.list"]);
  assert.deepEqual(await readAll(), [4, 2, 2, 2]);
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
