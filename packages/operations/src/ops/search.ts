import { z } from "zod";
import { isBlockTree, type BlockTree } from "@syno/blocks";
import { defineOp } from "../types.js";
import { subjectOf } from "../policy.js";

/**
 * 检索：标题 + 块文本的匹配，**ACL 先行过滤**。
 *
 * 顺序不能反：先过滤再排序。反过来写就是数据泄漏。
 *
 * 分词仍是待办：本地容器只有 pg_trgm，而它对中文无效（trigram 按字节切，
 * 中文词之间没有可比的三元组，similarity 恒为 0），pg_search 装不进这个
 * 库。所以这里仍是 ILIKE 子串匹配 —— 中文用子串本来就不算差，缺的是词形
 * 归并与相关性排序。换 pg_search 时这条顺序不变。
 *
 * 但「块级命中」是真做了：片段取自命中的那个块，而不是把整篇 JSON
 * 序列化后从中间硬切。后者会把 `{"type":"paragraph","content":[...`
 * 这类结构噪音混进片段里，读起来像乱码。
 */
export const search = defineOp({
  name: "search",
  title: "检索知识",
  description:
    "在当前身份可访问的范围内检索文档标题与正文，返回块级命中的片段。" +
    "回答「某个主题在哪里被记录过」时首选此工具；它能绕过目录结构直接找到内容。" +
    "只读操作。结果已按权限过滤，不会返回无权访问的内容。",
  input: z.object({
    query: z.string().min(1).max(200),
    limit: z.number().int().min(1).max(50).default(10),
    spaceId: z.string().optional(),
  }),
  output: z.object({
    hits: z.array(
      z.object({
        nodeId: z.string(),
        title: z.string(),
        spaceId: z.string(),
        updatedAt: z.string(),
        snippet: z.string(),
        blockId: z.string().nullable().describe("命中的块；命中标题时为 null"),
      }),
    ),
  }),
  relation: "viewer",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id }),
  baseRisk: 0,
  reversible: false,
  mcp: true,
  async execute(input, ctx, c) {
    const like = `%${input.query.replace(/[%_\\]/g, (m) => `\\${m}`)}%`;
    const res = await c.query<{
      id: string;
      title: string;
      space_id: string;
      updated_at: Date;
      doc: unknown;
    }>(
      `select n.id, n.title, n.space_id, n.updated_at, n.doc
         from nodes n
        where n.workspace_id = $1
          and n.deleted_at is null
          and ($2::text is null or n.space_id = $2)
          and (n.title ilike $3 or n.doc::text ilike $3)
          and exists (
            select 1 from grants g
             where g.workspace_id = n.workspace_id
               and g.subject = $4
               and g.object = any(array[
                     'node:' || n.id,
                     'space:' || n.space_id,
                     'workspace:' || n.workspace_id
                   ])
               and g.relation = any(array['viewer','commenter','approver','editor','publisher','owner'])
               and (g.expires_at is null or g.expires_at > now())
          )
        order by n.updated_at desc
        limit $5`,
      [ctx.principal.workspace_id, input.spaceId ?? null, like, subjectOf(ctx.principal.id), input.limit],
    );

    const needle = input.query.toLowerCase();

    return {
      hits: res.rows.map((r) => {
        const hit = findBlock(isBlockTree(r.doc) ? r.doc : null, needle);
        return {
          nodeId: r.id,
          title: r.title,
          spaceId: r.space_id,
          updatedAt: r.updated_at.toISOString(),
          // 标题命中、或块树解析不出来时，退回标题 —— 总比切一段 JSON 强
          snippet: hit?.snippet ?? r.title,
          blockId: hit?.blockId ?? null,
        };
      }),
    };
  },
});

export interface BlockHit {
  blockId: string;
  snippet: string;
}

/**
 * 找出第一个命中的块，返回它周围的文字。
 *
 * 只在块自身的文字里找，不在序列化后的整篇里找：命中的是内容，
 * 不是结构字段名。找不到（比如只命中了 props 里的 URL）就交给标题兜底。
 */
export function findBlock(tree: BlockTree | null, needle: string): BlockHit | null {
  if (!tree) return null;
  const order = flatten(tree);
  for (const id of order) {
    const block = tree.blocks[id];
    if (!block) continue;
    const text = block.content.map((n) => n.text ?? " ").join("").replace(/\s+/g, " ").trim();
    if (!text) continue;
    const idx = text.toLowerCase().indexOf(needle);
    if (idx < 0) continue;
    const from = Math.max(0, idx - 30);
    const to = Math.min(text.length, idx + needle.length + 60);
    return {
      blockId: id,
      snippet: `${from > 0 ? "…" : ""}${text.slice(from, to)}${to < text.length ? "…" : ""}`,
    };
  }
  return null;
}

/** 按文档顺序展开块 ID（树是扁平的引用图，需要走一遍） */
function flatten(tree: BlockTree): string[] {
  const out: string[] = [];
  const visit = (ids: string[]) => {
    for (const id of ids) {
      const b = tree.blocks[id];
      if (!b) continue;
      out.push(id);
      visit(b.children);
    }
  };
  visit(tree.root);
  return out;
}
