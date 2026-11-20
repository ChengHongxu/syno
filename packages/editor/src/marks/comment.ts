/**
 * CommentMark：行内评论锚点 Mark。
 *
 * - Mark 名称 `"comment"`，属性 `commentId: string`（空字符串时过滤，不输出）。
 * - 渲染 `<span data-comment-id="..." class="syno-comment-mark">`。
 * - `inclusive: false` 避免在评论高亮末尾继续打字时粘连扩展高亮范围。
 * - `unsetCommentMark(commentId)` 支持在整篇文档范围按 commentId 精确清除锚点。
 * - 严禁静态导入 `@syno/blocks` 运行时值。
 */
import { Mark, mergeAttributes } from "@tiptap/core";

export interface CommentMarkOptions {
  HTMLAttributes: Record<string, unknown>;
}

declare module "@tiptap/core" {
  interface Commands<ReturnType> {
    comment: {
      /** 给当前选区附加行内评论锚点 */
      setCommentMark: (commentId: string) => ReturnType;
      /** 移除评论锚点；传入 commentId 时清除整篇文档中对应评论的高亮，否则清除当前选区 */
      unsetCommentMark: (commentId?: string) => ReturnType;
    };
  }
}

export const CommentMark = Mark.create<CommentMarkOptions>({
  name: "comment",
  inclusive: false,
  excludes: "",

  addOptions() {
    return { HTMLAttributes: {} };
  },

  addAttributes() {
    return {
      commentId: {
        default: null,
        parseHTML: (el) => {
          const v = el.getAttribute("data-comment-id")?.trim();
          return v && v.length > 0 ? v : null;
        },
        renderHTML: (attrs) => {
          const id = typeof attrs["commentId"] === "string" ? attrs["commentId"].trim() : "";
          return id ? { "data-comment-id": id } : {};
        },
      },
    };
  },

  parseHTML() {
    return [
      {
        tag: "span[data-comment-id]",
        getAttrs: (el) => {
          const id = (el as HTMLElement).getAttribute("data-comment-id")?.trim() ?? "";
          return id ? { commentId: id } : false;
        },
      },
    ];
  },

  renderHTML({ HTMLAttributes }) {
    return [
      "span",
      mergeAttributes(this.options.HTMLAttributes, HTMLAttributes, {
        class: "syno-comment-mark",
      }),
      0,
    ];
  },

  addCommands() {
    return {
      setCommentMark:
        (commentId: string) =>
        ({ commands }) => {
          const id = typeof commentId === "string" ? commentId.trim() : "";
          if (!id) return false;
          return commands.setMark(this.name, { commentId: id });
        },

      unsetCommentMark:
        (commentId?: string) =>
        ({ state, dispatch, commands }) => {
          const targetId = typeof commentId === "string" ? commentId.trim() : "";
          if (!targetId) {
            return commands.unsetMark(this.name);
          }
          const markType = state.schema.marks[this.name];
          if (!markType) return false;
          let tr = state.tr;
          let changed = false;
          state.doc.descendants((node, pos) => {
            if (!node.isText && !node.isInline) return true;
            for (const m of node.marks) {
              if (m.type === markType && m.attrs["commentId"] === targetId) {
                tr = tr.removeMark(pos, pos + node.nodeSize, m);
                changed = true;
              }
            }
            return true;
          });
          if (changed && dispatch) {
            dispatch(tr);
          }
          return changed;
        },
    };
  },
});
