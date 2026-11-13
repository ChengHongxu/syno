import test from "node:test";
import assert from "node:assert/strict";
import { EditorState } from "@tiptap/pm/state";
import { getSchema } from "./schema.js";
import { BLOCK_ID } from "./extensions.js";
import { blockIdPlugin } from "./block-id-plugin.js";
import { ySyncPluginKey } from "./remote-change.js";

function emptyState(): EditorState {
  const schema = getSchema();
  return EditorState.create({ schema, plugins: [blockIdPlugin()] });
}

test("本地新敲出的段落补上块 ID", () => {
  const state = emptyState();
  const next = state.apply(state.tr.insertText("甲", 1));
  assert.ok(next.doc.firstChild!.attrs[BLOCK_ID]);
});

test("协作层渲染出的空段落不补 ID，否则 y-tiptap 会把它写回 Yjs", () => {
  const state = emptyState();
  // 模拟 y-tiptap 的 _forceRerender：用空片段替换全文，ProseMirror 自动补一个空段落
  const tr = state.tr
    .replace(0, state.doc.content.size)
    .setMeta(ySyncPluginKey, { isChangeOrigin: true });
  const { state: next } = state.applyTransaction(tr);

  assert.equal(next.doc.firstChild!.attrs[BLOCK_ID] ?? null, null);
  // 与「空文档」逐节点相同：y-tiptap 正是拿这个判断要不要写回
  assert.equal(next.doc.content.findDiffStart(next.doc.type.createAndFill()!.content), null);
});
