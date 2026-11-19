/**
 * lib/doc-io.ts — 文档的 Markdown 导入/导出。
 *
 * 导出走 node.get（reader 权限即可），导入走 node.create：
 * 导入永远新建一篇文档，绝不覆盖当前正在协作的正文。
 * 直接写回现有文档会有两个问题：一是绕过了协作会话（另一端还抱着
 * 旧的 Y.Doc，下一次落库会把导入结果覆盖回去）；二是覆盖式导入
 * 在块级 diff 里表现为「整篇删除 + 整篇新增」，审计读不出人话。
 */
import type { BlockIdExport, MarkdownWarning } from "@syno/editor";
import type { BlockTree, InputBlock } from "@syno/blocks";
import { callOp } from "./api.ts";

/**
 * 编辑器模块的按需加载入口。
 *
 * 这个文件的调用方是 Shell —— 首屏就要 import 它（导出菜单、导入按钮都在
 * 外壳上）。如果在这里静态 import @syno/editor，整个 603 kB 的编辑器栈就会
 * 被拖进首屏：EditorPane 的 lazy() 再怎么写也拦不住，因为模块图里已经有
 * 一条静态边。实测首屏加载第 5ms 就开始下 editor chunk。
 *
 * 导入导出都是用户点出来的动作，等那一下再取模块完全来得及。
 * 同一个 Promise 复用，并发导入不会重复加载。
 */
type EditorModule = typeof import("@syno/editor");
let editorModule: Promise<EditorModule> | null = null;
function loadEditor(): Promise<EditorModule> {
  editorModule ??= import("@syno/editor");
  return editorModule;
}

/**
 * @syno/blocks 同理按需取：它静态依赖 zod（约 26 kB gzip），
 * 首屏的外壳只需要导入/导出按钮，不需要块树校验。
 */
type BlocksModule = typeof import("@syno/blocks");
let blocksModule: Promise<BlocksModule> | null = null;
function loadBlocks(): Promise<BlocksModule> {
  blocksModule ??= import("@syno/blocks");
  return blocksModule;
}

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
  const { isBlockTree } = await loadBlocks();
  const tree: BlockTree | null = isBlockTree(data.doc) ? data.doc : null;
  if (!tree) {
    return { title: data.node.title || "无标题", markdown: "" };
  }
  const { treeToMarkdown } = await loadEditor();
  return {
    title: data.node.title || "无标题",
    markdown: treeToMarkdown(tree, { blockIds }),
  };
}

/** 将 Markdown 正文解析为块树并保存到节点（用于集合记录侧边预览的正文编辑） */
export async function saveNodeMarkdown(
  nodeId: string,
  markdown: string,
  token: string,
): Promise<void> {
  const { markdownToInput } = await loadEditor();
  const parsed = markdown.trim() ? markdownToInput(markdown) : [];
  const blocks: InputBlock[] = parsed.length > 0 ? parsed : [{ type: "paragraph", text: "" }];
  await callOp("node.setBlocks", { nodeId, blocks }, token);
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
 * 标题优先取 frontmatter 的 title，其次是与文件名相同的一级标题，
 * 都没有就用原文件名。与标题重复的一级标题不留在正文里。
 * warnings 是被降级或按字面保留的写法，由界面告诉用户怎么改。
 */
export async function importMarkdown(
  file: File,
  spaceId: string,
  token: string,
): Promise<{ node: NodeView; warnings: MarkdownWarning[] }> {
  const { blocks, title, warnings } = await prepareImport(await file.text(), file.name);
  const data = await callOp<{ node: NodeView }>(
    "node.create",
    { spaceId, type: "doc", title, blocks },
    token,
  );
  return { node: data.node, warnings };
}

export interface VaultImportResult {
  imported: { title: string; id: string; path: string }[];
  skipped: { path: string; reason: string }[];
  /** 导入成功但有写法被降级的文件 */
  warned: { path: string; warnings: MarkdownWarning[] }[];
}

/**
 * 导入整个 Obsidian vault（目录选择）。
 *
 * 四条边界：
 * 1. 只认 .md。vault 里还有 .canvas、.pdf、附件 —— M1 不解析它们，
 *    跳过并报告，而不是把二进制当 Markdown 塞进块树。
 * 2. 跳过 Obsidian 的元数据目录（.obsidian / .trash）。它们是工具配置，
 *    不是笔记；导进来会变成一堆没标题的文档。
 * 3. 还原目录结构：每个目录建成一篇空文档当文件夹（侧栏按父子层级显示），
 *    整次导入包进一个以 vault 根目录命名的顶层节点。没有删除操作，
 *    所以重复导入不会合并，而是再包一个新的顶层节点，旧的那次原样留着。
 * 4. 剥掉 YAML frontmatter：title 用作文档标题，其余键记进节点 props
 *    （M1 没有展示它们的地方，但再导出时不该丢），正文里不再出现
 *    `--- / key: value / ---` 这样的段落。
 *
 * 单个文件失败不影响其余：一个语法怪文件不该让整次导入白做。
 * 目录节点建在文件之前，父节点失败时该分支下的文件一并跳过。
 */
export async function importVault(
  files: File[],
  spaceId: string,
  token: string,
  onProgress?: (done: number, total: number) => void,
): Promise<VaultImportResult> {
  const result: VaultImportResult = { imported: [], skipped: [], warned: [] };
  const byPath = new Map(files.map((f) => [relativePath(f), f]));
  const { accepted, skipped } = screenVaultFiles([...byPath.keys()]);
  result.skipped.push(...skipped);

  const root = vaultRoot(accepted);
  const plan = planVaultFolders(accepted, root);

  // 父目录的节点 ID。空串是 vault 根，对应下面建的顶层节点
  const folderIds = new Map<string, string>();
  const rootNode = await callOp<{ node: NodeView }>(
    "node.create",
    { spaceId, type: "doc", title: root },
    token,
  );
  folderIds.set("", rootNode.node.id);

  for (const folder of plan) {
    const parentPath = folder.split("/").slice(0, -1).join("/");
    const parentId = folderIds.get(parentPath);
    if (!parentId) {
      result.skipped.push({ path: folder, reason: "父目录创建失败" });
      continue;
    }
    try {
      const node = await callOp<{ node: NodeView }>(
        "node.create",
        { spaceId, parentId, type: "doc", title: folder.split("/").at(-1)! },
        token,
      );
      folderIds.set(folder, node.node.id);
    } catch (e) {
      result.skipped.push({ path: folder, reason: e instanceof Error ? e.message : "目录创建失败" });
    }
  }

  let done = 0;
  for (const path of accepted) {
    const file = byPath.get(path)!;
    const parentPath = path.split("/").slice(root ? 2 : 1, -1).join("/");
    const parentId = folderIds.get(parentPath);
    if (!parentId) {
      result.skipped.push({ path, reason: "父目录创建失败" });
    } else {
      try {
        const { node, warnings } = await importFile(file, spaceId, parentId, token);
        result.imported.push({ title: node.title, id: node.id, path });
        if (warnings.length > 0) result.warned.push({ path, warnings });
      } catch (e) {
        result.skipped.push({ path, reason: e instanceof Error ? e.message : "导入失败" });
      }
    }
    done++;
    onProgress?.(done, accepted.length);
  }
  return result;
}

/** 单文件导入：标题与正文的处理与 importMarkdown 相同，只是挂到指定父节点下 */
async function importFile(
  file: File,
  spaceId: string,
  parentId: string,
  token: string,
): Promise<{ node: NodeView; warnings: MarkdownWarning[] }> {
  const prepared = await prepareImport(await file.text(), file.name);
  const data = await callOp<{ node: NodeView }>(
    "node.create",
    {
      spaceId,
      parentId,
      type: "doc",
      title: prepared.title,
      blocks: prepared.blocks,
      props: prepared.frontmatter,
    },
    token,
  );
  return { node: data.node, warnings: prepared.warnings };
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

export interface PreparedImport {
  /** 去掉 frontmatter 与重复标题后的正文 */
  blocks: InputBlock[];
  title: string;
  /** frontmatter 的键值。空对象表示文件没有 frontmatter */
  frontmatter: Record<string, string>;
  /** 被降级或按字面保留的写法，附修改建议 */
  warnings: MarkdownWarning[];
}

/**
 * 文件内容 → 可导入的文档。纯函数，便于测试。
 *
 * 标题：frontmatter 的 title 优先（它是作者显式写的），其次是正文里
 * 与文件名相同的一级标题，都没有就用文件名。被用作标题的一级标题
 * 从正文里去掉，否则标题在侧栏和正文里各出现一次。
 * 其余一级标题留着：它往往是正文的章节名，不是文档名。
 *
 * 解析结果先按编辑器 schema 校验一遍：打不开的块树不该写进库，
 * 否则用户只看到一篇空文档，不知道哪里出了问题。
 */
export async function prepareImport(markdown: string, filename: string): Promise<PreparedImport> {
  const filenameTitle = filename.replace(/\.(md|markdown|txt)$/i, "") || "导入的文档";
  const { body, frontmatter } = stripFrontmatter(markdown);
  const [{ getSchema, markdownToInputWithReport, validateTree }, { normalizeTree }] = await Promise.all([loadEditor(), loadBlocks()]);
  const { blocks, warnings } = markdownToInputWithReport(body);

  // 空文件照常导入；有字却一块都没认出来，多半是格式问题，直接说
  if (blocks.length === 0 && body.trim() !== "") {
    throw new Error("没有识别到任何内容：文件里有文字，但没有能解析的 Markdown 段落。请确认文件是 UTF-8 编码的 Markdown 文本");
  }
  try {
    validateTree(normalizeTree(blocks, "human:import"), getSchema());
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    throw new Error(`这份 Markdown 有编辑器无法表示的结构（${reason}）。请检查对应位置的列表、表格或引用写法，或把这段放进代码块后再导入`);
  }

  const frontmatterTitle = frontmatter["title"]?.trim() ?? "";
  const first = blocks[0];
  const firstIsH1 = first?.type === "heading" && first.props?.["level"] === 1;
  const firstText = firstIsH1 ? headingText(first) : "";

  let title = filenameTitle;
  if (frontmatterTitle) title = frontmatterTitle;
  else if (firstText === filenameTitle) title = firstText;

  if (firstIsH1 && firstText === title) blocks.shift();
  return { blocks, title, frontmatter, warnings };
}

/**
 * 去掉文件开头的 YAML frontmatter，返回正文与键值。
 * 只认文件最开头的 `---` 块；正文中间的分隔线不动。
 * 值原样保留（含引号与列表），M1 没有消费这些字段的地方，
 * 忠实保存比猜着解析更不容易丢东西。
 */
export function stripFrontmatter(markdown: string): {
  body: string;
  frontmatter: Record<string, string>;
} {
  const text = markdown.replace(/^﻿/, "").replace(/\r\n?/g, "\n");
  const match = text.match(/^---\n([\s\S]*?)\n---\n?/);
  if (!match) return { body: text, frontmatter: {} };

  const frontmatter: Record<string, string> = {};
  for (const line of match[1]!.split("\n")) {
    const kv = line.match(/^([^:\s][^:]*):\s*(.*)$/);
    if (kv && !(kv[1]! in frontmatter)) frontmatter[kv[1]!] = kv[2]!;
  }
  return { body: text.slice(match[0].length), frontmatter };
}

/**
 * vault 导入要建的目录节点，按「父目录在子目录之前」排序。
 * root 是选择目录时 webkitRelativePath 的第一段（vault 根目录名），
 * 它由顶层包裹节点代表，不在返回值里。
 */
export function planVaultFolders(paths: string[], root: string): string[] {
  const folders = new Set<string>();
  for (const path of paths) {
    const parts = path.split("/");
    // 去掉 vault 根与文件名，剩下的才是要建的目录
    const dirs = parts.slice(root ? 1 : 0, -1);
    for (let i = 1; i <= dirs.length; i++) folders.add(dirs.slice(0, i).join("/"));
  }
  return [...folders].sort((a, b) => a.split("/").length - b.split("/").length || (a < b ? -1 : 1));
}

/** 选择目录时，所有路径共享的第一段就是 vault 根目录名 */
export function vaultRoot(paths: string[]): string {
  const first = paths[0];
  if (!first || !first.includes("/")) return "";
  const root = first.split("/")[0]!;
  return paths.every((p) => p.startsWith(`${root}/`)) ? root : "";
}

function headingText(block: { content?: { text?: string }[] } | undefined): string {
  if (!block?.content) return "";
  return block.content.map((n) => n.text ?? "").join("").trim();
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
