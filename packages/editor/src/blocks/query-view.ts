/**
 * QueryView：跨库实时查询视图块（Syno Bases）。
 *
 * 原子块（无正文与子块），属性：
 * - `title`：视图标题（默认 `"跨库查询视图"`）
 * - `layout`：展示布局 `"table" | "list" | "cards"`（默认 `"table"`）
 * - `queryConfigJson`：序列化后的 node.query 过滤/排序配置 JSON 字符串（默认 `"{}"`）
 *
 * Markdown 投影：`<!-- syno:queryView {...} -->`（可无损往返还原）。
 */
import { Node, mergeAttributes } from "@tiptap/core";
import type { Block, InputBlock, QueryViewAttrs, QueryViewLayout } from "@syno/blocks";

/** 独立常量避免编辑器运行时静态引入 zod */
export const QUERY_VIEW_LAYOUTS = ["table", "list", "cards"] as const;

export function isQueryViewLayout(value: unknown): value is QueryViewLayout {
  return typeof value === "string" && (QUERY_VIEW_LAYOUTS as readonly string[]).includes(value);
}

export type { QueryViewAttrs, QueryViewLayout };

export interface QueryViewOptions {
  HTMLAttributes: Record<string, unknown>;
}

declare module "@tiptap/core" {
  interface Commands<ReturnType> {
    queryView: {
      /** 在光标处插入一个跨库查询视图块 */
      insertQueryView: (attrs?: Partial<QueryViewAttrs>) => ReturnType;
    };
  }
}

function escapeHtmlCommentJson(json: string): string {
  return json.replace(/--/g, "\\u002d\\u002d").replace(/>/g, "\\u003e");
}

export function serializeQueryViewMarkdown(block: Block, indent: number): string {
  const pad = " ".repeat(indent);
  const payload: QueryViewAttrs = {
    title: typeof block.props["title"] === "string" ? block.props["title"] : "跨库查询视图",
    layout: isQueryViewLayout(block.props["layout"]) ? block.props["layout"] : "table",
    queryConfigJson:
      typeof block.props["queryConfigJson"] === "string" ? block.props["queryConfigJson"] : "{}",
  };
  return `${pad}<!-- syno:queryView ${escapeHtmlCommentJson(JSON.stringify(payload))} -->\n\n`;
}

const QUERY_VIEW_MD_RE = /^<!--\s*syno:queryView\s+(\{[\s\S]*\})\s*-->\s*$/;

export function isQueryViewMarkdownStart(trimmedLine: string): boolean {
  return QUERY_VIEW_MD_RE.test(trimmedLine);
}

export function parseQueryViewMarkdown(rawLine: string): InputBlock | null {
  const m = QUERY_VIEW_MD_RE.exec(rawLine.trim());
  if (!m) return null;
  try {
    const parsed = JSON.parse(m[1]!) as Record<string, unknown>;
    const title = typeof parsed["title"] === "string" ? parsed["title"] : "跨库查询视图";
    const layout = isQueryViewLayout(parsed["layout"]) ? parsed["layout"] : "table";
    const queryConfigJson =
      typeof parsed["queryConfigJson"] === "string" ? parsed["queryConfigJson"] : "{}";
    return {
      type: "queryView",
      props: { title, layout, queryConfigJson },
    };
  } catch {
    return null;
  }
}

export const QueryView = Node.create<QueryViewOptions>({
  name: "queryView",
  group: "block",
  atom: true,
  selectable: true,
  draggable: true,

  addOptions() {
    return { HTMLAttributes: {} };
  },

  addAttributes() {
    return {
      title: {
        default: "跨库查询视图",
        parseHTML: (el) => el.getAttribute("data-title") ?? "跨库查询视图",
        renderHTML: (attrs) => ({
          "data-title": typeof attrs["title"] === "string" ? attrs["title"] : "跨库查询视图",
        }),
      },
      layout: {
        default: "table" satisfies QueryViewLayout,
        parseHTML: (el) => {
          const raw = el.getAttribute("data-layout");
          return isQueryViewLayout(raw) ? raw : "table";
        },
        renderHTML: (attrs) => ({
          "data-layout": isQueryViewLayout(attrs["layout"]) ? attrs["layout"] : "table",
        }),
      },
      queryConfigJson: {
        default: "{}",
        parseHTML: (el) => el.getAttribute("data-query-config") ?? "{}",
        renderHTML: (attrs) => ({
          "data-query-config":
            typeof attrs["queryConfigJson"] === "string" ? attrs["queryConfigJson"] : "{}",
        }),
      },
    };
  },

  parseHTML() {
    return [{ tag: 'div[data-type="query-view"]' }];
  },

  renderHTML({ HTMLAttributes }) {
    return [
      "div",
      mergeAttributes(this.options.HTMLAttributes, HTMLAttributes, {
        "data-type": "query-view",
        class: "query-view-block",
      }),
    ];
  },

  addCommands() {
    return {
      insertQueryView:
        (attrs = {}) =>
        ({ commands }) => {
          const title = typeof attrs.title === "string" ? attrs.title : "跨库查询视图";
          const layout: QueryViewLayout = isQueryViewLayout(attrs.layout) ? attrs.layout : "table";
          const queryConfigJson =
            typeof attrs.queryConfigJson === "string" ? attrs.queryConfigJson : "{}";
          return commands.insertContent([
            {
              type: this.name,
              attrs: { title, layout, queryConfigJson },
            },
            { type: "paragraph" },
          ]);
        },
    };
  },
});
