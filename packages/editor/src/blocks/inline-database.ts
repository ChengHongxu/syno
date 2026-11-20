/**
 * InlineDatabase：文档内联数据库 / 链接数据库视图块。
 *
 * 数据模型：
 * - 原子块（无正文与子块），本体仅保存对目标 collection 的引用与局部视图覆盖配置：
 *   - `collectionId`：目标集合节点 ID（默认 `""`）
 *   - `viewType`：视图类型 `"table" | "kanban" | "calendar" | "list"`（默认 `"table"`）
 *   - `linked`：是否为链接已有数据库的视图（默认 `false`）
 *   - `viewConfig`：可选局部视图配置 JSON 对象（默认 `null`）
 * - Markdown 投影为 `::database{collectionId="..." viewType="..." linked="..."}`（含可选 `viewConfig="..."`），
 *   可无损往返还原。
 */
import { Node, mergeAttributes } from "@tiptap/core";
import type { InlineDatabaseAttrs, InlineDatabaseViewType } from "@syno/blocks";

/** 与 @syno/blocks 的 INLINE_DATABASE_VIEW_TYPES 保持一致，避免编辑器运行时静态拖入 zod */
export const INLINE_DATABASE_VIEW_TYPES = ["table", "kanban", "calendar", "list"] as const;

export function isInlineDatabaseViewType(value: unknown): value is InlineDatabaseViewType {
  return typeof value === "string" && (INLINE_DATABASE_VIEW_TYPES as readonly string[]).includes(value);
}

export type { InlineDatabaseAttrs, InlineDatabaseViewType };

export interface InlineDatabaseOptions {
  HTMLAttributes: Record<string, unknown>;
}

declare module "@tiptap/core" {
  interface Commands<ReturnType> {
    inlineDatabase: {
      /** 在光标处插入一个内联数据库 / 链接数据库视图块 */
      insertInlineDatabase: (attrs?: Partial<InlineDatabaseAttrs>) => ReturnType;
    };
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseViewConfigJson(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function serializeViewConfigJson(value: unknown): string | null {
  if (!isPlainObject(value)) return null;
  try {
    return JSON.stringify(value);
  } catch {
    return null;
  }
}

export const InlineDatabase = Node.create<InlineDatabaseOptions>({
  name: "inlineDatabase",
  group: "block",
  atom: true,
  selectable: true,
  draggable: true,

  addOptions() {
    return { HTMLAttributes: {} };
  },

  addAttributes() {
    return {
      collectionId: {
        default: "",
        parseHTML: (el) => el.getAttribute("data-collection-id") ?? "",
        renderHTML: (attrs) => ({
          "data-collection-id": typeof attrs["collectionId"] === "string" ? attrs["collectionId"] : "",
        }),
      },
      viewType: {
        default: "table" satisfies InlineDatabaseViewType,
        parseHTML: (el) => {
          const raw = el.getAttribute("data-view-type");
          return isInlineDatabaseViewType(raw) ? raw : "table";
        },
        renderHTML: (attrs) => ({
          "data-view-type": isInlineDatabaseViewType(attrs["viewType"]) ? attrs["viewType"] : "table",
        }),
      },
      linked: {
        default: false,
        parseHTML: (el) => el.getAttribute("data-linked") === "true",
        renderHTML: (attrs) => ({
          "data-linked": attrs["linked"] === true ? "true" : "false",
        }),
      },
      viewConfig: {
        default: null,
        parseHTML: (el) => parseViewConfigJson(el.getAttribute("data-view-config")),
        renderHTML: (attrs) => {
          const json = serializeViewConfigJson(attrs["viewConfig"]);
          return json ? { "data-view-config": json } : {};
        },
      },
    };
  },

  parseHTML() {
    return [{ tag: 'div[data-type="inline-database"]' }];
  },

  renderHTML({ HTMLAttributes }) {
    return [
      "div",
      mergeAttributes(this.options.HTMLAttributes, HTMLAttributes, {
        "data-type": "inline-database",
        class: "inline-database-block",
      }),
    ];
  },

  addCommands() {
    return {
      insertInlineDatabase:
        (attrs = {}) =>
        ({ commands }) => {
          const collectionId = typeof attrs.collectionId === "string" ? attrs.collectionId : "";
          const viewType: InlineDatabaseViewType = isInlineDatabaseViewType(attrs.viewType)
            ? attrs.viewType
            : "table";
          const linked = attrs.linked === true;
          const viewConfig = isPlainObject(attrs.viewConfig)
            ? (JSON.parse(JSON.stringify(attrs.viewConfig)) as Record<string, unknown>)
            : null;
          return commands.insertContent({
            type: this.name,
            attrs: { collectionId, viewType, linked, viewConfig },
          });
        },
    };
  },
});
