import test from "node:test";
import assert from "node:assert/strict";
import {
  enqueueOfflineItem,
  flushOfflineQueue,
  isLikelyNetworkError,
  listOfflineQueue,
  retryConflictItems,
  type QueueCallOp,
  type StorageLike,
} from "./offline-queue.ts";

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

  // 人工点重试并恢复联网后全部清空
  const retried = retryConflictItems("u-alice", storage);
  assert.equal(retried, 1);
  mode = "succeed-all";
  const r2 = await flushOfflineQueue({
    principalId: "u-alice",
    token: "tok",
    callOpFn: mockCallOp,
    storage,
  });
  assert.equal(r2.syncedCount, 2);
  assert.equal(listOfflineQueue("u-alice", storage).length, 0);
});

test("isLikelyNetworkError：区分浏览器断网异常与服务端业务错误", () => {
  assert.equal(isLikelyNetworkError(new TypeError("Failed to fetch")), true);
  assert.equal(isLikelyNetworkError(new Error("NetworkError when attempting to fetch")), true);
  assert.equal(
    isLikelyNetworkError(Object.assign(new Error("Conflict"), { status: 409 })),
    false,
  );
});
