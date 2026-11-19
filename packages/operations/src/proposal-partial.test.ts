import { test } from "node:test";
import assert from "node:assert/strict";
import {
  narrowPatchBlocksPayload,
  narrowRecordUpdatePayload,
  narrowUpdateSchemaFields,
} from "./proposal-partial.js";
import type { CollectionField } from "./ops/collections.js";

test("narrowPatchBlocksPayload：只保留勾选下标的补丁并维持原顺序", () => {
  const payload = {
    nodeId: "doc-1",
    rationale: "整理周报",
    patches: [
      { op: "delete", blockId: "b1" },
      { op: "update", blockId: "b2", text: "新段落" },
      { op: "insert", block: { type: "paragraph", text: "总结" } },
    ],
  };

  const narrowed = narrowPatchBlocksPayload(payload, new Set(["2", "1"]));
  assert.deepEqual(narrowed.patches, [
    { op: "update", blockId: "b2", text: "新段落" },
    { op: "insert", block: { type: "paragraph", text: "总结" } },
  ]);
  assert.equal(narrowed.rationale, "整理周报");
});

test("narrowPatchBlocksPayload：全不选时拒绝", () => {
  assert.throws(
    () =>
      narrowPatchBlocksPayload(
        { nodeId: "doc-1", patches: [{ op: "delete", blockId: "b1" }] },
        new Set(),
      ),
    /至少需保留 1 条补丁/,
  );
});

test("narrowRecordUpdatePayload：只保留勾选字段，过滤未勾选敏感列", () => {
  const payload = {
    recordId: "rec-1",
    values: { stage: "已签约", amount: 280000, owner: "平台组" },
  };
  const narrowed = narrowRecordUpdatePayload(payload, new Set(["stage", "owner"]));
  assert.deepEqual(narrowed, {
    recordId: "rec-1",
    values: { stage: "已签约", owner: "平台组" },
  });
});

test("narrowUpdateSchemaFields：跳过删列保留旧列，接受新增列并拒绝未勾选的改名", () => {
  const before: CollectionField[] = [
    { id: "title", name: "项目名称", type: "text" },
    { id: "budget", name: "预算万元", type: "number", sensitive: true },
    { id: "dept", name: "负责部门", type: "text" },
  ];
  const after: CollectionField[] = [
    { id: "title", name: "项目名称", type: "text" },
    // 原方案拟删除 budget，且把 dept 改名为「归属团队」，再新增 priority 与 due
    { id: "dept", name: "归属团队", type: "text" },
    { id: "priority", name: "优先级", type: "select", options: ["P0", "P1"] },
    { id: "due", name: "截止日期", type: "date" },
  ];

  // 只勾选：新增 priority（不勾选 remove:budget、不勾选 mod:dept、不勾选 add:due）
  const result = narrowUpdateSchemaFields(before, after, new Set(["add:priority"]));
  assert.deepEqual(result, [
    { id: "title", name: "项目名称", type: "text" },
    { id: "budget", name: "预算万元", type: "number", sensitive: true },
    { id: "dept", name: "负责部门", type: "text" },
    { id: "priority", name: "优先级", type: "select", options: ["P0", "P1"] },
  ]);
});
