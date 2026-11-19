/**
 * Callout：带色调与自定义图标的强调块。
 *
 * 为什么是自定义节点而不是「引用 + CSS」：
 * 色调（语义色 + Notion 色板）与图标是数据，不是样式。
 * 塞进引用块的 class 里，导出 Markdown 就只剩一个靠不住的约定，
 * Agent 也读不出「这是一条警告」。这里 tone 与 icon 都是节点属性，
 * 进 props，导出成 `> [!tone]`（自定义图标时 `> [!tone] <icon>`）。
 */
import { Node, mergeAttributes } from "@tiptap/core";

/** 语义色调（保留既有 warn / success，并兼容 tip / warning） */
export const CALLOUT_SEMANTIC_TONES = [
  "note",
  "info",
  "tip",
  "warn",
  "warning",
  "danger",
  "success",
] as const;

/** Notion 对齐色板 */
export const CALLOUT_NOTION_TONES = [
  "default",
  "gray",
  "brown",
  "orange",
  "yellow",
  "green",
  "blue",
  "purple",
  "pink",
  "red",
] as const;

export const CALLOUT_TONES = [
  ...CALLOUT_SEMANTIC_TONES,
  ...CALLOUT_NOTION_TONES,
] as const;

export type CalloutTone = (typeof CALLOUT_TONES)[number];

export const DEFAULT_CALLOUT_ICON = "💡";

export interface CalloutOptions {
  HTMLAttributes: Record<string, unknown>;
}

export const Callout = Node.create<CalloutOptions>({
  name: "callout",
  group: "block",
  content: "block+",
  defining: true,

  addOptions() {
    return { HTMLAttributes: {} };
  },

  addAttributes() {
    return {
      tone: {
        default: "note",
        parseHTML: (el) => {
          const raw = el.getAttribute("data-tone");
          return (CALLOUT_TONES as readonly string[]).includes(raw ?? "") ? raw : "note";
        },
        renderHTML: (attrs) => ({ "data-tone": attrs["tone"] }),
      },
      icon: {
        default: DEFAULT_CALLOUT_ICON,
        parseHTML: (el) => {
          const raw = el.getAttribute("data-icon");
          return raw !== null ? raw : DEFAULT_CALLOUT_ICON;
        },
        renderHTML: (attrs) => ({
          "data-icon": typeof attrs["icon"] === "string" ? attrs["icon"] : DEFAULT_CALLOUT_ICON,
        }),
      },
    };
  },

  parseHTML() {
    return [{ tag: 'div[data-type="callout"]' }];
  },

  renderHTML({ HTMLAttributes }) {
    return [
      "div",
      mergeAttributes(this.options.HTMLAttributes, HTMLAttributes, {
        "data-type": "callout",
        class: "callout",
      }),
      0,
    ];
  },
});
