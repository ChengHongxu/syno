import type { PoolClient } from "pg";
import { z } from "zod";
import { blockText, isBlockTree, treeText, type Block, type BlockTree } from "@syno/blocks";
import { defineOp } from "../types.js";
import { nodeViewerAclExistsSql, subjectOf } from "../policy.js";
import { loadBulkDenyReadByNode, redactBlockTree } from "../block-acl.js";
import { hasNodesPlainTextColumn } from "../plain-text.js";

/** 运行期探测 ParadeDB pg_search + BM25 索引可用性（进程级缓存），不可用时自动优雅降级为 pg_trgm + plain_text */
let bm25AvailablePromise: Promise<boolean> | null = null;

async function hasParadeDbBm25(c: PoolClient): Promise<boolean> {
  if (!bm25AvailablePromise) {
    bm25AvailablePromise = c
      .query<{ ok: boolean }>(
        `select (
           exists (select 1 from pg_extension where extname = 'pg_search')
           and exists (
             select 1 from pg_indexes
              where tablename = 'nodes'
                and indexdef ilike '%using bm25%'
           )
         ) as ok`,
      )
      .then((r) => Boolean(r.rows[0]?.ok))
      .catch(() => false);
  }
  return bm25AvailablePromise;
}

interface SearchCandidateRow {
  id: string;
  title: string;
  space_id: string;
  updated_at: Date;
  doc: unknown;
  rank_score: number;
}

/**
 * 检索：标题 + 物化纯文本列（plain_text）匹配，**ACL 先行过滤**。
 *
 * 顺序不能反：先过滤再排序。反过来写就是数据泄漏。
 *
 * 检索引擎策略：
 * 1. 若部署实例启用了 ParadeDB `pg_search` 且对 `nodes` 建有 BM25 索引，优先走 BM25 相关性召回；
 * 2. 标准 PostgreSQL 18 实例自动降级为 `nodes.title` + `nodes.plain_text` 的 `pg_trgm` GIN 索引召回
 *    与相似度排序，避免全表扫描 TOAST `doc::text`；
 * 3. 所有候选在内存中做块级 ACL 脱敏 + 可见纯文本严格二次核验，彻底消除 JSON 结构键名（如 `paragraph` / `blockId`）
 *    误命中与 `deny_read` 布尔侧信道。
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
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id, anyScope: true }),
  baseRisk: 0,
  reversible: false,
  mcp: true,
  async execute(input, ctx, c) {
    // 空白切词 + 中文 ICU 分词（Intl.Segmenter）：搜「设计看板」会自动切分为「设计」「看板」做多词 AND，
    // 同时对连续完整短语匹配赋予更高相关性权重。
    const terms = tokenizeQuery(input.query);
    if (terms.length === 0) return { hits: [] };

    const whole = input.query.trim().toLowerCase();
    const subject = subjectOf(ctx.principal.id);
    // 候选多取一些再在内存里做精确块级定位与相关性排序，200 条足够覆盖常见查询
    const pool = Math.min(input.limit * 10, 200);

    const hasPlainText = await hasNodesPlainTextColumn(c, ctx.pool);
    let rows: SearchCandidateRow[] | null = null;

    if (hasPlainText && (await hasParadeDbBm25(c))) {
      try {
        const bm25Query = terms.join(" AND ");
        const bm25Res = await c.query<SearchCandidateRow>(
          `select n.id, n.title, n.space_id, n.updated_at, n.doc,
                  coalesce(paradedb.score(n.id), 0)::double precision as rank_score
             from nodes n
            where n.workspace_id = $1
              and n.deleted_at is null
              and ($2::text is null or n.space_id = $2)
              and (n.title @@@ $3 or n.plain_text @@@ $3)
              and ${nodeViewerAclExistsSql("$4", "n")}
            order by rank_score desc, n.updated_at desc
            limit ${pool}`,
          [ctx.principal.workspace_id, input.spaceId ?? null, bm25Query, subject],
        );
        rows = bm25Res.rows;
      } catch {
        // ParadeDB 查询遇到特殊语法字符时静默回退至 pg_trgm + plain_text
        rows = null;
      }
    }

    if (!rows) {
      const esc = (t: string) => `%${t.replace(/[%_\\]/g, (m) => `\\${m}`)}%`;
      const params: unknown[] = [ctx.principal.workspace_id, input.spaceId ?? null];
      const termSql = terms.map((t) => {
        params.push(esc(t));
        const i = params.length;
        // 优先命中 title / plain_text（走 pg_trgm GIN 索引）；对未升级或未回填行平滑兜底
        return hasPlainText
          ? `(n.title ilike $${i} escape '\\' or n.plain_text ilike $${i} escape '\\' or (n.plain_text is null and n.doc is not null and n.doc::text ilike $${i} escape '\\'))`
          : `(n.title ilike $${i} escape '\\' or (n.doc is not null and n.doc::text ilike $${i} escape '\\'))`;
      });
      params.push(subject);
      const subjectIdx = params.length;
      params.push(whole);
      const wholeIdx = params.length;

      const rankExpr = hasPlainText
        ? `greatest(similarity(n.title, $${wholeIdx}), similarity(coalesce(n.plain_text, ''), $${wholeIdx}))::double precision`
        : `similarity(n.title, $${wholeIdx})::double precision`;

      const res = await c.query<SearchCandidateRow>(
        `select n.id, n.title, n.space_id, n.updated_at, n.doc,
                ${rankExpr} as rank_score
           from nodes n
          where n.workspace_id = $1
            and n.deleted_at is null
            and ($2::text is null or n.space_id = $2)
            and ${termSql.join(" and ")}
            and ${nodeViewerAclExistsSql(`$${subjectIdx}`, "n")}
          order by rank_score desc, n.updated_at desc
          limit ${pool}`,
        params,
      );
      rows = res.rows;
    }

    const denyReadMap = await loadBulkDenyReadByNode(
      c,
      ctx.principal,
      rows.map((r) => r.id),
    );

    const scored = rows.flatMap((r) => {
      const title = r.title.toLowerCase();
      const rawTree = isBlockTree(r.doc) ? r.doc : null;
      const denySet = denyReadMap.get(r.id);
      const tree = rawTree && denySet ? redactBlockTree(rawTree, denySet) : rawTree;
      // 始终基于「标题 + 脱敏后可见纯文本」核验全部词元：
      // 既消除 deny_read 布尔侧信道，也保证 JSON 结构字段名永不产生误命中
      const visibleText = `${title}\n${tree ? treeText(tree).toLowerCase() : ""}`;
      if (!terms.every((t) => visibleText.includes(t.toLowerCase()))) {
        return [];
      }
      const hit = findBlock(tree, whole) ?? findBlockByTerms(tree, terms);
      const allTermsInTitle = terms.every((t) => title.includes(t.toLowerCase()));
      // 标题相关性：完全匹配 > 前缀 > 整串包含 > 分词全部命中标题 > 正文整串命中 > 正文分词命中
      let score = 0;
      let matchIn: "title" | "body" = "body";
      if (title === whole) { score = 100; matchIn = "title"; }
      else if (title.startsWith(whole)) { score = 60; matchIn = "title"; }
      else if (title.includes(whole)) { score = 45; matchIn = "title"; }
      else if (allTermsInTitle) { score = 35; matchIn = "title"; }
      else if (hit) {
        score = hit.snippet.toLowerCase().includes(whole) ? 18 : 10;
      }
      // 叠加来自 BM25 / pg_trgm 的细粒度相关性作为同档位排序权重
      const engineBoost = Number.isFinite(r.rank_score) ? Math.min(r.rank_score * 5, 5) : 0;
      return [{
        r,
        hit,
        score: score + engineBoost,
        matchIn,
      }];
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

const CJK_RE = /[一-鿿]/;
const ZH_SEGMENTER =
  typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter("zh-CN", { granularity: "word" })
    : null;

/**
 * 将检索词切分为最多 6 个检索词元：
 * - 先按空白切分；
 * - 对长度 > 2 且含中文的连续串，用 ICU 中文词典分词（如「设计看板」→ `["设计", "看板"]`）。
 */
export function tokenizeQuery(query: string): string[] {
  const rawParts = query
    .split(/\s+/)
    .map((t) => t.trim())
    .filter(Boolean);
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (w: string) => {
    const key = w.toLowerCase();
    if (!key || seen.has(key)) return;
    seen.add(key);
    out.push(w);
  };
  for (const part of rawParts) {
    if (ZH_SEGMENTER && part.length > 2 && CJK_RE.test(part)) {
      const segs = [...ZH_SEGMENTER.segment(part)]
        .filter((s) => s.isWordLike)
        .map((s) => s.segment.trim())
        .filter(Boolean);
      const multiCharSegs = segs.filter((s) => s.length >= 2 || !CJK_RE.test(s));
      const chosen = multiCharSegs.length > 0 ? multiCharSegs : segs;
      for (const s of chosen) push(s);
    } else {
      push(part);
    }
    if (out.length >= 6) break;
  }
  return out.slice(0, 6);
}

function blockSearchText(block: Block): string {
  const inline = block.content
    .map((n) => {
      if (n.type === "hardBreak") return " ";
      if (n.type === "inlineMath") return n.latex ?? "";
      if (n.type === "mention") return n.label ? `@${n.label}` : "";
      return n.text ?? " ";
    })
    .join("")
    .replace(/\s+/g, " ")
    .trim();
  if (inline) return inline;
  return blockText(block).replace(/\s+/g, " ").trim();
}

function findBlockByTerms(tree: BlockTree | null, terms: string[]): BlockHit | null {
  if (!tree || terms.length === 0) return null;
  const lowered = terms.map((t) => t.toLowerCase());
  const order = flatten(tree);
  let best: { id: string; text: string; matched: number; firstIdx: number; firstLen: number; covered: Set<string> } | null = null;
  const candidates: Array<{ id: string; text: string; low: string }> = [];
  for (const id of order) {
    const block = tree.blocks[id];
    if (!block) continue;
    const text = blockSearchText(block);
    if (!text) continue;
    const low = text.toLowerCase();
    candidates.push({ id, text, low });
    const covered = new Set<string>();
    let firstIdx = -1;
    let firstLen = 0;
    for (const term of lowered) {
      const idx = low.indexOf(term);
      if (idx >= 0) {
        covered.add(term);
        if (firstIdx < 0 || idx < firstIdx) {
          firstIdx = idx;
          firstLen = term.length;
        }
      }
    }
    const matched = covered.size;
    if (matched > 0 && (!best || matched > best.matched)) {
      best = { id, text, matched, firstIdx, firstLen, covered };
      if (matched === lowered.length) break;
    }
  }
  if (!best) return null;
  const sliceAround = (text: string, idx: number, len: number, padBefore = 24, padAfter = 45) => {
    const from = Math.max(0, idx - padBefore);
    const to = Math.min(text.length, idx + len + padAfter);
    return `${from > 0 ? "…" : ""}${text.slice(from, to)}${to < text.length ? "…" : ""}`;
  };
  const parts = [sliceAround(best.text, best.firstIdx, best.firstLen, 30, 60)];
  if (best.covered.size < lowered.length) {
    for (const term of lowered) {
      if (best.covered.has(term)) continue;
      for (const c of candidates) {
        if (c.id === best.id) continue;
        const idx = c.low.indexOf(term);
        if (idx >= 0) {
          parts.push(sliceAround(c.text, idx, term.length, 16, 28));
          best.covered.add(term);
          break;
        }
      }
      if (parts.length >= 3) break;
    }
  }
  return {
    blockId: best.id,
    snippet: parts.join(" · "),
  };
}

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
    const text = blockSearchText(block);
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
