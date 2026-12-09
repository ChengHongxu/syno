/**
 * McpAppWidget：MCP Apps（SEP-1865 io.modelcontextprotocol/ui）沙箱 iframe 组件块。
 *
 * 原子块（无正文与子块），属性：
 * - `appId`：已注册的 MCP App 扩展 ID（默认 `""`）
 * - `title`：组件卡片标题（默认 `"MCP App 组件"`）
 * - `paramsJson`：传给 ui 资源的 JSON 参数字符串（默认 `"{}"`）
 * - `height`：iframe 渲染高度（像素，范围 120–1600，默认 `360`）
 *
 * Markdown 投影：`<!-- syno:mcpAppWidget {...} -->`（可无损往返还原）。
 */
import { Node, mergeAttributes } from "@tiptap/core";
import type { Block, InputBlock, McpAppWidgetAttrs } from "@syno/blocks";

export type { McpAppWidgetAttrs };

export interface McpAppWidgetOptions {
  HTMLAttributes: Record<string, unknown>;
}

declare module "@tiptap/core" {
  interface Commands<ReturnType> {
    mcpAppWidget: {
      /** 在光标处插入一个 MCP App 沙箱组件块 */
      insertMcpAppWidget: (attrs?: Partial<McpAppWidgetAttrs>) => ReturnType;
    };
  }
}

export function clampWidgetHeight(raw: unknown): number {
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(n)) return 360;
  return Math.max(120, Math.min(1600, Math.round(n)));
}

function escapeHtmlCommentJson(json: string): string {
  return json.replace(/--/g, "\\u002d\\u002d").replace(/>/g, "\\u003e");
}

export function serializeMcpAppWidgetMarkdown(block: Block, indent: number): string {
  const pad = " ".repeat(indent);
  const payload: McpAppWidgetAttrs = {
    appId: typeof block.props["appId"] === "string" ? block.props["appId"] : "",
    title: typeof block.props["title"] === "string" ? block.props["title"] : "MCP App 组件",
    paramsJson: typeof block.props["paramsJson"] === "string" ? block.props["paramsJson"] : "{}",
    height: clampWidgetHeight(block.props["height"]),
  };
  return `${pad}<!-- syno:mcpAppWidget ${escapeHtmlCommentJson(JSON.stringify(payload))} -->\n\n`;
}

const MCP_WIDGET_MD_RE = /^<!--\s*syno:mcpAppWidget\s+(\{[\s\S]*\})\s*-->\s*$/;

export function isMcpAppWidgetMarkdownStart(trimmedLine: string): boolean {
  return MCP_WIDGET_MD_RE.test(trimmedLine);
}

export function parseMcpAppWidgetMarkdown(rawLine: string): InputBlock | null {
  const m = MCP_WIDGET_MD_RE.exec(rawLine.trim());
  if (!m) return null;
  try {
    const parsed = JSON.parse(m[1]!) as Record<string, unknown>;
    return {
      type: "mcpAppWidget",
      props: {
        appId: typeof parsed["appId"] === "string" ? parsed["appId"] : "",
        title: typeof parsed["title"] === "string" ? parsed["title"] : "MCP App 组件",
        paramsJson: typeof parsed["paramsJson"] === "string" ? parsed["paramsJson"] : "{}",
        height: clampWidgetHeight(parsed["height"]),
      },
    };
  } catch {
    return null;
  }
}

export const McpAppWidget = Node.create<McpAppWidgetOptions>({
  name: "mcpAppWidget",
  group: "block",
  atom: true,
  selectable: true,
  draggable: true,

  addOptions() {
    return { HTMLAttributes: {} };
  },

  addAttributes() {
    return {
      appId: {
        default: "",
        parseHTML: (el) => el.getAttribute("data-app-id") ?? "",
        renderHTML: (attrs) => ({
          "data-app-id": typeof attrs["appId"] === "string" ? attrs["appId"] : "",
        }),
      },
      title: {
        default: "MCP App 组件",
        parseHTML: (el) => el.getAttribute("data-title") ?? "MCP App 组件",
        renderHTML: (attrs) => ({
          "data-title": typeof attrs["title"] === "string" ? attrs["title"] : "MCP App 组件",
        }),
      },
      paramsJson: {
        default: "{}",
        parseHTML: (el) => el.getAttribute("data-params") ?? "{}",
        renderHTML: (attrs) => ({
          "data-params": typeof attrs["paramsJson"] === "string" ? attrs["paramsJson"] : "{}",
        }),
      },
      height: {
        default: 360,
        parseHTML: (el) => clampWidgetHeight(el.getAttribute("data-height")),
        renderHTML: (attrs) => ({
          "data-height": String(clampWidgetHeight(attrs["height"])),
        }),
      },
    };
  },

  parseHTML() {
    return [{ tag: 'div[data-type="mcp-app-widget"]' }];
  },

  renderHTML({ HTMLAttributes }) {
    return [
      "div",
      mergeAttributes(this.options.HTMLAttributes, HTMLAttributes, {
        "data-type": "mcp-app-widget",
        class: "mcp-app-widget-block",
      }),
    ];
  },

  addCommands() {
    return {
      insertMcpAppWidget:
        (attrs = {}) =>
        ({ commands }) => {
          return commands.insertContent([
            {
              type: this.name,
              attrs: {
                appId: typeof attrs.appId === "string" ? attrs.appId : "",
                title: typeof attrs.title === "string" ? attrs.title : "MCP App 组件",
                paramsJson: typeof attrs.paramsJson === "string" ? attrs.paramsJson : "{}",
                height: clampWidgetHeight(attrs.height),
              },
            },
            { type: "paragraph" },
          ]);
        },
    };
  },
});
