/**
 * 块树：持久真相。
 *
 * 设计约束（见 docs/02-architecture.md §3.2）：
 * - 块 ID 由应用层生成（ULID），不用任何 CRDT 的 element id。
 * - 只允许浅层嵌套，深度上限 8。
 * - 输入用嵌套 JSON（对 Agent 友好），存储用扁平 map（对 diff 友好）。
 */
import { AppError, canonicalJson, ulid } from "@syno/shared";
import { z } from "zod";

export const MAX_DEPTH = 8;

/**
 * 内联节点。两种形态：
 * - text：带可选 marks（字符串或 {type, attrs}，如 link 需要 href）
 * - hardBreak：软换行，无内容
 * 存储保持宽松（旧数据里的纯字符串 marks 仍然合法）。
 */
export const InlineNodeSchema = z.object({
  type: z.enum(["text", "hardBreak"]),
  text: z.string().optional(),
  marks: z
    .array(z.union([z.string(), z.object({ type: z.string(), attrs: z.record(z.string(), z.unknown()) })]))
    .optional(),
}).superRefine((n, ctx) => {
  if (n.type === "text" && typeof n.text !== "string") {
    ctx.addIssue({ code: "custom", message: "text 节点必须有 text 字段" });
  }
});

export type InlineNode = z.output<typeof InlineNodeSchema>;

/** 存储态块 */
export interface Block {
  id: string;
  type: string;
  content: InlineNode[];
  props: Record<string, unknown>;
  author: string;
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
  children?: InputBlock[];
}

export const EMPTY_TREE: BlockTree = { version: 1, root: [], blocks: {} };

/**
 * 嵌套输入 → 扁平存储。缺失的 id 当场生成，作者记为当前主体。
 * 重复 id 直接报错——宁可失败，也不要静默产生引用漂移。
 */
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
      const content: InlineNode[] =
        b.content ?? (b.text !== undefined ? [{ type: "text", text: b.text }] : []);
      const childIds = b.children ? walk(b.children, depth + 1) : [];
      blocks[id] = {
        id,
        type: b.type,
        content,
        props: b.props ?? {},
        author: b.author ?? author,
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
  return b.content.map((n) => n.text ?? "").join("");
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
  const changed = [...afterIds].filter((id) => {
    if (!beforeIds.has(id)) return false;
    const a = before.blocks[id];
    const b = after.blocks[id];
    if (!a || !b) return false;
    return (
      a.type !== b.type ||
      canonicalJson(a.content) !== canonicalJson(b.content) ||
      canonicalJson(a.props) !== canonicalJson(b.props) ||
      canonicalJson(a.children) !== canonicalJson(b.children)
    );
  });
  return { added, removed, changed, before: beforeIds.size, after: afterIds.size };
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

/** 从 href 取被引用的节点 id；不是内部链接返回 null */
export function nodeRefTarget(href: string): string | null {
  if (!href.startsWith(NODE_REF_PREFIX)) return null;
  const id = href.slice(NODE_REF_PREFIX.length).split(/[?#]/, 1)[0] ?? "";
  return id.length > 0 && id.length <= 64 ? id : null;
}

export interface NodeRef {
  targetNodeId: string;
  blockId: string;
  /** 链接文字，反链面板直接展示，不用回查 */
  text: string;
}

function markHref(mark: InlineNode["marks"] extends (infer M)[] | undefined ? M : never): string | null {
  if (typeof mark === "string") return null;
  if (mark.type !== "link") return null;
  const href = mark.attrs?.href;
  return typeof href === "string" ? href : null;
}

/**
 * 抽出块树里全部内部链接。同一块内重复引用同一个节点只算一次
 * （反链面板按「哪个块提到了我」展示，重复没有信息量）。
 */
export function extractNodeRefs(tree: BlockTree): NodeRef[] {
  const out: NodeRef[] = [];
  for (const b of Object.values(tree.blocks)) {
    // 一块里可以引用多个页面（同一个块的不同片段），逐个记；同一目标只留第一次
    const texts = new Map<string, string>();
    for (const n of b.content) {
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
      children: b.children.map(inputOf),
    };
  };
  return tree.root.map(inputOf);
}
