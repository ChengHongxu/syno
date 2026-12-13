import assert from "node:assert/strict";
import { test } from "node:test";
import { SynoApiError } from "../lib/api.ts";
import { conflictingMemoryIds, formatMemorySource, memoryListFilters } from "./memory-inbox.ts";

test("文档来源使用节点路径并保留导航 ID", () => {
  const nodeId = "01KAA123456789ABCDEFGHIJKP";
  assert.deepEqual(formatMemorySource("syno:document:" + nodeId, (id) => {
    assert.equal(id, nodeId);
    return "项目 / 访谈笔记";
  }), { label: "项目 / 访谈笔记", nodeId });
  assert.deepEqual(formatMemorySource("syno:document:" + nodeId), { label: "文档 · 01KAA123…IJKP", nodeId });
  assert.deepEqual(formatMemorySource("syno:document:"), { label: "syno:document:", nodeId: null });
});

test("外部来源和手动记录显示可读标签", () => {
  assert.deepEqual(formatMemorySource("bothub:execution:diagnose"), { label: "任务执行 · diagnose", nodeId: null });
  assert.deepEqual(formatMemorySource("lifelog:observation:meal_9"), { label: "生活记录 · meal_9", nodeId: null });
  assert.deepEqual(formatMemorySource("syno:manual:1234"), { label: "手动记录", nodeId: null });
  assert.deepEqual(formatMemorySource("other:record:1234"), { label: "other record · 1234", nodeId: null });
});

test("记忆请求同时应用精确标签和空间筛选，历史记录包含已失效的项目", () => {
  assert.deepEqual(memoryListFilters("candidate", "work", "sp-team"), {
    status: "candidate", scope: "work", includeMixed: false, spaceId: "sp-team", includeOutsideValidity: true, reviewableOnly: true,
  });
  assert.deepEqual(memoryListFilters("active", "all", "all"), { status: "active" });
  assert.deepEqual(memoryListFilters("superseded", "mixed", "all"), { status: "superseded", scope: "mixed", includeMixed: false, includeOutsideValidity: true });
  assert.deepEqual(memoryListFilters("rejected", "all", "sp-team"), { status: "rejected", spaceId: "sp-team", includeOutsideValidity: true });
});

test("只有携带冲突记忆 ID 的冲突响应能触发替代操作", () => {
  const ids = { conflictingMemoryIds: ["old-1", null, "old-2", 3, ""] };
  assert.deepEqual(conflictingMemoryIds(new SynoApiError("conflict", "Overlapping memories", 409, ids)), ["old-1", "old-2"]);
  assert.deepEqual(conflictingMemoryIds(new SynoApiError("conflict", "Revision changed", 409, { currentRevision: 2 })), []);
  assert.deepEqual(conflictingMemoryIds(new SynoApiError("forbidden", "Forbidden", 403, ids)), []);
});
