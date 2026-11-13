import { z } from "zod";
import { defineOp } from "../types.js";
import { subjectOf } from "../policy.js";

/**
 * M0 检索：标题 + 块文本的模糊匹配，**ACL 先行过滤**。
 *
 * 顺序不能反：先过滤再排序。反过来写就是数据泄漏。
 * M1 会换成 pg_search(pdb.jieba) + pgvector + RRF，但这条顺序不变。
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

    return {
      hits: res.rows.map((r) => {
        const raw = typeof r.doc === "object" && r.doc ? JSON.stringify(r.doc) : "";
        const idx = raw.toLowerCase().indexOf(input.query.toLowerCase());
        const snippet =
          idx >= 0
            ? raw.slice(Math.max(0, idx - 40), idx + input.query.length + 80)
            : r.title;
        return {
          nodeId: r.id,
          title: r.title,
          spaceId: r.space_id,
          updatedAt: r.updated_at.toISOString(),
          snippet: snippet.replace(/\\n/g, " ").slice(0, 200),
        };
      }),
    };
  },
});
