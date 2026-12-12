import assert from "node:assert/strict";
import { test } from "node:test";
import type { Field } from "../collection/RecordPeek.tsx";
import { buildCollectionPreview, collectionPreviewFields } from "./collection-preview.ts";

const fields: Field[] = [
  { id: "notes", name: "备注", type: "text" },
  { id: "name", name: "名称", type: "text", primary: true },
  { id: "hidden", name: "隐藏字段", type: "text", hidden: true },
  { id: "private", name: "内部字段", type: "text", sensitive: true },
  { id: "status", name: "状态", type: "status" },
  { id: "points", name: "积分", type: "number" },
  { id: "labels", name: "分类", type: "multiSelect" },
];

test("database previews keep the primary label and up to two readable values", () => {
  const row = {
    id: "1",
    title: "旧记录标题",
    props: { name: "  当前标题 ", hidden: "隐藏", private: "内部", status: "计划中", points: 0 },
  };
  const { records } = buildCollectionPreview({
    fields,
    rows: [
      row,
      { id: "2", title: "记录标题", props: { notes: "   ", labels: ["一", "二"] } },
      { id: "3", title: "", props: {} },
      { ...row, id: "4" },
      { ...row, id: "5" },
      { ...row, id: "6" },
    ],
  });
  assert.equal(records.length, 5);
  assert.deepEqual(records.slice(0, 3), [
    { id: "1", title: "当前标题", summary: "状态 计划中 · 积分 0" },
    { id: "2", title: "记录标题", summary: "分类 一、二" },
    { id: "3", title: "无标题", summary: "" },
  ]);
});

test("schema tags summarize visible fields and count the remaining ones", () => {
  const { tags, remaining } = collectionPreviewFields([
    ...fields,
    { id: "date", name: "日期", type: "date" },
    { id: "done", name: "完成", type: "checkbox" },
  ]);
  assert.equal(tags.length, 6);
  assert.equal(tags.find((tag) => tag.id === "status")?.label, "状态 · 状态");
  assert.ok(tags.every((tag) => tag.id !== "hidden" && tag.id !== "private"));
  assert.equal(remaining, 1);
});
