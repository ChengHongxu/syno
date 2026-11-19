/**
 * `[[` 触发页面选择器（含未创建页），`((` 触发块引用 / 同步嵌入选择器。
 *
 * 用 handleTextInput 而不是 Suggestion：选择器需要把光标固定在触发位置，
 * 支持从斜杠菜单无前缀呼出，并避免与中文输入法组合态冲突。
 */
import { Extension, type Editor } from "@tiptap/core";
import { Plugin } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";

export const PAGE_PICKER_EVENT = "syno:page-picker";
export const BLOCK_PICKER_EVENT = "syno:block-picker";

export interface PagePickerRequest {
  from: number;
  to: number;
}

export type BlockInsertMode = "ref" | "embed";

export interface BlockPickerRequest {
  from: number;
  to: number;
  mode: BlockInsertMode;
}

/** 自定义编辑器事件的类型登记，让 editor.on/emit 认识它 */
declare module "@tiptap/core" {
  interface EditorEvents {
    [PAGE_PICKER_EVENT]: PagePickerRequest;
    [BLOCK_PICKER_EVENT]: BlockPickerRequest;
  }
}

export {
  NODE_REF_PREFIX,
  UNCREATED_REF_PATH,
  nodeRefHref,
  blockRefHref,
  uncreatedRefHref,
  uncreatedRefTitle,
  nodeRefId,
  nodeRefBlockTarget,
  setPendingBlockFocus,
  consumePendingBlockFocus,
  scrollToAndFlashBlock,
} from "./node-ref.ts";
import { nodeRefHref, blockRefHref, uncreatedRefHref, uncreatedRefTitle, nodeRefBlockTarget } from "./node-ref.ts";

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

/** 插入待建页面链接（点击时才真正创建目标文档） */
export function insertUncreatedNodeLink(
  editor: Editor,
  range: { from: number; to: number },
  title: string,
): void {
  const clean = title.trim() || "未命名页面";
  const existing = editor.state.doc.textBetween(range.from, range.to, "").trim();
  const label = existing || clean;
  editor
    .chain()
    .focus()
    .insertContentAt(
      { from: range.from, to: range.to },
      {
        type: "text",
        text: label,
        marks: [{ type: "link", attrs: { href: uncreatedRefHref(clean) } }],
      },
    )
    .unsetMark("link")
    .run();
}

/** 插入行内块级引用链接（`((摘录))` -> `/p/<nodeId>#<blockId>`） */
export function insertBlockRefLink(
  editor: Editor,
  range: { from: number; to: number },
  target: { nodeId: string; nodeTitle: string; blockId: string; snippet: string },
): void {
  const existing = editor.state.doc.textBetween(range.from, range.to, "").trim();
  const short = target.snippet.trim().slice(0, 36);
  const label =
    existing ||
    (short
      ? `((${short}${target.snippet.trim().length > 36 ? "…" : ""}))`
      : `((${target.nodeTitle || "块引用"}#${target.blockId.slice(-6)}))`);
  editor
    .chain()
    .focus()
    .insertContentAt(
      { from: range.from, to: range.to },
      {
        type: "text",
        text: label,
        marks: [{ type: "link", attrs: { href: blockRefHref(target.nodeId, target.blockId) } }],
      },
    )
    .unsetMark("link")
    .run();
}

/** 插入跨文档同步嵌入块（Transclusion） */
export function insertEmbedBlock(
  editor: Editor,
  range: { from: number; to: number },
  target: { nodeId: string; blockId: string },
): void {
  editor
    .chain()
    .focus()
    .deleteRange(range)
    .insertContent({
      type: "embedBlock",
      attrs: {
        targetNodeId: target.nodeId,
        targetBlockId: target.blockId,
      },
    })
    .run();
}

/** 将当前文档中所有匹配 oldHref 的链接原地替换为 newHref（用于未创建页点击兑现） */
export function rewriteLinkHrefInEditor(editor: Editor, oldHref: string, newHref: string): void {
  const linkType = editor.schema.marks["link"];
  if (!linkType) return;
  const tr = editor.state.tr;
  let mutated = false;
  editor.state.doc.descendants((node, pos) => {
    if (!node.isText) return true;
    for (const m of node.marks) {
      if (m.type === linkType && m.attrs["href"] === oldHref) {
        tr.removeMark(pos, pos + node.nodeSize, linkType);
        tr.addMark(pos, pos + node.nodeSize, linkType.create({ ...m.attrs, href: newHref }));
        mutated = true;
      }
    }
    return true;
  });
  if (mutated) editor.view.dispatch(tr);
}

/** 给斜杠菜单用：把当前光标位置交给页面选择器 */
export function requestPagePicker(editor: Editor, range?: { from: number; to: number }): void {
  const r = range ?? { from: editor.state.selection.from, to: editor.state.selection.to };
  editor.emit(PAGE_PICKER_EVENT, r satisfies PagePickerRequest);
}

/** 给斜杠菜单用：把当前光标位置交给块选择器 */
export function requestBlockPicker(
  editor: Editor,
  range?: { from: number; to: number },
  mode: BlockInsertMode = "ref",
): void {
  const r = range ?? { from: editor.state.selection.from, to: editor.state.selection.to };
  editor.emit(BLOCK_PICKER_EVENT, { ...r, mode } satisfies BlockPickerRequest);
}

export const NodeLink = Extension.create({
  name: "nodeLink",

  addProseMirrorPlugins() {
    const editor = this.editor;
    return [
      new Plugin({
        props: {
          handleTextInput(view: EditorView, from: number, to: number, text: string) {
            if (text !== "[" && text !== "(") return false;
            // 代码块或行内代码里绝不劫持 [[ 或 ((
            const $from = view.state.doc.resolve(from);
            if ($from.parent.type.name === "codeBlock") return false;
            if ($from.marks().some((m) => m.type.name === "code")) return false;

            const prevFrom = Math.max(0, from - 1);
            const prevChar = view.state.doc.textBetween(prevFrom, from, "");

            if (text === "[" && prevChar === "[") {
              view.dispatch(view.state.tr.delete(prevFrom, to));
              editor.emit(PAGE_PICKER_EVENT, { from: prevFrom, to: prevFrom } satisfies PagePickerRequest);
              return true;
            }

            if (text === "(" && prevChar === "(") {
              view.dispatch(view.state.tr.delete(prevFrom, to));
              editor.emit(BLOCK_PICKER_EVENT, {
                from: prevFrom,
                to: prevFrom,
                mode: "ref",
              } satisfies BlockPickerRequest);
              return true;
            }

            return false;
          },
        },
      }),
    ];
  },
});
