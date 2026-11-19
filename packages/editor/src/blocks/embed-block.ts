/**
 * EmbedBlock：块级同步嵌入（Transclusion）。
 *
 * 数据模型：
 * - 块本体只存 targetNodeId 与 targetBlockId（原子叶子块，无本地拷贝）。
 * - 渲染时按查看者权限实时向源文档拉取对应块正文，源块更新即刻同步，
 *   源文档无权查看时绝不越权泄漏文本。
 * - Markdown 投影为 `![[p:<nodeId>#<blockId>]]`，支持无损导入还原。
 */
import { Node, mergeAttributes } from "@tiptap/core";

export interface EmbedBlockOptions {
  HTMLAttributes: Record<string, unknown>;
}

export const EmbedBlock = Node.create<EmbedBlockOptions>({
  name: "embedBlock",
  group: "block",
  atom: true,
  selectable: true,
  draggable: true,

  addOptions() {
    return { HTMLAttributes: {} };
  },

  addAttributes() {
    return {
      targetNodeId: {
        default: "",
        parseHTML: (el) => el.getAttribute("data-target-node-id") ?? "",
        renderHTML: (attrs) =>
          attrs["targetNodeId"] ? { "data-target-node-id": attrs["targetNodeId"] as string } : {},
      },
      targetBlockId: {
        default: "",
        parseHTML: (el) => el.getAttribute("data-target-block-id") ?? "",
        renderHTML: (attrs) =>
          attrs["targetBlockId"] ? { "data-target-block-id": attrs["targetBlockId"] as string } : {},
      },
    };
  },

  parseHTML() {
    return [{ tag: 'div[data-type="embed-block"]' }];
  },

  renderHTML({ HTMLAttributes }) {
    return [
      "div",
      mergeAttributes(this.options.HTMLAttributes, HTMLAttributes, {
        "data-type": "embed-block",
        class: "embed-block",
      }),
    ];
  },
});
