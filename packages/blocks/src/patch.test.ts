import test from "node:test";
import assert from "node:assert/strict";
import { normalizeTree, patchTree, treeText, type BlockTree } from "./index.js";

const ME = "01HUMAN000000000000000000";
const AGENT = "01AGENT000000000000000000";

function base(): BlockTree {
  return normalizeTree(
    [
      { id: "a", type: "paragraph", text: "第一段" },
      { id: "b", type: "paragraph", text: "第二段" },
      { id: "c", type: "bulletList", children: [{ id: "c1", type: "listItem", text: "条目" }] },
    ],
    ME,
  );
}

test("insert：默认追加到末尾，作者记为编辑者", () => {
  const t = patchTree(base(), [{ op: "insert", block: { type: "paragraph", text: "新段" } }], AGENT);
  assert.equal(t.root.length, 4);
  const last = t.blocks[t.root[3]!]!;
  assert.equal(last.author, AGENT);
  assert.equal(last.lastEdit, AGENT);
  assert.match(treeText(t), /新段/);
});

test("insert：afterId 指定位置，parentId 进容器", () => {
  const t1 = patchTree(
    base(),
    [{ op: "insert", afterId: "a", block: { id: "x", type: "paragraph", text: "中间" } }],
    ME,
  );
  assert.deepEqual(t1.root.slice(0, 3), ["a", "x", "b"]);

  const t2 = patchTree(
    base(),
    [{ op: "insert", parentId: "c", block: { id: "c2", type: "listItem", text: "第二条" } }],
    ME,
  );
  assert.deepEqual(t2.blocks.c!.children, ["c1", "c2"]);
});

test("update：只动 lastEdit，author 保持最初作者", () => {
  const t = patchTree(base(), [{ op: "update", blockId: "a", text: "改过了" }], AGENT);
  assert.equal(t.blocks.a!.content[0]!.text, "改过了");
  assert.equal(t.blocks.a!.author, ME);
  assert.equal(t.blocks.a!.lastEdit, AGENT);
  assert.equal(t.blocks.b!.lastEdit, ME);
});

test("update：expectedText 不符时拒绝，不产生半套改动", () => {
  assert.throws(
    () => patchTree(base(), [{ op: "update", blockId: "a", expectedText: "别的", text: "x" }], AGENT),
    /已变化/,
  );
});

test("delete：连同子树一起删除，并从父列表摘掉", () => {
  const t = patchTree(base(), [{ op: "delete", blockId: "c" }], ME);
  assert.equal(t.blocks.c, undefined);
  assert.equal(t.blocks.c1, undefined);
  assert.deepEqual(t.root, ["a", "b"]);
});

test("move：跨层级移动，位置正确，lastEdit 更新", () => {
  const t = patchTree(base(), [{ op: "move", blockId: "a", parentId: "c", afterId: "c1" }], AGENT);
  assert.deepEqual(t.root, ["b", "c"]);
  assert.deepEqual(t.blocks.c!.children, ["c1", "a"]);
  assert.equal(t.blocks.a!.lastEdit, AGENT);
});

test("move：不允许移进自己的子树", () => {
  assert.throws(
    () => patchTree(base(), [{ op: "move", blockId: "c", parentId: "c1" }], ME),
    /子树/,
  );
});

test("补丁不改入参", () => {
  const before = base();
  const snapshot = JSON.stringify(before);
  patchTree(before, [{ op: "delete", blockId: "a" }], ME);
  assert.equal(JSON.stringify(before), snapshot);
});

test("update 只改 props 时保留内容", () => {
  const t = patchTree(base(), [{ op: "update", blockId: "a", props: { tone: "warn" } }], ME);
  assert.deepEqual(t.blocks.a!.props, { tone: "warn" });
  assert.equal(t.blocks.a!.content[0]!.text, "第一段");
});
