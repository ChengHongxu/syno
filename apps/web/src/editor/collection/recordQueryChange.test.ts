import assert from "node:assert/strict";
import { test } from "node:test";
import type { QueryFilters } from "./FilterPanel.tsx";
import type { Field, RecordRow } from "./RecordPeek.tsx";
import { recordChangesQuery } from "./recordQueryChange.ts";

const fields: Field[] = [
  { id: "status", name: "状态", type: "status" },
  { id: "due", name: "截止日期", type: "date" },
  { id: "priority", name: "优先级", type: "select" },
];
const row: RecordRow = {
  id: "101", collectionId: "tasks", title: "Task", createdBy: "a", updatedBy: "a", updatedAt: "2026-12-17T12:00:00Z",
  props: { status: "待办", priority: "高", due: "2026-12-17" },
};
const fixed: QueryFilters = [{ field: "status", op: "not_in", value: ["已完成"] }];
const rules: QueryFilters = [{ field: "status", op: "eq", value: "待办" }, { field: "priority", op: "eq", value: "高" }];
const sorts = [{ field: "due", dir: "asc" }] as const;

test("task saves only refresh the window when filter membership or the sort key can change", () => {
  const check = (props: Record<string, unknown>) => recordChangesQuery(
    row, { ...row, props: { ...row.props, ...props } }, fields, rules, fixed, [...sorts], "or",
  );
  assert.equal(check({ status: "进行中" }), false);
  assert.equal(check({ status: "已完成" }), true);
  assert.equal(check({ status: "进行中", priority: "低" }), true);
  assert.equal(check({ due: "2026-12-18" }), true);
});
