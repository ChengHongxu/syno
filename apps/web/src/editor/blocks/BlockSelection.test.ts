/**
 * 块选区状态机测试。
 *
 * 这里测的是「什么时候退出选区」这条规则，它比界面长什么样更重要：
 * 选区指向已删除的块、或者用户点回正文之后选区还在，都会让后续
 * 批量操作作用在看不见的块上。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { EditorState, TextSelection } from "@tiptap/pm/state";
import { normalizeTree } from "@syno/blocks";
import { getSchema, treeToDoc, rootBlockIds, deleteBlocks, topLevelBlockIdAt } from "@syno/editor";
import { ySyncPluginKey } from "y-prosemirror";
import {
  BlockSelectionKey,
  blockSelectionPlugin,
  extendHead,
  moveRun,
  setBlockSelection,
} from "./BlockSelection.ts";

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

/* ── 回归：四个在复审里发现并修掉的缺陷 ── */

/** 把 dispatch 收集起来，测试里手动 apply，避免依赖 EditorView */
function makeEditor(state: EditorState) {
  let cur = state;
  return {
    get state() { return cur; },
    view: {
      dispatch: (tr: import("@tiptap/pm/state").Transaction) => { cur = cur.apply(tr); },
      focus: () => {},
    },
  };
}

test("方向键能在整个根层序列上扩展选区，不止于已选中的块", () => {
  const { state, ids } = makeState(["甲", "乙", "丙", "丁"]);
  const editor = makeEditor(state.apply(setBlockSelection(state, { anchor: ids[1]!, head: ids[1]! })));

  // 头往下挪一格 → 丙；再挪一格 → 丁
  assert.equal(extendHead(editor, { anchor: ids[1]!, head: ids[1]! }, 1), true);
  assert.deepEqual(BlockSelectionKey.getState(editor.state)!.range, { anchor: ids[1], head: ids[2] });

  const range = BlockSelectionKey.getState(editor.state)!.range!;
  assert.equal(extendHead(editor, range, 1), true);
  assert.deepEqual(BlockSelectionKey.getState(editor.state)!.range, { anchor: ids[1], head: ids[3] });
});

test("方向键往回缩：头越过锚点时区间反向，选区仍然连续", () => {
  const { state, ids } = makeState(["甲", "乙", "丙"]);
  const editor = makeEditor(state.apply(setBlockSelection(state, { anchor: ids[1]!, head: ids[2]! })));

  // 头从丙回到乙：区间缩成乙
  extendHead(editor, { anchor: ids[1]!, head: ids[2]! }, -1);
  assert.deepEqual(BlockSelectionKey.getState(editor.state)!.range, { anchor: ids[1], head: ids[1] });

  // 再往回一格：头越过锚点到甲，覆盖 甲..乙，锚点仍在乙
  extendHead(editor, { anchor: ids[1]!, head: ids[1]! }, -1);
  assert.deepEqual(BlockSelectionKey.getState(editor.state)!.range, { anchor: ids[1], head: ids[0] });
});

test("远端协作者的编辑不清空本地块选区", () => {
  const { state, ids } = makeState(["甲", "乙", "丙"]);
  const selected = state.apply(setBlockSelection(state, { anchor: ids[0]!, head: ids[1]! }));

  // 模拟 y-tiptap 的远端事务：改文档、把选区收拢回光标，并打上 isChangeOrigin
  let tr = selected.tr.insertText("尾", 9);
  tr = tr.setSelection(TextSelection.near(tr.doc.resolve(1)));
  tr = tr.setMeta(ySyncPluginKey, { isChangeOrigin: true });
  const after = selected.apply(tr);

  assert.deepEqual(BlockSelectionKey.getState(after)!.range, { anchor: ids[0], head: ids[1] });
});

test("整段移动后文本光标跟着整段走，下一次打字不会落进上面的块", () => {
  const { state, ids } = makeState(["甲", "乙", "丙", "丁"]);
  const editor = makeEditor(state.apply(setBlockSelection(state, { anchor: ids[1]!, head: ids[2]! })));

  moveRun(editor, { anchor: ids[1]!, head: ids[2]! }, 1);

  // 文档变成 甲,丁,乙,丙；光标必须落在 乙 里
  const roots = rootBlockIds(editor.state.doc);
  assert.deepEqual(roots, [ids[0], ids[3], ids[1], ids[2]]);
  assert.equal(topLevelBlockIdAt(editor.state.doc, editor.state.selection.from), ids[1]);
});
