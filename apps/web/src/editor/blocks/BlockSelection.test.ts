/**
 * 块选区状态机测试。
 *
 * 这里测的是「什么时候退出选区」这条规则，它比界面长什么样更重要：
 * 选区指向已删除的块、或者用户点回正文之后选区还在，都会让后续
 * 批量操作作用在看不见的块上。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { EditorState } from "@tiptap/pm/state";
import { normalizeTree } from "@syno/blocks";
import { getSchema, treeToDoc, rootBlockIds, deleteBlocks } from "@syno/editor";
import { BlockSelectionKey, blockSelectionPlugin, setBlockSelection } from "./BlockSelection.ts";

const schema = getSchema();

function makeState(texts: string[]): { state: EditorState; ids: string[] } {
  const tree = normalizeTree(texts.map((text) => ({ type: "paragraph", text })), "human:t");
  const doc = schema.nodeFromJSON(treeToDoc(tree, schema));
  return {
    state: EditorState.create({ doc, plugins: [blockSelectionPlugin()] }),
    ids: rootBlockIds(doc),
  };
}

test("初始状态没有选区", () => {
  const { state } = makeState(["甲", "乙"]);
  assert.equal(BlockSelectionKey.getState(state)?.range, null);
});

test("setBlockSelection 写入选区，并把文本光标放到第一块", () => {
  const { state, ids } = makeState(["甲", "乙", "丙"]);
  const next = state.apply(setBlockSelection(state, { anchor: ids[1]!, head: ids[2]! }));
  assert.deepEqual(BlockSelectionKey.getState(next)!.range, { anchor: ids[1], head: ids[2] });
  // 段落「甲」的 nodeSize = 1 + 2 = 3，第二块开头是 3 + 1（进入段落）= 4
  assert.equal(next.selection.from, 4);
});

test("选中之后打字（文本选区变化）立刻退出选区模式", () => {
  const { state, ids } = makeState(["甲", "乙"]);
  const selected = state.apply(setBlockSelection(state, { anchor: ids[0]!, head: ids[1]! }));
  assert.ok(BlockSelectionKey.getState(selected)!.range);

  const typed = selected.apply(selected.tr.insertText("字"));
  assert.equal(BlockSelectionKey.getState(typed)!.range, null);
});

test("选中的块被删掉后选区自动作废", () => {
  const { state, ids } = makeState(["甲", "乙", "丙"]);
  const selected = state.apply(setBlockSelection(state, { anchor: ids[1]!, head: ids[2]! }));
  // 绕过插件直接删（模拟远端协作把块删了），不带任何 meta
  const tr = deleteBlocks(selected, [ids[1]!, ids[2]!])!;
  const after = selected.apply(tr);
  assert.equal(BlockSelectionKey.getState(after)!.range, null);
});

test("只改文档不动选区时，选区保留", () => {
  const { state, ids } = makeState(["甲", "乙", "丙"]);
  const selected = state.apply(setBlockSelection(state, { anchor: ids[0]!, head: ids[1]! }));
  // 在第三块里插字，选区之外
  const tr = selected.tr.insertText("尾", 9);
  const after = selected.apply(tr);
  assert.deepEqual(BlockSelectionKey.getState(after)!.range, { anchor: ids[0], head: ids[1] });
});

test("显式清除选区", () => {
  const { state, ids } = makeState(["甲", "乙"]);
  const selected = state.apply(setBlockSelection(state, { anchor: ids[0]!, head: ids[1]! }));
  const cleared = selected.apply(setBlockSelection(selected, null));
  assert.equal(BlockSelectionKey.getState(cleared)!.range, null);
});
