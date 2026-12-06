/**
 * 顶级块安全互转（Turn into）。
 *
 * 旧版 BlockActionMenu 对非列表节点直接调用 setNodeMarkup，在容器块
 * （blockquote / callout / toggle / list）与文本块（paragraph / heading / codeBlock）
 * 互转时违背 ProseMirror content 表达式而抛出 RangeError。
 *
 * 本模块统一通过提取内联/段落内容并构造符合目标 schema 的新节点，再用
 * replaceWith 原地替换并保留 blockId / author / lastEdit，保证任意两类块
 * 互转均 0 RangeError 且文本内容不丢失。
 */
import { Fragment, type Node as PMNode, type Schema } from "@tiptap/pm/model";
import { TextSelection, type EditorState, type Transaction } from "@tiptap/pm/state";
import { BLOCK_AUTHOR, BLOCK_ID, BLOCK_LAST_EDIT, DEFAULT_CALLOUT_ICON, findBlockById } from "@syno/editor";

export type BlockTransformTarget =
  | "paragraph"
  | "heading1"
  | "heading2"
  | "heading3"
  | "bulletList"
  | "orderedList"
  | "taskList"
  | "toggle"
  | "blockquote"
  | "callout"
  | "codeBlock";

export interface BlockTransformOption {
  id: BlockTransformTarget;
  label: string;
  shortLabel: string;
  keywords: string;
}

export const BLOCK_TRANSFORM_OPTIONS: readonly BlockTransformOption[] = [
  { id: "paragraph", label: "正文", shortLabel: "正文", keywords: "text paragraph p 正文 文本 段落" },
  { id: "heading1", label: "一级标题", shortLabel: "标题 1", keywords: "h1 heading1 heading 一级标题 标题1 大标题" },
  { id: "heading2", label: "二级标题", shortLabel: "标题 2", keywords: "h2 heading2 heading 二级标题 标题2 中标题" },
  { id: "heading3", label: "三级标题", shortLabel: "标题 3", keywords: "h3 heading3 heading 三级标题 标题3 小标题" },
  { id: "bulletList", label: "无序列表", shortLabel: "无序列表", keywords: "bullet ul list 无序列表 列表" },
  { id: "orderedList", label: "有序列表", shortLabel: "有序列表", keywords: "ordered ol number list 有序列表 编号列表" },
  { id: "taskList", label: "待办列表", shortLabel: "待办", keywords: "todo task checkbox checklist 待办 任务列表" },
  { id: "toggle", label: "折叠块", shortLabel: "折叠块", keywords: "toggle collapse details 折叠块 折叠列表" },
  { id: "blockquote", label: "引用", shortLabel: "引用", keywords: "quote blockquote 引用" },
  { id: "callout", label: "强调块", shortLabel: "强调块", keywords: "callout alert note tip 强调块 提示框" },
  { id: "codeBlock", label: "代码块", shortLabel: "代码块", keywords: "code codeblock pre 代码块 代码" },
] as const;

export function getBlockTargetType(node: PMNode | null | undefined): BlockTransformTarget | null {
  if (!node) return null;
  switch (node.type.name) {
    case "paragraph":
      return "paragraph";
    case "heading": {
      const level = Number(node.attrs["level"] ?? 1);
      if (level === 2) return "heading2";
      if (level === 3) return "heading3";
      return "heading1";
    }
    case "bulletList":
      return "bulletList";
    case "orderedList":
      return "orderedList";
    case "taskList":
      return "taskList";
    case "toggle":
      return "toggle";
    case "blockquote":
      return "blockquote";
    case "callout":
      return "callout";
    case "codeBlock":
      return "codeBlock";
    default:
      return null;
  }
}

function paragraphFromText(text: string, schema: Schema): PMNode {
  const paragraphType = schema.nodes["paragraph"]!;
  const hardBreakType = schema.nodes["hardBreak"];
  if (!text) return paragraphType.create();
  if (!text.includes("\n") || !hardBreakType) {
    return paragraphType.create(null, schema.text(text));
  }
  const lines = text.split("\n");
  const nodes: PMNode[] = [];
  lines.forEach((line, idx) => {
    if (idx > 0) nodes.push(hardBreakType.create());
    if (line.length > 0) nodes.push(schema.text(line));
  });
  return paragraphType.create(null, nodes);
}

/**
 * 从任意块节点提取出等价的段落序列（保留行内 marks）。
 * 折叠块会同时保留 toggleTitle 与非空正文；代码块会把纯文本安全转为段落。
 */
function extractParagraphs(node: PMNode, schema: Schema): PMNode[] {
  const paragraphType = schema.nodes["paragraph"]!;
  const out: PMNode[] = [];

  const collect = (cur: PMNode) => {
    if (cur.type.name === "codeBlock") {
      const raw = cur.textContent;
      if (raw.length > 0) {
        for (const line of raw.split("\n")) {
          out.push(line ? paragraphType.create(null, schema.text(line)) : paragraphType.create());
        }
      } else {
        out.push(paragraphType.create());
      }
      return;
    }

    if (cur.type.name === "toggle") {
      cur.forEach((child) => {
        if (child.type.name === "toggleTitle") {
          out.push(paragraphType.create(null, child.content));
        } else {
          collect(child);
        }
      });
      return;
    }

    if (cur.isTextblock) {
      out.push(paragraphType.create(null, cur.content));
      return;
    }

    if (cur.childCount > 0) {
      cur.forEach((child) => collect(child));
      return;
    }

    // 原子块（如 image / horizontalRule / embedBlock）提取 alt 或空段
    const fallback = typeof cur.attrs["alt"] === "string" ? cur.attrs["alt"] : "";
    out.push(paragraphFromText(fallback, schema));
  };

  collect(node);

  // 如果存在非空段落，去掉仅用于占位的尾随空段落（例如 toggleTitle 有字但正文是空段）
  const nonEmpty = out.filter((p) => p.content.size > 0);
  if (nonEmpty.length > 0) return nonEmpty;
  return out.length > 0 ? [out[0]!] : [paragraphType.create()];
}

/** 将多个段落合成为单个文本块的内联 Fragment（段间用 hardBreak 拼接） */
function mergeParagraphsToInline(paragraphs: PMNode[], schema: Schema): Fragment {
  const hardBreakType = schema.nodes["hardBreak"];
  const pieces: PMNode[] = [];
  paragraphs.forEach((p, idx) => {
    if (idx > 0 && hardBreakType && pieces.length > 0 && p.content.size > 0) {
      pieces.push(hardBreakType.create());
    }
    p.content.forEach((child) => {
      pieces.push(child);
    });
  });
  return Fragment.fromArray(pieces);
}

/** 从任意块节点提取纯文本（供 codeBlock 目标使用），不残留空占位段带来的尾随换行 */
function extractPlainText(node: PMNode): string {
  if (node.type.name === "codeBlock") {
    return node.textContent;
  }
  const lines: string[] = [];
  const collect = (cur: PMNode) => {
    if (cur.isTextblock) {
      const txt = cur.textBetween(0, cur.content.size, "\n", "\n");
      lines.push(txt);
      return;
    }
    if (cur.childCount > 0) {
      cur.forEach((child) => collect(child));
    }
  };
  collect(node);
  const nonEmpty = lines.filter((l) => l.length > 0);
  return nonEmpty.join("\n");
}

function preservedIdentityAttrs(node: PMNode): Record<string, unknown> {
  const attrs: Record<string, unknown> = {};
  if (node.attrs[BLOCK_ID]) attrs[BLOCK_ID] = node.attrs[BLOCK_ID];
  if (node.attrs[BLOCK_AUTHOR]) attrs[BLOCK_AUTHOR] = node.attrs[BLOCK_AUTHOR];
  if (node.attrs[BLOCK_LAST_EDIT]) attrs[BLOCK_LAST_EDIT] = node.attrs[BLOCK_LAST_EDIT];
  return attrs;
}

/**
 * 构造替换节点；若目标类型不存在于 schema 则返回 null。
 */
export function buildTransformedNode(
  node: PMNode,
  target: BlockTransformTarget,
  schema: Schema,
): PMNode | null {
  const baseAttrs = preservedIdentityAttrs(node);
  const paragraphType = schema.nodes["paragraph"];
  if (!paragraphType) return null;

  switch (target) {
    case "paragraph": {
      const paragraphs = extractParagraphs(node, schema);
      const inline = mergeParagraphsToInline(paragraphs, schema);
      return paragraphType.create(baseAttrs, inline);
    }

    case "heading1":
    case "heading2":
    case "heading3": {
      const headingType = schema.nodes["heading"];
      if (!headingType) return null;
      const level = target === "heading1" ? 1 : target === "heading2" ? 2 : 3;
      const paragraphs = extractParagraphs(node, schema);
      const inline = mergeParagraphsToInline(paragraphs, schema);
      return headingType.create({ ...baseAttrs, level }, inline);
    }

    case "codeBlock": {
      const codeBlockType = schema.nodes["codeBlock"];
      if (!codeBlockType) return null;
      const text = extractPlainText(node);
      const attrs = {
        ...baseAttrs,
        language: node.type.name === "codeBlock" ? (node.attrs["language"] ?? null) : null,
        wrap: node.type.name === "codeBlock" ? Boolean(node.attrs["wrap"]) : false,
      };
      return codeBlockType.create(attrs, text ? schema.text(text) : null);
    }

    case "blockquote": {
      const quoteType = schema.nodes["blockquote"];
      if (!quoteType) return null;
      const paragraphs = extractParagraphs(node, schema);
      return quoteType.create(baseAttrs, paragraphs);
    }

    case "callout": {
      const calloutType = schema.nodes["callout"];
      if (!calloutType) return null;
      const paragraphs = extractParagraphs(node, schema);
      const attrs = {
        ...baseAttrs,
        tone: node.type.name === "callout" ? (node.attrs["tone"] ?? "note") : "note",
        icon: node.type.name === "callout" ? (node.attrs["icon"] ?? DEFAULT_CALLOUT_ICON) : DEFAULT_CALLOUT_ICON,
      };
      return calloutType.create(attrs, paragraphs);
    }

    case "toggle": {
      const toggleType = schema.nodes["toggle"];
      const toggleTitleType = schema.nodes["toggleTitle"];
      if (!toggleType || !toggleTitleType) return null;
      if (node.type.name === "toggle") return node;
      const paragraphs = extractParagraphs(node, schema);
      const first = paragraphs[0] ?? paragraphType.create();
      const rest = paragraphs.slice(1);
      const titleNode = toggleTitleType.create(null, first.content);
      const bodyNodes = rest.length > 0 ? rest : [paragraphType.create()];
      return toggleType.create({ ...baseAttrs, open: true }, [titleNode, ...bodyNodes]);
    }

    case "bulletList":
    case "orderedList": {
      const listType = schema.nodes[target];
      const itemType = schema.nodes["listItem"];
      if (!listType || !itemType) return null;
      const paragraphs = extractParagraphs(node, schema);
      const items = paragraphs.map((p) => itemType.create(null, [p]));
      return listType.create(baseAttrs, items);
    }

    case "taskList": {
      const taskListType = schema.nodes["taskList"];
      const taskItemType = schema.nodes["taskItem"];
      if (!taskListType || !taskItemType) return null;
      const paragraphs = extractParagraphs(node, schema);
      const items = paragraphs.map((p) => taskItemType.create({ checked: false }, [p]));
      return taskListType.create(baseAttrs, items);
    }
  }
}

/**
 * 将文档中指定位置 `pos` 的顶级块安全转换为目标类型。
 */
export function transformBlockAtPos(
  state: EditorState,
  pos: number,
  target: BlockTransformTarget,
): Transaction | null {
  const node = state.doc.nodeAt(pos);
  if (!node) return null;

  const replacement = buildTransformedNode(node, target, state.schema);
  if (!replacement) return null;
  if (replacement === node) return state.tr;

  let tr = state.tr.replaceWith(pos, pos + node.nodeSize, replacement);
  // 将光标安全落在转换后块的首个文本槽位
  const focusPos = Math.min(pos + 1, tr.doc.content.size);
  tr = tr.setSelection(TextSelection.near(tr.doc.resolve(focusPos)));
  return tr;
}

/**
 * 按 blockId 查找块并安全转换。
 */
export function transformBlockById(
  state: EditorState,
  blockId: string,
  target: BlockTransformTarget,
): Transaction | null {
  const found = findBlockById(state.doc, blockId);
  if (!found) return null;
  return transformBlockAtPos(state, found.pos, target);
}

/**
 * 批量将选中的多个顶级块安全转换为目标类型（单事务，逆序替换保留所有 blockId 与一步撤销）。
 */
export function transformBlocksByIds(
  state: EditorState,
  blockIds: string[],
  target: BlockTransformTarget,
): Transaction | null {
  if (blockIds.length === 0) return null;
  const set = new Set(blockIds);
  const targets: Array<{ pos: number; node: PMNode }> = [];
  state.doc.forEach((node, offset) => {
    const id = node.attrs[BLOCK_ID] as string | null;
    if (id && set.has(id)) targets.push({ pos: offset, node });
  });
  if (targets.length === 0) return null;

  let tr = state.tr;
  let firstPos = -1;
  for (let i = targets.length - 1; i >= 0; i--) {
    const { pos, node } = targets[i]!;
    const replacement = buildTransformedNode(node, target, state.schema);
    if (!replacement || replacement === node) continue;
    tr = tr.replaceWith(pos, pos + node.nodeSize, replacement);
    firstPos = pos;
  }
  if (!tr.docChanged) return null;
  if (firstPos >= 0) {
    const focusPos = Math.min(firstPos + 1, tr.doc.content.size);
    tr = tr.setSelection(TextSelection.near(tr.doc.resolve(focusPos)));
  }
  return tr;
}

/**
 * 将当前选区所在的顶级块转换为目标类型（供 BubbleToolbar 复用）。
 */
export function transformSelectionBlock(
  state: EditorState,
  target: BlockTransformTarget,
): Transaction | null {
  const { $from } = state.selection;
  if ($from.depth < 1) return null;
  const topPos = $from.before(1);
  return transformBlockAtPos(state, topPos, target);
}

/**
 * 对整个块内的所有文本节点应用文字色或背景高亮（供 BlockActionMenu 复用）。
 */
export function applyBlockColor(
  state: EditorState,
  blockId: string,
  kind: "text" | "background",
  color: string | null,
): Transaction | null {
  const found = findBlockById(state.doc, blockId);
  if (!found) return null;
  const { pos, node } = found;
  const { schema } = state;

  const tr = state.tr;
  const from = pos;
  const to = pos + node.nodeSize;

  if (kind === "text") {
    const textStyleType = schema.marks["textStyle"];
    if (!textStyleType) return null;
    state.doc.nodesBetween(from, to, (cur, curPos) => {
      if (!cur.isText) return true;
      const start = Math.max(curPos, from);
      const end = Math.min(curPos + cur.nodeSize, to);
      const existing = cur.marks.find((m) => m.type === textStyleType);
      if (color === null) {
        if (existing) {
          const rest = { ...existing.attrs };
          delete rest["color"];
          tr.removeMark(start, end, textStyleType);
          if (Object.values(rest).some((v) => v !== null && v !== undefined)) {
            tr.addMark(start, end, textStyleType.create(rest));
          }
        }
      } else {
        const nextAttrs = { ...(existing?.attrs ?? {}), color };
        tr.addMark(start, end, textStyleType.create(nextAttrs));
      }
      return false;
    });
    return tr;
  }

  const highlightType = schema.marks["highlight"];
  if (!highlightType) return null;
  state.doc.nodesBetween(from, to, (cur, curPos) => {
    if (!cur.isText) return true;
    const start = Math.max(curPos, from);
    const end = Math.min(curPos + cur.nodeSize, to);
    if (color === null) {
      tr.removeMark(start, end, highlightType);
    } else {
      tr.addMark(start, end, highlightType.create({ color }));
    }
    return false;
  });
  return tr;
}
