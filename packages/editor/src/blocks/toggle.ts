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
import { Plugin } from "@tiptap/pm/state";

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

  addProseMirrorPlugins() {
    const type = this.type;
    return [
      new Plugin({
        props: {
          handleDOMEvents: {
            mousedown(view, event) {
              const target = event.target as HTMLElement | null;
              if (!target?.closest(".toggle-caret")) return false;
              const block = target.closest(".toggle-block") as HTMLElement | null;
              if (!block) return false;
              // posAtDOM on .toggle-block 本身不可靠：其首个子元素
              // .toggle-summary 是 contenteditable=false，PM 无法从它推断位置。
              // 改用 .toggle-body（内容洞所在）定位。
              const body = block.querySelector(".toggle-body") as HTMLElement | null;
              if (!body) return false;
              const innerPos = view.posAtDOM(body, 0);
              if (innerPos < 0) return false;
              const $pos = view.state.doc.resolve(innerPos);
              let togglePos = -1;
              for (let d = $pos.depth; d >= 0; d--) {
                if ($pos.node(d).type === type) {
                  togglePos = $pos.before(d);
                  break;
                }
              }
              if (togglePos < 0) return false;
              const toggleNode = view.state.doc.nodeAt(togglePos);
              if (!toggleNode) return false;
              const tr = view.state.tr.setNodeMarkup(
                togglePos,
                undefined,
                { ...toggleNode.attrs, open: !toggleNode.attrs["open"] },
              );
              view.dispatch(tr);
              event.preventDefault();
              return true;
            },
          },
        },
      }),
    ];
  },

  renderHTML({ node, HTMLAttributes }) {
    const summary = (node.attrs["summary"] as string) || "折叠内容";
    return [
      "div",
      mergeAttributes(this.options.HTMLAttributes, HTMLAttributes, {
        "data-type": "toggle",
        class: "toggle-block",
      }),
      // 三角按钮（E-16）：24px 点击区 + 实心三角。方向与旋转由
      // EditorPane.module.css 画，这里只给锚点，不动 schema 与 summary 属性
      [
        "div",
        { class: "toggle-summary", contenteditable: "false" },
        [
          "span",
          { class: "toggle-caret", "aria-hidden": "true" },
          [
            "http://www.w3.org/2000/svg svg",
            { viewBox: "0 0 12 12", width: "12.8", height: "12.8" },
            ["http://www.w3.org/2000/svg path", { d: "M2 4l4 5 4-5z" }],
          ],
        ],
        summary,
      ],
      ["div", { class: "toggle-body" }, 0],
    ];
  },
});
