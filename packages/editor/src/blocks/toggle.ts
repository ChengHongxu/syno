/**
 * Toggle：带原生内联可编辑标题的折叠块容器。
 *
 * 内容模型：`toggle` 约束为 `toggleTitle block+`：
 * - `toggleTitle`（`content: "inline*"`）始终是第一个子节点，支持直接原位编辑、
 *   中文 IME、加粗/链接等行内格式，以及 Yjs 协同编辑。
 * - 其余子节点（`block+`）为折叠块正文，展开/收起由 `open` 属性及
 *   `[open]` / `[data-open="true"|"false"]` 控制。
 * - 持久化时（见 `codec.ts`），`toggleTitle` 折叠映射回 `toggle.props.summary`
 *   （含富文本时额外保存 `props.summaryContent`），不分配独立 `blockId`，
 *   与既有 `blocks` 树、全文检索、`share.ts` 与 Markdown `<details>` 100% 兼容。
 */
import { Node, mergeAttributes } from "@tiptap/core";
import { Plugin, TextSelection } from "@tiptap/pm/state";
import type { ResolvedPos } from "@tiptap/pm/model";

export interface ToggleTitleOptions {
  HTMLAttributes: Record<string, unknown>;
}

export interface ToggleOptions {
  HTMLAttributes: Record<string, unknown>;
}

export type ToggleHeadingLevel = 0 | 1 | 2 | 3;

function normalizeToggleLevel(raw: unknown): ToggleHeadingLevel {
  const n = typeof raw === "string" ? Number(raw) : typeof raw === "number" ? raw : 0;
  if (n === 1 || n === 2 || n === 3) return n;
  return 0;
}

function findAncestorDepth($pos: ResolvedPos, nodeName: string): number {
  for (let d = $pos.depth; d >= 0; d--) {
    if ($pos.node(d).type.name === nodeName) return d;
  }
  return -1;
}

export const ToggleTitle = Node.create<ToggleTitleOptions>({
  name: "toggleTitle",
  content: "inline*",
  defining: true,

  addOptions() {
    return { HTMLAttributes: {} };
  },

  parseHTML() {
    return [{ tag: 'div[data-type="toggle-title"]' }, { tag: "summary" }];
  },

  renderHTML({ HTMLAttributes }) {
    return [
      "div",
      mergeAttributes(this.options.HTMLAttributes, HTMLAttributes, {
        "data-type": "toggle-title",
        class: "toggle-title",
      }),
      0,
    ];
  },

  addKeyboardShortcuts() {
    return {
      Enter: ({ editor }) => {
        const { state, view } = editor;
        const { $from, $to } = state.selection;
        if ($from.parent.type.name !== this.name) return false;

        const toggleDepth = findAncestorDepth($from, "toggle");
        if (toggleDepth < 0) return false;

        const toggleNode = $from.node(toggleDepth);
        const togglePos = $from.before(toggleDepth);
        const titleNode = toggleNode.firstChild;
        if (!titleNode || titleNode.type.name !== this.name) return false;

        const paragraphType = state.schema.nodes["paragraph"];
        let tr = state.tr;

        // 按 Enter 进入正文时自动展开折叠块
        if (!toggleNode.attrs["open"]) {
          tr = tr.setNodeMarkup(togglePos, undefined, {
            ...toggleNode.attrs,
            open: true,
          });
        }

        const titleEnd = togglePos + 1 + titleNode.nodeSize - 1;
        const hasTrailing = $to.pos < titleEnd;

        if (hasTrailing && paragraphType) {
          const trailing = titleNode.content.cut($to.parentOffset);
          tr = tr.delete($from.pos, titleEnd);
          const afterTitlePos = tr.mapping.map(togglePos + 1 + titleNode.nodeSize);
          tr = tr.insert(afterTitlePos, paragraphType.create(null, trailing));
          tr = tr.setSelection(TextSelection.near(tr.doc.resolve(afterTitlePos + 1)));
        } else {
          if ($from.pos !== $to.pos) {
            tr = tr.delete($from.pos, $to.pos);
          }
          const updatedToggle = tr.doc.nodeAt(togglePos);
          const updatedTitle = updatedToggle?.firstChild;
          if (!updatedToggle || !updatedTitle) return false;
          const bodyStart = togglePos + 1 + updatedTitle.nodeSize;
          const targetPos = Math.min(bodyStart + 1, tr.doc.content.size);
          tr = tr.setSelection(TextSelection.near(tr.doc.resolve(targetPos)));
        }

        view.dispatch(tr.scrollIntoView());
        return true;
      },

      Backspace: ({ editor }) => {
        const { state, view } = editor;
        const { $from, empty } = state.selection;
        if (!empty || $from.parent.type.name !== this.name || $from.parentOffset !== 0) {
          return false;
        }

        const toggleDepth = findAncestorDepth($from, "toggle");
        if (toggleDepth < 0) return false;

        const toggleNode = $from.node(toggleDepth);
        const togglePos = $from.before(toggleDepth);
        const toggleEnd = togglePos + toggleNode.nodeSize;
        const titleNode = toggleNode.firstChild;
        const paragraphType = state.schema.nodes["paragraph"];
        if (!titleNode || !paragraphType) return false;

        const bodyChildren = [];
        for (let i = 1; i < toggleNode.childCount; i++) {
          bodyChildren.push(toggleNode.child(i));
        }

        const singleEmptyBody =
          bodyChildren.length === 1 &&
          bodyChildren[0]!.type.name === "paragraph" &&
          bodyChildren[0]!.content.size === 0;

        const replacement = [];
        if (titleNode.content.size > 0 || singleEmptyBody) {
          replacement.push(
            paragraphType.create(
              { blockId: toggleNode.attrs["blockId"] ?? null },
              titleNode.content,
            ),
          );
        }
        if (!singleEmptyBody) {
          replacement.push(...bodyChildren);
        }
        if (replacement.length === 0) {
          replacement.push(paragraphType.create({ blockId: toggleNode.attrs["blockId"] ?? null }));
        }

        let tr = state.tr.replaceWith(togglePos, toggleEnd, replacement);
        tr = tr.setSelection(TextSelection.near(tr.doc.resolve(togglePos + 1)));
        view.dispatch(tr.scrollIntoView());
        return true;
      },

      ArrowDown: ({ editor }) => {
        const { state, view } = editor;
        const { $from, empty } = state.selection;
        if (!empty || $from.parent.type.name !== this.name) return false;

        const toggleDepth = findAncestorDepth($from, "toggle");
        if (toggleDepth < 0) return false;

        const toggleNode = $from.node(toggleDepth);
        if (toggleNode.attrs["open"]) return false;

        // 收起状态下按 ↓ 跳过隐藏的正文，落到折叠块之后的下一个兄弟块
        const afterToggle = $from.after(toggleDepth);
        if (afterToggle >= state.doc.content.size) return false;
        const tr = state.tr.setSelection(TextSelection.near(state.doc.resolve(afterToggle)));
        view.dispatch(tr.scrollIntoView());
        return true;
      },
    };
  },
});

export const Toggle = Node.create<ToggleOptions>({
  name: "toggle",
  group: "block",
  content: "toggleTitle block+",
  defining: true,

  addOptions() {
    return { HTMLAttributes: {} };
  },

  addAttributes() {
    return {
      open: {
        default: true,
        parseHTML: (el) => {
          const dataOpen = el.getAttribute("data-open");
          if (dataOpen === "false") return false;
          if (dataOpen === "true") return true;
          return el.hasAttribute("open");
        },
        renderHTML: (attrs) =>
          attrs["open"]
            ? { open: "", "data-open": "true" }
            : { "data-open": "false" },
      },
      level: {
        default: 0 as ToggleHeadingLevel,
        parseHTML: (el) => normalizeToggleLevel(el.getAttribute("data-level")),
        renderHTML: (attrs) => {
          const lv = normalizeToggleLevel(attrs["level"]);
          return lv > 0 ? { "data-level": String(lv) } : {};
        },
      },
    };
  },

  parseHTML() {
    return [{ tag: 'div[data-type="toggle"]' }, { tag: "details" }];
  },

  addKeyboardShortcuts() {
    return {
      Backspace: ({ editor }) => {
        const { state, view } = editor;
        const { $from, empty } = state.selection;
        if (!empty || $from.parentOffset !== 0) return false;
        if ($from.parent.type.name === "toggleTitle") return false;

        const toggleDepth = findAncestorDepth($from, this.name);
        if (toggleDepth < 0) return false;

        // 仅处理折叠块第一个正文块段首的 Backspace，避免 ProseMirror 误合并破坏 `toggleTitle block+`
        const firstBodyDepth = toggleDepth + 1;
        if ($from.depth < firstBodyDepth || $from.index(toggleDepth) !== 1) return false;
        if ($from.pos !== $from.start(firstBodyDepth)) return false;

        const toggleNode = $from.node(toggleDepth);
        const titleNode = toggleNode.firstChild;
        if (!titleNode || titleNode.type.name !== "toggleTitle") return false;

        const togglePos = $from.before(toggleDepth);
        const titleEnd = togglePos + 1 + titleNode.nodeSize - 1;
        const firstBody = toggleNode.child(1);

        // 若首个正文块为空且后面还有其它正文块，删掉该空块并把光标移到标题末尾；
        // 若是唯一正文块，只把光标移到标题末尾，保持结构合法。
        let tr = state.tr;
        if (
          toggleNode.childCount > 2 &&
          firstBody.type.name === "paragraph" &&
          firstBody.content.size === 0
        ) {
          const bodyPos = togglePos + 1 + titleNode.nodeSize;
          tr = tr.delete(bodyPos, bodyPos + firstBody.nodeSize);
        }
        tr = tr.setSelection(TextSelection.near(tr.doc.resolve(titleEnd)));
        view.dispatch(tr.scrollIntoView());
        return true;
      },
    };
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
              // 只读 / 锁定态绝不派发 ProseMirror 文档事务，仅在本地 DOM 切换展开态以保持阅读可折叠。
              if (!view.editable) {
                const currentlyOpen = block.getAttribute("data-open") !== "false" && block.hasAttribute("open");
                const nextOpen = !currentlyOpen;
                block.setAttribute("data-open", nextOpen ? "true" : "false");
                if (nextOpen) block.setAttribute("open", "");
                else block.removeAttribute("open");
                event.preventDefault();
                return true;
              }
              const contentEl = (block.querySelector(".toggle-content") ??
                block.querySelector(".toggle-body")) as HTMLElement | null;
              if (!contentEl) return false;
              const innerPos = view.posAtDOM(contentEl, 0);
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
              const tr = view.state.tr.setNodeMarkup(togglePos, undefined, {
                ...toggleNode.attrs,
                open: !toggleNode.attrs["open"],
              });
              view.dispatch(tr);
              event.preventDefault();
              return true;
            },
          },
        },
      }),
    ];
  },

  renderHTML({ HTMLAttributes }) {
    return [
      "div",
      mergeAttributes(this.options.HTMLAttributes, HTMLAttributes, {
        "data-type": "toggle",
        class: "toggle-block",
      }),
      [
        "button",
        {
          type: "button",
          class: "toggle-caret",
          contenteditable: "false",
          "aria-label": "展开或收起折叠块",
          tabindex: "-1",
        },
        [
          "http://www.w3.org/2000/svg svg",
          { viewBox: "0 0 12 12", width: "12.8", height: "12.8" },
          ["http://www.w3.org/2000/svg path", { d: "M2 4l4 5 4-5z" }],
        ],
      ],
      ["div", { class: "toggle-content" }, 0],
    ];
  },
});
