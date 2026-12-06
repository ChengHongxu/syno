import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { blockText, isBlockTree, treeText, type Block, type BlockTree } from "@syno/blocks";
import { AppError } from "@syno/shared";
import { defineOp } from "../types.js";
import { nodeViewerAclExistsSql, subjectOf } from "../policy.js";
import { loadBulkDenyReadByNode, redactBlockTree } from "../block-acl.js";
import { hasNodesPlainTextColumn } from "../plain-text.js";
import { computeRrfScore, formatPgVectorLiteral } from "../embeddings.js";
import { hasNodeEmbeddingsTable, hasPgVectorColumn } from "../embedding-indexer.js";

const MIN_SEMANTIC_SIMILARITY = 0.25;

/** 运行期探测 ParadeDB pg_search + BM25 索引可用性（按 Pool 缓存），不可用时自动优雅降级为 pg_trgm + plain_text */
const poolsWithBm25 = new WeakMap<Pool, boolean>();

async function hasParadeDbBm25(c: PoolClient, pool?: Pool): Promise<boolean> {
  if (pool && poolsWithBm25.has(pool)) {
    return poolsWithBm25.get(pool) === true;
  }
  const ok = await c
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
  if (pool) poolsWithBm25.set(pool, ok);
  return ok;
}

export type SearchMode = "hybrid" | "keyword" | "semantic";
export type SearchEngine =
  | "bm25+vector-rrf"
  | "trgm+vector-rrf"
  | "bm25"
  | "trgm"
  | "vector";

interface SearchCandidateRow {
  id: string;
  title: string;
  space_id: string;
  updated_at: Date;
  doc: unknown;
  rank_score: number;
  lex_rank: number | null;
  vec_rank: number | null;
  sim_score: number;
  rrf_score: number;
}

/**
 * 检索 v2：关键词（BM25 / pg_trgm）+ 语义向量（pgvector / syno_cosine_similarity）+ SQL RRF(k=60) 混合融合。
 *
 * 安全基线：
 * 1. 先按工作空间与节点 viewer ACL 过滤，再排名与截断；
 * 2. 向量索引构建阶段已剥离 `deny_read` 块；检索输出阶段对所有候选再执行一次 `redactBlockTree`，
 *    并用脱敏后纯文本重新核验词元与清零未通过词元的 lexical RRF 加成，消除侧信道。
 */
export const search = defineOp({
  name: "search",
  title: "检索知识",
  description:
    "在当前身份可访问的范围内检索文档标题与正文，支持关键词、纯语义向量及 RRF(k=60) 混合检索，返回块级命中片段。" +
    "回答「某个主题在哪里被记录过」时首选此工具；结果已严格按权限过滤，不会返回无权访问的内容。",
  input: z.object({
    query: z.string().min(1).max(200),
    limit: z.number().int().min(1).max(50).default(10),
    spaceId: z.string().optional(),
    mode: z.enum(["hybrid", "keyword", "semantic"]).default("hybrid"),
  }),
  output: z.object({
    hits: z.array(
      z.object({
        nodeId: z.string(),
        title: z.string(),
        spaceId: z.string(),
        updatedAt: z.string(),
        snippet: z.string(),
        blockId: z.string().nullable().describe("命中的块；命中标题或全文语义时可为对应首块或 null"),
        matchIn: z.enum(["title", "body"]).describe("命中位置；标题命中优先展示"),
        matchSource: z.enum(["keyword", "semantic", "hybrid"]).optional().describe("命中来源：关键词/语义/混合融合"),
      }),
    ),
    engine: z.enum(["bm25+vector-rrf", "trgm+vector-rrf", "bm25", "trgm", "vector"]).optional(),
  }),
  relation: "viewer",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id, anyScope: true }),
  baseRisk: 0,
  reversible: false,
  mcp: true,
  async execute(input, ctx, c) {
    if (ctx.signal?.aborted) {
      throw new AppError("cancelled", "检索已取消");
    }
    ctx.reportProgress?.(1, 3, "准备关键词与向量检索参数");

    const terms = tokenizeQuery(input.query);
    const whole = input.query.trim().toLowerCase();
    const subject = subjectOf(ctx.principal.id);
    const candidateLimit = Math.min(input.limit * 10, 200);

    const hasPlainText = await hasNodesPlainTextColumn(c, ctx.pool);
    const bm25Ready = hasPlainText && (await hasParadeDbBm25(c, ctx.pool));

    let queryVec: number[] | null = null;
    let pgVectorReady = false;
    const provider = input.mode !== "keyword" ? (ctx.embeddingProvider ?? null) : null;

    if (provider && (await hasNodeEmbeddingsTable(c, ctx.pool))) {
      pgVectorReady = await hasPgVectorColumn(c, ctx.pool);
      try {
        const embedded = await provider.embed([input.query], {
          signal: ctx.signal,
          timeoutMs: 2500,
        });
        if (embedded[0] && embedded[0].length > 0) {
          queryVec = embedded[0];
        }
      } catch (err) {
        if (ctx.signal?.aborted || (err instanceof AppError && err.code === "cancelled")) {
          throw new AppError("cancelled", "检索已取消");
        }
        // hybrid 模式下向量化异常时平滑降级为纯关键词检索
        queryVec = null;
      }
    }

    if (ctx.signal?.aborted) {
      throw new AppError("cancelled", "检索已取消");
    }

    const useSemantic = input.mode !== "keyword" && queryVec !== null && provider !== null;
    const useLexical = input.mode !== "semantic" && terms.length > 0;

    if (!useLexical && !useSemantic) {
      const fallbackEngine: SearchEngine =
        input.mode === "semantic" ? "vector" : bm25Ready ? "bm25" : "trgm";
      return {
        hits: [],
        engine: fallbackEngine,
      };
    }

    const runCandidatesQuery = async (allowBm25: boolean): Promise<{
      rows: SearchCandidateRow[];
      engine: SearchEngine;
    }> => {
      const params: unknown[] = [ctx.principal.workspace_id, input.spaceId ?? null, subject];
      const aclSql = nodeViewerAclExistsSql("$3", "n");
      const ctes: string[] = [];

      if (useLexical) {
        if (allowBm25) {
          params.push(terms.join(" AND "));
          const bm25Idx = params.length;
          ctes.push(
            `lex_raw as (
              select n.id, n.title, n.space_id, n.updated_at, n.doc,
                     coalesce(paradedb.score(n.id), 0)::double precision as rank_score
                from nodes n
               where n.workspace_id = $1
                 and n.deleted_at is null
                 and ($2::text is null or n.space_id = $2)
                 and (n.title @@@ $${bm25Idx} or n.plain_text @@@ $${bm25Idx})
                 and ${aclSql}
               order by rank_score desc, n.updated_at desc
               limit ${candidateLimit}
            )`,
            `lexical as (
              select id, title, space_id, updated_at, doc, rank_score,
                     row_number() over (order by rank_score desc, updated_at desc) as lex_rank
                from lex_raw
            )`,
          );
        } else {
          const esc = (t: string) => `%${t.replace(/[%_\\]/g, (m) => `\\${m}`)}%`;
          const termPreds = terms.map((t) => {
            params.push(esc(t));
            const idx = params.length;
            return hasPlainText
              ? `(n.title ilike $${idx} escape '\\' or n.plain_text ilike $${idx} escape '\\' or (n.plain_text is null and n.doc is not null and n.doc::text ilike $${idx} escape '\\'))`
              : `(n.title ilike $${idx} escape '\\' or (n.doc is not null and n.doc::text ilike $${idx} escape '\\'))`;
          });
          params.push(whole);
          const wholeIdx = params.length;
          const rankExpr = hasPlainText
            ? `greatest(similarity(n.title, $${wholeIdx}), similarity(coalesce(n.plain_text, ''), $${wholeIdx}))::double precision`
            : `similarity(n.title, $${wholeIdx})::double precision`;

          ctes.push(
            `lex_raw as (
              select n.id, n.title, n.space_id, n.updated_at, n.doc,
                     ${rankExpr} as rank_score
                from nodes n
               where n.workspace_id = $1
                 and n.deleted_at is null
                 and ($2::text is null or n.space_id = $2)
                 and ${termPreds.join(" and ")}
                 and ${aclSql}
               order by rank_score desc, n.updated_at desc
               limit ${candidateLimit}
            )`,
            `lexical as (
              select id, title, space_id, updated_at, doc, rank_score,
                     row_number() over (order by rank_score desc, updated_at desc) as lex_rank
                from lex_raw
            )`,
          );
        }
      }

      if (useSemantic) {
        params.push(provider!.model);
        const modelIdx = params.length;
        let simExpr: string;
        if (pgVectorReady) {
          params.push(formatPgVectorLiteral(queryVec!));
          const vecIdx = params.length;
          simExpr = `coalesce(1.0 - (e.embedding_vec <=> $${vecIdx}::vector), 0.0)::double precision`;
        } else {
          params.push(queryVec);
          const vecIdx = params.length;
          simExpr = `syno_cosine_similarity(e.embedding, $${vecIdx}::double precision[])::double precision`;
        }
        const vecReadyCond = pgVectorReady ? "and e.embedding_vec is not null" : "";
        ctes.push(
          `sem_raw as (
            select n.id, n.title, n.space_id, n.updated_at, n.doc,
                   ${simExpr} as sim_score
              from node_embeddings e
              join nodes n on n.id = e.node_id
             where n.workspace_id = $1
               and n.deleted_at is null
               and ($2::text is null or n.space_id = $2)
               and e.model = $${modelIdx}
               ${vecReadyCond}
               and ${aclSql}
               and ${simExpr} >= ${MIN_SEMANTIC_SIMILARITY}
             order by sim_score desc, n.updated_at desc
             limit ${candidateLimit}
          )`,
          `semantic as (
            select id, title, space_id, updated_at, doc, sim_score,
                   row_number() over (order by sim_score desc, updated_at desc) as vec_rank
              from sem_raw
          )`,
        );
      }

      let finalSelect: string;
      let engine: SearchEngine;
      if (useLexical && useSemantic) {
        engine = allowBm25 ? "bm25+vector-rrf" : "trgm+vector-rrf";
        finalSelect = `
          select coalesce(l.id, s.id) as id,
                 coalesce(l.title, s.title) as title,
                 coalesce(l.space_id, s.space_id) as space_id,
                 coalesce(l.updated_at, s.updated_at) as updated_at,
                 coalesce(l.doc, s.doc) as doc,
                 coalesce(l.rank_score, 0)::double precision as rank_score,
                 l.lex_rank::int as lex_rank,
                 s.vec_rank::int as vec_rank,
                 coalesce(s.sim_score, 0)::double precision as sim_score,
                 (coalesce(1.0 / (60.0 + l.lex_rank), 0.0) + coalesce(1.0 / (60.0 + s.vec_rank), 0.0))::double precision as rrf_score
            from lexical l
            full outer join semantic s on s.id = l.id
           order by rrf_score desc, coalesce(l.updated_at, s.updated_at) desc
           limit ${candidateLimit}`;
      } else if (useSemantic) {
        engine = "vector";
        finalSelect = `
          select s.id, s.title, s.space_id, s.updated_at, s.doc,
                 0.0::double precision as rank_score,
                 null::int as lex_rank,
                 s.vec_rank::int as vec_rank,
                 s.sim_score::double precision as sim_score,
                 (1.0 / (60.0 + s.vec_rank))::double precision as rrf_score
            from semantic s
           order by rrf_score desc, s.updated_at desc
           limit ${candidateLimit}`;
      } else {
        engine = allowBm25 ? "bm25" : "trgm";
        finalSelect = `
          select l.id, l.title, l.space_id, l.updated_at, l.doc,
                 l.rank_score::double precision as rank_score,
                 l.lex_rank::int as lex_rank,
                 null::int as vec_rank,
                 0.0::double precision as sim_score,
                 (1.0 / (60.0 + l.lex_rank))::double precision as rrf_score
            from lexical l
           order by l.lex_rank asc
           limit ${candidateLimit}`;
      }

      const sql = `with ${ctes.join(",\n")} ${finalSelect}`;
      const res = await c.query<SearchCandidateRow>(sql, params);
      return { rows: res.rows, engine };
    };

    let rows: SearchCandidateRow[];
    let engine: SearchEngine;
    if (bm25Ready && useLexical) {
      try {
        ({ rows, engine } = await runCandidatesQuery(true));
      } catch {
        // ParadeDB 查询遇到特殊语法字符时静默回退至 pg_trgm + vector RRF
        ({ rows, engine } = await runCandidatesQuery(false));
      }
    } else {
      ({ rows, engine } = await runCandidatesQuery(false));
    }

    ctx.reportProgress?.(2, 3, "正在进行块级权限脱敏与 RRF 重排序");
    const denyReadMap = await loadBulkDenyReadByNode(
      c,
      ctx.principal,
      rows.map((r) => r.id),
    );

    const isHybridOrVector =
      engine === "bm25+vector-rrf" || engine === "trgm+vector-rrf" || engine === "vector";

    const scored = rows.flatMap((r) => {
      const title = r.title.toLowerCase();
      const rawTree = isBlockTree(r.doc) ? r.doc : null;
      const denySet = denyReadMap.get(r.id);
      const tree = rawTree && denySet ? redactBlockTree(rawTree, denySet) : rawTree;
      const visibleText = `${title}\n${tree ? treeText(tree).toLowerCase() : ""}`;
      const lexicalVerified =
        terms.length > 0 && terms.every((t) => visibleText.includes(t.toLowerCase()));
      const hasSemantic = r.vec_rank !== null;
      const hasLexicalHit = useLexical && r.lex_rank !== null && lexicalVerified;

      if (!hasLexicalHit && !hasSemantic) {
        return [];
      }

      let hit: BlockHit | null = null;
      let matchIn: "title" | "body" = "body";
      let lexicalScore = 0;
      let titleRrfBoost = 0;

      if (hasLexicalHit) {
        hit = findBlock(tree, whole) ?? findBlockByTerms(tree, terms);
        const allTermsInTitle = terms.every((t) => title.includes(t.toLowerCase()));
        if (title === whole) {
          lexicalScore = 100;
          titleRrfBoost = 0.05;
          matchIn = "title";
        } else if (title.startsWith(whole)) {
          lexicalScore = 60;
          titleRrfBoost = 0.015;
          matchIn = "title";
        } else if (title.includes(whole)) {
          lexicalScore = 45;
          titleRrfBoost = 0.008;
          matchIn = "title";
        } else if (allTermsInTitle) {
          lexicalScore = 35;
          titleRrfBoost = 0.004;
          matchIn = "title";
        } else if (hit) {
          lexicalScore = hit.snippet.toLowerCase().includes(whole) ? 18 : 10;
        }
      } else {
        // 纯语义召回：优先从脱敏后可见块树提取匹配词元的块片段，否则提取首个非标题正文块
        hit =
          (lexicalVerified ? (findBlock(tree, whole) ?? findBlockByTerms(tree, terms)) : null) ??
          findFirstVisibleBlock(tree);
      }

      const matchSource: "keyword" | "semantic" | "hybrid" =
        hasLexicalHit && hasSemantic
          ? "hybrid"
          : hasLexicalHit
            ? "keyword"
            : "semantic";

      // 若原关键词仅命中了 deny_read 块（lexicalVerified 为 false），清空其词法 RRF 加成，消除侧信道
      const score = isHybridOrVector
        ? computeRrfScore(hasLexicalHit ? r.lex_rank : null, r.vec_rank) + titleRrfBoost
        : lexicalScore + (Number.isFinite(r.rank_score) ? Math.min(r.rank_score * 5, 5) : 0);

      return [{
        r,
        hit,
        score,
        matchIn,
        matchSource,
      }];
    });

    scored.sort((a, b) => b.score - a.score || b.r.updated_at.getTime() - a.r.updated_at.getTime());
    ctx.reportProgress?.(3, 3, "检索完成");

    return {
      hits: scored.slice(0, input.limit).map(({ r, hit, matchIn, matchSource }) => ({
        nodeId: r.id,
        title: r.title,
        spaceId: r.space_id,
        updatedAt: r.updated_at.toISOString(),
        snippet: hit && hit.snippet !== r.title ? hit.snippet : "",
        blockId: hit?.blockId ?? null,
        matchIn,
        matchSource,
      })),
      engine,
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

function findFirstVisibleBlock(tree: BlockTree | null): BlockHit | null {
  if (!tree) return null;
  for (const id of flatten(tree)) {
    const block = tree.blocks[id];
    if (!block) continue;
    const text = blockSearchText(block);
    if (!text) continue;
    const snippet = text.length > 110 ? `${text.slice(0, 110)}…` : text;
    return { blockId: id, snippet };
  }
  return null;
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
      if (b.children.length > 0) visit(b.children);
    }
  };
  visit(tree.root);
  return out;
}
