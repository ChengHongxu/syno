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

export interface VaultImportResult {
  imported: { title: string; id: string; path: string }[];
  skipped: { path: string; reason: string }[];
}

/**
 * 导入整个 Obsidian vault（目录选择）。
 *
 * 三条边界：
 * 1. 只认 .md。vault 里还有 .canvas、.pdf、附件 —— M1 不解析它们，
 *    跳过并报告，而不是把二进制当 Markdown 塞进块树。
 * 2. 跳过 Obsidian 的元数据目录（.obsidian / .trash）。它们是工具配置，
 *    不是笔记；导进来会变成一堆没标题的文档。
 * 3. 保留文件名当标题，不做目录结构还原。节点树的父子关系 M1 还没有
 *    兑现成侧栏层级，硬建目录层级只会产生一堆看不见的中间节点。
 *    相对路径记在结果里，用户能对着自己的 vault 核对。
 *
 * 单个文件失败不影响其余：一个语法怪文件不该让整次导入白做。
 */
export async function importVault(
  files: File[],
  spaceId: string,
  token: string,
  onProgress?: (done: number, total: number) => void,
): Promise<VaultImportResult> {
  const result: VaultImportResult = { imported: [], skipped: [] };
  const byPath = new Map(files.map((f) => [relativePath(f), f]));
  const { accepted, skipped } = screenVaultFiles([...byPath.keys()]);
  result.skipped.push(...skipped);

  let done = 0;
  for (const path of accepted) {
    const file = byPath.get(path)!;
    try {
      const node = await importMarkdown(file, spaceId, token);
      result.imported.push({ title: node.title, id: node.id, path });
    } catch (e) {
      result.skipped.push({ path, reason: e instanceof Error ? e.message : "导入失败" });
    }
    done++;
    onProgress?.(done, accepted.length);
  }
  return result;
}

/**
 * vault 里哪些文件该导入。纯函数，便于测试：目录选择的 Files 列表
 * 在测试里不好构造，而「跳过什么」正是最容易出错的判断。
 *
 * 先判元数据目录再判扩展名：`.obsidian/app.json` 两条都命中，
 * 「Obsidian 元数据目录」比「不是 Markdown」更接近用户想知道的。
 */
export function screenVaultFiles(paths: string[]): {
  accepted: string[];
  skipped: { path: string; reason: string }[];
} {
  const accepted: string[] = [];
  const skipped: { path: string; reason: string }[] = [];
  for (const path of paths) {
    if (/(^|\/)(\.obsidian|\.trash|\.git)(\/|$)/.test(path)) {
      skipped.push({ path, reason: "Obsidian 元数据目录" });
      continue;
    }
    if (!/\.(md|markdown)$/i.test(path)) {
      skipped.push({ path, reason: "不是 Markdown" });
      continue;
    }
    accepted.push(path);
  }
  return { accepted, skipped };
}

/** File.webkitRelativePath 只在选择目录时有值；单文件时退回文件名 */
function relativePath(file: File): string {
  const rel = (file as File & { webkitRelativePath?: string }).webkitRelativePath;
  return rel && rel.length > 0 ? rel : file.name;
}

function safeFilename(title: string): string {
  // 只去掉真正不能出现在文件名里的字符，中文原样保留
  return title.replace(/[\/\\:*?"<>|\u0000-\u001f]/g, "-").slice(0, 80) || "无标题";
}
