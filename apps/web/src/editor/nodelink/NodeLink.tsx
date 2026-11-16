/**
 * `[[` 触发页面选择器。
 *
 * 用 handleTextInput 而不是 Suggestion：Suggestion 在触发字符后要求一个
 * 「查询区间」，而选择器要把光标停在原位等用户选——中间不键入任何字符。
 * 这里直接把两个 `[` 删掉并打开弹窗，插入点就是删除后的位置。
 *
 * 事件走 editor 自己的 emitter，不用 window：多个编辑窗格同时挂载时，
 * window 上的监听会让别的窗格也弹出选择器。
 */
import { Extension, type Editor } from "@tiptap/core";
import { Plugin } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";

export const PAGE_PICKER_EVENT = "syno:page-picker";

export interface PagePickerRequest {
  from: number;
  to: number;
}

/** 自定义编辑器事件的类型登记，让 editor.on/emit 认识它 */
declare module "@tiptap/core" {
  interface EditorEvents {
    [PAGE_PICKER_EVENT]: PagePickerRequest;
  }
}

/** 链接的节点 id 前缀，与服务端 @syno/blocks 的 NODE_REF_PREFIX 保持一致 */
export const NODE_REF_PREFIX = "/p/";

export function nodeRefHref(nodeId: string): string {
  return `${NODE_REF_PREFIX}${nodeId}`;
}

export function nodeRefId(href: string | null | undefined): string | null {
  if (!href || !href.startsWith(NODE_REF_PREFIX)) return null;
  const id = href.slice(NODE_REF_PREFIX.length).split(/[?#]/, 1)[0] ?? "";
  return id.length > 0 && id.length <= 64 ? id : null;
}

/**
 * 把 [from, to) 内的一段文字换成指向 node 的链接。
 * 没有选中文字时插入节点标题，光标停在其后——用户接着写字即可。
 */
export function insertNodeLink(
  editor: Editor,
  range: { from: number; to: number },
  node: { id: string; title: string },
): void {
  const existing = editor.state.doc.textBetween(range.from, range.to, "").trim();
  const label = existing || node.title.trim() || "未命名页面";
  editor
    .chain()
    .focus()
    .insertContentAt(
      { from: range.from, to: range.to },
      {
        type: "text",
        text: label,
        marks: [{ type: "link", attrs: { href: nodeRefHref(node.id) } }],
      },
    )
    // 接着输入的文字属于正文，不该继承链接 mark
    .unsetMark("link")
    .run();
}

/** 给斜杠菜单用：把当前光标位置交给选择器 */
export function requestPagePicker(editor: Editor, range?: { from: number; to: number }): void {
  const r = range ?? { from: editor.state.selection.from, to: editor.state.selection.to };
  editor.emit(PAGE_PICKER_EVENT, r satisfies PagePickerRequest);
}

export const NodeLink = Extension.create({
  name: "nodeLink",

  addProseMirrorPlugins() {
    const editor = this.editor;
    return [
      new Plugin({
        props: {
          handleTextInput(view: EditorView, from: number, to: number, text: string) {
            // 只在输入第二个 [ 时触发
            if (text !== "[") return false;
            const prevFrom = Math.max(0, from - 1);
            if (view.state.doc.textBetween(prevFrom, from, "") !== "[") return false;

            // 两个方括号都不该留在正文里
            view.dispatch(view.state.tr.delete(prevFrom, to));
            editor.emit(PAGE_PICKER_EVENT, { from: prevFrom, to: prevFrom } satisfies PagePickerRequest);
            return true;
          },
        },
      }),
    ];
  },
});
