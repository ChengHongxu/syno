/**
 * TocBlock：文档内目录块（Table of Contents）。
 *
 * 数据模型：
 * - 原子空块（无正文与子块），编辑期由前端 NodeView 动态扫描文档内 heading 节点渲染目录；
 * - 公开分享页 SSR 渲染时自动汇总文档中的 heading 块输出静态锚点列表；
 * - Markdown 投影为独立行 `[TOC]`，导入时大小写不敏感还原为 `{ type: "toc" }` 块。
 */
import { Node, mergeAttributes } from "@tiptap/core";

export interface TocBlockOptions {
  HTMLAttributes: Record<string, unknown>;
}

export const TocBlock = Node.create<TocBlockOptions>({
  name: "toc",
  group: "block",
  atom: true,
  selectable: true,
  draggable: true,

  addOptions() {
    return { HTMLAttributes: {} };
  },

  parseHTML() {
    return [{ tag: 'div[data-type="toc"]' }];
  },

  renderHTML({ HTMLAttributes }) {
    return [
      "div",
      mergeAttributes(this.options.HTMLAttributes, HTMLAttributes, {
        "data-type": "toc",
        class: "toc-block",
      }),
      "目录",
    ];
  },
});
