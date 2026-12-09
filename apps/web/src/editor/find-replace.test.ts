import test from "node:test";
import assert from "node:assert/strict";
import { Editor } from "@tiptap/core";
import type { EditorState, Transaction } from "@tiptap/pm/state";
import { synoExtensions } from "@syno/editor";
import {
  FindReplace,
  clearFindState,
  findMatchesInDoc,
  getFindReplaceState,
  replaceAllMatches,
  replaceCurrentMatch,
  revealMatchInToggles,
  setFindCaseSensitive,
  setFindQuery,
  stepFindMatch,
} from "./find-replace.ts";

function createTestEditor(content: Record<string, unknown>, editable = true) {
  const editor = new Editor({
    element: null,
    injectCSS: false,
    enablePasteRules: false,
    editable,
    content,
    extensions: [...synoExtensions(), FindReplace],
  });

  const view = {
    state: editor.state as EditorState,
    editable,
    isDestroyed: false,
    dom: {
      querySelector: () => null,
      addEventListener: () => {},
      removeEventListener: () => {},
    },
    domAtPos: () => ({ node: { parentElement: null }, offset: 0 }),
    dispatch(tr: Transaction) {
      this.state = this.state.apply(tr);
    },
    destroy() {
      this.isDestroyed = true;
    },
  };
  (editor as unknown as { editorView: typeof view }).editorView = view;
  const initState = editor.state.reconfigure({ plugins: editor.extensionManager.plugins });
  view.state = initState;

  return { editor, view: view as unknown as typeof editor.view };
}

test("findMatchesInDoc 支持跨行内样式、中文、特殊正则字符与大小写切换，且不跨原子节点误拼", () => {
  const { editor, view } = createTestEditor({
    type: "doc",
    content: [
      {
        type: "paragraph",
        content: [
          { type: "text", text: "Hello " },
          { type: "text", text: "Sy", marks: [{ type: "bold" }] },
          { type: "text", text: "no 协作文档 (v1.0) syno" },
        ],
      },
      {
        type: "paragraph",
        content: [
          { type: "text", text: "ab" },
          { type: "hardBreak" },
          { type: "text", text: "cd" },
        ],
      },
    ],
  });

  // 跨 bold mark 匹配 "Syno" + 大小写不敏感匹配末尾 "syno"
  const insensitive = findMatchesInDoc(view.state.doc, "syno", false);
  assert.equal(insensitive.length, 2);
  assert.equal(view.state.doc.textBetween(insensitive[0]!.from, insensitive[0]!.to), "Syno");
  assert.equal(view.state.doc.textBetween(insensitive[1]!.from, insensitive[1]!.to), "syno");

  // 区分大小写仅命中 "Syno"
  const sensitive = findMatchesInDoc(view.state.doc, "Syno", true);
  assert.equal(sensitive.length, 1);

  // 字面量括号与点号不按正则解释
  const literal = findMatchesInDoc(view.state.doc, "(v1.0)", false);
  assert.equal(literal.length, 1);

  // hardBreak 两侧不应误拼成 "abcd"
  const acrossBreak = findMatchesInDoc(view.state.doc, "abcd", false);
  assert.equal(acrossBreak.length, 0);

  editor.destroy();
});

test("FindReplace 插件支持上下循环导航、大小写切换与清理高亮", () => {
  const { editor, view } = createTestEditor({
    type: "doc",
    content: [
      { type: "paragraph", content: [{ type: "text", text: "alpha Beta ALPHA" }] },
    ],
  });

  setFindQuery(view, "alpha", false);
  let st = getFindReplaceState(view.state);
  assert.equal(st.matches.length, 2);
  assert.equal(st.activeIndex, 0);

  stepFindMatch(view, 1);
  st = getFindReplaceState(view.state);
  assert.equal(st.activeIndex, 1);

  // 向后循环回 0
  stepFindMatch(view, 1);
  st = getFindReplaceState(view.state);
  assert.equal(st.activeIndex, 0);

  // 向前循环回末尾 1
  stepFindMatch(view, -1);
  st = getFindReplaceState(view.state);
  assert.equal(st.activeIndex, 1);

  // 切区分大小写后仅剩 1 处
  setFindCaseSensitive(view, true);
  st = getFindReplaceState(view.state);
  assert.equal(st.matches.length, 1);
  assert.equal(st.activeIndex, 0);

  clearFindState(view);
  st = getFindReplaceState(view.state);
  assert.equal(st.query, "");
  assert.equal(st.matches.length, 0);
  assert.equal(st.activeIndex, -1);

  editor.destroy();
});

test("revealMatchInToggles 自动展开包含命中结果的收起折叠块", () => {
  const { editor, view } = createTestEditor({
    type: "doc",
    content: [
      {
        type: "toggle",
        attrs: { open: false },
        content: [
          { type: "toggleTitle", content: [{ type: "text", text: "折叠标题" }] },
          { type: "paragraph", content: [{ type: "text", text: "隐藏在折叠块里的关键目标词" }] },
        ],
      },
    ],
  });

  assert.equal(view.state.doc.firstChild?.attrs["open"], false);
  const matches = findMatchesInDoc(view.state.doc, "关键目标词", false);
  assert.equal(matches.length, 1);

  const opened = revealMatchInToggles(view, matches[0]!);
  assert.equal(opened, true);
  assert.equal(view.state.doc.firstChild?.attrs["open"], true);

  editor.destroy();
});

test("replaceCurrentMatch 支持包含原词的替换且不陷入原地死循环，replaceAllMatches 一次性全替换", () => {
  const { editor, view } = createTestEditor({
    type: "doc",
    content: [
      { type: "paragraph", content: [{ type: "text", text: "foo and foo and foo" }] },
    ],
  });

  setFindQuery(view, "foo", false);
  assert.equal(getFindReplaceState(view.state).matches.length, 3);

  // 替换第 1 处 "foo" -> "foobar"，激活索引应前进至第 2 处（而非停留在刚生成的 foobar 上）
  assert.equal(replaceCurrentMatch(view, "foobar"), true);
  assert.equal(view.state.doc.textContent, "foobar and foo and foo");
  const afterOne = getFindReplaceState(view.state);
  assert.equal(afterOne.activeIndex, 1);

  // 再次替换应作用于第二处 "foo"
  assert.equal(replaceCurrentMatch(view, "baz"), true);
  assert.equal(view.state.doc.textContent, "foobar and baz and foo");

  // 全部替换剩余匹配
  setFindQuery(view, "foo", false);
  const replaced = replaceAllMatches(view, "qux");
  assert.equal(replaced, 2);
  assert.equal(view.state.doc.textContent, "quxbar and baz and qux");

  editor.destroy();
});
