/**
 * Markdown 编解码。
 *
 * 两个方向都必须是纯函数：导出只读块树，导入只产出 InputBlock[]，
 * 由 normalizeTree 统一发 ID 与作者。这样 Markdown 永远不会成为
 * 第二份真相 —— 它只是块树的一种投影，来回走一趟不丢结构。
 *
 * 有意支持的子集（与 schema 对齐，不多不少）：
 *   块：段落、标题 1-6、引用、无序/有序/任务列表、代码块、分隔线、
 *       图片、表格（GFM 管道表）、强调块（Obsidian callout）、折叠块（details）
 *   内联：粗体、斜体、删除线、行内代码、链接、下划线（HTML <u>）
 * 脚注、嵌入块不在当前 schema 里，遇到就按纯文本保留，不假装支持。
 *
 * 这四类块是后补的，但必须补：镜像正是走 treeToMarkdown 落盘的，
 * 漏一种就等于该类型的文档在 vault 里变成空文件。
 */
import {
  isInlineDatabaseViewType,
  nodeRefBlockTarget,
  type Block,
  type BlockTree,
  type InlineNode,
  type InputBlock,
} from "@syno/blocks";
import { CALLOUT_TONES, DEFAULT_CALLOUT_ICON } from "./blocks/callout.js";
import { normalizeCodeLanguage } from "./blocks/code-block.js";
import { normalizeMathLatex } from "./blocks/math.js";
import { matchEmojiShortcode } from "./emoji.js";
import { defaultBlockRegistry } from "./block-registry.js";

export { normalizeMathLatex };

/* ============================== 导出 ============================== */

/**
 * 块 ID 导出档位（D 决议 §1.3）。块级引用 `((blockId))` 要靠它才能跨文档
 * 生效，但绝大多数文档没有块引用，往每块后面挂注释只会让 md 变脏。
 *   all        —— 每个根块都带，便于外部工具稳定引用
 *   referenced —— 只给被 `((id))` 引用到的块带（默认）
 *   none       —— 干净的标准 Markdown
 */
export type BlockIdExport = "all" | "referenced" | "none";

export interface MarkdownOptions {
  blockIds?: BlockIdExport;
}

/** 块树 → Markdown 文本 */
export function treeToMarkdown(tree: BlockTree, options: MarkdownOptions = {}): string {
  const tier = options.blockIds ?? "referenced";
  const referenced = tier === "referenced" ? referencedBlockIds(tree) : null;

  const out: string[] = [];
  for (const id of tree.root) {
    const block = tree.blocks[id];
    if (!block) continue;
    renderBlock(tree, block, 0, out);
    // 注释只挂在根块后面。挂在列表项或表格单元格里会破坏它们的语法，
    // 而块引用指向的本来也是根块。
    if (tier === "all" || (referenced && referenced.has(id))) {
      out.push(`<!-- b:${id} -->\n\n`);
    }
  }
  return out.join("").replace(/\n{3,}/g, "\n\n").trimEnd() + "\n";
}

/** 收集文档里所有 `((blockId))`、`/p/nodeId#blockId` 及 `embedBlock` 指向的块 ID */
function referencedBlockIds(tree: BlockTree): Set<string> {
  const ids = new Set<string>();
  const scan = (text: string) => {
    for (const m of text.matchAll(/\(\(([0-9A-HJKMNP-TV-Z]{26})\)\)/g)) ids.add(m[1]!);
  };
  for (const block of Object.values(tree.blocks)) {
    if (block.type === "embedBlock") {
      const bId = typeof block.props["targetBlockId"] === "string" ? block.props["targetBlockId"].trim() : "";
      if (bId) ids.add(bId);
      continue;
    }
    for (const node of block.content) {
      if (node.text) scan(node.text);
      for (const m of node.marks ?? []) {
        const href = linkHref(m);
        if (!href) continue;
        const parsed = nodeRefBlockTarget(href);
        if (parsed?.blockId) ids.add(parsed.blockId);
      }
    }
  }
  return ids;
}

function renderBlocks(tree: BlockTree, ids: string[], indent: number, out: string[]): void {
  for (const id of ids) {
    const block = tree.blocks[id];
    if (!block) continue;
    renderBlock(tree, block, indent, out);
  }
}

function renderBlock(tree: BlockTree, block: Block, indent: number, out: string[]): void {
  const pad = " ".repeat(indent);
  const inline = inlineToMarkdown(block.content);

  switch (block.type) {
    case "heading": {
      const level = clampLevel(block.props["level"]);
      out.push(`${pad}${"#".repeat(level)} ${inline}\n\n`);
      return;
    }
    case "paragraph":
      out.push(`${pad}${escapeLineStart(inline)}\n\n`);
      return;
    case "blockquote": {
      // 引用块内部可能还有列表、代码块，先渲染成独立文本再逐行加前缀
      const inner: string[] = [];
      renderBlocks(tree, block.children, 0, inner);
      const body = inner.join("").trimEnd().split("\n");
      for (const line of body) out.push(`${pad}> ${line}\n`);
      out.push("\n");
      return;
    }
    case "codeBlock": {
      const lang = typeof block.props["language"] === "string" ? block.props["language"] : "";
      // 代码块里的反引号不能转义，围栏长度按内容里最长反引号串决定
      const raw = block.content.map((n) => n.text ?? "").join("");
      const fence = "`".repeat(Math.max(3, longestBacktickRun(raw) + 1));
      out.push(`${pad}${fence}${lang}\n${raw}\n${pad}${fence}\n\n`);
      return;
    }
    case "horizontalRule":
      out.push(`${pad}---\n\n`);
      return;
    case "toc":
      out.push(`${pad}[TOC]\n\n`);
      return;
    case "bulletList":
    case "orderedList":
    case "taskList": {
      const start = block.type === "orderedList" ? Number(block.props["start"] ?? 1) : 1;
      block.children.forEach((childId, i) => {
        const item = tree.blocks[childId];
        if (!item) return;
        renderListItem(tree, item, block.type, start + i, indent, out);
      });
      out.push("\n");
      return;
    }
    case "image": {
      const src = typeof block.props["src"] === "string" ? block.props["src"] : "";
      const alt = typeof block.props["alt"] === "string" ? block.props["alt"] : "";
      const href = typeof block.props["href"] === "string" ? block.props["href"].trim() : "";
      const title = typeof block.props["title"] === "string" ? block.props["title"].trim() : "";
      const caption = typeof block.props["caption"] === "string" ? block.props["caption"].trim() : "";
      // 没有 src 的图片没有任何可还原的信息，写一行注释比写个坏链接诚实
      if (!src) {
        out.push(`${pad}<!-- 图片缺少 src -->\n\n`);
        return;
      }
      const escapedAlt = alt.replace(/([[\]])/g, "\\$1");
      if (href) {
        const linkTitle = title || caption;
        const linkTitleSuffix = linkTitle ? ` "${linkTitle.replace(/([\\"])/g, "\\$1")}"` : "";
        out.push(`${pad}[![${escapedAlt}](${linkDest(src)})](${linkDest(href)}${linkTitleSuffix})\n\n`);
        return;
      }
      const label = caption || title;
      const titleSuffix = label ? ` "${label.replace(/([\\"])/g, "\\$1")}"` : "";
      out.push(`${pad}![${escapedAlt}](${src}${titleSuffix})\n\n`);
      return;
    }
    case "callout": {
      // Obsidian callout 语法：引用块首行是 [!tone]（自定义图标时追加 [!tone] <icon>）
      const tone = typeof block.props["tone"] === "string" ? block.props["tone"] : "note";
      const icon = typeof block.props["icon"] === "string" ? block.props["icon"].trim() : "";
      const iconSuffix = icon && icon !== DEFAULT_CALLOUT_ICON ? ` ${icon}` : "";
      const inner: string[] = [];
      renderBlocks(tree, block.children, 0, inner);
      out.push(`${pad}> [!${tone}]${iconSuffix}\n`);
      for (const line of inner.join("").trimEnd().split("\n")) out.push(`${pad}> ${line}\n`);
      out.push("\n");
      return;
    }
    case "toggle": {
      // Markdown 没有折叠块，用 Obsidian 也认的 <details>；标题进 summary（含富文本时保格式），折叠标题带 data-level
      const summaryContent = block.props["summaryContent"];
      const summary =
        Array.isArray(summaryContent) && summaryContent.length > 0
          ? inlineToMarkdown(summaryContent as InlineNode[])
          : typeof block.props["summary"] === "string"
            ? block.props["summary"]
            : "";
      const rawLevel = Number(block.props["level"] ?? 0);
      const levelAttr = rawLevel === 1 || rawLevel === 2 || rawLevel === 3 ? ` data-level="${rawLevel}"` : "";
      const inner: string[] = [];
      renderBlocks(tree, block.children, 0, inner);
      out.push(`${pad}<details${block.props["open"] === false ? "" : " open"}${levelAttr}>\n`);
      out.push(`${pad}<summary>${summary || "折叠内容"}</summary>\n\n`);
      out.push(inner.join("").trim() + "\n\n");
      out.push(`${pad}</details>\n\n`);
      return;
    }
    case "columnList": {
      out.push(`${pad}:::columns\n`);
      for (const colId of block.children) {
        const col = tree.blocks[colId];
        if (!col || col.type !== "column") continue;
        const rawW = col.props["width"];
        const wAttr =
          typeof rawW === "number" && Number.isFinite(rawW) && rawW > 0 ? `{width="${rawW}"}` : "";
        out.push(`${pad}:::column${wAttr}\n`);
        const inner: string[] = [];
        renderBlocks(tree, col.children, 0, inner);
        const body = inner.join("").trimEnd();
        if (body) out.push(`${body}\n`);
        out.push(`${pad}:::\n`);
      }
      out.push(`${pad}:::\n\n`);
      return;
    }
    case "column": {
      // 独立渲染 column 时按子块展开
      renderBlocks(tree, block.children, indent, out);
      return;
    }
    case "mathBlock": {
      const latex = typeof block.props["latex"] === "string" ? block.props["latex"] : "";
      out.push(`${pad}$$\n${latex}\n${pad}$$\n\n`);
      return;
    }
    case "bookmark": {
      const url = typeof block.props["url"] === "string" ? block.props["url"] : "";
      const parts = [`url="${escapeDirectiveAttr(url)}"`];
      for (const key of ["title", "description", "favicon", "image"] as const) {
        const v = typeof block.props[key] === "string" ? block.props[key] : "";
        if (v) parts.push(`${key}="${escapeDirectiveAttr(v)}"`);
      }
      out.push(`${pad}::bookmark{${parts.join(" ")}}\n\n`);
      return;
    }
    case "fileBlock": {
      const fileId = typeof block.props["fileId"] === "string" ? block.props["fileId"] : "";
      const name = typeof block.props["name"] === "string" ? block.props["name"] : "";
      const rawSize = Number(block.props["size"] ?? 0);
      const size = Number.isFinite(rawSize) && rawSize >= 0 ? Math.floor(rawSize) : 0;
      const mimeType = typeof block.props["mimeType"] === "string" ? block.props["mimeType"] : "";
      const caption = typeof block.props["caption"] === "string" ? block.props["caption"] : "";
      const parts = [`fileId="${escapeDirectiveAttr(fileId)}"`];
      if (name) parts.push(`name="${escapeDirectiveAttr(name)}"`);
      if (size > 0) parts.push(`size="${size}"`);
      if (mimeType) parts.push(`mimeType="${escapeDirectiveAttr(mimeType)}"`);
      if (caption) parts.push(`caption="${escapeDirectiveAttr(caption)}"`);
      out.push(`${pad}::file{${parts.join(" ")}}\n\n`);
      return;
    }
    case "subpage": {
      const nodeId = typeof block.props["nodeId"] === "string" ? block.props["nodeId"] : "";
      const title = typeof block.props["title"] === "string" ? block.props["title"] : "";
      const icon = typeof block.props["icon"] === "string" ? block.props["icon"] : "";
      const parts = [`nodeId="${escapeDirectiveAttr(nodeId)}"`];
      if (title) parts.push(`title="${escapeDirectiveAttr(title)}"`);
      if (icon) parts.push(`icon="${escapeDirectiveAttr(icon)}"`);
      out.push(`${pad}::subpage{${parts.join(" ")}}\n\n`);
      return;
    }
    case "table": {
      renderTable(tree, block, out);
      return;
    }
    case "embedBlock": {
      const nId = typeof block.props["targetNodeId"] === "string" ? block.props["targetNodeId"].trim() : "";
      const bId = typeof block.props["targetBlockId"] === "string" ? block.props["targetBlockId"].trim() : "";
      if (nId && bId) {
        out.push(`${pad}![[p:${nId}#${bId}]]\n\n`);
      } else if (bId) {
        out.push(`${pad}![[#${bId}]]\n\n`);
      }
      return;
    }
    case "inlineDatabase": {
      const collectionId =
        typeof block.props["collectionId"] === "string" ? block.props["collectionId"].trim() : "";
      const viewType = isInlineDatabaseViewType(block.props["viewType"]) ? block.props["viewType"] : "table";
      const linked = block.props["linked"] === true;
      const parts = [
        `collectionId="${escapeDirectiveAttr(collectionId)}"`,
        `viewType="${viewType}"`,
        `linked="${linked ? "true" : "false"}"`,
      ];
      const vc = block.props["viewConfig"];
      if (vc && typeof vc === "object" && !Array.isArray(vc)) {
        try {
          parts.push(`viewConfig="${escapeDirectiveAttr(JSON.stringify(vc))}"`);
        } catch {
          // 忽略无法序列化的局部视图配置
        }
      }
      out.push(`${pad}::database{${parts.join(" ")}}\n\n`);
      return;
    }
    default: {
      const registeredMd = defaultBlockRegistry.toMarkdown(block, indent);
      if (registeredMd !== null) {
        out.push(registeredMd);
        return;
      }
      // 未知块类型：把文字原样写出来，不丢内容
      out.push(`${pad}${escapeLineStart(inline)}\n\n`);
    }
  }
}

/**
 * 表格写成 GFM 管道表。
 *
 * Markdown 的表格没有「表头之外的表头」，所以首行一律当表头 —— 这也是
 * 所有编辑器打开它时的共同理解。单元格里的多段内容用 `<br>` 连起来，
 * 比丢掉后面几段好。
 */
function renderTable(tree: BlockTree, table: Block, out: string[]): void {
  const rows = table.children.map((id) => tree.blocks[id]).filter((b): b is Block => Boolean(b));
  if (rows.length === 0) return;

  const rowsText = rows.map((row) => row.children.map((id) => cellText(tree, id)));
  const width = Math.max(1, ...rowsText.map((r) => r.length));
  const pad = (cells: string[]) => {
    const filled = [...cells, ...Array(Math.max(0, width - cells.length)).fill("")];
    return `| ${filled.join(" | ")} |`;
  };

  const headerRow = rows[0]!;
  const sepCells = Array.from({ length: width }, (_, colIdx) => {
    const cellId = headerRow.children[colIdx];
    const cell = cellId ? tree.blocks[cellId] : undefined;
    const align = cell?.props["align"];
    if (align === "center") return ":---:";
    if (align === "right") return "---:";
    if (align === "left") return ":---";
    return "---";
  });

  out.push(`${pad(rowsText[0]!)}\n`);
  out.push(`| ${sepCells.join(" | ")} |\n`);
  for (const cells of rowsText.slice(1)) out.push(`${pad(cells)}\n`);
  out.push("\n");
}

/** 单元格内容拍平成一行；`|` 必须转义，否则会把表格切错列 */
function cellText(tree: BlockTree, cellId: string): string {
  const cell = tree.blocks[cellId];
  if (!cell) return "";
  const parts: string[] = [];
  for (const childId of cell.children) {
    const child = tree.blocks[childId];
    if (!child || child.content.length === 0) continue;
    parts.push(inlineToMarkdown(child.content));
  }
  if (parts.length === 0) parts.push(inlineToMarkdown(cell.content));
  return parts
    .join("<br>")
    .replace(/\r?\n/g, " ")
    .replace(/(?<!\\)\|/g, "\\|");
}

function renderListItem(
  tree: BlockTree,
  item: Block,
  listType: string,
  ordinal: number,
  indent: number,
  out: string[],
): void {
  const pad = " ".repeat(indent);

  let marker: string;
  if (listType === "orderedList") marker = `${ordinal}. `;
  else if (listType === "taskList") marker = item.props["checked"] === true ? "- [x] " : "- [ ] ";
  else marker = "- ";

  // listItem/taskItem 的内容：第一个子块是段落，其余是嵌套块
  const [firstId, ...restIds] = item.children;
  const first = firstId ? tree.blocks[firstId] : undefined;
  const head = first ? inlineToMarkdown(first.content) : "";
  out.push(`${pad}${marker}${escapeLineStart(head)}\n`);

  // 剩余子块的缩进对齐到标记文字之后（marker 宽度）
  const childIndent = indent + marker.length;
  for (const id of restIds) {
    const child = tree.blocks[id];
    if (!child) continue;
    if (child.type === "bulletList" || child.type === "orderedList" || child.type === "taskList") {
      renderBlock(tree, child, childIndent, out);
    } else {
      renderBlock(tree, child, childIndent, out);
    }
  }
}

/** 内联节点 → Markdown。marks 里的代码段不参与其它转义。 */
function inlineToMarkdown(nodes: InlineNode[]): string {
  let out = "";
  for (const node of nodes) {
    if (node.type === "hardBreak") {
      out += "  \n";
      continue;
    }
    if (node.type === "inlineMath") {
      const latex = (node.latex ?? "").replace(/\r?\n/g, " ");
      out += `$${latex}$`;
      continue;
    }
    if (node.type === "mention") {
      const label = (node.label ?? "").trim() || "未命名页面";
      const id = (node.id ?? "").trim();
      out += id ? `[@${escapeInline(label)}](/p/${id})` : `@${escapeInline(label)}`;
      continue;
    }
    const text = node.text ?? "";
    const has = (name: string) => (node.marks ?? []).some((m) => markName(m) === name);
    const link = (node.marks ?? []).find((m) => markName(m) === "link");
    const highlight = (node.marks ?? []).find((m) => markName(m) === "highlight");

    let piece: string;
    if (has("code")) {
      // 代码 span 内的反引号用更长的围栏包住
      const ticks = "`".repeat(Math.max(1, longestBacktickRun(text) + 1));
      const pad = text.startsWith("`") || text.endsWith("`") ? " " : "";
      piece = `${ticks}${pad}${text}${pad}${ticks}`;
    } else {
      piece = escapeInline(text);
      if (has("bold")) piece = `**${piece}**`;
      if (has("italic")) piece = `*${piece}*`;
      if (has("strike")) piece = `~~${piece}~~`;
      if (has("underline")) piece = `<u>${piece}</u>`;
      if (has("subscript")) piece = `<sub>${piece}</sub>`;
      if (has("superscript")) piece = `<sup>${piece}</sup>`;
      if (highlight) {
        const color = markAttr(highlight, "color");
        piece = color ? `<mark data-color="${escapeHtmlAttr(color)}">${piece}</mark>` : `<mark>${piece}</mark>`;
      }
      // textStyle（文字颜色）在纯 Markdown 中安全降级为正文，不输出脏 HTML span
      if (link) {
        const href = linkHref(link);
        const title = markAttr(link, "title").trim();
        const titleSuffix = title ? ` "${title.replace(/([\\"])/g, "\\$1")}"` : "";
        piece = href ? `[${piece}](${linkDest(href)}${titleSuffix})` : piece;
      }
    }
    out += piece;
  }
  return out;
}

function markName(m: InlineNode["marks"] extends (infer T)[] | undefined ? T : never): string {
  return typeof m === "string" ? m : m.type;
}

function markAttr(m: unknown, key: string): string {
  if (typeof m === "string" || !m || typeof m !== "object") return "";
  const attrs = (m as { attrs?: Record<string, unknown> }).attrs;
  const val = attrs?.[key];
  return typeof val === "string" ? val : "";
}

function escapeHtmlAttr(raw: string): string {
  return raw.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function linkHref(m: unknown): string {
  return markAttr(m, "href");
}

/** 段落内的转义：只转义会被重新解析成标记的字符 */
function escapeInline(text: string): string {
  return text
    .replace(/([\\`*_[\]<>])/g, "\\$1")
    .replace(/&(?=#\d{1,7};|#[xX][0-9a-fA-F]{1,6};|[a-zA-Z][a-zA-Z0-9]{1,31};)/g, "\\&");
}

/** 链接地址含空白或括号不配平时用 <> 包住，否则重新解析会断在半路 */
function linkDest(href: string): string {
  return /[\s<>]/.test(href) || count(href, "(") !== count(href, ")") ? `<${href.replace(/[<>]/g, encodeURIComponent)}>` : href;
}

/** 行首的 #、-、+、>、数字加点会被当成块标记，转义掉 */
function escapeLineStart(text: string): string {
  return text.replace(/^([#>+\-]|\d+[.)])/, "\\$1");
}

function longestBacktickRun(text: string): number {
  let max = 0;
  for (const run of text.match(/`+/g) ?? []) max = Math.max(max, run.length);
  return max;
}

function clampLevel(value: unknown): number {
  const n = Number(value ?? 1);
  return Number.isFinite(n) ? Math.min(6, Math.max(1, Math.trunc(n))) : 1;
}

/* ============================== 导入 ============================== */

/**
 * Markdown 文本 → 嵌套 InputBlock[]。
 * 调用方交给 normalizeTree 后才会拿到 ID 与作者 —— 导入不决定身份。
 */
export function markdownToInput(markdown: string): InputBlock[] {
  return markdownToInputWithReport(markdown).blocks;
}

/**
 * 导入时被降级或按字面保留的写法。导入不会因为它们失败，
 * 但用户需要知道哪些地方和原文不一样、怎么改。同一类只报一条，带次数和首个例子。
 */
export interface MarkdownWarning {
  kind: MarkdownWarningKind;
  message: string;
  hint: string;
  count: number;
  /** 第一次出现处的原文片段 */
  sample?: string;
}

export type MarkdownWarningKind =
  | "inline-image"
  | "html"
  | "toc"
  | "footnote"
  | "unclosed-fence"
  | "unclosed-details";

const WARNING_TEXT: Record<MarkdownWarningKind, { message: string; hint: string }> = {
  "inline-image": {
    message: "夹在文字中间的图片导入成了指向图片的链接",
    hint: "把图片单独放一行（前后空一行），就会导入为图片块",
  },
  html: {
    message: "非白名单 HTML 标签或危险属性已按纯文本安全保留",
    hint: "仅安全解析 <a>、<img>、<b>/<strong>、<i>/<em>、<u>、<sub>、<sup>、<mark>、<code>、<s>/<del>、<br>、<details>/<summary>，其余标签或脚本协议不会执行",
  },
  toc: {
    message: "目录标记 [TOC] 不支持，按原样保留为文字",
    hint: "侧栏的大纲就是目录，可以删掉这一行",
  },
  footnote: {
    message: "脚注（[^1]）不支持，按原样保留为文字",
    hint: "改成正文里的括注，或在文末用列表列出注释",
  },
  "unclosed-fence": {
    message: "代码块缺少结束的 ```，它后面的内容全部进了代码块",
    hint: "在代码结束处补一行与开头相同的 ``` 或 ~~~",
  },
  "unclosed-details": {
    message: "<details> 缺少 </details>，它后面的内容全部进了折叠块",
    hint: "在折叠内容结束处补一行 </details>",
  },
};

/** 只在一次 markdownToInputWithReport 调用期间有值；为 null 时 warn 不记录 */
let warnings: Map<MarkdownWarningKind, MarkdownWarning> | null = null;

function warn(kind: MarkdownWarningKind, sample?: string): void {
  if (!warnings) return;
  const hit = warnings.get(kind);
  if (hit) {
    hit.count++;
    return;
  }
  const s = sample?.trim();
  warnings.set(kind, {
    kind,
    ...WARNING_TEXT[kind],
    count: 1,
    ...(s ? { sample: s.length > 60 ? `${s.slice(0, 60)}…` : s } : {}),
  });
}

/** 同 markdownToInput，另外报告哪些写法被降级或按字面保留 */
export function markdownToInputWithReport(markdown: string): {
  blocks: InputBlock[];
  warnings: MarkdownWarning[];
} {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  refDefs = collectRefDefs(lines);
  warnings = new Map();
  try {
    const blocks = parseBlocks(lines, 0, 0).blocks;
    return { blocks, warnings: [...warnings.values()] };
  } finally {
    refDefs = new Map();
    warnings = null;
  }
}

interface RefDef {
  href: string;
  title?: string;
}

/**
 * 引用式链接的定义 `[id]: url "title"`。定义可以写在使用之后，所以先扫一遍；
 * 定义行本身不是正文，就地清成空行。围栏代码块里的不算。
 * 只在一次 markdownToInput 调用期间有值，调用结束即清空。
 */
let refDefs = new Map<string, RefDef>();

/**
 * 容器块至少要有一个子块：单独一行 `>` 在 Markdown 里是合法的空引用，
 * 但 schema 里空容器投影不出来，整篇文档会打不开。补一个空段落。
 */
function orEmptyParagraph(blocks: InputBlock[]): InputBlock[] {
  return blocks.length > 0 ? blocks : [{ type: "paragraph", content: [] }];
}

function collectRefDefs(lines: string[]): Map<string, RefDef> {
  const defs = new Map<string, RefDef>();
  let fence: string | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const f = /^\s*(`{3,}|~{3,})/.exec(line);
    if (f) {
      if (fence === null) fence = f[1]!;
      else if (f[1]!.startsWith(fence)) fence = null;
      continue;
    }
    if (fence !== null) continue;
    const m = /^ {0,3}\[((?:\\.|[^\]\\])+)\]:\s*(<[^>]*>|\S+)(?:\s+(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|\(((?:\\.|[^)\\])*)\)))?\s*$/.exec(line);
    // [^1]: … 是脚注定义，不是链接定义，留在正文里
    if (!m || m[1]!.startsWith("^")) continue;
    const label = normalizeLabel(m[1]!);
    const dest = m[2]!.startsWith("<") ? m[2]!.slice(1, -1) : m[2]!;
    const rawTitle = m[3] ?? m[4] ?? m[5];
    const title = rawTitle ? unescapePunct(rawTitle) : undefined;
    if (!defs.has(label)) {
      defs.set(label, title ? { href: unescapePunct(dest), title } : { href: unescapePunct(dest) });
    }
    lines[i] = "";
  }
  return defs;
}

function normalizeLabel(label: string): string {
  return label.trim().replace(/\s+/g, " ").toLowerCase();
}

interface ParseResult {
  blocks: InputBlock[];
  next: number;
}

/**
 * 解析一段连续的块。
 * @param minIndent 列表嵌套时，子块要求的最小缩进；小于它的行属于上层
 */
function parseBlocks(lines: string[], start: number, minIndent: number): ParseResult {
  const blocks: InputBlock[] = [];
  let i = start;

  while (i < lines.length) {
    const raw = lines[i]!;
    if (raw.trim() === "") {
      i++;
      continue;
    }
    const indent = countIndent(raw);
    if (indent < minIndent) break;

    // 缩进代码块：比本层多缩进 4 格。不能打断段落，所以只在空行之后认
    if (indent >= minIndent + 4 && i > 0 && lines[i - 1]!.trim() === "") {
      const body: string[] = [];
      while (i < lines.length) {
        const l = lines[i]!;
        if (l.trim() !== "" && countIndent(l) < minIndent + 4) break;
        body.push(l.trim() === "" ? "" : stripColumns(l, minIndent + 4));
        i++;
      }
      while (body.length > 0 && body[body.length - 1] === "") body.pop();
      blocks.push({ type: "codeBlock", props: {}, content: [{ type: "text", text: body.join("\n") }] });
      continue;
    }

    const line = raw.slice(indent);

    // 块 ID 注释：导出时挂上的，导入时不是内容。跳过，
    // 否则它会变成一段正文，且每次往返都多一条。
    if (/^<!--\s*b:[0-9A-HJKMNP-TV-Z]{26}\s*-->\s*$/.test(line.trim())) {
      i++;
      continue;
    }

    // 统一扩展块注册表的单行 Markdown 投影（如 <!-- syno:queryView ... -->）
    const registeredBlock = defaultBlockRegistry.fromMarkdownLine(line);
    if (registeredBlock) {
      blocks.push(registeredBlock);
      i++;
      continue;
    }

    // 围栏代码块（math / katex 围栏按 mathBlock 公式块导入）
    const fence = /^(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      const marker = fence[1]!;
      const lang = fence[2]!.trim();
      const langToken = lang.split(/\s+/)[0] ?? "";
      const body: string[] = [];
      let closed = false;
      i++;
      while (i < lines.length) {
        const l = lines[i]!;
        if (l.trim().startsWith(marker)) {
          closed = true;
          i++;
          break;
        }
        body.push(l);
        i++;
      }
      if (!closed && body.some((l) => l.trim() !== "")) warn("unclosed-fence", line);
      if (/^(?:math|katex|latex|tex)$/i.test(langToken)) {
        blocks.push({
          type: "mathBlock",
          props: { latex: normalizeMathLatex(body.join("\n")) },
        });
      } else {
        const normalizedLang = lang ? normalizeCodeLanguage(langToken) || lang : "";
        const finalLang = lang && langToken.toLowerCase() === "mmd" ? normalizedLang : lang;
        blocks.push({
          type: "codeBlock",
          props: finalLang ? { language: finalLang } : {},
          content: body.length ? [{ type: "text", text: body.join("\n") }] : [],
        });
      }
      continue;
    }

    // 分隔线（必须在列表判断之前：`---` 不能被当成列表项）
    if (/^(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      blocks.push({ type: "horizontalRule" });
      i++;
      continue;
    }

    // 目录块：独立行 [TOC]（大小写不敏感）
    if (/^\[toc\]\s*$/i.test(line)) {
      blocks.push({ type: "toc" });
      i++;
      continue;
    }

    // 标题
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      blocks.push({
        type: "heading",
        props: { level: heading[1]!.length },
        content: parseInline(heading[2]!.trim()),
      });
      i++;
      continue;
    }

    // 引用：连续 > 行合成一个 blockquote；首行是 [!tone] 或 [!tone] <icon> 则是 callout
    if (/^>\s?/.test(line)) {
      const inner: string[] = [];
      while (i < lines.length) {
        const l = lines[i]!;
        if (!/^\s*>\s?/.test(l)) break;
        inner.push(l.replace(/^\s*>\s?/, ""));
        i++;
      }
      const callout = /^\[!([a-zA-Z]+)\](?:\s+(.+?))?\s*$/.exec(inner[0]!.trim());
      const nested = orEmptyParagraph(parseBlocks(callout ? inner.slice(1) : inner, 0, 0).blocks);
      if (callout) {
        const props: Record<string, unknown> = { tone: normalizeTone(callout[1]!) };
        const tail = callout[2]?.trim() ?? "";
        if (tail && !/\s/.test(tail) && [...tail].length <= 4 && !/^[A-Za-z0-9_-]+$/.test(tail)) {
          props["icon"] = tail;
        }
        blocks.push({ type: "callout", props, children: nested });
      } else {
        blocks.push({ type: "blockquote", children: nested });
      }
      continue;
    }

    // 折叠块：<details> … <summary>（支持 data-level="1|2|3" 折叠标题）
    const details = /^<details(\s[^>]*)?>\s*$/i.exec(line);
    if (details) {
      // HTML 的折叠语义：没有 open 属性就是折叠状态
      const attrs = details[1] ?? "";
      const open = /(^|\s)open(\s|=|$)/i.test(attrs);
      const levelMatch = /\bdata-level\s*=\s*["']?([1-3])["']?/i.exec(attrs);
      const level = levelMatch ? Number(levelMatch[1]) : 0;
      const inner: string[] = [];
      i++;
      while (i < lines.length && !/^<\/details>\s*$/i.test(lines[i]!.trim())) {
        inner.push(lines[i]!.replace(new RegExp(`^ {0,${indent}}`), ""));
        i++;
      }
      if (i >= lines.length) warn("unclosed-details", line);
      i++; // 跳过 </details>
      let summary = "";
      let summaryContent: InlineNode[] | undefined;
      if (inner.length > 0) {
        const s = /^<summary>(.*)<\/summary>\s*$/i.exec(inner[0]!.trim());
        if (s) {
          const rawSummary = s[1]!.trim();
          const parsed = rawSummary ? parseInline(rawSummary) : [];
          summary = parsed.map((n) => (n.type === "inlineMath" ? n.latex ?? "" : n.text ?? "")).join("");
          if (parsed.some((n) => n.type === "hardBreak" || n.type === "inlineMath" || (n.marks && n.marks.length > 0))) {
            summaryContent = parsed;
          }
          inner.shift();
        }
      }
      const toggleProps: Record<string, unknown> = summaryContent
        ? { summary, summaryContent, open }
        : { summary, open };
      if (level === 1 || level === 2 || level === 3) {
        toggleProps["level"] = level;
      }
      blocks.push({
        type: "toggle",
        props: toggleProps,
        children: orEmptyParagraph(parseBlocks(inner, 0, 0).blocks),
      });
      continue;
    }

    // 多栏分栏容器：:::columns ... :::column ... ::: ... :::
    if (/^:::columns\s*$/.test(line.trim())) {
      const parsedCols = parseColumnsBlock(lines, i, indent);
      blocks.push(parsedCols.block);
      i = parsedCols.next;
      continue;
    }

    // 块级数学公式：单行 $$E = mc^2$$ 或多行 $$ ... $$
    const singleMath = matchSingleLineMathBlock(line.trim());
    if (singleMath !== null) {
      blocks.push({ type: "mathBlock", props: { latex: singleMath } });
      i++;
      continue;
    }
    if (/^\$\$\s*$/.test(line.trim())) {
      const body: string[] = [];
      i++;
      while (i < lines.length && !/^\$\$\s*$/.test(lines[i]!.trim())) {
        body.push(lines[i]!.replace(new RegExp(`^ {0,${indent}}`), ""));
        i++;
      }
      if (i < lines.length) i++; // 跳过闭合 $$
      blocks.push({ type: "mathBlock", props: { latex: normalizeMathLatex(body.join("\n")) } });
      continue;
    }

    // 网页书签 / 文件附件 / 子页面指令块
    const bookmarkBlock = parseBookmarkDirective(line);
    if (bookmarkBlock) {
      blocks.push(bookmarkBlock);
      i++;
      continue;
    }
    const fileBlock = parseFileDirective(line);
    if (fileBlock) {
      blocks.push(fileBlock);
      i++;
      continue;
    }
    const subpageBlock = parseSubpageDirective(line);
    if (subpageBlock) {
      blocks.push(subpageBlock);
      i++;
      continue;
    }

    // 图片：独占一行的 ![alt](src) 或安全 HTML <img src="..." />
    const image = line.startsWith("![") ? matchLink(line, 1) : null;
    if (image && line.slice(image.end).trim() === "") {
      blocks.push(imageBlock(image));
      i++;
      continue;
    }
    const standaloneHtmlImg = parseStandaloneHtmlImage(line.trim(), true);
    if (standaloneHtmlImg) {
      blocks.push(standaloneHtmlImg);
      i++;
      continue;
    }

    // 同步块嵌入：![[p:<nodeId>#<blockId>]] 或 ![[#<blockId>]]
    const embedMatch = /^!\[\[(?:p:([A-Za-z0-9_-]{1,64}))?#([A-Za-z0-9_-]{1,64})\]\]\s*$/.exec(line.trim());
    if (embedMatch) {
      blocks.push({
        type: "embedBlock",
        props: {
          targetNodeId: embedMatch[1] ?? "",
          targetBlockId: embedMatch[2]!,
        },
      });
      i++;
      continue;
    }

    // 内联数据库 / 链接数据库视图：::database{collectionId="..." viewType="table" linked="false"}
    const inlineDb = parseInlineDatabaseDirective(line);
    if (inlineDb) {
      blocks.push(inlineDb);
      i++;
      continue;
    }

    // 表格：首行含未转义的 |，且下一行是分隔行
    const table = parseTable(lines, i, indent);
    if (table) {
      blocks.push(table.block);
      i = table.next;
      continue;
    }

    // 列表（无序 / 有序 / 任务）
    const listMarker = /^([-*+]|\d+[.)])\s+(.*)$/.exec(line);
    if (listMarker) {
      const { block, next } = parseList(lines, i, indent);
      blocks.push(block);
      i = next;
      continue;
    }

    // 段落：连续非空、非块标记的行合并，行与行之间算软换行
    const texts: string[] = [];
    let setext = 0;
    while (i < lines.length) {
      const l = lines[i]!;
      if (l.trim() === "") break;
      const li = countIndent(l);
      if (li < minIndent) break;
      const text = l.slice(li);
      // Setext 标题：段落下面一行全是 = 或 -，整段就是 1 / 2 级标题。
      // 必须先于块标记判断，否则 --- 会被当成分隔线
      if (texts.length > 0) {
        const under = /^ {0,3}(=+|-+)\s*$/.exec(l.slice(minIndent));
        if (under) {
          setext = under[1]![0] === "=" ? 1 : 2;
          i++;
          break;
        }
      }
      // 段落到下一个块标记为止；段落自身不能以块标记开头。
      // 表格要单独探一行分隔行，块 ID 注释也要单独认（它不是正文）。
      if (
        isBlockStart(text) ||
        /^<!--\s*b:[0-9A-HJKMNP-TV-Z]{26}\s*-->\s*$/.test(text.trim()) ||
        parseTable(lines, i, li)
      ) {
        break;
      }
      texts.push(text.replace(/\s+$/, ""));
      i++;
    }
    if (texts.length === 0) {
      // 防御：像块开头却没有分支认领的行（如 `![a](b))`），按普通段落收下，
      // 既避免死循环，也不悄悄丢掉内容
      blocks.push({ type: "paragraph", content: parseInline(line.trim()) });
      i++;
      continue;
    }
    if (setext) {
      blocks.push({ type: "heading", props: { level: setext }, content: parseInline(texts.join(" ")) });
      continue;
    }
    // 整段只有图片（徽章一排、或图片外面包一层链接）：拆成图片块。
    // 图片块没有链接属性，外层链接只能舍掉 —— 图比链接要紧
    const images = splitImages(texts.join(" "));
    if (images) {
      blocks.push(...images);
      continue;
    }
    const para: InlineNode[] = [];
    texts.forEach((t, k) => {
      if (k > 0) para.push({ type: "hardBreak" });
      // 行尾反斜杠是显式换行；末行的反斜杠后面没有行可换，按字面保留
      const hard = k < texts.length - 1 && /(^|[^\\])(\\\\)*\\$/.test(t);
      para.push(...parseInline(hard ? t.slice(0, -1) : t));
    });
    blocks.push({ type: "paragraph", content: para });
  }

  return { blocks, next: i };
}

/** 解析一个列表（同层所有项），返回列表块与下一行位置 */
function parseList(lines: string[], start: number, indent: number): { block: InputBlock; next: number } {
  const first = lines[start]!.slice(indent);
  const ordered = /^\d+[.)]\s+/.test(first);
  const task = /^[-*+]\s+\[[ xX]\]\s+/.test(first);
  const type = ordered ? "orderedList" : task ? "taskList" : "bulletList";

  const items: InputBlock[] = [];
  let startNumber = 1;
  let i = start;

  while (i < lines.length) {
    const raw = lines[i]!;
    if (raw.trim() === "") {
      // 空行后若缩进回到本层且仍是列表项，继续；否则列表结束
      const peek = lines[i + 1];
      if (peek === undefined) break;
      const pIndent = countIndent(peek);
      const pLine = peek.slice(pIndent);
      if (pIndent === indent && /^([-*+]|\d+[.)])\s+/.test(pLine)) {
        i++;
        continue;
      }
      break;
    }
    const li = countIndent(raw);
    if (li < indent) break;
    if (li > indent) break; // 更深的缩进属于上一个列表项的子内容
    const line = raw.slice(li);
    const m = /^([-*+]|\d+[.)])\s+(.*)$/.exec(line);
    if (!m) break;

    const marker = m[1]!;
    // 同一列表里出现不同类型的标记，视为列表结束
    const thisOrdered = /^\d/.test(marker);
    const thisTask = /^\[[ xX]\]\s/.test(m[2]!);
    if (thisOrdered !== ordered) break;
    if (!ordered && thisTask !== task) break;

    if (ordered && items.length === 0) startNumber = parseInt(marker, 10);

    let rest = m[2]!;
    let checked = false;
    const taskMark = /^\[([ xX])\]\s+/.exec(rest);
    if (taskMark) {
      checked = taskMark[1]!.toLowerCase() === "x";
      rest = rest.slice(taskMark[0].length);
    }

    i++;

    // 收集本项的续行：缩进更深的行，以及紧邻的非列表行
    const childLines: string[] = [];
    while (i < lines.length) {
      const l = lines[i]!;
      if (l.trim() === "") {
        const peek = lines[i + 1];
        if (peek === undefined) break;
        const pIndent = countIndent(peek);
        const pLine = peek.slice(pIndent);
        if (pIndent === indent && /^([-*+]|\d+[.)])\s+/.test(pLine)) break;
        if (pIndent <= indent) break;
        childLines.push("");
        i++;
        continue;
      }
      const ci = countIndent(l);
      if (ci <= indent) break;
      childLines.push(l.slice(Math.min(ci, indent + 2)));
      i++;
    }

    const children: InputBlock[] = [{ type: "paragraph", content: parseInline(rest) }];
    if (childLines.length > 0) {
      const nested = parseBlocks(childLines, 0, 0).blocks;
      children.push(...nested);
    }

    const item: InputBlock = { type: task ? "taskItem" : "listItem", children };
    if (task) item.props = { checked };
    items.push(item);
  }

  const block: InputBlock = { type, children: items };
  if (ordered && startNumber !== 1) block.props = { start: startNumber };
  return { block, next: i };
}

/** 识别独占一行的单行块级数学公式 `$$E = mc^2$$`，排除同行多个公式夹正文 */
function matchSingleLineMathBlock(trimmed: string): string | null {
  if (!trimmed.startsWith("$$") || !trimmed.endsWith("$$") || trimmed.length <= 4) return null;
  const inner = trimmed.slice(2, -2);
  if (/(?<!\\)\$\$/.test(inner)) return null;
  const latex = normalizeMathLatex(inner);
  return latex.length > 0 ? latex : null;
}

/** 该行是否是一个块的开头（用于结束段落） */
function isBlockStart(line: string): boolean {
  const trimmed = line.trim();
  return (
    /^(#{1,6})\s+/.test(line) ||
    /^(`{3,}|~{3,})/.test(line) ||
    /^>\s?/.test(line) ||
    /^<details(\s[^>]*)?>\s*$/i.test(line) ||
    /^!\[((?:\\.|[^\]])*)\]\((\S+?)\)\s*$/.test(line) ||
    parseStandaloneHtmlImage(trimmed, false) !== null ||
    /^!\[\[(?:p:([A-Za-z0-9_-]{1,64}))?#([A-Za-z0-9_-]{1,64})\]\]\s*$/.test(trimmed) ||
    /^::database\{.*\}\s*$/.test(trimmed) ||
    /^::(?:bookmark|file|subpage)\{.*\}\s*$/.test(trimmed) ||
    /^:::columns\s*$/.test(trimmed) ||
    /^\$\$\s*$/.test(trimmed) ||
    matchSingleLineMathBlock(trimmed) !== null ||
    /^\[toc\]\s*$/i.test(trimmed) ||
    /^([-*+]|\d+[.)])\s+/.test(line) ||
    /^(-{3,}|\*{3,}|_{3,})\s*$/.test(line) ||
    defaultBlockRegistry.isMarkdownStart(trimmed)
  );
}

/** callout 的 tone 只认 schema 里的合法色调，其余归到 note */
function normalizeTone(raw: string): string {
  const tone = raw.toLowerCase();
  return (CALLOUT_TONES as readonly string[]).includes(tone) ? tone : "note";
}

function escapeDirectiveAttr(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\r?\n/g, " ");
}

function unescapeDirectiveAttr(value: string): string {
  return value.replace(/\\(["\\])/g, "$1");
}

function parseDirectiveAttrs(body: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRe = /([A-Za-z][A-Za-z0-9_-]*)\s*=\s*(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|([^\s}]+))/g;
  let match: RegExpExecArray | null;
  while ((match = attrRe.exec(body)) !== null) {
    const key = match[1]!;
    const rawVal = match[2] ?? match[3] ?? match[4] ?? "";
    attrs[key] = match[2] !== undefined || match[3] !== undefined ? unescapeDirectiveAttr(rawVal) : rawVal;
  }
  return attrs;
}

function parseInlineDatabaseDirective(rawLine: string): InputBlock | null {
  const m = /^::database\{(.*)\}\s*$/.exec(rawLine.trim());
  if (!m) return null;
  const attrs = parseDirectiveAttrs(m[1]!);

  const props: Record<string, unknown> = {
    collectionId: (attrs["collectionId"] ?? "").trim(),
    viewType: isInlineDatabaseViewType(attrs["viewType"]) ? attrs["viewType"] : "table",
    linked: attrs["linked"] === "true",
  };
  if (attrs["viewConfig"]) {
    try {
      const parsed = JSON.parse(attrs["viewConfig"]);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        props["viewConfig"] = parsed as Record<string, unknown>;
      }
    } catch {
      // 忽略损坏的 viewConfig JSON，不破坏整行解析
    }
  }
  return { type: "inlineDatabase", props };
}

function parseBookmarkDirective(rawLine: string): InputBlock | null {
  const m = /^::bookmark\{(.*)\}\s*$/.exec(rawLine.trim());
  if (!m) return null;
  const attrs = parseDirectiveAttrs(m[1]!);
  return {
    type: "bookmark",
    props: {
      url: attrs["url"] ?? "",
      title: attrs["title"] ?? "",
      description: attrs["description"] ?? "",
      favicon: attrs["favicon"] ?? "",
      image: attrs["image"] ?? "",
    },
  };
}

function parseFileDirective(rawLine: string): InputBlock | null {
  const m = /^::file\{(.*)\}\s*$/.exec(rawLine.trim());
  if (!m) return null;
  const attrs = parseDirectiveAttrs(m[1]!);
  const rawSize = Number(attrs["size"] ?? 0);
  const size = Number.isFinite(rawSize) && rawSize >= 0 ? Math.floor(rawSize) : 0;
  return {
    type: "fileBlock",
    props: {
      fileId: attrs["fileId"] ?? "",
      name: attrs["name"] ?? "",
      size,
      mimeType: attrs["mimeType"] ?? "",
      caption: attrs["caption"] ?? "",
    },
  };
}

function parseSubpageDirective(rawLine: string): InputBlock | null {
  const m = /^::subpage\{(.*)\}\s*$/.exec(rawLine.trim());
  if (!m) return null;
  const attrs = parseDirectiveAttrs(m[1]!);
  return {
    type: "subpage",
    props: {
      nodeId: attrs["nodeId"] ?? "",
      title: attrs["title"] ?? "",
      icon: attrs["icon"] ?? "",
    },
  };
}

/**
 * 解析 :::columns ... :::column ... ::: ... ::: 多栏布局。
 * 同时兼容每栏独立闭合 `:::` 与简写（下一个 `:::column` 自动闭合上一栏）。
 */
function parseColumnsBlock(
  lines: string[],
  start: number,
  indent: number,
): { block: InputBlock; next: number } {
  const stripIndentRe = new RegExp(`^ {0,${indent}}`);
  let i = start + 1; // 跳过 :::columns
  const columns: InputBlock[] = [];

  let currentColProps: Record<string, unknown> | null = null;
  let currentColLines: string[] = [];
  let nestedDepth = 0;

  const flushColumn = () => {
    if (currentColProps === null) return;
    const children = orEmptyParagraph(parseBlocks(currentColLines, 0, 0).blocks);
    columns.push({
      type: "column",
      ...(Object.keys(currentColProps).length > 0 ? { props: currentColProps } : {}),
      children,
    });
    currentColProps = null;
    currentColLines = [];
  };

  while (i < lines.length) {
    const raw = lines[i]!;
    const stripped = raw.replace(stripIndentRe, "");
    const trimmed = stripped.trim();

    if (nestedDepth > 0) {
      if (/^:::[a-z]/i.test(trimmed)) nestedDepth++;
      else if (/^:::\s*$/.test(trimmed)) nestedDepth--;
      currentColLines.push(stripped);
      i++;
      continue;
    }

    if (/^:::columns\s*$/.test(trimmed)) {
      if (currentColProps === null) {
        currentColProps = {};
      }
      nestedDepth++;
      currentColLines.push(stripped);
      i++;
      continue;
    }

    const colMatch = /^:::column(?:\{(.*)\})?\s*$/.exec(trimmed);
    if (colMatch) {
      flushColumn();
      const props: Record<string, unknown> = {};
      if (colMatch[1]) {
        const attrs = parseDirectiveAttrs(colMatch[1]);
        if (attrs["width"] !== undefined) {
          const w = Number(attrs["width"]);
          if (Number.isFinite(w) && w > 0) props["width"] = w;
        }
      }
      currentColProps = props;
      currentColLines = [];
      i++;
      continue;
    }

    if (/^:::\s*$/.test(trimmed)) {
      if (currentColProps !== null) {
        flushColumn();
        i++;
        // 若是简写形式（单个闭合 ::: 且下一行不是 :::column 也不是 :::），直接结束 columns
        const peek = lines[i]?.replace(stripIndentRe, "").trim() ?? "";
        if (peek !== "" && !/^:::column(?:\{.*\})?\s*$/.test(peek) && !/^:::\s*$/.test(peek)) {
          break;
        }
        continue;
      }
      // 没有打开的 column，这个 ::: 闭合外层 :::columns
      i++;
      break;
    }

    if (currentColProps !== null) {
      currentColLines.push(stripped);
    } else if (trimmed !== "") {
      // 容错：:::columns 内部未写 :::column 直接写了正文
      currentColProps = {};
      currentColLines.push(stripped);
    }
    i++;
  }

  flushColumn();
  if (columns.length === 0) {
    columns.push({ type: "column", children: [{ type: "paragraph", content: [] }] });
  }
  return {
    block: { type: "columnList", children: columns },
    next: i,
  };
}

/** 按未转义的 | 切一行；首尾的空段来自表格边框，不是单元格 */
function splitRow(line: string): string[] {
  const cells: string[] = [];
  let buffer = "";
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (ch === "\\" && line[i + 1] === "|") {
      buffer += "\\|"; // 保留转义，交给内联解析还原
      i++;
      continue;
    }
    if (ch === "|") {
      cells.push(buffer);
      buffer = "";
      continue;
    }
    buffer += ch;
  }
  cells.push(buffer);

  const trimmed = line.trim();
  if (trimmed.startsWith("|")) cells.shift();
  if (trimmed.endsWith("|") && cells.length > 0) cells.pop();
  return cells.map((c) => c.trim());
}

type TableColumnAlign = "left" | "center" | "right" | null;

function parseColumnAlign(sepCell: string): TableColumnAlign {
  const t = sepCell.trim();
  const left = t.startsWith(":");
  const right = t.endsWith(":");
  if (left && right) return "center";
  if (right) return "right";
  if (left) return "left";
  return null;
}

/**
 * GFM 管道表 → 表格块。
 *
 * 判定必须同时看两行：只有首行有 |、下一行不是分隔行的话，那更可能是
 * 一段写着竖线的正文。认错会把段落拆成一张单行表，比不识别更糟。
 */
function parseTable(lines: string[], start: number, indent: number): { block: InputBlock; next: number } | null {
  const header = lines[start]!;
  if (indent > 0 || !header.includes("|")) return null;
  const sep = lines[start + 1];
  if (!sep || !/^\s*\|?\s*:?-{1,}:?\s*(\|\s*:?-{1,}:?\s*)*\|?\s*$/.test(sep)) return null;

  const heads = splitRow(header);
  const aligns = splitRow(sep);
  if (heads.length === 0 || aligns.length !== heads.length) return null;
  // 单列表格若分隔行没有管道符，要求至少 3 个连字符避免误判
  if (aligns.length === 1 && !sep.includes("|") && !/^:?-{3,}:?$/.test(sep.trim())) return null;

  const colCount = heads.length;
  const colAligns: TableColumnAlign[] = aligns.map(parseColumnAlign);

  const buildCell = (text: string, cellType: "tableHeader" | "tableCell", colIdx: number): InputBlock => {
    const parts = text.split(/<br\s*\/?>/i);
    const align = colAligns[colIdx] ?? null;
    const cellBlock: InputBlock = {
      type: cellType,
      children: parts.map((p) => ({ type: "paragraph", content: parseInline(p.trim().replace(/\\\|/g, "|")) })),
    };
    if (align) cellBlock.props = { align };
    return cellBlock;
  };

  const buildRow = (rawCells: string[], isHeader: boolean): InputBlock => {
    const cellType = isHeader ? "tableHeader" : "tableCell";
    const normalized = Array.from({ length: colCount }, (_, idx) => rawCells[idx] ?? "");
    return {
      type: "tableRow",
      children: normalized.map((text, colIdx) => buildCell(text, cellType, colIdx)),
    };
  };

  const rows: InputBlock[] = [buildRow(heads, true)];
  let i = start + 2;
  while (i < lines.length) {
    const l = lines[i]!;
    if (l.trim() === "" || !l.includes("|")) break;
    if (isBlockStart(l) && !l.trim().startsWith("|")) break;
    rows.push(buildRow(splitRow(l), false));
    i++;
  }

  return { block: { type: "table", children: rows }, next: i };
}

function countIndent(line: string): number {
  let n = 0;
  while (n < line.length && (line[n] === " " || line[n] === "\t")) n += line[n] === "\t" ? 2 : 1;
  return n;
}

/** 去掉行首 cols 列的缩进（按 countIndent 的列宽算），多出来的空白属于内容 */
function stripColumns(line: string, cols: number): string {
  let n = 0;
  let k = 0;
  while (k < line.length && n < cols && (line[k] === " " || line[k] === "\t")) {
    n += line[k] === "\t" ? 2 : 1;
    k++;
  }
  return line.slice(k);
}

/**
 * 一段文字若只由图片组成（可以被链接包着，之间只有空白），返回图片块；
 * 否则返回 null，交给正文处理。
 */
function splitImages(text: string): InputBlock[] | null {
  const blocks: InputBlock[] = [];
  let i = 0;
  while (i < text.length) {
    if (/\s/.test(text[i]!)) {
      i++;
      continue;
    }
    let img: LinkMatch | null = null;
    if (text[i] === "!") img = matchLink(text, i + 1);
    else if (text[i] === "[") {
      // [![alt](src "imgTitle")](href "linkTitle") 或引用式 [![alt](src)][id]：链接文字本身必须恰好是一张图
      const outer = matchLink(text, i) ?? matchRefLink(text, i);
      if (outer && outer.text.startsWith("!")) {
        const inner = matchLink(outer.text, 1);
        if (inner && inner.end === outer.text.length) {
          const safeHref = outer.href && isSafeLinkHref(outer.href) ? outer.href : undefined;
          const title = outer.title || inner.title || undefined;
          blocks.push({
            type: "image",
            props: {
              src: inner.href,
              alt: unescapePunct(inner.text),
              ...(safeHref ? { href: safeHref } : {}),
              ...(title ? { title } : {}),
            },
          });
          i = outer.end;
          continue;
        }
      }
      return null;
    } else if (text[i] === "<") {
      const open = parseHtmlOpenTag(text, i);
      if (open && open.name === "img") {
        const imgBlock = htmlTagToImageBlock(open, false);
        if (!imgBlock) return null;
        blocks.push(imgBlock);
        i = open.end;
        continue;
      }
      if (open && open.name === "a") {
        const closing = findClosingTag(text, "a", open.end);
        if (closing) {
          const innerTrimmed = text.slice(open.end, closing.contentEnd).trim();
          const innerImg = parseStandaloneHtmlImage(innerTrimmed, false);
          if (innerImg) {
            const rawHref = open.attrs["href"];
            const href = rawHref !== undefined ? decodeHtmlEntities(rawHref).trim() : "";
            const linkTitle = decodeHtmlEntities(open.attrs["title"] ?? "").trim();
            const imgTitle = typeof innerImg.props?.["title"] === "string" ? innerImg.props["title"] : "";
            const title = linkTitle || imgTitle;
            const props: Record<string, unknown> = { ...(innerImg.props ?? {}) };
            if (href && isSafeLinkHref(href)) props["href"] = href;
            if (title) props["title"] = title;
            blocks.push({ ...innerImg, props });
            i = closing.tagEnd;
            continue;
          }
        }
      }
      return null;
    }
    if (!img) return null;
    blocks.push(imageBlock(img));
    i = img.end;
  }
  return blocks.length > 0 ? blocks : null;
}

function imageBlock(m: LinkMatch): InputBlock {
  return {
    type: "image",
    props: {
      src: m.href,
      alt: unescapePunct(m.text),
      ...(m.title ? { caption: m.title } : {}),
    },
  };
}

/** CommonMark：反斜杠只转义 ASCII 标点，其余情况按字面保留 */
const ASCII_PUNCT = /[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/;

function unescapePunct(text: string): string {
  return text.replace(/\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/g, "$1");
}

/**
 * HTML 实体。只收常用的一批：完整表两千多项，放进编辑器包不划算；
 * 不认识的实体按字面保留，不会丢字。
 */
const ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ",
  copy: "©", reg: "®", trade: "™", hellip: "…", mdash: "—", ndash: "–",
  lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”", laquo: "«", raquo: "»",
  middot: "·", bull: "•", deg: "°", plusmn: "±", times: "×", divide: "÷",
  sup1: "¹", sup2: "²", sup3: "³", frac14: "¼", frac12: "½", frac34: "¾",
  iexcl: "¡", iquest: "¿", cent: "¢", pound: "£", yen: "¥", euro: "€", curren: "¤",
  sect: "§", para: "¶", uml: "¨", macr: "¯", acute: "´", cedil: "¸",
  brvbar: "¦", not: "¬", shy: "­", ordf: "ª", ordm: "º", micro: "µ",
  larr: "←", rarr: "→", uarr: "↑", darr: "↓", harr: "↔",
  le: "≤", ge: "≥", ne: "≠", asymp: "≈", infin: "∞",
};

const ENTITY_RE = /^&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([a-zA-Z][a-zA-Z0-9]{1,31}));/;

/** 从 start 处匹配一个实体，返回解码后的字符与结束位置 */
function matchEntity(text: string, start: number): { value: string; end: number } | null {
  const m = ENTITY_RE.exec(text.slice(start));
  if (!m) return null;
  let value: string | undefined;
  if (m[3] !== undefined) value = ENTITIES[m[3]];
  else {
    const code = m[1] !== undefined ? parseInt(m[1], 10) : parseInt(m[2]!, 16);
    value = code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "�";
  }
  return value === undefined ? null : { value, end: start + m[0].length };
}

/** 解码字符串中的常见 HTML 实体（供 <code> 内容与 HTML 属性值复用） */
function decodeHtmlEntities(raw: string): string {
  if (!raw.includes("&")) return raw;
  let out = "";
  let i = 0;
  while (i < raw.length) {
    if (raw[i] === "&") {
      const entity = matchEntity(raw, i);
      if (entity) {
        out += entity.value;
        i = entity.end;
        continue;
      }
    }
    out += raw[i]!;
    i++;
  }
  return out;
}

interface ParsedHtmlTag {
  name: string;
  attrs: Record<string, string>;
  hasEventAttr: boolean;
  selfClosing: boolean;
  end: number;
  raw: string;
}

/** 线性解析 HTML 开始/自闭合标签，支持引号内含 `<`/`>` 且无回溯风险 */
function parseHtmlOpenTag(text: string, start: number): ParsedHtmlTag | null {
  if (text[start] !== "<") return null;
  const nameMatch = /^<([a-zA-Z][a-zA-Z0-9-]*)/.exec(text.slice(start));
  if (!nameMatch) return null;
  const name = nameMatch[1]!.toLowerCase();
  let i = start + nameMatch[0].length;
  const afterName = text[i];
  if (afterName !== undefined && !/[\s/>]/.test(afterName)) return null;

  const attrs: Record<string, string> = {};
  let hasEventAttr = false;

  while (i < text.length) {
    while (i < text.length && /\s/.test(text[i]!)) i++;
    if (i >= text.length) return null;

    if (text[i] === ">") {
      return { name, attrs, hasEventAttr, selfClosing: false, end: i + 1, raw: text.slice(start, i + 1) };
    }
    if (text[i] === "/" && text[i + 1] === ">") {
      return { name, attrs, hasEventAttr, selfClosing: true, end: i + 2, raw: text.slice(start, i + 2) };
    }
    if (text[i] === "<") return null;

    const attrNameStart = i;
    while (i < text.length && !/[\s=/>"'<]/.test(text[i]!)) i++;
    if (i === attrNameStart) return null;
    const attrName = text.slice(attrNameStart, i).toLowerCase();
    if (/^on[a-z]+$/.test(attrName)) hasEventAttr = true;

    while (i < text.length && /\s/.test(text[i]!)) i++;
    let attrVal = "";
    if (text[i] === "=") {
      i++;
      while (i < text.length && /\s/.test(text[i]!)) i++;
      if (i >= text.length) return null;
      const quote = text[i];
      if (quote === '"' || quote === "'") {
        i++;
        const valStart = i;
        const closeQuote = text.indexOf(quote, i);
        if (closeQuote < 0) return null;
        attrVal = text.slice(valStart, closeQuote);
        i = closeQuote + 1;
      } else {
        const valStart = i;
        while (i < text.length && !/[\s>]/.test(text[i]!)) {
          if (text[i] === "/" && text[i + 1] === ">") break;
          i++;
        }
        attrVal = text.slice(valStart, i);
      }
    }
    attrs[attrName] = attrVal;
  }
  return null;
}

/** 按标签嵌套深度寻找匹配的闭合标签 `</tagName>`（大小写不敏感） */
function findClosingTag(
  text: string,
  tagName: string,
  from: number,
): { contentEnd: number; tagEnd: number } | null {
  const lower = tagName.toLowerCase();
  let depth = 1;
  let i = from;
  while (i < text.length) {
    const nextLt = text.indexOf("<", i);
    if (nextLt < 0) return null;
    if (text[nextLt + 1] === "/") {
      const closeMatch = /^<\/([a-zA-Z][a-zA-Z0-9-]*)\s*>/.exec(text.slice(nextLt));
      if (closeMatch && closeMatch[1]!.toLowerCase() === lower) {
        depth--;
        if (depth === 0) {
          return { contentEnd: nextLt, tagEnd: nextLt + closeMatch[0].length };
        }
        i = nextLt + closeMatch[0].length;
        continue;
      }
    } else {
      const nestedOpen = parseHtmlOpenTag(text, nextLt);
      if (nestedOpen) {
        if (nestedOpen.name === lower && !nestedOpen.selfClosing) depth++;
        i = nestedOpen.end;
        continue;
      }
    }
    i = nextLt + 1;
  }
  return null;
}

/** 校验 `<a href>` 安全协议：允许 http/https/mailto/#/根相对/普通相对路径，拒绝 javascript:/vbscript:/data: */
function isSafeLinkHref(raw: string): boolean {
  const decoded = decodeHtmlEntities(raw).trim();
  if (!decoded) return false;
  const compact = decoded.replace(/[\u0000- \u007f]+/g, "");
  if (!compact) return false;
  if (/^(?:https?:\/\/|mailto:)/i.test(compact)) return true;
  if (compact.startsWith("#")) return true;
  if (compact.startsWith("/") && !compact.startsWith("//")) return true;
  if (compact.startsWith("//")) return false;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/i.test(compact)) return false;
  return true;
}

/** 校验 `<img src>` 安全地址：允许 http/https/根相对/普通相对路径与安全位图 base64，严禁 javascript: 与 data:image/svg+xml */
function isSafeImageSrc(raw: string): boolean {
  const decoded = decodeHtmlEntities(raw).trim();
  if (!decoded) return false;
  const compact = decoded.replace(/[\u0000- \u007f]+/g, "");
  if (!compact) return false;
  if (/^https?:\/\//i.test(compact)) return true;
  if (/^data:/i.test(compact)) {
    return /^data:image\/(?:png|jpeg|jpg|gif|webp);base64,[A-Za-z0-9+/=]+$/i.test(compact);
  }
  if (compact.startsWith("/") && !compact.startsWith("//")) return true;
  if (compact.startsWith("//")) return false;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/i.test(compact)) return false;
  return true;
}

function isSafeCssColor(raw: string): boolean {
  const v = raw.trim();
  if (!v || v.length > 64) return false;
  return (
    /^#[0-9a-fA-F]{3,8}$/.test(v) ||
    /^(?:rgb|rgba|hsl|hsla)\(\s*[0-9.,%\s/]+\s*\)$/i.test(v) ||
    /^[a-zA-Z]{3,20}$/.test(v) ||
    /^var\(--[a-zA-Z0-9_-]+\)$/.test(v)
  );
}

function extractMarkColor(attrs: Record<string, string>): string | null {
  const dataColor = decodeHtmlEntities(attrs["data-color"] ?? "").trim();
  if (dataColor && isSafeCssColor(dataColor)) return dataColor;
  const style = decodeHtmlEntities(attrs["style"] ?? "");
  const bgMatch = /(?:^|;)\s*background(?:-color)?\s*:\s*([^;]+)/i.exec(style);
  const bgColor = bgMatch?.[1]?.trim() ?? "";
  if (bgColor && isSafeCssColor(bgColor)) return bgColor;
  return null;
}

function htmlTagToImageBlock(tag: ParsedHtmlTag, recordEventWarning: boolean): InputBlock | null {
  if (tag.name !== "img") return null;
  const src = decodeHtmlEntities(tag.attrs["src"] ?? "").trim();
  if (!isSafeImageSrc(src)) return null;
  if (recordEventWarning && tag.hasEventAttr) warn("html", tag.raw);
  const alt = decodeHtmlEntities(tag.attrs["alt"] ?? "");
  const title = decodeHtmlEntities(tag.attrs["title"] ?? "").trim();
  return {
    type: "image",
    props: {
      src,
      alt,
      ...(title ? { title } : {}),
    },
  };
}

function parseStandaloneHtmlImage(trimmed: string, recordEventWarning: boolean): InputBlock | null {
  if (!trimmed.startsWith("<")) return null;
  const tag = parseHtmlOpenTag(trimmed, 0);
  if (!tag || tag.name !== "img" || tag.end !== trimmed.length) return null;
  return htmlTagToImageBlock(tag, recordEventWarning);
}

const PAIRED_HTML_MARK_TAGS: Record<string, string> = {
  b: "bold",
  strong: "bold",
  i: "italic",
  em: "italic",
  u: "underline",
  s: "strike",
  del: "strike",
  sub: "subscript",
  sup: "superscript",
};

const DANGEROUS_RAW_HTML_TAGS = new Set(["script", "style", "iframe", "svg", "object", "embed"]);

/* ------------------------------ 内联解析 ------------------------------ */

/**
 * Markdown 内联 → InlineNode[]
 * @param inLink 正在解析链接文字：里面不再认自动链接，免得一段字挂两个 link mark
 */
export function parseInline(text: string, inLink = false): InlineNode[] {
  const out: InlineNode[] = [];
  let i = 0;
  let buffer = "";

  const flush = () => {
    if (buffer) {
      out.push({ type: "text", text: buffer });
      buffer = "";
    }
  };
  const pushLink = (label: InlineNode[], href: string, title?: string) => {
    flush();
    // [x]() 这种空地址点了没去处，只留文字
    if (!href) {
      out.push(...label);
      return;
    }
    const attrs: Record<string, unknown> = title ? { href, title } : { href };
    out.push(...applyMark(label, { type: "link", attrs }));
  };

  while (i < text.length) {
    const ch = text[i]!;

    // 反斜杠转义：只对 ASCII 标点生效，\sqrt 这类按字面保留
    if (ch === "\\" && i + 1 < text.length && ASCII_PUNCT.test(text[i + 1]!)) {
      buffer += text[i + 1]!;
      i += 2;
      continue;
    }

    // 行内代码
    if (ch === "`") {
      const run = /^`+/.exec(text.slice(i))![0];
      const close = text.indexOf(run, i + run.length);
      if (close > 0) {
        flush();
        let code = text.slice(i + run.length, close);
        // 首尾各一个空格是围栏补白，不是内容
        if (code.startsWith(" ") && code.endsWith(" ") && code.trim() !== "") code = code.slice(1, -1);
        out.push({ type: "text", text: code, marks: ["code"] });
        i = close + run.length;
        continue;
      }
      // 没有配对的反引号串整段按字面，免得后面的 ` 被拆开再配
      buffer += run;
      i += run.length;
      continue;
    }

    // HTML 实体：&copy; &#169; &#xA9;
    if (ch === "&") {
      const entity = matchEntity(text, i);
      if (entity) {
        buffer += entity.value;
        i = entity.end;
        continue;
      }
    }

    // 自动链接 <https://…> / <a@b.c>
    if (ch === "<") {
      const auto = /^<([a-zA-Z][a-zA-Z0-9+.-]{1,31}:[^\s<>]*|[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+)>/.exec(
        text.slice(i),
      );
      if (auto) {
        const target = auto[1]!;
        const href = target.includes(":") ? target : `mailto:${target}`;
        if (inLink) buffer += target;
        else pushLink([{ type: "text", text: target }], href);
        i += auto[0].length;
        continue;
      }
    }

    // GFM 裸链接：https://… / www.… / 邮箱，必须在词首；跟在 =" 后面是 HTML 属性，不算
    if (!inLink && !/[\p{L}\p{N}._+\-="']/u.test(text[i - 1] ?? "")) {
      const bare = matchBareLink(text, i);
      if (bare) {
        pushLink([{ type: "text", text: bare.text }], bare.href);
        i = bare.end;
        continue;
      }
    }

    // 粗体 / 斜体 / 删除线
    const emphasis = matchEmphasis(text, i);
    if (emphasis) {
      flush();
      let inner = parseInline(emphasis.inner, inLink);
      for (const mark of emphasis.marks) inner = applyMark(inner, mark);
      out.push(...inner);
      i = emphasis.end;
      continue;
    }

    // 行内图片：正文里放不下图片块，退成指向图片的链接，文字用 alt
    if (ch === "!" && text[i + 1] === "[") {
      const img = matchLink(text, i + 1);
      if (img) {
        warn("inline-image", text.slice(i, img.end));
        const alt = unescapePunct(img.text) || img.href;
        if (inLink) buffer += alt;
        else pushLink([{ type: "text", text: alt }], img.href, img.title);
        i = img.end;
        continue;
      }
    }

    // 链接 [text](href "title") / [text][id] / [text][] / [id]
    if (ch === "[") {
      if (text[i + 1] === "^") warn("footnote", text.slice(i, text.indexOf("]", i) + 1 || undefined));
      const link = matchLink(text, i) ?? matchRefLink(text, i);
      if (link) {
        const label = parseInline(link.text, true);
        if (inLink) out.push(...(flush(), label));
        else pushLink(label, link.href, link.title);
        i = link.end;
        continue;
      }
    }

    // 安全白名单内联 HTML 标签、危险标签转义与注释
    if (ch === "<") {
      // HTML 注释按字面保留并记一条提示
      if (text.startsWith("<!--", i)) {
        const closeComment = text.indexOf("-->", i + 4);
        const end = closeComment >= 0 ? closeComment + 3 : i + 4;
        warn("html", "<!--");
        buffer += text.slice(i, end);
        i = end;
        continue;
      }

      // 孤立闭合标签（如 </div>）按字面保留，不重复计数
      const strayClose = /^<\/[a-zA-Z][a-zA-Z0-9-]*\s*>/.exec(text.slice(i));
      if (strayClose) {
        buffer += strayClose[0];
        i += strayClose[0].length;
        continue;
      }

      const openTag = parseHtmlOpenTag(text, i);
      if (openTag) {
        // 1. 换行标签：<br> / <br/> / <br />
        if (openTag.name === "br") {
          if (openTag.hasEventAttr) warn("html", openTag.raw);
          flush();
          out.push({ type: "hardBreak" });
          i = openTag.end;
          continue;
        }

        // 2. 行内图片：<img src="..." alt="..." title="..." />
        if (openTag.name === "img") {
          const src = decodeHtmlEntities(openTag.attrs["src"] ?? "").trim();
          if (!src || !isSafeImageSrc(src)) {
            warn("html", openTag.raw);
            buffer += openTag.raw;
            i = openTag.end;
            continue;
          }
          if (openTag.hasEventAttr) warn("html", openTag.raw);
          warn("inline-image", openTag.raw);
          const alt = decodeHtmlEntities(openTag.attrs["alt"] ?? "");
          const title = decodeHtmlEntities(openTag.attrs["title"] ?? "").trim();
          if (isSafeLinkHref(src) && !inLink) {
            pushLink([{ type: "text", text: alt || src }], src, title || undefined);
          } else {
            buffer += alt || "[图片]";
          }
          i = openTag.end;
          continue;
        }

        // 3. 安全链接：<a href="..." [title="..."]>inner</a>
        if (openTag.name === "a" && !openTag.selfClosing) {
          const closing = findClosingTag(text, "a", openTag.end);
          if (closing) {
            const rawHref = openTag.attrs["href"];
            const href = rawHref !== undefined ? decodeHtmlEntities(rawHref).trim() : "";
            if (href && !isSafeLinkHref(href)) {
              // 危险协议（如 javascript: / vbscript: / data:）：绝不生成 link mark，整段按纯文本安全保留并提示
              warn("html", openTag.raw);
              buffer += text.slice(i, closing.tagEnd);
              i = closing.tagEnd;
              continue;
            }
            if (openTag.hasEventAttr) warn("html", openTag.raw);
            flush();
            const inner = parseInline(text.slice(openTag.end, closing.contentEnd), true);
            const title = decodeHtmlEntities(openTag.attrs["title"] ?? "").trim();
            if (href && !inLink) {
              const linkAttrs: Record<string, unknown> = title ? { href, title } : { href };
              out.push(...applyMark(inner, { type: "link", attrs: linkAttrs }));
            } else {
              out.push(...inner);
            }
            i = closing.tagEnd;
            continue;
          }
        }

        // 4. 行内代码：<code>...</code>（仅解码常见 HTML 实体，不递归解析内联标记）
        if (openTag.name === "code" && !openTag.selfClosing) {
          const closing = findClosingTag(text, "code", openTag.end);
          if (closing) {
            if (openTag.hasEventAttr) warn("html", openTag.raw);
            flush();
            const decoded = decodeHtmlEntities(text.slice(openTag.end, closing.contentEnd));
            if (decoded.length > 0) {
              out.push({ type: "text", text: decoded, marks: ["code"] });
            }
            i = closing.tagEnd;
            continue;
          }
        }

        // 5. 高亮：<mark>...</mark> / <mark data-color="..."> / <mark style="background-color:...">
        if (openTag.name === "mark" && !openTag.selfClosing) {
          const closing = findClosingTag(text, "mark", openTag.end);
          if (closing) {
            if (openTag.hasEventAttr) warn("html", openTag.raw);
            flush();
            const inner = parseInline(text.slice(openTag.end, closing.contentEnd), inLink);
            const color = extractMarkColor(openTag.attrs);
            const mark: MarkSpec = color ? { type: "highlight", attrs: { color } } : "highlight";
            out.push(...applyMark(inner, mark));
            i = closing.tagEnd;
            continue;
          }
        }

        // 6. 白名单成对样式标签：<b> / <strong> / <i> / <em> / <u> / <s> / <del> / <sub> / <sup>
        const simpleMark = PAIRED_HTML_MARK_TAGS[openTag.name];
        if (simpleMark && !openTag.selfClosing) {
          const closing = findClosingTag(text, openTag.name, openTag.end);
          if (closing) {
            if (openTag.hasEventAttr) warn("html", openTag.raw);
            flush();
            const inner = parseInline(text.slice(openTag.end, closing.contentEnd), inLink);
            out.push(...applyMark(inner, simpleMark));
            i = closing.tagEnd;
            continue;
          }
        }

        // 6.5. 语义缩写标签：<abbr title="...">inner</abbr> —— 展开内部行内内容，不残留裸标签
        if (openTag.name === "abbr" && !openTag.selfClosing) {
          const closing = findClosingTag(text, "abbr", openTag.end);
          if (closing) {
            if (openTag.hasEventAttr) warn("html", openTag.raw);
            flush();
            const inner = parseInline(text.slice(openTag.end, closing.contentEnd), inLink);
            out.push(...inner);
            i = closing.tagEnd;
            continue;
          }
        }

        // 7. 危险或非白名单标签：绝不解释执行，整段按纯文本安全保留并记录汇总提示
        warn("html", openTag.raw);
        if (DANGEROUS_RAW_HTML_TAGS.has(openTag.name) && !openTag.selfClosing) {
          const closing = findClosingTag(text, openTag.name, openTag.end);
          if (closing) {
            buffer += text.slice(i, closing.tagEnd);
            i = closing.tagEnd;
            continue;
          }
        }
        buffer += openTag.raw;
        i = openTag.end;
        continue;
      }
    } else if (ch === "$" && text[i + 1] === "$") {
      // 行内双美元公式 $$...$$ → inlineMath（不跨行、内容非空，内部 _ * 不当强调解析）
      let close = -1;
      for (let j = i + 2; j < text.length - 1; j++) {
        if (text[j] === "\\") {
          j++;
          continue;
        }
        if (text[j] === "\n") break;
        if (text[j] === "$" && text[j + 1] === "$") {
          close = j;
          break;
        }
      }
      if (close > i + 2) {
        const latex = normalizeMathLatex(text.slice(i + 2, close));
        if (latex.length > 0) {
          flush();
          out.push({ type: "inlineMath", latex });
          i = close + 2;
          continue;
        }
      }
      buffer += "$$";
      i += 2;
      continue;
    } else if (ch === "$" && text[i + 1] !== undefined && text[i + 1] !== "$" && !/\s/.test(text[i + 1]!)) {
      // 行内数学公式：$...$（非空、首尾不贴空格、不跨行）
      let end = -1;
      for (let j = i + 1; j < text.length; j++) {
        if (text[j] === "\\") {
          j++;
          continue;
        }
        if (text[j] === "\n") break;
        if (text[j] === "$") {
          if (text[j + 1] === "$") break;
          if (j > i + 1 && !/\s/.test(text[j - 1]!)) {
            end = j;
          }
          break;
        }
      }
      if (end > i + 1) {
        const latex = normalizeMathLatex(text.slice(i + 1, end));
        if (latex.length > 0) {
          flush();
          out.push({ type: "inlineMath", latex });
          i = end + 1;
          continue;
        }
      }
    } else if (ch === ":") {
      // 标准 Emoji 短代码：仅在普通正文段中替换已知短代码，避开行内代码、链接地址、公式与反斜杠转义
      const emoji = matchEmojiShortcode(text, i);
      if (emoji) {
        buffer += emoji.char;
        i = emoji.end;
        continue;
      }
    }

    buffer += ch;
    i++;
  }

  flush();
  return out;
}

type MarkSpec = string | { type: string; attrs: Record<string, unknown> };

/** 给一组内联节点追加一个 mark（不改原数组） */
/**
 * 给一段内联加 mark。schema 里 code 排斥其他所有 mark（`**`x`**` 叠出来的
 * bold+code 投影时会报错），所以遇到行内代码：链接保留、代码样式让位，
 * 免得丢掉地址；粗体、斜体这类只是样式，让给代码。
 */
function applyMark(nodes: InlineNode[], mark: MarkSpec): InlineNode[] {
  const targetName = typeof mark === "string" ? mark : mark.type;
  return nodes.map((n) => {
    if (n.type === "hardBreak") return n;
    const marks = (n.marks ?? []) as MarkSpec[];
    if (marks.includes("code")) {
      if (typeof mark === "string" || mark.type !== "link") return n;
      return { ...n, marks: [...marks.filter((m) => m !== "code"), mark] as InlineNode["marks"] };
    }
    if (marks.some((m) => (typeof m === "string" ? m : m.type) === targetName)) return n;
    if (
      (targetName === "subscript" && marks.some((m) => (typeof m === "string" ? m : m.type) === "superscript")) ||
      (targetName === "superscript" && marks.some((m) => (typeof m === "string" ? m : m.type) === "subscript"))
    ) {
      return n;
    }
    return { ...n, marks: [...marks, mark] as InlineNode["marks"] };
  });
}

type EmphasisMatch = { inner: string; marks: MarkSpec[]; end: number };

function matchEmphasis(text: string, start: number): EmphasisMatch | null {
  // 长的先试：*** 先于 **，** 先于 *
  const patterns: Array<{ token: string; marks: MarkSpec[] }> = [
    { token: "***", marks: ["bold", "italic"] },
    { token: "___", marks: ["bold", "italic"] },
    { token: "**", marks: ["bold"] },
    { token: "__", marks: ["bold"] },
    { token: "~~", marks: ["strike"] },
    { token: "*", marks: ["italic"] },
    { token: "_", marks: ["italic"] },
  ];
  for (const { token, marks } of patterns) {
    if (!text.startsWith(token, start)) continue;
    const from = start + token.length;
    // 开标记后紧跟空白不算；_ 在词中间（snake_case）也不算
    if (from >= text.length || /\s/.test(text[from]!)) continue;
    if (token[0] === "_" && isWordChar(text[start - 1])) continue;
    const close = findClosing(text, token, from);
    if (close < 0) continue;
    return { inner: text.slice(from, close), marks, end: close + token.length };
  }
  return null;
}

function isWordChar(ch: string | undefined): boolean {
  return ch !== undefined && /[\p{L}\p{N}]/u.test(ch);
}

/**
 * 找配对的结束标记：跳过转义和行内代码；不允许跨行。
 * 结束处的同字符串长度必须恰好等于标记长度，`*a **b** c*` 里的 ** 不会被单 * 配走。
 */
function findClosing(text: string, token: string, from: number): number {
  const mark = token[0]!;
  let i = from;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "\n") return -1;
    if (ch === "`") {
      const run = /^`+/.exec(text.slice(i))![0];
      const close = text.indexOf(run, i + run.length);
      i = close > 0 ? close + run.length : i + run.length;
      continue;
    }
    if (ch === mark) {
      let runEnd = i;
      while (text[runEnd] === mark) runEnd++;
      const ok =
        runEnd - i === token.length &&
        !/\s/.test(text[i - 1]!) &&
        !(mark === "_" && isWordChar(text[runEnd]));
      if (ok) return i;
      i = runEnd;
      continue;
    }
    i++;
  }
  return -1;
}

type LinkMatch = { text: string; href: string; title?: string; end: number };

/** 从 start 处的 [ 找配对的 ]，允许嵌套与转义；返回 ] 的位置 */
function matchBracket(text: string, start: number): number {
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === "\\") {
      i++;
      continue;
    }
    if (ch === "[") depth++;
    else if (ch === "]" && --depth === 0) return i;
  }
  return -1;
}

/** [text](dest "title")：dest 可用 <> 包起来，括号需配平；title 供图片 caption 复用 */
function matchLink(text: string, start: number): LinkMatch | null {
  const close = matchBracket(text, start);
  if (close < 0 || text[close + 1] !== "(") return null;
  let i = close + 2;
  const skipSpace = () => {
    while (i < text.length && /\s/.test(text[i]!)) i++;
  };

  skipSpace();
  let dest = "";
  if (text[i] === "<") {
    const end = text.indexOf(">", i + 1);
    if (end < 0) return null;
    dest = text.slice(i + 1, end);
    if (/[<\n]/.test(dest)) return null;
    i = end + 1;
  } else {
    let depth = 0;
    const begin = i;
    while (i < text.length) {
      const ch = text[i]!;
      if (ch === "\\" && i + 1 < text.length) {
        i += 2;
        continue;
      }
      if (/\s/.test(ch)) break;
      if (ch === "(") depth++;
      else if (ch === ")") {
        if (depth === 0) break;
        depth--;
      }
      i++;
    }
    if (depth !== 0) return null;
    dest = text.slice(begin, i);
  }

  const beforeTitle = i;
  skipSpace();
  let title: string | undefined;
  const opener = text[i];
  if (i > beforeTitle && (opener === '"' || opener === "'" || opener === "(")) {
    const closer = opener === "(" ? ")" : opener;
    const titleStart = ++i;
    while (i < text.length && text[i] !== closer) i += text[i] === "\\" ? 2 : 1;
    if (i >= text.length) return null;
    title = unescapePunct(text.slice(titleStart, i));
    i++;
    skipSpace();
  }
  if (text[i] !== ")") return null;
  return {
    text: text.slice(start + 1, close),
    href: unescapePunct(dest),
    ...(title ? { title } : {}),
    end: i + 1,
  };
}

/** 引用链接 [text][id] / [text][] / [id]，只认文中定义过的标签 */
function matchRefLink(text: string, start: number): LinkMatch | null {
  const close = matchBracket(text, start);
  if (close < 0) return null;
  const label = text.slice(start + 1, close);
  if (text[close + 1] === "[") {
    const end = text.indexOf("]", close + 2);
    if (end < 0) return null;
    const id = text.slice(close + 2, end);
    if (id.includes("[")) return null;
    const def = refDefs.get(normalizeLabel(id || label));
    return def === undefined
      ? null
      : { text: label, href: def.href, ...(def.title ? { title: def.title } : {}), end: end + 1 };
  }
  const def = refDefs.get(normalizeLabel(label));
  return def === undefined
    ? null
    : { text: label, href: def.href, ...(def.title ? { title: def.title } : {}), end: close + 1 };
}

// 裸链接遇到空白、<、全角标点即止，中文句子里的网址不会吞掉后面的逗号
const BARE_URL_RE = /(?:https?:\/\/|www\.)[^\s<　-〿＀-￯]+/y;
const BARE_EMAIL_RE = /[a-zA-Z0-9._+-]+@[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)+/y;

/** GFM 自动链接扩展：https://…、www.…、邮箱 */
function matchBareLink(text: string, start: number): { text: string; href: string; end: number } | null {
  BARE_URL_RE.lastIndex = start;
  const url = BARE_URL_RE.exec(text);
  if (url) {
    let t = url[0];
    // 句末标点不算网址；右括号只在没配对时去掉
    for (;;) {
      if (/[?!.,:*_~'"]$/.test(t)) t = t.slice(0, -1);
      else if (t.endsWith(")") && count(t, "(") < count(t, ")")) t = t.slice(0, -1);
      else break;
    }
    const host = t.replace(/^https?:\/\//, "");
    if (!/^[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*\.?[a-zA-Z0-9_-]*/.test(host) || host === "" || host === "www.") return null;
    return { text: t, href: t.startsWith("www.") ? `http://${t}` : t, end: start + t.length };
  }
  BARE_EMAIL_RE.lastIndex = start;
  const email = BARE_EMAIL_RE.exec(text);
  if (email) {
    const t = email[0].replace(/\.+$/, "");
    if (/[-_]$/.test(t)) return null;
    return { text: t, href: `mailto:${t}`, end: start + t.length };
  }
  return null;
}

function count(text: string, ch: string): number {
  return text.split(ch).length - 1;
}
