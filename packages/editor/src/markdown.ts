/**
 * Markdown 编解码。
 *
 * 两个方向都必须是纯函数：导出只读块树，导入只产出 InputBlock[]，
 * 由 normalizeTree 统一发 ID 与作者。这样 Markdown 永远不会成为
 * 第二份真相 —— 它只是块树的一种投影，来回走一趟不丢结构。
 *
 * 有意支持的子集（与 schema 对齐，不多不少）：
 *   块：段落、标题 1-6、引用、无序/有序/任务列表、代码块、分隔线
 *   内联：粗体、斜体、删除线、行内代码、链接、下划线（HTML <u>）
 * 表格、图片、脚注不在当前 schema 里，遇到就按纯文本保留，不假装支持。
 */
import type { Block, BlockTree, InlineNode, InputBlock } from "@syno/blocks";

/* ============================== 导出 ============================== */

/** 块树 → Markdown 文本 */
export function treeToMarkdown(tree: BlockTree): string {
  const out: string[] = [];
  renderBlocks(tree, tree.root, 0, out);
  return out.join("").replace(/\n{3,}/g, "\n\n").trimEnd() + "\n";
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
    default:
      // 未知块类型：把文字原样写出来，不丢内容
      out.push(`${pad}${escapeLineStart(inline)}\n\n`);
  }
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

    // 引用：连续 > 行合成一个 blockquote
    if (/^>\s?/.test(line)) {
      const inner: string[] = [];
      while (i < lines.length) {
        const l = lines[i]!;
        if (!/^\s*>\s?/.test(l)) break;
        inner.push(l.replace(/^\s*>\s?/, ""));
        i++;
      }
      const nested = parseBlocks(inner, 0, 0).blocks;
      blocks.push({ type: "blockquote", children: nested });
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
      if (isBlockStart(text)) break;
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
    /^([-*+]|\d+[.)])\s+/.test(line) ||
    /^(-{3,}|\*{3,}|_{3,})\s*$/.test(line)
  );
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
