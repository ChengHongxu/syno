/**
 * SynoMention：行内 `@页面` 提及原子节点。
 *
 * 与前端 `@tiptap/extension-mention` 保持完全一致的节点名（`mention`）与属性契约
 * （`id` / `label`），纳入 `synoExtensions()` 单一 schema，保证服务端 `yDocToTree`、
 * `validateTree`、Markdown 导出与协作落库两端 schema 严格一致。
 */
import { Node, mergeAttributes } from "@tiptap/core";

export interface SynoMentionOptions {
  HTMLAttributes: Record<string, unknown>;
}

export const SynoMention = Node.create<SynoMentionOptions>({
  name: "mention",
  group: "inline",
  inline: true,
  atom: true,
  selectable: false,

  addOptions() {
    return {
      HTMLAttributes: {},
    };
  },

  addAttributes() {
    return {
      id: {
        default: null,
        parseHTML: (el) => el.getAttribute("data-id"),
        renderHTML: (attrs) => (attrs["id"] ? { "data-id": String(attrs["id"]) } : {}),
      },
      label: {
        default: null,
        parseHTML: (el) =>
          el.getAttribute("data-label") ?? (el.textContent?.replace(/^@/, "") || null),
        renderHTML: (attrs) => (attrs["label"] ? { "data-label": String(attrs["label"]) } : {}),
      },
    };
  },

  parseHTML() {
    return [
      { tag: 'span[data-type="mention"]' },
      { tag: "span.mention[data-id]" },
    ];
  },

  renderHTML({ node, HTMLAttributes }) {
    const label =
      typeof node.attrs["label"] === "string" && node.attrs["label"].length > 0
        ? node.attrs["label"]
        : "未命名页面";
    return [
      "span",
      mergeAttributes(this.options.HTMLAttributes, HTMLAttributes, {
        class: "mention",
        "data-type": "mention",
      }),
      `@${label}`,
    ];
  },

  renderText({ node }) {
    const label =
      typeof node.attrs["label"] === "string" && node.attrs["label"].length > 0
        ? node.attrs["label"]
        : "未命名页面";
    return `@${label}`;
  },
});
