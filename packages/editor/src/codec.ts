/**
 * 块树 ⇄ ProseMirror JSON。
 *
 * 块树是持久真相；PM 文档是编辑期的工作态。两者之间只允许一次无损往返
 * （测试里守着），因为「导出/回写时偷偷改数据」比崩溃更难发现。
 *
 * 约定：
 * - 块 ID 存在 PM 节点的 blockId 属性上，不从 PM 位置推导。
 * - 原生属性（标题 level、列表 start、任务 checked）既是 PM 属性，也进
 *   block.props，让 Agent 与检索只认一种结构，不用再猜格式。
 * - 不为「能渲染」而修补数据：容器没孩子、叶子没内容、类型不在 schema 里，
 *   全部显式报错，让问题在写入点暴露。
 */
import type { Node as PMNode, Schema } from "@tiptap/pm/model";
import { Transform } from "@tiptap/pm/transform";
import {
  normalizeBlockProps,
  normalizeBlockProvenance,
  type Block,
  type BlockProvenance,
  type BlockTree,
  type InlineNode,
} from "@syno/blocks";
import { AppError, ulid } from "@syno/shared";
import {
  BLOCK_AUTHOR,
  BLOCK_ID,
  BLOCK_LAST_EDIT,
  BLOCK_NODE_TYPES,
  BLOCK_PROPS,
  BLOCK_PROVENANCE,
} from "./extensions.js";
import { defaultBlockRegistry } from "./block-registry.js";

/**
 * 容器节点：内容只能是子块。
 *
 * callout / toggle / columnList / column 在此列 —— 它们的正文是普通块，与 blockquote 同构。
 * 表格的全部节点也在此列：table → tableRow → tableCell → block，
 * 层级由 schema 的 content 表达式约束，通用容器路径照样还原得出来，
 * 不需要为表格单开一套编解码。
 */
const CONTAINER_TYPES = new Set([
  "blockquote",
  "bulletList",
  "orderedList",
  "taskList",
  "listItem",
  "taskItem",
  "callout",
  "toggle",
  "columnList",
  "column",
  "table",
  "tableRow",
  "tableCell",
  "tableHeader",
]);
/** 空节点：既无内联也无子块 */
const VOID_TYPES = new Set(["horizontalRule", "toc"]);
/** 属性承载内容的叶子节点：图片、公式块、书签、文件附件、子页面、同步嵌入、内联数据库等全在 props 里，没有子块 */
const ATOMIC_TYPES = new Set([
  "image",
  "embedBlock",
  "inlineDatabase",
  "mathBlock",
  "bookmark",
  "fileBlock",
  "subpage",
]);

interface PMJsonNode {
  type: string;
  attrs?: Record<string, unknown>;
  content?: PMJsonNode[];
  text?: string;
  marks?: { type: string; attrs?: Record<string, unknown> }[];
}

/* ------------------------------- 内联 ------------------------------- */

function encodeMarksToPM(
  rawMarks: InlineNode["marks"],
  schema: Schema,
): { type: string; attrs?: Record<string, unknown> }[] {
  const marks: { type: string; attrs?: Record<string, unknown> }[] = [];
  for (const m of rawMarks ?? []) {
    const spec = typeof m === "string" ? { type: m, attrs: undefined } : m;
    const markType = schema.marks[spec.type];
    if (!markType) {
      // mark 丢失比整篇打不开好，但必须喊出来
      console.warn(`[codec] 未知的 mark，已丢弃: ${spec.type}`);
      continue;
    }
    if (spec.type === "comment") {
      const cid = typeof spec.attrs?.["commentId"] === "string" ? spec.attrs["commentId"].trim() : "";
      if (!cid) continue;
      marks.push({ type: "comment", attrs: { commentId: cid } });
      continue;
    }
    marks.push({ type: spec.type, ...(spec.attrs ? { attrs: normalizeAttrs(markType.spec.attrs, spec.attrs) } : {}) });
  }
  return marks;
}

function decodeMarksFromPM(
  rawMarks: readonly {
    type: { name: string; spec: { attrs?: Record<string, { default?: unknown }> } };
    attrs: Record<string, unknown>;
  }[],
): NonNullable<InlineNode["marks"]> {
  const out: NonNullable<InlineNode["marks"]> = [];
  for (const m of rawMarks) {
    if (m.type.name === "comment") {
      const cid = typeof m.attrs["commentId"] === "string" ? m.attrs["commentId"].trim() : "";
      if (!cid) continue;
      out.push({ type: "comment", attrs: { commentId: cid } });
      continue;
    }
    const attrs = normalizeAttrs(m.type.spec.attrs, m.attrs);
    out.push(Object.keys(attrs).length > 0 ? { type: m.type.name, attrs } : m.type.name);
  }
  return out;
}

function inlineToPM(content: InlineNode[], schema: Schema): PMJsonNode[] {
  const out: PMJsonNode[] = [];
  for (const n of content) {
    if (n.type === "hardBreak") {
      out.push({ type: "hardBreak" });
      continue;
    }
    if (n.type === "inlineMath") {
      const marks = encodeMarksToPM(n.marks, schema);
      out.push({
        type: "inlineMath",
        attrs: { latex: typeof n.latex === "string" ? n.latex : "" },
        ...(marks.length ? { marks } : {}),
      });
      continue;
    }
    if (n.type === "mention") {
      const marks = encodeMarksToPM(n.marks, schema);
      out.push({
        type: "mention",
        attrs: {
          id: typeof n.id === "string" ? n.id : null,
          label: typeof n.label === "string" ? n.label : null,
        },
        ...(marks.length ? { marks } : {}),
      });
      continue;
    }
    if (n.type !== "text" || typeof n.text !== "string") {
      throw new AppError("bad_request", `不支持的块内联节点: ${JSON.stringify(n).slice(0, 80)}`);
    }
    if (n.text === "") continue;
    const marks = encodeMarksToPM(n.marks, schema);
    out.push(marks.length ? { type: "text", text: n.text, marks } : { type: "text", text: n.text });
  }
  return out;
}

function inlineFromPM(
  nodes: readonly {
    type: { name: string; spec: { attrs?: Record<string, { default?: unknown }> } };
    attrs?: Record<string, unknown>;
    text?: string;
    marks: readonly { type: { name: string; spec: { attrs?: Record<string, { default?: unknown }> } }; attrs: Record<string, unknown> }[];
  }[],
): InlineNode[] {
  const out: InlineNode[] = [];
  for (const n of nodes) {
    if (n.type.name === "hardBreak") {
      out.push({ type: "hardBreak" });
      continue;
    }
    if (n.type.name === "inlineMath") {
      const marks = decodeMarksFromPM(n.marks);
      out.push({
        type: "inlineMath",
        latex: typeof n.attrs?.["latex"] === "string" ? n.attrs["latex"] : "",
        ...(marks.length ? { marks } : {}),
      });
      continue;
    }
    if (n.type.name === "mention") {
      const marks = decodeMarksFromPM(n.marks);
      const id = typeof n.attrs?.["id"] === "string" ? n.attrs["id"].trim() : "";
      const label = typeof n.attrs?.["label"] === "string" ? n.attrs["label"] : undefined;
      if (id) {
        out.push({
          type: "mention",
          id,
          ...(label !== undefined ? { label } : {}),
          ...(marks.length ? { marks } : {}),
        });
      } else if (label) {
        out.push({ type: "text", text: `@${label}`, ...(marks.length ? { marks } : {}) });
      }
      continue;
    }
    if (n.text === undefined) {
      throw new AppError("bad_request", `文档里出现非内联节点: ${n.type.name}`);
    }
    const marks = decodeMarksFromPM(n.marks);
    out.push({ type: "text", text: n.text, ...(marks.length ? { marks } : {}) });
  }
  return out;
}

/** 未知属性丢弃；等值于默认值的属性也丢掉，避免存储被默认值填满 */
function normalizeAttrs(
  spec: Record<string, { default?: unknown }> | null | undefined,
  attrs: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(attrs)) {
    if (spec && !(k in spec)) continue;
    if (v === undefined) continue;
    if (spec && "default" in spec[k]! && JSON.stringify(spec[k]!.default) === JSON.stringify(v)) continue;
    out[k] = v;
  }
  return out;
}

/* --------------------------------- 块 -------------------------------- */

function propsOf(block: Block, schema: Schema): Record<string, unknown> {
  const spec = schema.nodes[block.type];
  const props: Record<string, unknown> = { ...block.props };
  // 原生属性以 PM 节点属性为准，但存储里也保留一份，便于查询与 diff
  for (const key of Object.keys(spec?.spec.attrs ?? {})) {
    if (
      key === BLOCK_ID ||
      key === BLOCK_AUTHOR ||
      key === BLOCK_LAST_EDIT ||
      key === BLOCK_PROPS ||
      key === BLOCK_PROVENANCE
    ) {
      continue;
    }
    if (props[key] === undefined && block.props[key] === undefined) props[key] = undefined;
  }
  for (const [key, value] of Object.entries(props)) if (value === undefined) delete props[key];
  return props;
}

function blockToPM(block: Block, tree: BlockTree, schema: Schema): PMJsonNode {
  const spec = schema.nodes[block.type];
  if (!spec) throw new AppError("bad_request", `未知的块类型: ${block.type}`);

  const regDesc = defaultBlockRegistry.get(block.type);
  const isAtomic = ATOMIC_TYPES.has(block.type) || Boolean(regDesc?.isAtomic);
  const isContainer = CONTAINER_TYPES.has(block.type) || Boolean(regDesc?.isContainer);
  const isVoid = VOID_TYPES.has(block.type) || Boolean(regDesc?.isVoid);
  const hasInline = isVoid || isAtomic ? false : !isContainer;

  if (isContainer && block.content.length > 0) {
    throw new AppError("bad_request", `容器块 ${block.type} 不能有内联内容（块 ${block.id}）`);
  }
  if (isVoid && (block.children.length > 0 || block.content.length > 0)) {
    throw new AppError("bad_request", `空块 ${block.type} 不能有内容（块 ${block.id}）`);
  }
  if (isAtomic && block.content.length > 0) {
    throw new AppError("bad_request", `原子块 ${block.type} 不能有内联内容（块 ${block.id}）`);
  }
  if (!isContainer && !isVoid) {
    if (block.content.length === 0 && spec.spec.content && !/\*/.test(spec.spec.content)) {
      // 只有内容模型不允许为空（如 "inline+"）才算缺内容。
      // paragraph / heading 是 "inline*"，空着完全合法 —— 误判会让整篇文档无法投影。
      throw new AppError("bad_request", `块 ${block.id} (${block.type}) 缺少内容`);
    }
    if (block.children.length > 0) {
      throw new AppError("bad_request", `叶子块 ${block.type} 不能有子块（块 ${block.id}）`);
    }
  }
  if (isContainer && block.type !== "toggle" && block.children.length === 0) {
    throw new AppError("bad_request", `容器块 ${block.type} 为空（块 ${block.id}）`);
  }

  const effectiveProps = normalizeBlockProps(block.type, block.props);

  // 原生属性：block.props 里有、且 schema 认识的，提升为 PM 属性；
  // 不再把已提升为原生 PM 属性的字段重复写进 BLOCK_PROPS，减小 Yjs 快照体积
  const attrs: Record<string, unknown> = {};
  const nativeAttrKeys = new Set<string>();
  for (const key of Object.keys(spec.spec.attrs ?? {})) {
    if (
      key === BLOCK_ID ||
      key === BLOCK_AUTHOR ||
      key === BLOCK_LAST_EDIT ||
      key === BLOCK_PROPS ||
      key === BLOCK_PROVENANCE
    ) {
      continue;
    }
    nativeAttrKeys.add(key);
    if (effectiveProps[key] !== undefined) attrs[key] = effectiveProps[key];
  }
  // 兼容旧数据：callout 的 props.emoji 在缺少 icon 时兜底映射到 icon
  if (
    block.type === "callout" &&
    attrs["icon"] === undefined &&
    typeof effectiveProps["emoji"] === "string" &&
    effectiveProps["emoji"].length > 0
  ) {
    attrs["icon"] = effectiveProps["emoji"];
  }
  attrs[BLOCK_ID] = block.id;
  if (block.author) attrs[BLOCK_AUTHOR] = block.author;
  if (block.lastEdit) attrs[BLOCK_LAST_EDIT] = block.lastEdit;
  const prov = normalizeBlockProvenance(block.provenance);
  if (prov) attrs[BLOCK_PROVENANCE] = prov;
  if (Object.keys(effectiveProps).length > 0) {
    const preserved: Record<string, unknown> = {};
    let hasPreserved = false;
    for (const [k, v] of Object.entries(effectiveProps)) {
      if (nativeAttrKeys.has(k)) continue;
      if (block.type === "toggle" && (k === "summary" || k === "summaryContent")) {
        // toggle 的标题真相已迁入 toggleTitle 子节点，避免旧 summary 残留在 BLOCK_PROPS 中
        continue;
      }
      preserved[k] = v;
      hasPreserved = true;
    }
    if (hasPreserved) attrs[BLOCK_PROPS] = preserved;
  }

  const node: PMJsonNode = { type: block.type, attrs };
  if (block.type === "toggle") {
    const rawSummaryContent = block.props["summaryContent"];
    let titleContent: PMJsonNode[] = [];
    if (Array.isArray(rawSummaryContent) && rawSummaryContent.length > 0) {
      titleContent = inlineToPM(rawSummaryContent as InlineNode[], schema);
    } else if (typeof block.props["summary"] === "string" && block.props["summary"].length > 0) {
      titleContent = [{ type: "text", text: block.props["summary"] }];
    }
    const titleNode: PMJsonNode =
      titleContent.length > 0 ? { type: "toggleTitle", content: titleContent } : { type: "toggleTitle" };
    const bodyNodes = block.children.map((id) => {
      const child = tree.blocks[id];
      if (!child) throw new AppError("bad_request", `块 ${block.id} 引用了不存在的子块 ${id}`);
      return blockToPM(child, tree, schema);
    });
    if (bodyNodes.length === 0) {
      bodyNodes.push({ type: "paragraph", attrs: { [BLOCK_ID]: null } });
    }
    node.content = [titleNode, ...bodyNodes];
  } else if (isContainer) {
    node.content = block.children.map((id) => {
      const child = tree.blocks[id];
      if (!child) throw new AppError("bad_request", `块 ${block.id} 引用了不存在的子块 ${id}`);
      return blockToPM(child, tree, schema);
    });
  } else if (!isVoid && !isAtomic) {
    node.content = inlineToPM(block.content, schema);
  }
  return node;
}

/** 块树 → ProseMirror 文档 JSON（可直接喂给 y-prosemirror） */
export function treeToDoc(tree: BlockTree, schema: Schema): PMJsonNode {
  const content = tree.root.map((id) => {
    const block = tree.blocks[id];
    if (!block) throw new AppError("bad_request", `根引用了不存在的块 ${id}`);
    return blockToPM(block, tree, schema);
  });
  if (content.length === 0) content.push({ type: "paragraph", attrs: { [BLOCK_ID]: null } });
  return { type: "doc", content };
}

/**
 * 块树能否在编辑器里打开：先走一遍编码，再按 schema 的 content 表达式校验。
 * 写入点用它挡住打不开的文档，不合法时抛 bad_request，消息说清是哪一块。
 */
export function validateTree(tree: BlockTree, schema: Schema): void {
  const json = treeToDoc(tree, schema);
  try {
    schema.nodeFromJSON(json).check();
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    throw new AppError("bad_request", `文档结构不符合编辑器要求：${reason}`);
  }
}

function pmToBlock(node: PMNode, authorFallback: string | null): Block {
  const type = node.type.name;
  if (!BLOCK_NODE_TYPES.has(type)) {
    throw new AppError("bad_request", `文档里出现不在块白名单里的节点: ${type}`);
  }
  const props: Record<string, unknown> = { ...((node.attrs[BLOCK_PROPS] as Record<string, unknown> | null) ?? {}) };
  // 原生属性回写到 props，保证存储里可查询；清空为 null/undefined 时同步移除旧值
  for (const [key] of Object.entries(node.type.spec.attrs ?? {})) {
    if (
      key === BLOCK_ID ||
      key === BLOCK_AUTHOR ||
      key === BLOCK_LAST_EDIT ||
      key === BLOCK_PROPS ||
      key === BLOCK_PROVENANCE
    ) {
      continue;
    }
    const value = node.attrs[key];
    if (value === undefined || value === null) {
      delete props[key];
      continue;
    }
    if (type === "toggle" && key === "level" && value === 0) {
      delete props[key];
      continue;
    }
    props[key] = value;
  }

  const children: string[] = [];
  const content: InlineNode[] = node.isTextblock ? inlineFromPM(node.content.content as never) : [];
  const provenance = normalizeBlockProvenance(
    node.attrs[BLOCK_PROVENANCE] as BlockProvenance | null | undefined,
  );

  const author = (node.attrs[BLOCK_AUTHOR] as string | null) ?? authorFallback ?? "";
  return {
    id: (node.attrs[BLOCK_ID] as string | null) ?? "",
    type,
    content,
    props,
    author,
    lastEdit: (node.attrs[BLOCK_LAST_EDIT] as string | null) ?? author,
    ...(provenance ? { provenance } : {}),
    children,
  };
}

/** ProseMirror 文档节点 → 块树。空 blockId 的节点由调用方补齐（见 assignBlockIds）。 */
export function docToTree(
  doc: PMNode,
  opts: { authorFallback?: string | null; generate?: () => string } = {},
): BlockTree {
  const authorFallback = opts.authorFallback ?? null;
  const withIds = assignBlockIds(doc, opts.generate ?? ulid);
  const blocks: Record<string, Block> = {};
  const root: string[] = [];
  const order: string[] = [];
  const seen = new Set<string>();

  const visit = (node: PMNode): string => {
    const block = pmToBlock(node, authorFallback);
    const id = block.id;
    if (id) {
      if (seen.has(id)) throw new AppError("bad_request", `文档里出现重复的块 ID: ${id}`);
      seen.add(id);
    }
    if (!id) throw new AppError("internal", "块 ID 分配后仍有空值");
    order.push(id);
    blocks[id] = block;
    node.content.forEach((child) => {
      if (node.type.name === "toggle" && child.type.name === "toggleTitle") {
        const titleInlines = inlineFromPM(child.content.content as never);
        block.props["summary"] = titleInlines
          .map((n) => {
            if (n.type === "inlineMath") return n.latex ?? "";
            if (n.type === "mention") return n.label ? `@${n.label}` : "";
            return n.text ?? "";
          })
          .join("");
        const hasRichTitle = titleInlines.some(
          (n) =>
            n.type === "hardBreak" ||
            n.type === "inlineMath" ||
            n.type === "mention" ||
            (n.marks && n.marks.length > 0),
        );
        if (hasRichTitle) {
          block.props["summaryContent"] = titleInlines;
        } else {
          delete block.props["summaryContent"];
        }
        return;
      }
      if (child.isTextblock || BLOCK_NODE_TYPES.has(child.type.name)) {
        block.children.push(visit(child));
      }
    });
    return id;
  };

  withIds.content.forEach((child) => root.push(visit(child)));
  return { version: 1, root, blocks };
}

/**
 * 给没有块 ID 的节点补发 ULID。已在的 ID 一律不动。
 *
 * 为什么单独一步：块 ID 写出后就不能再变，所以「补 ID」必须是一次
 * 可测试、可审计的确定性变换，不能散落在打字、粘贴、拖拽各处。
 * 尺寸不变的 setNodeMarkup 不会产生新内容节点，也就不会污染协作历史。
 */
export function assignBlockIds(doc: PMNode, generate: () => string = ulid): PMNode {
  const positions: number[] = [];
  doc.descendants((node, pos) => {
    if (BLOCK_NODE_TYPES.has(node.type.name) && !node.attrs[BLOCK_ID]) positions.push(pos);
    return true;
  });
  if (positions.length === 0) return doc;

  const tr = new Transform(doc);
  for (const pos of positions) {
    const node = tr.doc.nodeAt(pos);
    if (!node) continue;
    tr.setNodeMarkup(pos, undefined, { ...node.attrs, [BLOCK_ID]: generate() });
  }
  return tr.doc;
}
