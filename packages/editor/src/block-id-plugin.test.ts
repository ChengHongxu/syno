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

test("段首回车或复制拆出同 blockId 时自动去重，原 ID 留给有正文的一段", () => {
  const schema = getSchema();
  const pType = schema.nodes.paragraph!;
  const origId = "01M7ORIGBLOCKID00000000001";
  const doc = schema.nodes.doc!.create(null, [
    pType.create({ [BLOCK_ID]: origId }, schema.text("保留原块号的正文")),
  ]);
  const state = EditorState.create({ doc, schema, plugins: [blockIdPlugin()] });
  // 模拟段首插入一个同 blockId 的空段落
  const next = state.apply(state.tr.insert(0, pType.create({ [BLOCK_ID]: origId })));
  assert.equal(next.doc.childCount, 2);
  const id0 = next.doc.child(0).attrs[BLOCK_ID] as string;
  const id1 = next.doc.child(1).attrs[BLOCK_ID] as string;
  assert.ok(id0 && id0 !== origId, "上方新空段应获发新块 ID");
  assert.equal(id1, origId, "下方原正文段应保留原块 ID");
});

test("toggle 及其正文段落补发 blockId，但 toggleTitle 不分配独立 blockId", () => {
  const schema = getSchema();
  const toggleType = schema.nodes["toggle"]!;
  const titleType = schema.nodes["toggleTitle"]!;
  const pType = schema.nodes["paragraph"]!;

  const doc = schema.nodes["doc"]!.create(null, [
    toggleType.create({ open: true }, [
      titleType.create(null, schema.text("可编辑标题")),
      pType.create(null, schema.text("正文")),
    ]),
  ]);
  const state = EditorState.create({ doc, schema, plugins: [blockIdPlugin()] });
  const next = state.apply(state.tr.insertText("!", 2));

  const toggle = next.doc.firstChild!;
  assert.equal(toggle.type.name, "toggle");
  assert.ok(toggle.attrs[BLOCK_ID], "toggle 容器应获发 blockId");
  assert.equal(toggle.child(0).type.name, "toggleTitle");
  assert.equal(toggle.child(0).attrs[BLOCK_ID], undefined, "toggleTitle 不应有 blockId 属性");
  assert.equal(toggle.child(1).type.name, "paragraph");
  assert.ok(toggle.child(1).attrs[BLOCK_ID], "正文段落应获发 blockId");
});

