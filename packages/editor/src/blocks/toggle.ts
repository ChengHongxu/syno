/**
 * Toggle：可折叠的块容器。
 *
 * 内容模型用「摘要文字存在属性里、正文是子块」而不是 details/summary
 * 两个节点：这样折叠块的正文仍然是普通块，编辑、拖拽、编号、导出
 * 全部走同一套路径，不需要为它单开一套 NodeView 逻辑。
 *
 * 摘要因此是纯文本。想要在摘要里加粗，先放正文——M1 不做这个。
 */
import { Node, mergeAttributes } from "@tiptap/core";

export interface ToggleOptions {
  HTMLAttributes: Record<string, unknown>;
}

export const Toggle = Node.create<ToggleOptions>({
  name: "toggle",
  group: "block",
  content: "block+",
  defining: true,

  addOptions() {
    return { HTMLAttributes: {} };
  },

  addAttributes() {
    return {
      summary: {
        default: "",
        parseHTML: (el) => {
          const summary = el.querySelector("summary");
          return summary?.textContent?.trim() ?? "";
        },
        renderHTML: () => ({}),
      },
      open: {
        default: true,
        parseHTML: (el) => el.hasAttribute("open"),
        renderHTML: (attrs) => (attrs["open"] ? { open: "" } : {}),
      },
    };
  },

  parseHTML() {
    return [{ tag: 'div[data-type="toggle"]' }];
  },

  renderHTML({ node, HTMLAttributes }) {
    const summary = (node.attrs["summary"] as string) || "折叠内容";
    return [
      "div",
      mergeAttributes(this.options.HTMLAttributes, HTMLAttributes, {
        "data-type": "toggle",
        class: "toggle-block",
      }),
      ["div", { class: "toggle-summary", contenteditable: "false" }, summary],
      ["div", { class: "toggle-body" }, 0],
    ];
  },
});
