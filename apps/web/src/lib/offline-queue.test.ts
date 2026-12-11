import test from "node:test";
import assert from "node:assert/strict";
import {
  enqueueOfflineItem,
  offlineQueueRetryAt,
  formatOfflineQueueItemLabel,
  isLikelyNetworkError,
  listOfflineQueue,
  queueStorageKey,
  retryConflictItems,
  type StorageLike,
} from "./offline-queue.ts";
import { flushOfflineQueue, type QueueCallOp } from "./offline-queue-flush.ts";
import { getCachedOp, makeCacheKey, putCachedOp, stableStringify } from "./idb-cache.ts";

class MemoryStorage implements StorageLike {
  private map = new Map<string, string>();
  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
}

test("offline-queue：按主体隔离队列持久化", () => {
  const storage = new MemoryStorage();
  enqueueOfflineItem(
    "u-alice",
    {
      kind: "capture",
      spaceId: "sp-1",
      preferredInboxId: "doc-inbox-a",
      captureKind: "note",
      text: "Alice 离线记录",
    },
    storage,
  );
  enqueueOfflineItem(
    "u-bob",
    {
      kind: "create_doc",
      spaceId: "sp-1",
      parentId: null,
      title: "Bob 离线草稿",
    },
    storage,
  );

  assert.equal(listOfflineQueue("u-alice", storage).length, 1);
  assert.equal(listOfflineQueue("u-bob", storage).length, 1);
  assert.equal(listOfflineQueue("u-alice", storage)[0]!.kind, "capture");
  assert.equal(listOfflineQueue("u-bob", storage)[0]!.kind, "create_doc");
});

test("flushOfflineQueue：按 FIFO 提交，并在 preferredInboxId 404 时回退查找或新建速记本", async () => {
  const storage = new MemoryStorage();
  enqueueOfflineItem(
    "u-alice",
    {
      kind: "capture",
      spaceId: "sp-1",
      preferredInboxId: "doc-deleted-inbox",
      captureKind: "todo",
      text: "买牛奶\n回复评审",
    },
    storage,
  );
  enqueueOfflineItem(
    "u-alice",
    {
      kind: "create_doc",
      spaceId: "sp-1",
      parentId: null,
      title: "断网新建页",
    },
    storage,
  );

  const calls: Array<{ op: string; body: Record<string, unknown> }> = [];
  const mockCallOp: QueueCallOp = async (name, body) => {
    const payload = body as Record<string, unknown>;
    calls.push({ op: name, body: payload });
    if (name === "node.patchBlocks" && payload.nodeId === "doc-deleted-inbox") {
      throw Object.assign(new Error("不存在"), { status: 404, code: "not_found" });
    }
    if (name === "node.list") {
      return { nodes: [], nextCursor: null } as never;
    }
    if (name === "node.create") {
      const id = payload.title === "速记本" ? "doc-new-inbox" : "doc-offline-created";
      return { node: { id } } as never;
    }
    return {} as never;
  };

  const res = await flushOfflineQueue({
    principalId: "u-alice",
    token: "tok",
    callOpFn: mockCallOp,
    storage,
  });

  assert.equal(res.syncedCount, 2);
  assert.equal(res.conflictCount, 0);
  assert.equal(res.stoppedOffline, false);
  assert.deepEqual(res.syncedNodeIds, ["doc-new-inbox", "doc-offline-created"]);
  assert.equal(listOfflineQueue("u-alice", storage).length, 0);
  assert.deepEqual(
    calls.map((c) => c.op),
    ["node.patchBlocks", "node.list", "node.create", "node.create"],
  );
});

test("flushOfflineQueue：网络断开立即中止并保留 pending；非网络业务报错转入 conflict 且支持重试", async () => {
  const storage = new MemoryStorage();
  enqueueOfflineItem(
    "u-alice",
    {
      kind: "capture",
      spaceId: "sp-1",
      preferredInboxId: "doc-forbidden-inbox",
      captureKind: "quote",
      text: "冲突摘录",
    },
    storage,
  );
  enqueueOfflineItem(
    "u-alice",
    {
      kind: "create_doc",
      spaceId: "sp-1",
      parentId: null,
      title: "第二条",
    },
    storage,
  );

  let mode: "fail-first-conflict-then-network" | "succeed-all" = "fail-first-conflict-then-network";
  const mockCallOp: QueueCallOp = async (name) => {
    if (mode === "fail-first-conflict-then-network") {
      if (name === "node.patchBlocks") {
        throw Object.assign(new Error("无写入权限"), { status: 403, code: "forbidden" });
      }
      throw new TypeError("Failed to fetch");
    }
    return { node: { id: "doc-ok" } } as never;
  };

  const r1 = await flushOfflineQueue({
    principalId: "u-alice",
    token: "tok",
    callOpFn: mockCallOp,
    storage,
  });
  assert.equal(r1.conflictCount, 1);
  assert.equal(r1.stoppedOffline, true);
  const itemsAfter = listOfflineQueue("u-alice", storage);
  assert.equal(itemsAfter.length, 2);
  assert.equal(itemsAfter[0]!.status, "conflict");
  assert.equal(itemsAfter[0]!.lastError, "无写入权限");
  assert.equal(itemsAfter[1]!.status, "pending");

  assert.equal(itemsAfter[1]!.retryCount, 1);
  assert.ok(offlineQueueRetryAt(itemsAfter) > Date.now());
  const waiting = await flushOfflineQueue({ principalId: "u-alice", token: "tok", callOpFn: mockCallOp, storage });
  assert.equal(waiting.syncedCount, 0);

  // 人工点重试并恢复联网后全部清空
  const retried = retryConflictItems("u-alice", storage);
  assert.equal(retried, 1);
  mode = "succeed-all";
  const r2 = await flushOfflineQueue({
    principalId: "u-alice",
    token: "tok",
    callOpFn: mockCallOp,
    storage,
    force: true,
  });
  assert.equal(r2.syncedCount, 2);
  assert.equal(listOfflineQueue("u-alice", storage).length, 0);
});

test("offline-queue：支持 update_title / update_record / create_comment 入队与重放", async () => {
  const storage = new MemoryStorage();

  const t1 = enqueueOfflineItem(
    "u-alice",
    {
      kind: "update_title",
      spaceId: "sp-1",
      nodeId: "doc-1",
      title: "新标题",
    },
    storage,
  );
  const r1 = enqueueOfflineItem(
    "u-alice",
    {
      kind: "update_record",
      recordId: "rec-9",
      values: { status: "进行中", priority: "高" },
    },
    storage,
  );
  const c1 = enqueueOfflineItem(
    "u-alice",
    {
      kind: "create_comment",
      nodeId: "doc-1",
      body: "离线补充一条评审意见",
      parentId: "cmt-root",
      blockId: "blk-42",
      quote: "关键结论",
    },
    storage,
  );

  assert.equal(formatOfflineQueueItemLabel(t1), "修改标题「新标题」");
  assert.equal(formatOfflineQueueItemLabel(r1), "更新记录（2 项）");
  assert.equal(formatOfflineQueueItemLabel(c1), "发表评论「离线补充一条评审意见」");

  const queued = listOfflineQueue("u-alice", storage);
  assert.equal(queued.length, 3);
  assert.deepEqual(
    queued.map((x) => x.kind),
    ["update_title", "update_record", "create_comment"],
  );

  const calls: Array<{ op: string; body: Record<string, unknown> }> = [];
  const mockCallOp: QueueCallOp = async (name, body) => {
    calls.push({ op: name, body: body as Record<string, unknown> });
    return {} as never;
  };

  const res = await flushOfflineQueue({
    principalId: "u-alice",
    token: "tok",
    callOpFn: mockCallOp,
    storage,
  });

  assert.equal(res.syncedCount, 3);
  assert.equal(res.conflictCount, 0);
  assert.equal(res.stoppedOffline, false);
  assert.deepEqual(res.syncedNodeIds, ["doc-1", "rec-9"]);
  assert.equal(listOfflineQueue("u-alice", storage).length, 0);
  assert.deepEqual(calls, [
    { op: "node.updateTitle", body: { nodeId: "doc-1", title: "新标题" } },
    { op: "record.update", body: { recordId: "rec-9", values: { status: "进行中", priority: "高" } } },
    {
      op: "comment.create",
      body: {
        nodeId: "doc-1",
        body: "离线补充一条评审意见",
        parentId: "cmt-root",
        blockId: "blk-42",
        quote: "关键结论",
      },
    },
  ]);
});

test("offline-queue：同一节点连续 update_title 自动去重，仅重放最新标题", async () => {
  const storage = new MemoryStorage();

  const first = enqueueOfflineItem(
    "u-alice",
    { kind: "update_title", nodeId: "doc-1", title: "草稿 v1" },
    storage,
  );
  const second = enqueueOfflineItem(
    "u-alice",
    { kind: "update_title", nodeId: "doc-1", title: "草稿 v2" },
    storage,
  );
  const third = enqueueOfflineItem(
    "u-alice",
    { kind: "update_title", nodeId: "doc-1", title: "最终定稿" },
    storage,
  );
  // 不同节点的修改不应被合并
  enqueueOfflineItem(
    "u-alice",
    { kind: "update_title", nodeId: "doc-2", title: "另一篇文档" },
    storage,
  );

  assert.notEqual(second.id, first.id);
  assert.notEqual(third.id, second.id);
  const queued = listOfflineQueue("u-alice", storage);
  assert.equal(queued.length, 2);
  assert.equal(queued[0]!.kind === "update_title" && queued[0]!.title, "最终定稿");
  assert.equal(queued[1]!.kind === "update_title" && queued[1]!.nodeId, "doc-2");

  const calls: Array<{ op: string; body: Record<string, unknown> }> = [];
  const res = await flushOfflineQueue({
    principalId: "u-alice",
    token: "tok",
    callOpFn: async (op, body) => {
      calls.push({ op, body: body as Record<string, unknown> });
      return {} as never;
    },
    storage,
  });

  assert.equal(res.syncedCount, 2);
  assert.deepEqual(calls, [
    { op: "node.updateTitle", body: { nodeId: "doc-1", title: "最终定稿" } },
    { op: "node.updateTitle", body: { nodeId: "doc-2", title: "另一篇文档" } },
  ]);
});

test("flushOfflineQueue：多标签写入产生重复连续 update_title 时重放阶段同样折叠为最新标题", async () => {
  const storage = new MemoryStorage();
  storage.setItem(
    queueStorageKey("u-alice"),
    JSON.stringify([
      { id: "q1", kind: "update_title", nodeId: "doc-9", title: "旧标题", createdAt: "2026-01-01T00:00:00.000Z", status: "pending" },
      { id: "q2", kind: "update_title", nodeId: "doc-9", title: "新标题", createdAt: "2026-01-01T00:00:01.000Z", status: "pending" },
    ]),
  );

  const calls: Array<{ op: string; body: Record<string, unknown> }> = [];
  const res = await flushOfflineQueue({
    principalId: "u-alice",
    token: "tok",
    callOpFn: async (op, body) => {
      calls.push({ op, body: body as Record<string, unknown> });
      return {} as never;
    },
    storage,
  });

  assert.equal(res.syncedCount, 1);
  assert.equal(listOfflineQueue("u-alice", storage).length, 0);
  assert.deepEqual(calls, [
    { op: "node.updateTitle", body: { nodeId: "doc-9", title: "新标题" } },
  ]);
});

test("isLikelyNetworkError：区分浏览器断网异常与服务端业务错误", () => {
  assert.equal(isLikelyNetworkError(new TypeError("Failed to fetch")), true);
  assert.equal(isLikelyNetworkError(new Error("NetworkError when attempting to fetch")), true);
  assert.equal(
    isLikelyNetworkError(Object.assign(new Error("Conflict"), { status: 409 })),
    false,
  );
});

test("idb-cache：键序列化顺序无关且在无 IndexedDB 的 Node 环境安全降级为 noop", async () => {
  assert.equal(
    stableStringify({ b: 2, a: { d: 4, c: 3 }, skip: undefined }),
    stableStringify({ a: { c: 3, d: 4 }, b: 2 }),
  );
  const access = { workspaceId: "w", principalId: "p", signal: new AbortController().signal };
  assert.equal(
    makeCacheKey(access, "node.get", { includeDoc: false, nodeId: "n-1" }),
    makeCacheKey(access, "node.get", { nodeId: "n-1", includeDoc: false }),
  );

  await putCachedOp(access, "node.get", { nodeId: "n-1" }, { node: { id: "n-1" } });
  const hit = await getCachedOp(access, "node.get", { nodeId: "n-1" });
  assert.equal(hit, null);
});


test("队列持久化失败会抛出错误并保留待同步项目", async () => {
  const storage = new MemoryStorage();
  enqueueOfflineItem("p", { kind: "update_title", nodeId: "n", title: "New" }, storage);
  const write = storage.setItem.bind(storage);
  storage.setItem = () => { throw new Error("quota exceeded"); };
  assert.throws(() => enqueueOfflineItem("p", { kind: "create_doc", spaceId: "w", parentId: null, title: "A" }, storage), /无法保存本地离线队列/);
  await assert.rejects(flushOfflineQueue({
    principalId: "p", storage, token: "token", callOpFn: async () => { throw new TypeError("Failed to fetch"); },
  }), /无法保存本地离线队列/);
  assert.equal(listOfflineQueue("p", storage).length, 1);
  storage.setItem = write;
});


test("完成旧标题的同步后仍保留发送期间的新标题", async () => {
  const storage = new MemoryStorage();
  const principalId = "u-alice";
  enqueueOfflineItem(principalId, { kind: "update_title", nodeId: "doc-1", title: "First" }, storage);
  const result = await flushOfflineQueue({
    principalId, token: "tok", storage,
    callOpFn: async () => {
      enqueueOfflineItem(principalId, { kind: "update_title", nodeId: "doc-1", title: "Latest" }, storage);
      return {} as never;
    },
  });
  assert.equal(result.syncedCount, 1);
  assert.equal(listOfflineQueue(principalId, storage).map((item) => item.kind === "update_title" && item.title).join(), "Latest");
});

test("queue replay waits for the cross-tab lock and reads the queue after acquiring it", async () => {
  const { tryFlushOfflineQueue } = await import("./offline-queue-flush.ts");
  const storage = new MemoryStorage();
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "navigator")!;
  const item = enqueueOfflineItem("p", { kind: "update_title", nodeId: "n", title: "Old" }, storage);
  let available = false;
  let calls = 0;
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: {
    onLine: true, locks: { request(name: string, options: LockOptions, callback: (lock: Lock | null) => unknown) {
      assert.equal(name, "syno-offline-queue-flush");
      assert.equal(options.ifAvailable, true);
      if (!available) return callback(null);
      storage.removeItem(queueStorageKey("p"));
      return callback({ name, mode: "exclusive" });
    } },
  } });
  try {
    const opts = { principalId: "p", token: "tok", storage, callOpFn: async () => { calls++; return {} as never; } };
    assert.equal(await tryFlushOfflineQueue(opts), null);
    assert.equal(listOfflineQueue("p", storage)[0]?.id, item.id);
    available = true;
    assert.equal((await tryFlushOfflineQueue(opts))?.syncedCount, 0);
    assert.equal(calls, 0);
  } finally {
    Object.defineProperty(globalThis, "navigator", descriptor);
  }
});
