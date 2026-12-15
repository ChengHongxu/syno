/**
 * 块树：持久真相。
 *
 * 设计约束（见 docs/developer/architecture.md §1 & §3）：
 * - 块 ID 由应用层生成（ULID），不用任何 CRDT 的 element id。
 * - 只允许浅层嵌套，深度上限 8。
 * - 输入用嵌套 JSON（对 Agent 友好），存储用扁平 map（对 diff 友好）。
 */
import { AppError, canonicalJson, ulid } from "@syno/shared";
import { z } from "zod";

export const MAX_DEPTH = 8;

/** 内联数据库块支持的视图类型枚举 */
export const INLINE_DATABASE_VIEW_TYPES = ["table", "kanban", "calendar", "list"] as const;
export type InlineDatabaseViewType = (typeof INLINE_DATABASE_VIEW_TYPES)[number];

export function isInlineDatabaseViewType(value: unknown): value is InlineDatabaseViewType {
  return typeof value === "string" && (INLINE_DATABASE_VIEW_TYPES as readonly string[]).includes(value);
}

/** 内联数据库块（inlineDatabase）的结构化属性契约 */
export interface InlineDatabaseAttrs {
  collectionId: string;
  viewType?: InlineDatabaseViewType;
  linked?: boolean;
  viewConfig?: Record<string, unknown> | null;
}

export const InlineDatabasePropsSchema = z.object({
  collectionId: z.string().max(64).default(""),
  viewType: z.enum(INLINE_DATABASE_VIEW_TYPES).optional(),
  linked: z.boolean().optional(),
  viewConfig: z.record(z.string(), z.unknown()).nullable().optional(),
});

/** 折叠块标题级别枚举：0 为普通折叠块，1-3 为折叠标题 H1/H2/H3 */
export const TOGGLE_LEVELS = [0, 1, 2, 3] as const;
export type ToggleLevel = (typeof TOGGLE_LEVELS)[number];

export function isToggleLevel(value: unknown): value is ToggleLevel {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 3;
}

export interface ColumnAttrs {
  width?: number | null;
}

export interface MathBlockAttrs {
  latex: string;
}

export interface BookmarkAttrs {
  url: string;
  title: string;
  description: string;
  favicon: string;
  image: string;
}

export interface FileBlockAttrs {
  fileId: string;
  name: string;
  size: number;
  mimeType: string;
  caption: string;
}

export interface SubpageAttrs {
  nodeId: string;
  title: string;
  icon: string;
}

export interface CommentMarkAttrs {
  commentId: string;
}

/** 跨库查询视图块支持的展示布局 */
export const QUERY_VIEW_LAYOUTS = ["table", "list", "cards"] as const;
export type QueryViewLayout = (typeof QUERY_VIEW_LAYOUTS)[number];

export function isQueryViewLayout(value: unknown): value is QueryViewLayout {
  return typeof value === "string" && (QUERY_VIEW_LAYOUTS as readonly string[]).includes(value);
}

export interface QueryViewAttrs {
  title: string;
  layout: QueryViewLayout;
  queryConfigJson: string;
}

export interface McpAppWidgetAttrs {
  appId: string;
  title: string;
  paramsJson: string;
  height: number;
}

/** 编辑器与块树当前内置支持的块类型 */
export const KNOWN_BLOCK_TYPES = [
  "paragraph",
  "heading",
  "blockquote",
  "codeBlock",
  "horizontalRule",
  "bulletList",
  "orderedList",
  "listItem",
  "taskList",
  "taskItem",
  "callout",
  "toggle",
  "columnList",
  "column",
  "mathBlock",
  "bookmark",
  "fileBlock",
  "subpage",
  "embedBlock",
  "toc",
  "inlineDatabase",
  "queryView",
  "mcpAppWidget",
  "image",
  "table",
  "tableRow",
  "tableCell",
  "tableHeader",
] as const;

export type BlockType = (typeof KNOWN_BLOCK_TYPES)[number];

function isPlainJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 校验并归一化 inlineDatabase 块 props，确保 viewConfig 为纯 JSON 对象且不丢属性 */
export function normalizeInlineDatabaseProps(raw: Record<string, unknown> | undefined): Record<string, unknown> {
  const src = raw ?? {};
  const collectionId = src["collectionId"] ?? "";
  if (typeof collectionId !== "string" || collectionId.length > 64) {
    throw new AppError("bad_request", "inlineDatabase.props.collectionId 必须是合法字符串");
  }
  const rawViewType = src["viewType"];
  if (rawViewType !== undefined && !isInlineDatabaseViewType(rawViewType)) {
    throw new AppError(
      "bad_request",
      `inlineDatabase.props.viewType 非法：${String(rawViewType)}（仅支持 ${INLINE_DATABASE_VIEW_TYPES.join("/")}）`,
    );
  }
  const rawLinked = src["linked"];
  if (rawLinked !== undefined && typeof rawLinked !== "boolean") {
    throw new AppError("bad_request", "inlineDatabase.props.linked 必须是布尔值");
  }
  const rawViewConfig = src["viewConfig"];
  let viewConfig: Record<string, unknown> | undefined;
  if (rawViewConfig !== undefined && rawViewConfig !== null) {
    if (!isPlainJsonObject(rawViewConfig)) {
      throw new AppError("bad_request", "inlineDatabase.props.viewConfig 必须是纯 JSON 对象或 null");
    }
    try {
      viewConfig = JSON.parse(JSON.stringify(rawViewConfig)) as Record<string, unknown>;
    } catch {
      throw new AppError("bad_request", "inlineDatabase.props.viewConfig 无法序列化为纯 JSON");
    }
  }
  const out: Record<string, unknown> = {
    ...src,
    collectionId,
    viewType: rawViewType ?? "table",
    linked: rawLinked ?? false,
  };
  if (viewConfig !== undefined) {
    out["viewConfig"] = viewConfig;
  } else {
    delete out["viewConfig"];
  }
  return out;
}

/** 校验并归一化 toggle 块 props（支持 level: 0 | 1 | 2 | 3 折叠标题） */
export function normalizeToggleProps(raw: Record<string, unknown> | undefined): Record<string, unknown> {
  const src = { ...(raw ?? {}) };
  if (src["level"] !== undefined) {
    const lv = src["level"];
    if (!isToggleLevel(lv)) {
      throw new AppError("bad_request", `toggle.props.level 非法：${String(lv)}（仅支持 0/1/2/3）`);
    }
    if (lv === 0) {
      delete src["level"];
    } else {
      src["level"] = lv;
    }
  }
  return src;
}

/** 校验并归一化 column 块 props（可选 width 比例权重） */
export function normalizeColumnProps(raw: Record<string, unknown> | undefined): Record<string, unknown> {
  const src = { ...(raw ?? {}) };
  const rawWidth = src["width"];
  if (rawWidth === undefined || rawWidth === null) {
    delete src["width"];
  } else if (typeof rawWidth !== "number" || !Number.isFinite(rawWidth) || rawWidth <= 0) {
    throw new AppError("bad_request", "column.props.width 必须是正数或 null");
  }
  return src;
}

/** 校验并归一化 mathBlock 块 props */
export function normalizeMathBlockProps(raw: Record<string, unknown> | undefined): Record<string, unknown> {
  const src = raw ?? {};
  const latex = src["latex"] ?? "";
  if (typeof latex !== "string") {
    throw new AppError("bad_request", "mathBlock.props.latex 必须是字符串");
  }
  return { ...src, latex };
}

/** 校验并归一化 bookmark 块 props */
export function normalizeBookmarkProps(raw: Record<string, unknown> | undefined): Record<string, unknown> {
  const src = raw ?? {};
  const strField = (key: string, maxLen: number): string => {
    const val = src[key] ?? "";
    if (typeof val !== "string" || val.length > maxLen) {
      throw new AppError("bad_request", `bookmark.props.${key} 必须是合法字符串`);
    }
    return val;
  };
  return {
    ...src,
    url: strField("url", 2048),
    title: strField("title", 500),
    description: strField("description", 2000),
    favicon: strField("favicon", 2048),
    image: strField("image", 2048),
  };
}

/** 校验并归一化 fileBlock 块 props */
export function normalizeFileBlockProps(raw: Record<string, unknown> | undefined): Record<string, unknown> {
  const src = raw ?? {};
  const strField = (key: string, maxLen: number): string => {
    const val = src[key] ?? "";
    if (typeof val !== "string" || val.length > maxLen) {
      throw new AppError("bad_request", `fileBlock.props.${key} 必须是合法字符串`);
    }
    return val;
  };
  const rawSize = src["size"] ?? 0;
  if (typeof rawSize !== "number" || !Number.isFinite(rawSize) || rawSize < 0) {
    throw new AppError("bad_request", "fileBlock.props.size 必须是非负数字");
  }
  return {
    ...src,
    fileId: strField("fileId", 64),
    name: strField("name", 500),
    size: Math.floor(rawSize),
    mimeType: strField("mimeType", 200),
    caption: strField("caption", 1000),
  };
}

/** 校验并归一化 subpage 块 props */
export function normalizeSubpageProps(raw: Record<string, unknown> | undefined): Record<string, unknown> {
  const src = raw ?? {};
  const strField = (key: string, maxLen: number): string => {
    const val = src[key] ?? "";
    if (typeof val !== "string" || val.length > maxLen) {
      throw new AppError("bad_request", `subpage.props.${key} 必须是合法字符串`);
    }
    return val;
  };
  return {
    ...src,
    nodeId: strField("nodeId", 64),
    title: strField("title", 500),
    icon: strField("icon", 128),
  };
}

/** 校验并归一化 queryView 跨库查询视图块 props */
export function normalizeQueryViewProps(raw: Record<string, unknown> | undefined): Record<string, unknown> {
  const src = raw ?? {};
  const title = src["title"] ?? "跨库查询视图";
  if (typeof title !== "string" || title.length > 200) {
    throw new AppError("bad_request", "queryView.props.title 必须是合法字符串（≤ 200 字符）");
  }
  const rawLayout = src["layout"];
  if (rawLayout !== undefined && !isQueryViewLayout(rawLayout)) {
    throw new AppError(
      "bad_request",
      `queryView.props.layout 非法：${String(rawLayout)}（仅支持 ${QUERY_VIEW_LAYOUTS.join("/")}）`,
    );
  }
  const queryConfigJson = src["queryConfigJson"] ?? "{}";
  if (typeof queryConfigJson !== "string" || queryConfigJson.length > 16_000) {
    throw new AppError("bad_request", "queryView.props.queryConfigJson 必须是合法 JSON 字符串");
  }
  return {
    ...src,
    title,
    layout: rawLayout ?? "table",
    queryConfigJson,
  };
}

/** 校验并归一化 mcpAppWidget 沙箱组件块 props */
export function normalizeMcpAppWidgetProps(raw: Record<string, unknown> | undefined): Record<string, unknown> {
  const src = raw ?? {};
  const appId = src["appId"] ?? "";
  if (typeof appId !== "string" || appId.length > 128) {
    throw new AppError("bad_request", "mcpAppWidget.props.appId 必须是合法字符串");
  }
  const title = src["title"] ?? "MCP App 组件";
  if (typeof title !== "string" || title.length > 200) {
    throw new AppError("bad_request", "mcpAppWidget.props.title 必须是合法字符串（≤ 200 字符）");
  }
  const paramsJson = src["paramsJson"] ?? "{}";
  if (typeof paramsJson !== "string" || paramsJson.length > 16_000) {
    throw new AppError("bad_request", "mcpAppWidget.props.paramsJson 必须是合法 JSON 字符串");
  }
  const rawHeight = src["height"] ?? 360;
  if (typeof rawHeight !== "number" || !Number.isFinite(rawHeight)) {
    throw new AppError("bad_request", "mcpAppWidget.props.height 必须是有限数字");
  }
  const height = Math.max(120, Math.min(1600, Math.round(rawHeight)));
  return {
    ...src,
    appId,
    title,
    paramsJson,
    height,
  };
}

/** 按块类型统一校验并归一化 props */
export function normalizeBlockProps(
  type: string,
  raw: Record<string, unknown> | undefined,
): Record<string, unknown> {
  switch (type) {
    case "inlineDatabase":
      return normalizeInlineDatabaseProps(raw);
    case "queryView":
      return normalizeQueryViewProps(raw);
    case "mcpAppWidget":
      return normalizeMcpAppWidgetProps(raw);
    case "toggle":
      return normalizeToggleProps(raw);
    case "column":
      return normalizeColumnProps(raw);
    case "mathBlock":
      return normalizeMathBlockProps(raw);
    case "bookmark":
      return normalizeBookmarkProps(raw);
    case "fileBlock":
      return normalizeFileBlockProps(raw);
    case "subpage":
      return normalizeSubpageProps(raw);
    default:
      return raw ?? {};
  }
}

/**
 * 内联节点。四种形态：
 * - text：带可选 marks（字符串或 {type, attrs}，如 link 需要 href，comment 需要 commentId）
 * - hardBreak：软换行，无内容
 * - inlineMath：行内 LaTeX 公式原子节点，带 latex 字段
 * - mention：行内 `@页面` 提及原子节点，带 id 与可选 label 字段
 * 存储保持宽松（旧数据里的纯字符串 marks 仍然合法）。
 */
export const InlineNodeSchema = z.object({
  type: z.enum(["text", "hardBreak", "inlineMath", "mention"]),
  text: z.string().optional(),
  latex: z.string().optional(),
  id: z.string().optional(),
  label: z.string().optional(),
  marks: z
    .array(z.union([z.string(), z.object({ type: z.string(), attrs: z.record(z.string(), z.unknown()) })]))
    .optional(),
}).superRefine((n, ctx) => {
  if (n.type === "text" && typeof n.text !== "string") {
    ctx.addIssue({ code: "custom", message: "text 节点必须有 text 字段" });
  }
  if (n.type === "inlineMath" && typeof n.latex !== "string") {
    ctx.addIssue({ code: "custom", message: "inlineMath 节点必须有 latex 字段" });
  }
  if (n.type === "mention" && (typeof n.id !== "string" || n.id.trim().length === 0)) {
    ctx.addIssue({ code: "custom", message: "mention 节点必须有非空 id 字段" });
  }
});

export type InlineNode = z.output<typeof InlineNodeSchema>;

/** 块级来源元数据：记录 Agent 写入时的来源会话、调用工具与修改依据 */
export const BlockProvenanceSchema = z.object({
  source: z.string().max(500).optional(),
  tool: z.string().max(120).optional(),
  rationale: z.string().max(1000).optional(),
});

export type BlockProvenance = z.output<typeof BlockProvenanceSchema>;

/** 归一化块级来源元数据：剔除空白项，全空时返回 undefined 以免污染人类块 */
export function normalizeBlockProvenance(
  raw: BlockProvenance | null | undefined,
): BlockProvenance | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const source = typeof raw.source === "string" ? raw.source.trim().slice(0, 500) : "";
  const tool = typeof raw.tool === "string" ? raw.tool.trim().slice(0, 120) : "";
  const rationale = typeof raw.rationale === "string" ? raw.rationale.trim().slice(0, 1000) : "";
  if (!source && !tool && !rationale) return undefined;
  return {
    ...(source ? { source } : {}),
    ...(tool ? { tool } : {}),
    ...(rationale ? { rationale } : {}),
  };
}

/** 存储态块 */
export interface Block {
  id: string;
  type: string;
  content: InlineNode[];
  props: Record<string, unknown>;
  /** 首次作者：这块是谁创建的。决定痕迹层的「谁的笔迹」。 */
  author: string;
  /**
   * 最后编辑者。与 author 分开：人类起草的块被 Agent 改过，
   * 痕迹层要画成「Agent 动过、尚未被人类再次确认」的未干墨迹。
   * 旧数据没有这个字段，读取时按 author 兜底。
   */
  lastEdit?: string;
  /** 可选块级来源元数据（Agent 写入时记录 source / tool / rationale） */
  provenance?: BlockProvenance;
  children: string[];
}

export interface BlockTree {
  version: 1;
  root: string[];
  blocks: Record<string, Block>;
}

/** 输入态块：嵌套、可省 id、可用 text 简写 */
export const InputBlockSchema: z.ZodType<InputBlock> = z.lazy(() =>
  z.object({
    id: z.string().min(1).max(64).optional(),
    type: z.string().min(1).max(64),
    text: z.string().optional(),
    content: z.array(InlineNodeSchema).optional(),
    props: z.record(z.string(), z.unknown()).optional(),
    /** 块的作者。缺省时沿用调用者主体；协作落库会显式带上，保留逐块溯源。 */
    author: z.string().max(128).optional(),
    /** 最后编辑者；缺省时与 author 相同。 */
    lastEdit: z.string().max(128).optional(),
    /** 块级来源元数据（可选，主要用于 Agent 写入溯源） */
    provenance: BlockProvenanceSchema.optional(),
    children: z.array(InputBlockSchema).optional(),
  }),
);

export interface InputBlock {
  id?: string;
  type: string;
  text?: string;
  content?: InlineNode[];
  props?: Record<string, unknown>;
  author?: string;
  lastEdit?: string;
  provenance?: BlockProvenance;
  children?: InputBlock[];
}

export const EMPTY_TREE: BlockTree = { version: 1, root: [], blocks: {} };

/**
 * 嵌套输入 → 扁平存储。缺失的 id 当场生成，作者记为当前主体。
 * 重复 id 直接报错——宁可失败，也不要静默产生引用漂移。
 */
/** 校验并归一化块内 inline 内容，防止绕过 Zod 直接写入非法 mention/inlineMath 节点 */
function normalizeInlineContent(items: InlineNode[]): InlineNode[] {
  return items.map((n) => {
    if (n.type === "mention") {
      const id = typeof n.id === "string" ? n.id.trim() : "";
      if (!id || id.length > 64) {
        throw new AppError("bad_request", "mention 节点必须有非空 id 字段（≤ 64 字符）");
      }
      const label = typeof n.label === "string" ? n.label.slice(0, 200) : undefined;
      return { type: "mention", id, ...(label !== undefined ? { label } : {}) };
    }
    if (n.type === "inlineMath" && typeof n.latex !== "string") {
      throw new AppError("bad_request", "inlineMath 节点必须有 latex 字段");
    }
    return n;
  });
}

export function normalizeTree(
  input: InputBlock[],
  author: string,
): BlockTree {
  const blocks: Record<string, Block> = {};
  const root: string[] = [];
  const seen = new Set<string>();

  const walk = (list: InputBlock[], depth: number): string[] => {
    if (depth > MAX_DEPTH) {
      throw new AppError("bad_request", `块嵌套超过 ${MAX_DEPTH} 层`);
    }
    return list.map((b) => {
      const id = b.id ?? ulid();
      if (seen.has(id)) throw new AppError("bad_request", `重复的块 ID: ${id}`);
      seen.add(id);
      const content: InlineNode[] = normalizeInlineContent(
        b.content ?? (b.text !== undefined ? [{ type: "text", text: b.text }] : []),
      );
      const childIds = b.children ? walk(b.children, depth + 1) : [];
      const props = normalizeBlockProps(b.type, b.props);
      const provenance = normalizeBlockProvenance(b.provenance);
      blocks[id] = {
        id,
        type: b.type,
        content,
        props,
        author: b.author ?? author,
        lastEdit: b.lastEdit ?? b.author ?? author,
        ...(provenance ? { provenance } : {}),
        children: childIds,
      };
      return id;
    });
  };

  root.push(...walk(input, 1));
  return { version: 1, root, blocks };
}

/** 提取纯文本，用于搜索与 diff 摘要 */
export function blockText(b: Block): string {
  const inline = b.content
    .map((n) => {
      if (n.type === "inlineMath") return n.latex ?? "";
      if (n.type === "mention") return n.label ? `@${n.label}` : "";
      return n.text ?? "";
    })
    .join("");
  if (inline) return inline;
  if (b.type === "mathBlock" && typeof b.props["latex"] === "string") {
    return b.props["latex"];
  }
  if (b.type === "bookmark") {
    const title = typeof b.props["title"] === "string" ? b.props["title"].trim() : "";
    const url = typeof b.props["url"] === "string" ? b.props["url"].trim() : "";
    return title || url;
  }
  if (b.type === "fileBlock") {
    return typeof b.props["name"] === "string" ? b.props["name"].trim() : "";
  }
  if (b.type === "subpage") {
    return typeof b.props["title"] === "string" ? b.props["title"].trim() : "";
  }
  if (b.type === "queryView" || b.type === "mcpAppWidget") {
    return typeof b.props["title"] === "string" ? b.props["title"].trim() : "";
  }
  return "";
}

/** 文档全文（按渲染顺序） */
export function treeText(tree: BlockTree): string {
  const out: string[] = [];
  const visit = (ids: string[]) => {
    for (const id of ids) {
      const b = tree.blocks[id];
      if (!b) continue;
      out.push(blockText(b));
      visit(b.children);
    }
  };
  visit(tree.root);
  return out.filter(Boolean).join("\n");
}

export interface TreeDiff {
  added: string[];
  removed: string[];
  changed: string[];
  before: number;
  after: number;
}

/**
 * 块级 diff：只比较 id 集合与单块内容。
 *
 * 必须用 canonicalJson 而不是 JSON.stringify：块树存在 jsonb 里，
 * Postgres 会按自己的规则重排键序与去重。直接比较字符串的话，
 * 从数据库读回来的块几乎永远「不相等」，每次落库都会产生假变更。
 */
export function diffTrees(before: BlockTree, after: BlockTree): TreeDiff {
  const beforeIds = new Set(Object.keys(before.blocks));
  const afterIds = new Set(Object.keys(after.blocks));
  const added = [...afterIds].filter((id) => !beforeIds.has(id));
  const removed = [...beforeIds].filter((id) => !afterIds.has(id));
  const changedSet = new Set<string>();
  for (const id of afterIds) {
    if (!beforeIds.has(id)) continue;
    const a = before.blocks[id];
    const b = after.blocks[id];
    if (!a || !b) continue;
    const aLastEdit = a.lastEdit || a.author || null;
    const bLastEdit = b.lastEdit || b.author || null;
    const aProvenance = normalizeBlockProvenance(a.provenance) ?? null;
    const bProvenance = normalizeBlockProvenance(b.provenance) ?? null;
    if (
      a.type !== b.type ||
      canonicalJson(a.content) !== canonicalJson(b.content) ||
      canonicalJson(a.props) !== canonicalJson(b.props) ||
      canonicalJson(a.children) !== canonicalJson(b.children) ||
      aLastEdit !== bLastEdit ||
      canonicalJson(aProvenance) !== canonicalJson(bProvenance)
    ) {
      changedSet.add(id);
    }
  }
  // 顶层 root 顺序变更或块在顶层与嵌套层之间迁移时，也需要被 diffTrees 捕获，
  // 否则仅拖拽重排顶层块时 persistDocument 会判定无变更而跳过落库。
  const beforeRootCommon = before.root.filter((id) => afterIds.has(id));
  const afterRootCommon = after.root.filter((id) => beforeIds.has(id));
  if (canonicalJson(beforeRootCommon) !== canonicalJson(afterRootCommon)) {
    const beforeRootSet = new Set(beforeRootCommon);
    for (let i = 0; i < afterRootCommon.length; i++) {
      const id = afterRootCommon[i]!;
      if (!beforeRootSet.has(id) || beforeRootCommon[i] !== id) {
        changedSet.add(id);
      }
    }
    const afterRootSet = new Set(afterRootCommon);
    for (const id of beforeRootCommon) {
      if (!afterRootSet.has(id)) changedSet.add(id);
    }
  }
  return { added, removed, changed: [...changedSet], before: beforeIds.size, after: afterIds.size };
}

/**
 * 针对整树替换（node.setBlocks）场景：当输入块未显式指定 author / lastEdit / provenance
 * 且块的类型、内容、属性、子块均未变化时，沿用 before 中的原元数据，
 * 避免 normalizeTree 默认写入当前主体导致未改动块产生虚假 diff；
 * 对有实际改动的已有块则保留首次作者 author。
 */
export function preserveUnchangedBlockMetadata(
  before: BlockTree,
  input: InputBlock[],
  after: BlockTree,
  opts: { preserveProvenance?: boolean } = {},
): BlockTree {
  const explicitAuthor = new Set<string>();
  const explicitLastEdit = new Set<string>();
  const explicitProvenance = new Set<string>();

  const collectExplicit = (list: InputBlock[]) => {
    for (const b of list) {
      if (b.id) {
        if (b.author !== undefined) explicitAuthor.add(b.id);
        if (b.lastEdit !== undefined) explicitLastEdit.add(b.id);
        if (b.provenance !== undefined) explicitProvenance.add(b.id);
      }
      if (b.children) collectExplicit(b.children);
    }
  };
  collectExplicit(input);

  const preserveProv = opts.preserveProvenance ?? true;
  for (const [id, cur] of Object.entries(after.blocks)) {
    const prev = before.blocks[id];
    if (!prev) continue;
    if (!explicitAuthor.has(id) && prev.author) {
      cur.author = prev.author;
    }
    const structuralSame =
      prev.type === cur.type &&
      canonicalJson(prev.content) === canonicalJson(cur.content) &&
      canonicalJson(prev.props) === canonicalJson(cur.props) &&
      canonicalJson(prev.children) === canonicalJson(cur.children);
    if (structuralSame) {
      if (!explicitLastEdit.has(id)) {
        const prevLast = prev.lastEdit || prev.author;
        if (prevLast) cur.lastEdit = prevLast;
      }
      if (preserveProv && !explicitProvenance.has(id) && prev.provenance) {
        cur.provenance = { ...prev.provenance };
      }
    }
  }
  return after;
}

/* ------------------------------ 内部链接 ------------------------------ */

/**
 * 内部链接的 href 形式：`/p/<nodeId>`。
 *
 * 用普通 link mark 承载，不新造内联节点类型——理由：
 * 1. 编解码、剪贴板、markdown 导出（`[标题](/p/xxx)`）都已经支持 link mark；
 * 2. 外部链接与内部链接走同一条通路，用户粘贴一个 `/p/` 地址也能变成页面引用；
 * 3. 反链只需扫 marks，不必为每种语法各写一遍提取逻辑。
 */
export const NODE_REF_PREFIX = "/p/";
export const UNCREATED_REF_PATH = "/p/_uncreated";

export function uncreatedRefHref(title: string): string {
  return `${UNCREATED_REF_PATH}?title=${encodeURIComponent(title.trim().slice(0, 200))}`;
}

export function uncreatedRefTitle(href: string): string | null {
  if (!href.startsWith(UNCREATED_REF_PATH)) return null;
  const rest = href.slice(UNCREATED_REF_PATH.length);
  if (!rest.startsWith("?")) return null;
  try {
    const params = new URLSearchParams(rest.slice(1).split("#", 1)[0] ?? "");
    const t = params.get("title")?.trim() ?? "";
    return t.length > 0 && t.length <= 200 ? t : null;
  } catch {
    return null;
  }
}

/** 从 href 取被引用的节点 id；不是内部链接或属于未创建页占位符返回 null */
export function nodeRefTarget(href: string): string | null {
  if (!href.startsWith(NODE_REF_PREFIX)) return null;
  const id = href.slice(NODE_REF_PREFIX.length).split(/[?#]/, 1)[0] ?? "";
  if (id === "_uncreated") return null;
  return id.length > 0 && id.length <= 64 ? id : null;
}

/** 解析内部链接里的节点 ID 与可选块锚点（/p/<nodeId>#<blockId>） */
export function nodeRefBlockTarget(href: string): { nodeId: string; blockId: string | null } | null {
  const nodeId = nodeRefTarget(href);
  if (!nodeId) return null;
  const hashIdx = href.indexOf("#");
  if (hashIdx < 0) return { nodeId, blockId: null };
  const rawBlock = href.slice(hashIdx + 1).trim();
  return {
    nodeId,
    blockId: rawBlock.length > 0 && rawBlock.length <= 64 ? rawBlock : null,
  };
}

export interface NodeRef {
  targetNodeId: string;
  blockId: string;
  /** 链接文字，反链面板直接展示，不用回查 */
  text: string;
}

export type BlockEdgeKind = "references" | "block_ref" | "embeds" | "uncreated";

export interface ExtractedBlockEdge {
  srcBlockId: string;
  kind: BlockEdgeKind;
  dstNodeId?: string;
  dstBlockId?: string;
  dstText?: string;
  snippet: string;
}

function markHref(mark: InlineNode["marks"] extends (infer M)[] | undefined ? M : never): string | null {
  if (typeof mark === "string") return null;
  if (mark.type !== "link") return null;
  const href = mark.attrs?.href;
  return typeof href === "string" ? href : null;
}

const INLINE_BLOCK_REF_RE = /\(\(([0-9A-HJKMNP-TV-Z]{26})\)\)/g;

/**
 * 抽出块树里全部结构化边：普通双链（references）、块级引用（block_ref）、
 * 同步嵌入块（embeds）以及未创建页链接（uncreated）。
 */
export function extractBlockEdges(tree: BlockTree): ExtractedBlockEdge[] {
  const out: ExtractedBlockEdge[] = [];
  for (const b of Object.values(tree.blocks)) {
    if (b.type === "embedBlock") {
      const targetNodeId = typeof b.props["targetNodeId"] === "string" ? b.props["targetNodeId"].trim() : "";
      const targetBlockId = typeof b.props["targetBlockId"] === "string" ? b.props["targetBlockId"].trim() : "";
      if (targetNodeId || targetBlockId) {
        out.push({
          srcBlockId: b.id,
          kind: "embeds",
          ...(targetNodeId ? { dstNodeId: targetNodeId } : {}),
          ...(targetBlockId ? { dstBlockId: targetBlockId } : {}),
          snippet: "",
        });
      }
      continue;
    }

    if (b.type === "subpage") {
      const targetNodeId = typeof b.props["nodeId"] === "string" ? b.props["nodeId"].trim() : "";
      if (targetNodeId) {
        const title = typeof b.props["title"] === "string" ? b.props["title"].trim() : "";
        out.push({
          srcBlockId: b.id,
          kind: "references",
          dstNodeId: targetNodeId,
          snippet: title.slice(0, 160),
        });
      }
      continue;
    }

    const snippet = blockText(b).replace(/\s+/g, " ").trim().slice(0, 160);
    const seenKeys = new Set<string>();
    const linkedBlockIds = new Set<string>();

    for (const n of b.content) {
      if (n.type === "mention") {
        const mentionId = typeof n.id === "string" ? n.id.trim() : "";
        if (mentionId && mentionId.length <= 64) {
          const key = `references:${mentionId}`;
          if (!seenKeys.has(key)) {
            seenKeys.add(key);
            out.push({
              srcBlockId: b.id,
              kind: "references",
              dstNodeId: mentionId,
              snippet,
            });
          }
        }
        continue;
      }
      if (n.type !== "text") continue;
      for (const m of n.marks ?? []) {
        const href = markHref(m);
        if (!href) continue;
        const uncreated = uncreatedRefTitle(href);
        if (uncreated) {
          const key = `uncreated:${uncreated.toLowerCase()}`;
          if (!seenKeys.has(key)) {
            seenKeys.add(key);
            out.push({
              srcBlockId: b.id,
              kind: "uncreated",
              dstText: uncreated,
              snippet,
            });
          }
          continue;
        }
        const parsed = nodeRefBlockTarget(href);
        if (!parsed) continue;
        if (parsed.blockId) {
          linkedBlockIds.add(parsed.blockId);
          const key = `block_ref:${parsed.nodeId}#${parsed.blockId}`;
          if (!seenKeys.has(key)) {
            seenKeys.add(key);
            out.push({
              srcBlockId: b.id,
              kind: "block_ref",
              dstNodeId: parsed.nodeId,
              dstBlockId: parsed.blockId,
              snippet,
            });
          }
        } else {
          const key = `references:${parsed.nodeId}`;
          if (!seenKeys.has(key)) {
            seenKeys.add(key);
            out.push({
              srcBlockId: b.id,
              kind: "references",
              dstNodeId: parsed.nodeId,
              snippet,
            });
          }
        }
      }
    }

    // 扫描纯文本中的 ((blockId)) 语法（Agent 或 Markdown 原生写法）
    const plain = blockText(b);
    if (plain.includes("((")) {
      INLINE_BLOCK_REF_RE.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = INLINE_BLOCK_REF_RE.exec(plain)) !== null) {
        const dstBlockId = match[1];
        if (!dstBlockId || linkedBlockIds.has(dstBlockId)) continue;
        const key = `block_ref:#${dstBlockId}`;
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);
        out.push({
          srcBlockId: b.id,
          kind: "block_ref",
          dstBlockId,
          snippet,
        });
      }
    }
  }
  return out;
}

/**
 * 抽出块树里全部内部链接。同一块内重复引用同一个节点只算一次
 * （反链面板按「哪个块提到了我」展示，重复没有信息量）。
 */
export function extractNodeRefs(tree: BlockTree): NodeRef[] {
  const out: NodeRef[] = [];
  for (const b of Object.values(tree.blocks)) {
    if (b.type === "embedBlock") {
      const targetNodeId = typeof b.props["targetNodeId"] === "string" ? b.props["targetNodeId"].trim() : "";
      if (targetNodeId) {
        out.push({ targetNodeId, blockId: b.id, text: "同步嵌入块" });
      }
      continue;
    }
    if (b.type === "subpage") {
      const targetNodeId = typeof b.props["nodeId"] === "string" ? b.props["nodeId"].trim() : "";
      if (targetNodeId) {
        const title = typeof b.props["title"] === "string" && b.props["title"].trim() ? b.props["title"].trim() : "子页面";
        out.push({ targetNodeId, blockId: b.id, text: title });
      }
      continue;
    }
    // 一块里可以引用多个页面（同一个块的不同片段），逐个记；同一目标只留第一次
    const texts = new Map<string, string>();
    for (const n of b.content) {
      if (n.type === "mention") {
        const mentionId = typeof n.id === "string" ? n.id.trim() : "";
        if (mentionId && mentionId.length <= 64 && !texts.has(mentionId)) {
          texts.set(mentionId, n.label ? `@${n.label}` : "页面提及");
        }
        continue;
      }
      if (n.type !== "text") continue;
      for (const m of n.marks ?? []) {
        const href = markHref(m);
        const id = href ? nodeRefTarget(href) : null;
        // 链接文字可能被拆成多个 text 节点（不同 mark 组合），拼起来才完整
        if (id) texts.set(id, (texts.get(id) ?? "") + (n.text ?? ""));
      }
    }
    for (const [target, text] of texts) {
      out.push({ targetNodeId: target, blockId: b.id, text: text.trim() });
    }
  }
  return out;
}

/**
 * 主体（人类成员或 Agent）提及的链接前缀：`/u/<principalId>`。
 * 与 `/p/<nodeId>` 一样复用标准 link mark，保证 ProseMirror ⇄ BlockTree ⇄ Markdown 无损往返。
 * 同时兼容 Agent 或人类在纯文本中直接书写的 `@handle`。
 */
export const PRINCIPAL_REF_PREFIX = "/u/";

export function principalRefTarget(href: string): string | null {
  if (!href.startsWith(PRINCIPAL_REF_PREFIX)) return null;
  const id = href.slice(PRINCIPAL_REF_PREFIX.length).split(/[?#]/, 1)[0] ?? "";
  return id.length > 0 && id.length <= 64 ? id : null;
}

export interface PrincipalMentionRef {
  targetPrincipalId?: string;
  targetHandle?: string;
  blockId: string;
  authorId: string;
  snippet: string;
}

const HANDLE_MENTION_RE = /(?<![A-Za-z0-9._+-])@([a-z0-9][a-z0-9_-]{0,62})(?![A-Za-z0-9_-])/gi;

/**
 * 抽出块树里全部主体提及（`/u/<principalId>` 链接或正文 `@handle`），忽略邮箱地址。
 * 同一块内同一 principalId 或 handle 只记一次。
 */
export function extractPrincipalMentions(tree: BlockTree): PrincipalMentionRef[] {
  const out: PrincipalMentionRef[] = [];
  for (const b of Object.values(tree.blocks)) {
    const principalIds = new Set<string>();
    const handles = new Set<string>();
    let plainText = "";

    for (const n of b.content) {
      if (n.type === "hardBreak") {
        plainText += " ";
        continue;
      }
      if (n.type !== "text") continue;
      const piece = n.text ?? "";
      plainText += piece;

      let hasPrincipalLink = false;
      for (const m of n.marks ?? []) {
        const href = markHref(m);
        const pid = href ? principalRefTarget(href) : null;
        if (pid) {
          principalIds.add(pid);
          hasPrincipalLink = true;
        }
      }

      if (!hasPrincipalLink && piece.includes("@")) {
        HANDLE_MENTION_RE.lastIndex = 0;
        let match: RegExpExecArray | null;
        while ((match = HANDLE_MENTION_RE.exec(piece)) !== null) {
          const handle = match[1]?.toLowerCase();
          if (handle) handles.add(handle);
        }
      }
    }

    if (principalIds.size === 0 && handles.size === 0) continue;
    const snippet = plainText.replace(/\s+/g, " ").trim().slice(0, 160);
    const authorId = b.lastEdit ?? b.author;

    for (const targetPrincipalId of principalIds) {
      out.push({ targetPrincipalId, blockId: b.id, authorId, snippet });
    }
    for (const targetHandle of handles) {
      out.push({ targetHandle, blockId: b.id, authorId, snippet });
    }
  }
  return out;
}

export function isBlockTree(value: unknown): value is BlockTree {
  if (!value || typeof value !== "object") return false;
  const t = value as Partial<BlockTree>;
  return t.version === 1 && Array.isArray(t.root) && !!t.blocks && typeof t.blocks === "object";
}

/**
 * 扁平块树 → 嵌套输入。用于把编辑器/协作投影的结果交回 node.setBlocks。
 * 逆操作是 normalizeTree，两者往返保持 id / 顺序 / 作者 / props 不变。
 */
export function treeToInput(tree: BlockTree): InputBlock[] {
  const inputOf = (id: string): InputBlock => {
    const b = tree.blocks[id];
    if (!b) throw new AppError("bad_request", `块树引用了不存在的块 ${id}`);
    return {
      id: b.id,
      type: b.type,
      content: b.content,
      props: b.props,
      author: b.author || undefined,
      lastEdit: b.lastEdit || undefined,
      ...(b.provenance ? { provenance: b.provenance } : {}),
      children: b.children.map(inputOf),
    };
  };
  return tree.root.map(inputOf);
}

/* ------------------------------ 块级补丁 ------------------------------ */

/**
 * 块级补丁：Agent 不必为改一行而回传整篇文档。
 *
 * 四种原语足够覆盖「整理待办」这类真实任务。全部按顺序应用，
 * 任一失败整批失败 —— 半套补丁落库比不做更糟。
 */
export const BlockPatchSchema = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("insert"),
    /** 父块；省略或 null 表示顶层。 */
    parentId: z.string().nullish(),
    /** 插在哪个兄弟之后；省略表示追加到末尾。 */
    afterId: z.string().nullish(),
    block: InputBlockSchema,
  }),
  z.object({
    op: z.literal("update"),
    blockId: z.string(),
    /** 只给要改的字段；type 变了按新类型校验。 */
    type: z.string().min(1).max(64).optional(),
    text: z.string().optional(),
    content: z.array(InlineNodeSchema).optional(),
    props: z.record(z.string(), z.unknown()).optional(),
    /** 可选更新或清除块级来源元数据（传 null 清除） */
    provenance: BlockProvenanceSchema.nullable().optional(),
    /** 乐观并发：块当前文本必须匹配，否则拒绝（防覆盖他人刚做的编辑）。 */
    expectedText: z.string().optional(),
  }),
  z.object({
    op: z.literal("delete"),
    blockId: z.string(),
  }),
  z.object({
    op: z.literal("move"),
    blockId: z.string(),
    parentId: z.string().nullish(),
    afterId: z.string().nullish(),
  }),
]);

export type BlockPatch = z.output<typeof BlockPatchSchema>;

function cloneTree(tree: BlockTree): BlockTree {
  const blocks: Record<string, Block> = {};
  for (const [id, b] of Object.entries(tree.blocks)) {
    blocks[id] = {
      ...b,
      content: [...b.content],
      props: structuredClone(b.props),
      ...(b.provenance ? { provenance: { ...b.provenance } } : {}),
      children: [...b.children],
    };
  }
  return { version: 1, root: [...tree.root], blocks };
}

/** 某个 id 的全部后代（含自身），用于阻止把块移进自己的子树。 */
function subtreeIds(tree: BlockTree, id: string): Set<string> {
  const out = new Set<string>();
  const visit = (cur: string) => {
    if (out.has(cur)) return;
    out.add(cur);
    for (const child of tree.blocks[cur]?.children ?? []) visit(child);
  };
  visit(id);
  return out;
}

/**
 * 应用一批块级补丁，返回新树（不改入参）。
 *
 * editor 是本次编辑者：新增的块 author / lastEdit 都是它，
 * 被修改的块只更新 lastEdit，author 保持「谁最初写的」不变。
 */
export function patchTree(
  input: BlockTree,
  patches: BlockPatch[],
  editor: string,
): BlockTree {
  const tree = cloneTree(input);
  const fail = (msg: string): never => {
    throw new AppError("bad_request", msg);
  };
  const siblingsOf = (parentId: string | null | undefined): string[] => {
    if (!parentId) return tree.root;
    const parent = tree.blocks[parentId] ?? fail(`父块不存在: ${parentId}`);
    return parent.children;
  };

  const insertInto = (parentId: string | null | undefined, afterId: string | null | undefined, block: InputBlock) => {
    const siblings = siblingsOf(parentId);
    const nested = normalizeTree([block], editor);
    // normalizeTree 生成的是独立树；把其中的块并入当前树
    const newId = nested.root[0] ?? fail("插入的块为空");
    for (const [id, b] of Object.entries(nested.blocks)) {
      if (tree.blocks[id]) fail(`块 ID 已存在: ${id}`);
      tree.blocks[id] = b;
    }
    const at = afterId ? siblings.indexOf(afterId) : -1;
    if (afterId && at < 0) fail(`afterId 不在同一层级: ${afterId}`);
    siblings.splice(at < 0 ? siblings.length : at + 1, 0, newId);
    return newId;
  };

  const assertMaxDepth = () => {
    const walkDepth = (ids: string[], depth: number) => {
      if (ids.length > 0 && depth > MAX_DEPTH) {
        fail(`块嵌套超过 ${MAX_DEPTH} 层`);
      }
      for (const id of ids) {
        const blk = tree.blocks[id];
        if (blk && blk.children.length > 0) {
          walkDepth(blk.children, depth + 1);
        }
      }
    };
    walkDepth(tree.root, 1);
  };

  for (const p of patches) {
    switch (p.op) {
      case "insert": {
        insertInto(p.parentId, p.afterId, p.block);
        assertMaxDepth();
        break;
      }
      case "update": {
        const b = tree.blocks[p.blockId] ?? fail(`块不存在: ${p.blockId}`);
        if (p.expectedText !== undefined && blockText(b) !== p.expectedText) {
          fail(`块内容已变化，请重新读取后再改: ${p.blockId}`);
        }
        if (p.type !== undefined) b.type = p.type;
        if (p.content !== undefined) b.content = normalizeInlineContent(p.content);
        else if (p.text !== undefined) b.content = [{ type: "text", text: p.text }];
        if (p.props !== undefined) {
          b.props = normalizeBlockProps(b.type, p.props);
        } else {
          b.props = normalizeBlockProps(b.type, b.props);
        }
        if (p.provenance !== undefined) {
          const prov = normalizeBlockProvenance(p.provenance);
          if (prov) b.provenance = prov;
          else delete b.provenance;
        }
        b.lastEdit = editor;
        break;
      }
      case "delete": {
        if (!tree.blocks[p.blockId]) fail(`块不存在: ${p.blockId}`);
        for (const id of subtreeIds(tree, p.blockId)) delete tree.blocks[id];
        const removeFrom = (list: string[]) => {
          const i = list.indexOf(p.blockId);
          if (i >= 0) list.splice(i, 1);
        };
        removeFrom(tree.root);
        for (const b of Object.values(tree.blocks)) removeFrom(b.children);
        break;
      }
      case "move": {
        const b = tree.blocks[p.blockId] ?? fail(`块不存在: ${p.blockId}`);
        if (p.parentId && subtreeIds(tree, p.blockId).has(p.parentId)) {
          fail("不能把块移动到它自己的子树里");
        }
        if (p.parentId) siblingsOf(p.parentId); // 校验父块存在
        const detach = (list: string[]) => {
          const i = list.indexOf(p.blockId);
          if (i >= 0) list.splice(i, 1);
        };
        detach(tree.root);
        for (const other of Object.values(tree.blocks)) detach(other.children);
        const siblings = siblingsOf(p.parentId);
        const at = p.afterId ? siblings.indexOf(p.afterId) : -1;
        if (p.afterId && at < 0) fail(`afterId 不在同一层级: ${p.afterId}`);
        siblings.splice(at < 0 ? siblings.length : at + 1, 0, p.blockId);
        assertMaxDepth();
        b.lastEdit = editor;
        break;
      }
    }
  }
  return tree;
}
