/**
 * Callout：带色调的强调块。
 *
 * 为什么是自定义节点而不是「引用 + CSS」：
 * 色调（note / info / warn / danger / success）是数据，不是样式。
 * 塞进引用块的 class 里，导出 Markdown 就只剩一个靠不住的约定，
 * Agent 也读不出「这是一条警告」。这里 tone 是节点属性，进 props，
 * 导出成 `> [!warn]`，与 Obsidian 的 callout 语法一致。
 */
import { Node, mergeAttributes } from "@tiptap/core";

export const CALLOUT_TONES = ["note", "info", "warn", "danger", "success"] as const;
export type CalloutTone = (typeof CALLOUT_TONES)[number];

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
