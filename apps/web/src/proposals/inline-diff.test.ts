import assert from "node:assert/strict";
import { test } from "node:test";
import { normalizeTree } from "@syno/blocks";
import { diffText, insertionContext } from "./inline-diff.ts";

test("compares English words, Han characters and punctuation separately", () => {
  assert.deepEqual(diffText("Run old 文档。", "Run new 文章！"), [
    { kind: "equal", text: "Run " }, { kind: "remove", text: "old" }, { kind: "add", text: "new" },
    { kind: "equal", text: " 文" }, { kind: "remove", text: "档。" }, { kind: "add", text: "章！" },
  ]);
});

test("preserves interior matches and reconstructs both sides exactly", () => {
  const before = "keep x, keep y\nz 🙂";
  const after = "keep a! keep y\nZ 🙂";
  const spans = diffText(before, after);
  assert.ok(spans.some((span) => span.kind === "equal" && span.text.includes("keep y")));
  assert.equal(spans.filter((span) => span.kind !== "add").map((span) => span.text).join(""), before);
  assert.equal(spans.filter((span) => span.kind !== "remove").map((span) => span.text).join(""), after);
});

test("handles empty sides, identical input and long replacements", () => {
  assert.deepEqual(diffText("", "新"), [{ kind: "add", text: "新" }]);
  assert.deepEqual(diffText("旧", ""), [{ kind: "remove", text: "旧" }]);
  assert.deepEqual(diffText("same", "same"), [{ kind: "equal", text: "same" }]);
  const before = "旧".repeat(1000);
  const after = "新".repeat(1000);
  assert.deepEqual(diffText(before, after), [{ kind: "remove", text: before }, { kind: "add", text: after }]);
});

test("insertion context uses the anchor and its next sibling or the final root block", () => {
  const doc = normalizeTree([
    { id: "first", type: "paragraph", text: "第一段" },
    { id: "middle", type: "paragraph", text: "中间一段" },
    { id: "last", type: "paragraph", text: "最后一段" },
  ], "human:test");
  assert.deepEqual(insertionContext(doc, { afterBlockId: "middle" }, true), { before: "中间一段", after: "最后一段" });
  assert.deepEqual(insertionContext(doc, { afterBlockId: "last" }, true), { before: "最后一段", after: "" });
  assert.deepEqual(insertionContext(doc, { afterBlockId: null }, true), { before: "最后一段", after: "" });
  assert.deepEqual(insertionContext(doc, { afterBlockId: null }, false), { before: "", after: "第一段" });
  assert.deepEqual(insertionContext(doc, { afterBlockId: "missing" }, true), { before: "", after: "" });
});

const nested = normalizeTree([
  { id: "before-list", type: "paragraph", text: "列表前的正文" },
  { id: "list", type: "bulletList", children: [
    { id: "first-item", type: "listItem", children: [{ type: "paragraph", text: "列表首项" }] },
    { id: "last-item", type: "listItem", children: [{ type: "paragraph", text: "列表末项" }] },
  ] },
  { id: "after-list", type: "paragraph", text: "列表后的正文" },
], "human:test");

test("a list container anchor describes the first or last child, depending on the operation", () => {
  const anchors = { afterBlockId: "list", blockType: "listItem" };
  assert.deepEqual(insertionContext(nested, anchors, false), { before: "", after: "列表首项" });
  assert.deepEqual(insertionContext(nested, anchors, true), { before: "列表末项", after: "" });
});

test("a list item anchor stays among sibling items when the items contain paragraphs", () => {
  assert.deepEqual(insertionContext(nested, { afterBlockId: "first-item", blockType: "listItem" }, true),
    { before: "列表首项", after: "列表末项" });
  assert.deepEqual(insertionContext(nested, { afterBlockId: "last-item", blockType: "listItem" }, true),
    { before: "列表末项", after: "" });
});

test("ambiguous container anchors and conflicting parent scopes do not suggest neighbors", () => {
  const empty = { before: "", after: "" };
  assert.deepEqual(insertionContext(nested, { afterBlockId: "list" }, true), empty);
  assert.deepEqual(insertionContext(nested, { targetBlockId: "first-item", blockType: "listItem" }, true), empty);
  assert.deepEqual(insertionContext(nested, { parentBlockId: "list", afterBlockId: "after-list" }, true), empty);
  assert.deepEqual(insertionContext(nested, { parentBlockId: "list", beforeBlockId: "after-list" }, false), empty);
});

test("an explicit parent or before anchor locates children of general containers", () => {
  const doc = normalizeTree([
    { id: "callout", type: "callout", children: [
      { id: "first", type: "paragraph", text: "提示首段" },
      { id: "last", type: "paragraph", text: "提示末段" },
    ] },
    { id: "outside", type: "paragraph", text: "提示块外的正文" },
  ], "human:test");
  assert.deepEqual(insertionContext(doc, { afterBlockId: "callout", blockType: "paragraph" }, true),
    { before: "", after: "" });
  assert.deepEqual(insertionContext(doc, { parentBlockId: "callout", afterBlockId: null }, true),
    { before: "提示末段", after: "" });
  assert.deepEqual(insertionContext(doc, { parentBlockId: "callout", targetBlockId: "callout", beforeBlockId: "first" }, true),
    { before: "", after: "提示首段" });
  assert.deepEqual(insertionContext(doc, { beforeBlockId: "last" }, false),
    { before: "提示首段", after: "提示末段" });
});
