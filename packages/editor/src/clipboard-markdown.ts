/**
 * 剪贴板 Markdown 解析器（按需动态加载模块）。
 *
 * 将 `@syno/blocks`、`./markdown.js`、`./codec.js` 隔离在本文件中，
 * 使 `synoExtensions()` 与编辑器首包 `openDocJs` 零静态依赖 `zod` 与 Markdown 编解码器。
 */
import type { Node as PMNode, Schema } from "@tiptap/pm/model";
import { normalizeTree } from "@syno/blocks";
import { markdownToInput } from "./markdown.js";
import { treeToDoc } from "./codec.js";
import { looksLikeMarkdown, plainTextToParagraphNodes, stripPastedFrontmatter } from "./clipboard-extension.js";

/**
 * 纯文本粘贴的降级产出（同步版，供单测与已预热场景调用）。
 *
 * 普通文本按行拆成段落；当文本明显是 Markdown 源码时，按 Markdown 解析成块。
 */
export function pasteNodesFromText(text: string, schema: Schema): PMNode[] {
  const raw = text.replace(/\r\n?/g, "\n");
  const stripped = stripPastedFrontmatter(raw);
  const normalized = looksLikeMarkdown(stripped) ? stripped : raw;
  if (looksLikeMarkdown(normalized)) {
    try {
      const input = markdownToInput(normalized);
      if (input.length > 0) {
        const tree = normalizeTree(input, "human:paste");
        const doc = schema.nodeFromJSON(treeToDoc(tree, schema));
        doc.check();
        return Array.from({ length: doc.childCount }, (_, i) => doc.child(i));
      }
    } catch (e) {
      // 解析不了就按纯文本进来：内容一字不少，只是没有结构
      console.warn("[paste] Markdown 解析失败，按纯文本粘贴", e);
    }
  }
  return plainTextToParagraphNodes(normalized, schema);
}
