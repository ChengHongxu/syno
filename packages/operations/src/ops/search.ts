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
        matchIn: z.enum(["title", "body"]).describe("命中位置；标题命中优先展示"),
      }),
    ),
  }),
  relation: "viewer",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id }),
  baseRisk: 0,
  reversible: false,
  mcp: true,
  async execute(input, ctx, c) {
    // 按空白切词，多词之间是 AND：搜「设计 评审」不会因为两个词分处不同段落而漏掉
    const terms = input.query
      .split(/\s+/)
      .map((t) => t.trim())
      .filter(Boolean)
      .slice(0, 5);
    if (terms.length === 0) return { hits: [] };

    const esc = (t: string) => `%${t.replace(/[%_\\]/g, (m) => `\\${m}`)}%`;
    // 每个词一组条件，参数位置在下面按序号拼
    const params: unknown[] = [ctx.principal.workspace_id, input.spaceId ?? null];
    const termSql = terms.map((t) => {
      params.push(esc(t));
      const i = params.length;
      return `(n.title ilike $${i} or n.doc::text ilike $${i})`;
    });
    params.push(subjectOf(ctx.principal.id));
    const subjectIdx = params.length;

    // 候选多取一些再在内存里排序：SQL 里算不出「标题完全匹配」这种相关性，
    // 全量拿又不现实，200 条足够覆盖一个词的常见结果
    const pool = Math.min(input.limit * 10, 200);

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
          and ${termSql.join(" and ")}
          and exists (
            select 1 from grants g
             where g.workspace_id = n.workspace_id
               and g.subject = $${subjectIdx}
               and g.object = any(array[
                     'node:' || n.id,
                     'space:' || n.space_id,
                     'workspace:' || n.workspace_id
                   ])
               and g.relation = any(array['viewer','commenter','approver','editor','publisher','owner'])
               and (g.expires_at is null or g.expires_at > now())
          )
        order by n.updated_at desc
        limit ${pool}`,
      params,
    );

    const needle = terms[0]!.toLowerCase();
    const whole = input.query.toLowerCase();

    const scored = res.rows.map((r) => {
      const title = r.title.toLowerCase();
      const hit = findBlock(isBlockTree(r.doc) ? r.doc : null, needle);
      // 标题相关性：完全匹配 > 前缀 > 包含；都命中不了才按正文算
      let score = 0;
      let matchIn: "title" | "body" = "body";
      if (title === whole) { score = 100; matchIn = "title"; }
      else if (title.startsWith(whole)) { score = 60; matchIn = "title"; }
      else if (title.includes(whole)) { score = 40; matchIn = "title"; }
      else if (hit) score = 10;
      return {
        r,
        hit,
        score,
        matchIn,
      };
    });

    scored.sort((a, b) => b.score - a.score || b.r.updated_at.getTime() - a.r.updated_at.getTime());

    return {
      hits: scored.slice(0, input.limit).map(({ r, hit, matchIn }) => ({
        nodeId: r.id,
        title: r.title,
        spaceId: r.space_id,
        updatedAt: r.updated_at.toISOString(),
        // 正文里也有同一段文字时，片段会和标题一模一样，那是噪音；
        // 块树解析不出来时也不再退回标题 —— 标题就在上一行
        snippet: hit && hit.snippet !== r.title ? hit.snippet : "",
        blockId: hit?.blockId ?? null,
        matchIn,
      })),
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
