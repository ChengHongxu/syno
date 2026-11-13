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
import type { Block, BlockTree, InlineNode, InputBlock } from "@syno/blocks";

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

/** 收集文档里所有 `((blockId))` 指向的块 ID */
function referencedBlockIds(tree: BlockTree): Set<string> {
  const ids = new Set<string>();
  const scan = (text: string) => {
    for (const m of text.matchAll(/\(\(([0-9A-HJKMNP-TV-Z]{26})\)\)/g)) ids.add(m[1]!);
  };
  for (const block of Object.values(tree.blocks)) {
    for (const node of block.content) if (node.text) scan(node.text);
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
      // 没有 src 的图片没有任何可还原的信息，写一行注释比写个坏链接诚实
      if (!src) {
        out.push(`${pad}<!-- 图片缺少 src -->\n\n`);
        return;
      }
      out.push(`${pad}![${alt.replace(/([[\]])/g, "\\$1")}](${src})\n\n`);
      return;
    }
    case "callout": {
      // Obsidian callout 语法：引用块首行是 [!tone]
      const tone = typeof block.props["tone"] === "string" ? block.props["tone"] : "note";
      const inner: string[] = [];
      renderBlocks(tree, block.children, 0, inner);
      out.push(`${pad}> [!${tone}]\n`);
      for (const line of inner.join("").trimEnd().split("\n")) out.push(`${pad}> ${line}\n`);
      out.push("\n");
      return;
    }
    case "toggle": {
      // Markdown 没有折叠块，用 Obsidian 也认的 <details>；摘要进 summary
      const summary = typeof block.props["summary"] === "string" ? block.props["summary"] : "";
      const inner: string[] = [];
      renderBlocks(tree, block.children, 0, inner);
      out.push(`${pad}<details${block.props["open"] === false ? "" : " open"}>\n`);
      out.push(`${pad}<summary>${summary || "折叠内容"}</summary>\n\n`);
      out.push(inner.join("").trim() + "\n\n");
      out.push(`${pad}</details>\n\n`);
      return;
    }
    case "table": {
      renderTable(tree, block, out);
      return;
    }
    default:
      // 未知块类型：把文字原样写出来，不丢内容
      out.push(`${pad}${escapeLineStart(inline)}\n\n`);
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

  out.push(`${pad(rowsText[0]!)}\n`);
  out.push(`| ${Array(width).fill("---").join(" | ")} |\n`);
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
    const text = node.text ?? "";
    const has = (name: string) => (node.marks ?? []).some((m) => markName(m) === name);
    const link = (node.marks ?? []).find((m) => markName(m) === "link");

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
      if (link) {
        const href = linkHref(link);
        piece = href ? `[${piece}](${href})` : piece;
      }
    }
    out += piece;
  }
  return out;
}

function markName(m: InlineNode["marks"] extends (infer T)[] | undefined ? T : never): string {
  return typeof m === "string" ? m : m.type;
}

function linkHref(m: unknown): string {
  if (typeof m === "string") return "";
  const attrs = (m as { attrs?: Record<string, unknown> }).attrs;
  const href = attrs?.["href"];
  return typeof href === "string" ? href : "";
}

/** 段落内的转义：只转义会被重新解析成标记的字符 */
function escapeInline(text: string): string {
  return text.replace(/([\\`*_[\]<>])/g, "\\$1");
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
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const { blocks } = parseBlocks(lines, 0, 0);
  return blocks;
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

    const line = raw.slice(indent);

    // 块 ID 注释：导出时挂上的，导入时不是内容。跳过，
    // 否则它会变成一段正文，且每次往返都多一条。
    if (/^<!--\s*b:[0-9A-HJKMNP-TV-Z]{26}\s*-->\s*$/.test(line.trim())) {
      i++;
      continue;
    }

    // 围栏代码块
    const fence = /^(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      const marker = fence[1]!;
      const lang = fence[2]!.trim();
      const body: string[] = [];
      i++;
      while (i < lines.length) {
        const l = lines[i]!;
        if (l.trim().startsWith(marker)) {
          i++;
          break;
        }
        body.push(l);
        i++;
      }
      blocks.push({
        type: "codeBlock",
        props: lang ? { language: lang } : {},
        content: body.length ? [{ type: "text", text: body.join("\n") }] : [],
      });
      continue;
    }

    // 分隔线（必须在列表判断之前：`---` 不能被当成列表项）
    if (/^(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      blocks.push({ type: "horizontalRule" });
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

    // 引用：连续 > 行合成一个 blockquote；首行是 [!tone] 则是 callout
    if (/^>\s?/.test(line)) {
      const inner: string[] = [];
      while (i < lines.length) {
        const l = lines[i]!;
        if (!/^\s*>\s?/.test(l)) break;
        inner.push(l.replace(/^\s*>\s?/, ""));
        i++;
      }
      const callout = /^\[!([a-zA-Z]+)\]\s*$/.exec(inner[0]!.trim());
      const nested = parseBlocks(callout ? inner.slice(1) : inner, 0, 0).blocks;
      blocks.push(
        callout
          ? { type: "callout", props: { tone: normalizeTone(callout[1]!) }, children: nested }
          : { type: "blockquote", children: nested },
      );
      continue;
    }

    // 折叠块：<details> … <summary>
    const details = /^<details(\s[^>]*)?>\s*$/i.exec(line);
    if (details) {
      // HTML 的折叠语义：没有 open 属性就是折叠状态
      const attrs = details[1] ?? "";
      const open = /(^|\s)open(\s|=|$)/i.test(attrs);
      const inner: string[] = [];
      i++;
      while (i < lines.length && !/^<\/details>\s*$/i.test(lines[i]!.trim())) {
        inner.push(lines[i]!.replace(new RegExp(`^ {0,${indent}}`), ""));
        i++;
      }
      i++; // 跳过 </details>
      let summary = "";
      if (inner.length > 0) {
        const s = /^<summary>(.*)<\/summary>\s*$/i.exec(inner[0]!.trim());
        if (s) {
          summary = s[1]!.trim();
          inner.shift();
        }
      }
      blocks.push({
        type: "toggle",
        props: { summary, open },
        children: parseBlocks(inner, 0, 0).blocks,
      });
      continue;
    }

    // 图片：独占一行的 ![alt](src)
    const image = /^!\[((?:\\.|[^\]])*)\]\((\S+?)\)\s*$/.exec(line);
    if (image) {
      blocks.push({
        type: "image",
        props: { src: image[2]!, alt: unescapeInline(image[1]!) },
      });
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

    // 段落：连续非空、非块标记的行合并，行尾两空格算软换行
    const para: InlineNode[] = [];
    while (i < lines.length) {
      const l = lines[i]!;
      if (l.trim() === "") break;
      const li = countIndent(l);
      if (li < minIndent) break;
      const text = l.slice(li);
      // 段落到下一个块标记为止；段落自身不能以块标记开头
      // 段落到下一个块标记为止；段落自身不能以块标记开头。
      // 表格要单独探一行分隔行，块 ID 注释也要单独认（它不是正文）。
      if (
        isBlockStart(text) ||
        /^<!--\s*b:[0-9A-HJKMNP-TV-Z]{26}\s*-->\s*$/.test(text.trim()) ||
        parseTable(lines, i, li)
      ) {
        break;
      }
      if (para.length > 0) para.push({ type: "hardBreak" });
      para.push(...parseInline(text.replace(/\s+$/, "")));
      i++;
    }
    if (para.length > 0) blocks.push({ type: "paragraph", content: para });
    else i++; // 防御：不认识的行走一步，避免死循环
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

/** 该行是否是一个块的开头（用于结束段落） */
function isBlockStart(line: string): boolean {
  return (
    /^(#{1,6})\s+/.test(line) ||
    /^(`{3,}|~{3,})/.test(line) ||
    /^>\s?/.test(line) ||
    /^<details(\s[^>]*)?>\s*$/i.test(line) ||
    /^!\[((?:\\.|[^\]])*)\]\((\S+?)\)\s*$/.test(line) ||
    /^([-*+]|\d+[.)])\s+/.test(line) ||
    /^(-{3,}|\*{3,}|_{3,})\s*$/.test(line)
  );
}

/** callout 的 tone 只认 schema 里的五种，其余归到 note */
function normalizeTone(raw: string): string {
  const tone = raw.toLowerCase();
  return ["note", "info", "warn", "danger", "success"].includes(tone) ? tone : "note";
}

function unescapeInline(text: string): string {
  return text.replace(/\\([\\`*_[\]<>|])/g, "$1");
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
  if (!sep || !/^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/.test(sep)) return null;

  const heads = splitRow(header);
  const aligns = splitRow(sep);
  if (heads.length === 0 || aligns.length !== heads.length) return null;

  const cell = (text: string): InputBlock => {
    const parts = text.split(/<br\s*\/?>/i);
    return {
      type: "tableCell",
      children: parts.map((p) => ({ type: "paragraph", content: parseInline(unescapeInline(p.trim())) })),
    };
  };
  const row = (cells: string[]): InputBlock => ({
    type: "tableRow",
    children: cells.map(cell),
  });

  const rows: InputBlock[] = [row(heads)];
  let i = start + 2;
  while (i < lines.length) {
    const l = lines[i]!;
    if (l.trim() === "" || !l.includes("|")) break;
    if (isBlockStart(l) && !l.trim().startsWith("|")) break;
    rows.push(row(splitRow(l)));
    i++;
  }

  return { block: { type: "table", children: rows }, next: i };
}

function countIndent(line: string): number {
  let n = 0;
  while (n < line.length && (line[n] === " " || line[n] === "\t")) n += line[n] === "\t" ? 2 : 1;
  return n;
}

/* ------------------------------ 内联解析 ------------------------------ */

/** Markdown 内联 → InlineNode[] */
export function parseInline(text: string): InlineNode[] {
  const out: InlineNode[] = [];
  let i = 0;
  let buffer = "";

  const flush = () => {
    if (buffer) {
      out.push({ type: "text", text: buffer });
      buffer = "";
    }
  };

  while (i < text.length) {
    const ch = text[i]!;

    // 反斜杠转义
    if (ch === "\\" && i + 1 < text.length) {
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
    }

    // 粗体 / 斜体 / 删除线
    const emphasis = matchEmphasis(text, i);
    if (emphasis) {
      flush();
      const inner = parseInline(emphasis.inner);
      out.push(...applyMark(inner, emphasis.mark));
      i = emphasis.end;
      continue;
    }

    // 链接 [text](href)
    if (ch === "[") {
      const link = matchLink(text, i);
      if (link) {
        flush();
        const inner = parseInline(link.text);
        out.push(...applyMark(inner, { type: "link", attrs: { href: link.href } }));
        i = link.end;
        continue;
      }
    }

    // 下划线 <u>...</u>
    if (text.startsWith("<u>", i)) {
      const close = text.indexOf("</u>", i + 3);
      if (close > 0) {
        flush();
        const inner = parseInline(text.slice(i + 3, close));
        out.push(...applyMark(inner, "underline"));
        i = close + 4;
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
function applyMark(nodes: InlineNode[], mark: MarkSpec): InlineNode[] {
  return nodes.map((n) =>
    n.type === "hardBreak"
      ? n
      : { ...n, marks: [...(n.marks ?? []), mark] as InlineNode["marks"] },
  );
}

function matchEmphasis(
  text: string,
  start: number,
): { inner: string; mark: MarkSpec; end: number } | null {
  // 顺序很重要：~~ 与 ** 都要先于单字符 * 判断
  const patterns: Array<{ token: string; mark: MarkSpec }> = [
    { token: "**", mark: "bold" },
    { token: "__", mark: "bold" },
    { token: "~~", mark: "strike" },
    { token: "*", mark: "italic" },
    { token: "_", mark: "italic" },
  ];
  for (const { token, mark } of patterns) {
    if (!text.startsWith(token, start)) continue;
    const from = start + token.length;
    if (from >= text.length) continue;
    const close = findClosing(text, token, from);
    if (close < 0) continue;
    const inner = text.slice(from, close);
    if (inner.trim() === "") continue;
    return { inner, mark, end: close + token.length };
  }
  return null;
}

/** 找配对的结束标记，跳过转义字符；不允许跨行 */
function findClosing(text: string, token: string, from: number): number {
  let i = from;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "\n") return -1;
    if (text.startsWith(token, i)) return i;
    i++;
  }
  return -1;
}

function matchLink(
  text: string,
  start: number,
): { text: string; href: string; end: number } | null {
  const close = text.indexOf("]", start + 1);
  if (close < 0) return null;
  if (text[close + 1] !== "(") return null;
  const hrefEnd = text.indexOf(")", close + 2);
  if (hrefEnd < 0) return null;
  return {
    text: text.slice(start + 1, close),
    href: text.slice(close + 2, hrefEnd).trim(),
    end: hrefEnd + 1,
  };
}
