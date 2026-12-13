import assert from "node:assert/strict";
import { test } from "node:test";
import { SynoApiError } from "../lib/api.ts";
import { conflictingMemoryIds, formatMemorySource, matchesMemoryFilters, memoryListFilters, memoryStatusLabel } from "./memory-inbox.ts";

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

test("记忆管理请求应用精确标签和空间筛选，并包含有效期之外的项目", () => {
  assert.deepEqual(memoryListFilters("candidate", "work", "sp-team"), {
    status: "candidate", scope: "work", includeMixed: false, spaceId: "sp-team", includeOutOfWindow: true, reviewableOnly: true,
  });
  assert.deepEqual(memoryListFilters("active", "all", "all"), { status: "active", includeOutOfWindow: true });
  assert.deepEqual(memoryListFilters("superseded", "mixed", "all"), { status: "superseded", scope: "mixed", includeMixed: false, includeOutOfWindow: true });
  assert.deepEqual(memoryListFilters("rejected", "all", "sp-team"), { status: "rejected", spaceId: "sp-team", includeOutOfWindow: true });
});

test("筛选切换保留仍在当前范围内的记忆", () => {
  const item = { status: "active", scope: "work", spaceId: "sp-team" } as const;
  assert.equal(matchesMemoryFilters(item, "active", "work", "all"), true);
  assert.equal(matchesMemoryFilters(item, "active", "all", "sp-team"), true);
  assert.equal(matchesMemoryFilters(item, "active", "mixed", "sp-team"), false);
  assert.equal(matchesMemoryFilters(item, "active", "all", "sp-other"), false);
  assert.equal(matchesMemoryFilters(item, "candidate", "work", "sp-team"), false);
  assert.equal(matchesMemoryFilters({ ...item, status: "superseded" }, "history", "work", "sp-team"), true);
});

test("已确认记忆在开始时间生效，到截止时间标为已到期", () => {
  const active = { status: "active", validFrom: "2026-01-01T00:00:00Z", validTo: "2026-01-02T00:00:00Z", supersededByMemoryId: null } as const;
  assert.equal(memoryStatusLabel(active, Date.parse(active.validFrom) - 1), "未到生效时间");
  assert.equal(memoryStatusLabel(active, Date.parse(active.validFrom)), "生效中");
  assert.equal(memoryStatusLabel(active, Date.parse(active.validTo)), "已到期");
  assert.equal(memoryStatusLabel({ ...active, validTo: null }, Date.parse(active.validTo)), "生效中");
  assert.equal(memoryStatusLabel({ ...active, status: "rejected" }, Date.parse(active.validTo)), "已驳回");
});

test("只有携带冲突记忆 ID 的冲突响应能触发替代操作", () => {
  const ids = { conflictingMemoryIds: ["old-1", null, "old-2", 3, ""] };
  assert.deepEqual(conflictingMemoryIds(new SynoApiError("conflict", "Overlapping memories", 409, ids)), ["old-1", "old-2"]);
  assert.deepEqual(conflictingMemoryIds(new SynoApiError("conflict", "Revision changed", 409, { currentRevision: 2 })), []);
  assert.deepEqual(conflictingMemoryIds(new SynoApiError("forbidden", "Forbidden", 403, ids)), []);
});
