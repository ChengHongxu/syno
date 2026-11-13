/**
 * lib/doc-io.ts — 文档的 Markdown 导入/导出。
 *
 * 导出走 node.get（reader 权限即可），导入走 node.create：
 * 导入永远新建一篇文档，绝不覆盖当前正在协作的正文。
 * 直接写回现有文档会有两个问题：一是绕过了协作会话（另一端还抱着
 * 旧的 Y.Doc，下一次落库会把导入结果覆盖回去）；二是覆盖式导入
 * 在块级 diff 里表现为「整篇删除 + 整篇新增」，审计读不出人话。
 */
import { markdownToInput, treeToMarkdown, type BlockIdExport } from "@syno/editor";
import { isBlockTree, type BlockTree } from "@syno/blocks";
import { callOp } from "./api.ts";

interface NodeView {
  id: string;
  title: string;
}

/**
 * 导出：取块树 → Markdown 文本。没有正文时返回空串。
 *
 * 块 ID 档位决定导出里是否附 `<!-- b:... -->` 注释：
 *   none        —— 干净的标准 Markdown，给人看、给别的工具读
 *   referenced  —— 只有被 ((id)) 引用的块带注释（默认）
 *   all         —— 每块都带，便于外部稳定引用
 */
export async function exportMarkdown(
  nodeId: string,
  token: string,
  blockIds: BlockIdExport = "referenced",
): Promise<{ title: string; markdown: string }> {
  const data = await callOp<{ node: NodeView; doc: unknown }>(
    "node.get",
    { nodeId, includeDoc: true },
    token,
  );
  const tree: BlockTree | null = isBlockTree(data.doc) ? data.doc : null;
  return {
    title: data.node.title || "无标题",
    markdown: tree ? treeToMarkdown(tree, { blockIds }) : "",
  };
}

/** 触发浏览器下载。用 Blob + <a download>，不依赖任何后端端点。 */
export function downloadMarkdown(title: string, markdown: string): void {
  const filename = `${safeFilename(title)}.md`;
  const blob = new Blob([markdown], { type: "text/markdown;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  // 立刻 revoke 会让部分浏览器取消下载，延后一帧再释放
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * 导入：Markdown → 新文档。
 * 标题取第一个一级标题；没有就用原文件名。
 */
export async function importMarkdown(
  file: File,
  spaceId: string,
  token: string,
): Promise<NodeView> {
  const markdown = await file.text();
  const blocks = markdownToInput(markdown);
  if (blocks.length === 0) throw new Error("文件里没有可导入的内容");

  const heading = blocks.find((b) => b.type === "heading" && b.props?.["level"] === 1);
  const title =
    headingText(heading) || file.name.replace(/\.(md|markdown|txt)$/i, "") || "导入的文档";

  const data = await callOp<{ node: NodeView }>(
    "node.create",
    { spaceId, type: "doc", title, blocks },
    token,
  );
  return data.node;
}

function headingText(block: { content?: { text?: string }[] } | undefined): string {
  if (!block?.content) return "";
  return block.content.map((n) => n.text ?? "").join("").trim();
}

function safeFilename(title: string): string {
  // 只去掉真正不能出现在文件名里的字符，中文原样保留
  return title.replace(/[\/\\:*?"<>|\u0000-\u001f]/g, "-").slice(0, 80) || "无标题";
}
