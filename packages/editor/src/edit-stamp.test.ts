import test from "node:test";
import assert from "node:assert/strict";
import { EditorState } from "@tiptap/pm/state";
import { normalizeTree } from "@syno/blocks";
import { getSchema } from "./schema.js";
import { treeToDoc } from "./codec.js";
import { BLOCK_AUTHOR, BLOCK_LAST_EDIT, BLOCK_ID } from "./extensions.js";
import { editStampPlugin } from "./edit-stamp.js";
import { ySyncPluginKey } from "./remote-change.js";

const ME = "01HUMAN000000000000000000";
const AGENT = "01AGENT000000000000000000";

function makeState(texts: string[], selfId: string): EditorState {
  const tree = normalizeTree(
    texts.map((text, i) => ({ id: `b${i}`, type: "paragraph", text, author: ME })),
    ME,
  );
  const schema = getSchema();
  const doc = schema.nodeFromJSON(treeToDoc(tree, schema));
  return EditorState.create({ doc, plugins: [editStampPlugin({ selfId: () => selfId })] });
}

const attr = (state: EditorState, index: number, key: string) =>
  (state.doc.child(index).attrs as Record<string, unknown>)[key] ?? null;

test("本人编辑的块只更新 lastEdit，author 不变", () => {
  const state = makeState(["第一段", "第二段"], AGENT);
  const next = state.applyTransaction(state.tr.insertText("改", 2)).state;
  assert.equal(attr(next, 0, BLOCK_LAST_EDIT), AGENT);
  assert.equal(attr(next, 0, BLOCK_AUTHOR), ME);
  // 没被碰的块不受影响
  assert.equal(attr(next, 1, BLOCK_LAST_EDIT), ME);
});

test("新块：author 与 lastEdit 都是编辑者", () => {
  const state = makeState(["第一段", "第二段"], ME);
  // 在第一段末尾回车，拆出新段落并插入文字
  const tr = state.tr.insertText("第一段x", 4);
  const next = state.applyTransaction(tr).state;
  assert.equal(attr(next, 0, BLOCK_LAST_EDIT), ME);
  assert.equal(attr(next, 0, BLOCK_AUTHOR), ME);

  // 手动造一个带新 blockId、无 author 的块
  const schema = state.schema;
  const fresh = schema.nodes.paragraph!.create({ [BLOCK_ID]: "new1" }, schema.text("新的"));
  const tr2 = state.tr.insert(state.doc.content.size, fresh);
  const next2 = state.applyTransaction(tr2).state;
  const node = next2.doc.child(next2.doc.childCount - 1);
  assert.equal(node.attrs[BLOCK_ID], "new1");
  assert.equal(node.attrs[BLOCK_AUTHOR], ME);
  assert.equal(node.attrs[BLOCK_LAST_EDIT], ME);
});

test("远端事务不标作者", () => {
  const state = makeState(["第一段"], ME);
  const tr = state.tr
    .insertText("远端", 1)
    .setMeta(ySyncPluginKey, { isChangeOrigin: true });
  const next = state.applyTransaction(tr).state;
  assert.equal(attr(next, 0, BLOCK_LAST_EDIT), ME);
});

test("没取到 selfId 时什么都不写", () => {
  const state = makeState(["第一段"], "");
  const next = state.applyTransaction(state.tr.insertText("x", 1)).state;
  assert.equal(attr(next, 0, BLOCK_LAST_EDIT), ME);
});

test("只改 meta 不改内容的事务不触发标注", () => {
  const state = makeState(["第一段"], AGENT);
  const next = state.applyTransaction(state.tr.setMeta("addToHistory", false)).state;
  assert.equal(attr(next, 0, BLOCK_LAST_EDIT), ME);
});
