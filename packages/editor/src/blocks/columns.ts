/**
 * ColumnList / Column：多栏分栏布局容器块。
 *
 * - `columnList`（`content: "column+"`, `isolating: true`）：多栏外层容器，HTML 为 `<div data-type="column-list" class="syno-column-list">`。
 * - `column`（`content: "block+"`, `isolating: true`）：单栏容器，可选 `width` 比例权重，HTML 为 `<div data-type="column" class="syno-column">`。
 * - 严禁静态导入 `@syno/blocks` 运行时值。
 */
import { Node, mergeAttributes } from "@tiptap/core";
import type { ResolvedPos } from "@tiptap/pm/model";

export interface ColumnListOptions {
  HTMLAttributes: Record<string, unknown>;
}

export interface ColumnOptions {
  HTMLAttributes: Record<string, unknown>;
}

export interface ColumnNodeAttrs {
  width?: number | null;
}

export const MIN_COLUMNS = 2;
export const MAX_COLUMNS = 6;

declare module "@tiptap/core" {
  interface Commands<ReturnType> {
    columnList: {
      /** 插入一个包含 count 个栏位的多栏布局块（默认 2 栏，上限 6 栏） */
      insertColumns: (count?: number) => ReturnType;
      /** 向当前光标所在的多栏布局追加一个新栏位 */
      addColumn: () => ReturnType;
      /** 移除当前光标所在的栏位；当剩余 1 栏时将内容摊平回文档 */
      removeColumn: () => ReturnType;
    };
  }
}

function findAncestorDepth($pos: ResolvedPos, nodeName: string): number {
  for (let d = $pos.depth; d >= 0; d--) {
    if ($pos.node(d).type.name === nodeName) return d;
  }
  return -1;
}

export const Column = Node.create<ColumnOptions>({
  name: "column",
  content: "block+",
  isolating: true,

  addOptions() {
    return { HTMLAttributes: {} };
  },

  addAttributes() {
    return {
      width: {
        default: null,
        parseHTML: (el) => {
          const raw = el.getAttribute("data-width");
          if (raw === null || raw === "") return null;
          const n = Number(raw);
          return Number.isFinite(n) && n > 0 ? n : null;
        },
        renderHTML: (attrs) => {
          const w = attrs["width"];
          if (typeof w !== "number" || !Number.isFinite(w) || w <= 0) return {};
          return {
            "data-width": String(w),
            style: `flex: ${w} 1 0%;`,
          };
        },
      },
    };
  },

  parseHTML() {
    return [{ tag: 'div[data-type="column"]' }];
  },

  renderHTML({ HTMLAttributes }) {
    return [
      "div",
      mergeAttributes(this.options.HTMLAttributes, HTMLAttributes, {
        "data-type": "column",
        class: "syno-column",
      }),
      0,
    ];
  },
});

export const ColumnList = Node.create<ColumnListOptions>({
  name: "columnList",
  group: "block",
  content: "column+",
  isolating: true,

  addOptions() {
    return { HTMLAttributes: {} };
  },

  parseHTML() {
    return [{ tag: 'div[data-type="column-list"]' }];
  },

  renderHTML({ HTMLAttributes }) {
    return [
      "div",
      mergeAttributes(this.options.HTMLAttributes, HTMLAttributes, {
        "data-type": "column-list",
        class: "syno-column-list",
      }),
      0,
    ];
  },

  addCommands() {
    return {
      insertColumns:
        (count = 2) =>
        ({ commands }) => {
          const n = Math.min(MAX_COLUMNS, Math.max(MIN_COLUMNS, Math.trunc(Number(count) || 2)));
          const columns = Array.from({ length: n }, () => ({
            type: "column",
            content: [{ type: "paragraph" }],
          }));
          return commands.insertContent({
            type: this.name,
            content: columns,
          });
        },

      addColumn:
        () =>
        ({ state, dispatch }) => {
          const listDepth = findAncestorDepth(state.selection.$from, this.name);
          if (listDepth < 0) return false;
          const listNode = state.selection.$from.node(listDepth);
          if (listNode.childCount >= MAX_COLUMNS) return false;
          const columnType = state.schema.nodes["column"];
          const paragraphType = state.schema.nodes["paragraph"];
          if (!columnType || !paragraphType) return false;

          const insertPos = state.selection.$from.end(listDepth);
          const newCol = columnType.create(null, [paragraphType.create()]);
          if (dispatch) {
            dispatch(state.tr.insert(insertPos, newCol).scrollIntoView());
          }
          return true;
        },

      removeColumn:
        () =>
        ({ state, dispatch }) => {
          const { $from } = state.selection;
          const colDepth = findAncestorDepth($from, "column");
          const listDepth = findAncestorDepth($from, this.name);
          if (colDepth < 0 || listDepth < 0 || colDepth < listDepth) return false;

          const listNode = $from.node(listDepth);
          const listPos = $from.before(listDepth);
          const listEnd = listPos + listNode.nodeSize;
          const colIndex = $from.index(listDepth);

          if (listNode.childCount <= 1) {
            // 仅剩 1 栏时直接摊平或删除
            const onlyCol = listNode.child(0);
            const children = [];
            for (let i = 0; i < onlyCol.childCount; i++) children.push(onlyCol.child(i));
            if (dispatch) {
              dispatch(state.tr.replaceWith(listPos, listEnd, children).scrollIntoView());
            }
            return true;
          }

          if (listNode.childCount === 2) {
            // 剩 2 栏移除其中 1 栏时，把另一栏正文提升回外层，避免退化为单栏容器
            const keepIndex = colIndex === 0 ? 1 : 0;
            const keepCol = listNode.child(keepIndex);
            const lifted = [];
            for (let i = 0; i < keepCol.childCount; i++) lifted.push(keepCol.child(i));
            if (dispatch) {
              dispatch(state.tr.replaceWith(listPos, listEnd, lifted).scrollIntoView());
            }
            return true;
          }

          const colPos = $from.before(colDepth);
          const colNode = $from.node(colDepth);
          if (dispatch) {
            dispatch(state.tr.delete(colPos, colPos + colNode.nodeSize).scrollIntoView());
          }
          return true;
        },
    };
  },
});
