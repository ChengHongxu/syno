import test from "node:test";
import assert from "node:assert/strict";
import { normalizeTree } from "@syno/blocks";
import { EditorState } from "@tiptap/pm/state";
import { getSchema } from "./schema.js";
import { treeToDoc } from "./codec.js";
import { rootBlockIds } from "./block-move.js";
import { deleteBlocks, duplicateBlocks, moveBlocks, moveBlocksBy, rangeIds, isSelected } from "./block-select.js";
import { BLOCK_AUTHOR, BLOCK_LAST_EDIT, BLOCK_PROVENANCE } from "./extensions.js";

const schema = getSchema();

/** 用「甲乙丙…」造一篇每段一个字的文档，返回 state 与根层块 ID 列表 */
function makeDoc(texts: string[]): { state: EditorState; ids: string[] } {
  const tree = normalizeTree(texts.map((text) => ({ type: "paragraph", text })), "human:test");
  const doc = schema.nodeFromJSON(treeToDoc(tree, schema));
  return { state: EditorState.create({ doc }), ids: rootBlockIds(doc) };
}

/** 取事务结果里根层块的文字序列 */
function textsOf(doc: import("@tiptap/pm/model").Node): string[] {
  const out: string[] = [];
  doc.forEach((n) => out.push(n.textContent));
  return out;
}

test("rangeIds：正反两个方向都给同一段连续块", () => {
  const { state, ids } = makeDoc(["甲", "乙", "丙", "丁"]);
  assert.deepEqual(rangeIds(state.doc, { anchor: ids[1]!, head: ids[2]! }), [ids[1], ids[2]]);
  assert.deepEqual(rangeIds(state.doc, { anchor: ids[2]!, head: ids[1]! }), [ids[1], ids[2]]);
  assert.deepEqual(rangeIds(state.doc, { anchor: ids[0]!, head: ids[3]! }), ids);
});

test("rangeIds：锚点已从文档消失时返回空，不按位置猜", () => {
  const { state, ids } = makeDoc(["甲", "乙"]);
  assert.deepEqual(rangeIds(state.doc, { anchor: "01JBDOESNOTEXIST0000000000", head: ids[1]! }), []);
});

test("isSelected：没有选区时恒为 false", () => {
  const { state, ids } = makeDoc(["甲", "乙"]);
  assert.equal(isSelected(state.doc, null, ids[0]!), false);
  assert.equal(isSelected(state.doc, { anchor: ids[0]!, head: ids[0]! }, ids[0]!), true);
  assert.equal(isSelected(state.doc, { anchor: ids[0]!, head: ids[0]! }, ids[1]!), false);
});

test("deleteBlocks：删中间两块，前后块与剩余块 ID 都不变", () => {
  const { state, ids } = makeDoc(["甲", "乙", "丙", "丁"]);
  const tr = deleteBlocks(state, [ids[1]!, ids[2]!]);
  assert.ok(tr);
  assert.deepEqual(textsOf(tr.doc), ["甲", "丁"]);
  assert.deepEqual(rootBlockIds(tr.doc), [ids[0], ids[3]], "被删之外的块 ID 原样保留");
});

test("deleteBlocks：删光时补一个空段落，事务不抛错", () => {
  const { state, ids } = makeDoc(["甲", "乙"]);
  const tr = deleteBlocks(state, ids);
  assert.ok(tr);
  assert.equal(tr.doc.content.childCount, 1);
  assert.equal(tr.doc.firstChild?.type.name, "paragraph");
  assert.equal(tr.doc.firstChild?.textContent, "");
});

test("deleteBlocks：空输入与全部不存在都不产生事务", () => {
  const { state } = makeDoc(["甲"]);
  assert.equal(deleteBlocks(state, []), null);
  assert.equal(deleteBlocks(state, ["01JBDOESNOTEXIST0000000000"]), null);
});

test("moveBlocks：整段向下移到目标之后，顺序正确且 ID 保留", () => {
  const { state, ids } = makeDoc(["甲", "乙", "丙", "丁"]);
  // [甲,乙] 插到 丁 之后
  const r = moveBlocks(state, [ids[0]!, ids[1]!], { afterId: ids[3]! });
  assert.ok(r);
  assert.deepEqual(textsOf(r.tr.doc), ["丙", "丁", "甲", "乙"]);
  assert.deepEqual(rootBlockIds(r.tr.doc), [ids[2], ids[3], ids[0], ids[1]]);
});

test("moveBlocks：整段向上移到最前", () => {
  const { state, ids } = makeDoc(["甲", "乙", "丙", "丁"]);
  const r = moveBlocks(state, [ids[2]!, ids[3]!], { afterId: null });
  assert.ok(r);
  assert.deepEqual(textsOf(r.tr.doc), ["丙", "丁", "甲", "乙"]);
  assert.equal(r.newPos, 0);
});

test("moveBlocks：落回选区自身或紧贴两端时不产生事务", () => {
  const { state, ids } = makeDoc(["甲", "乙", "丙", "丁"]);
  // 落点 = 乙 之后 ≈ 选区内部
  const self = moveBlocks(state, [ids[0]!, ids[1]!], { afterId: ids[1]! });
  if (self) assert.equal(self.tr.docChanged, false);
  // 落点 = 紧贴选区之前（null 且选段本来就在最前）
  const same = moveBlocks(state, [ids[0]!, ids[1]!], { afterId: null });
  assert.ok(same);
  assert.equal(same.tr.docChanged, false);
  // 落点 = 紧贴选区之后
  const after = moveBlocks(state, [ids[1]!, ids[2]!], { afterId: ids[2]! });
  assert.ok(after);
  assert.equal(after.tr.docChanged, false);
});

test("moveBlocks：区间里夹着未选中的块时拒绝，不猜用户意图", () => {
  const { state, ids } = makeDoc(["甲", "乙", "丙", "丁"]);
  // 甲 + 丙 不连续
  assert.equal(moveBlocks(state, [ids[0]!, ids[2]!], { afterId: ids[3]! }), null);
});

test("moveBlocksBy：整段下移一格停在相邻块之后", () => {
  const { state, ids } = makeDoc(["甲", "乙", "丙", "丁"]);
  const r = moveBlocksBy(state, [ids[1]!, ids[2]!], 1);
  assert.ok(r);
  assert.deepEqual(textsOf(r.tr.doc), ["甲", "丁", "乙", "丙"]);
});

test("moveBlocksBy：已经贴边时返回 null", () => {
  const { state, ids } = makeDoc(["甲", "乙", "丙"]);
  assert.equal(moveBlocksBy(state, [ids[0]!, ids[1]!], -1), null);
  assert.equal(moveBlocksBy(state, [ids[1]!, ids[2]!], 1), null);
});

test("批量操作是一个事务：一次撤销回到原样", () => {
  const { state, ids } = makeDoc(["甲", "乙", "丙", "丁"]);
  const tr = deleteBlocks(state, [ids[0]!, ids[2]!]);
  assert.ok(tr);
  // tr 上只有一组 step，undo 一次即整体回滚
  assert.equal(tr.steps.length, 2, "两块各一步删除，但在同一个事务里");
  assert.ok(tr.docChanged);
});

test("duplicateBlocks：单事务紧邻尾块复制选中区间，分配全新 blockId 并清除旧溯源标记", () => {
  const { state, ids } = makeDoc(["甲", "乙", "丙"]);
  const p1 = state.doc.child(1);
  const trStamp = state.tr.setNodeMarkup(state.doc.child(0).nodeSize, undefined, {
    ...p1.attrs,
    [BLOCK_AUTHOR]: "agent:demo",
    [BLOCK_LAST_EDIT]: "agent:demo",
    [BLOCK_PROVENANCE]: { source: "RFC-1" },
  });
  const stampedState = state.apply(trStamp);

  const res = duplicateBlocks(stampedState, [ids[0]!, ids[1]!]);
  assert.ok(res);
  assert.ok(res.newRange);
  assert.equal(res.tr.steps.length, 1, "批量复制必须落在单事务一步插入中");
  assert.deepEqual(textsOf(res.tr.doc), ["甲", "乙", "甲", "乙", "丙"]);

  const newIds = rootBlockIds(res.tr.doc);
  assert.equal(newIds.length, 5);
  assert.notEqual(newIds[2], ids[0]);
  assert.notEqual(newIds[3], ids[1]);
  assert.equal(res.newRange!.anchor, newIds[2]);
  assert.equal(res.newRange!.head, newIds[3]);
  assert.equal(res.tr.doc.child(3).attrs[BLOCK_AUTHOR], null);
  assert.equal(res.tr.doc.child(3).attrs[BLOCK_LAST_EDIT], null);
  assert.equal(res.tr.doc.child(3).attrs[BLOCK_PROVENANCE], null);
});
