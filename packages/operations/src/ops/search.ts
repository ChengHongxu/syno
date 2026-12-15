import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { blockText, isBlockTree, treeText, type Block, type BlockTree } from "@syno/blocks";
import { AppError } from "@syno/shared";
import { defineOp } from "../types.js";
import { accessSubjects, subjectParams, effectiveNodeTagsSql, TagsSchema, TagMatchSchema, tagsMatchSql, SensitivitySchema, hasWorkspaceRelation, liveSpaceExistsSql, nodeAclExistsSql, nodeViewerAclExistsSql, subjectOf } from "../policy.js";
import { loadBulkDenyReadByNode, redactBlockTree, subjectsForPrincipal } from "../block-acl.js";
import { recordPropsToPlainText } from "../plain-text.js";
import { computeRrfScore, formatPgVectorLiteral } from "../embeddings.js";
import {
  hasNodeChunksTable,
  hasNodeEmbeddingsTable,
  hasPgVectorColumn,
} from "../embedding-indexer.js";
import {
  EPISTEMIC_TIERS,
  visibleStaleReasonSql,
  MIN_TRUST_TIERS,
  computeEpistemicTier,
  detectUnreviewedAgentBlocks,
  epistemicWeight,
  loadWorkspaceAgentPrincipalIds,
  meetsMinTrustTier,
  type EpistemicTier,
  type MinTrustTier,
} from "../epistemic.js";

const MIN_SEMANTIC_SIMILARITY = 0.25;
const MIN_CJK_HYBRID_SEMANTIC_ONLY_SIMILARITY = 0.5;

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
    .then((r) => Boolean(r.rows[0]?.ok));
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
  props: Record<string, unknown> | null;
  review_state: string;
  stale_reason: string | null;
  updated_by_kind: string | null;
  rank_score: number;
  lex_rank: number | null;
  vec_rank: number | null;
  sim_score: number;
  rrf_score: number;
  matched_heading_path: string | null;
  matched_chunk_content: string | null;
}

function buildTrustPushdownSql(minTrustTier: MinTrustTier, alias = "n"): string {
  switch (minTrustTier) {
    case "verified":
      return `and ${alias}.review_state = 'verified'`;
    case "reviewed":
      return `and ${alias}.review_state in ('verified', 'reviewed')`;
    case "human_or_reviewed":
      return `and ${alias}.review_state <> 'stale'`;
    case "any":
      return "";
  }
}

/**
 * 检索 v2（Phase 2 升级）：
 * 关键词（BM25 / pg_trgm，覆盖文档正文与集合记录 props）+ H1/H2 语义分块向量（node_chunks 优先、node_embeddings 回退）
 * + SQL RRF(k=60) 融合 + Epistemic 可信层级加权与最低可信度过滤。
 *
 * 安全基线：
 * 1. 先按工作区与节点 viewer ACL 过滤，再排名与截断；
 * 2. 向量分块索引构建阶段已剥离 `deny_read` 块，且 `node_chunks` 关联有效 `node_embeddings` 随 `blockAcl.upsert` 同步失效；
 *    检索输出阶段对所有候选再执行一次 `redactBlockTree`，并用脱敏后纯文本重新核验词元与清零未通过词元的 lexical RRF 加成，消除侧信道。
 */
export const search = defineOp({
  name: "search",
  title: "检索知识",
  description:
    "在当前身份可访问的范围内检索文档标题、正文与集合记录结构化属性，支持关键词、H1/H2 分块语义向量及 RRF(k=60) 混合检索，按可信层级（verified > reviewed > human_draft > agent_unreviewed > stale）加权排序。" +
    "回答「某个主题在哪里被记录过」时首选此工具；结果已严格按权限过滤，不会返回无权访问的内容。",
  input: z.object({
    query: z.string().max(200),
    limit: z.number().int().min(1).max(50).default(10),
    spaceId: z.string().optional(),
    tags: TagsSchema.optional(),
    tagMatch: TagMatchSchema.optional(),
    sensitivity: SensitivitySchema.optional(),
    mode: z.enum(["hybrid", "keyword", "semantic"]).default("hybrid"),
    minTrustTier: z
      .enum(MIN_TRUST_TIERS)
      .default("any")
      .describe("可选最低可信层级过滤：any / human_or_reviewed / reviewed / verified"),
  }),
  output: z.object({
    hits: z.array(
      z.object({
        nodeId: z.string(),
        revision: z.number().optional(),
        tags: z.array(z.string()).optional(),
        sensitivity: SensitivitySchema.optional(),
        title: z.string(),
        spaceId: z.string(),
        updatedAt: z.string(),
        snippet: z.string(),
        blockId: z.string().nullable().describe("命中的块；命中标题、记录属性或全文语义时可为对应块或 null"),
        matchIn: z.enum(["title", "body"]).describe("命中位置；标题命中优先展示"),
        matchSource: z.enum(["keyword", "semantic", "hybrid"]).optional().describe("命中来源：关键词/语义/混合融合"),
        epistemicTier: z
          .enum(EPISTEMIC_TIERS)
          .describe("知识可信层级：verified / reviewed / human_draft / agent_unreviewed / stale"),
        reviewState: z.string().describe("节点审阅状态"),
        staleReason: z.string().nullable().describe("节点过期/级联污染原因"),
        matchedHeadingPath: z
          .string()
          .nullable()
          .describe("命中的 H1/H2 章节路径（如 架构设计 > 权限模型）"),
      }),
    ),
    hasMore: z.boolean().optional(),
    previousAnchor: z.string().nullable().optional(),
    degraded: z.boolean().optional(),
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

    const minTrustTier: MinTrustTier = input.minTrustTier ?? "any";
    const terms = tokenizeQuery(input.query);
    const whole = input.query.trim().toLowerCase();
    const tagOnly = whole === "" && Boolean(input.tags?.length);
    if (!input.query && !tagOnly) throw new AppError("bad_request", "请输入搜索关键词或标签");
    const actors = ctx.actByPrincipal && ctx.actByPrincipal.id !== ctx.principal.id
      ? [ctx.principal, ctx.actByPrincipal] : [ctx.principal];
    const page = ctx.documentSearch;
    const offset = page?.offset ?? 0;
    const limit = page?.limit ?? input.limit;
    const windowSize = offset + limit + (page ? 1 : 0);
    let candidateLimit = page ? 200 : Math.min(windowSize * 10, 200);

    const bm25Ready = !tagOnly && await hasParadeDbBm25(c, ctx.pool);
    const trustFilterSql = buildTrustPushdownSql(minTrustTier, "n");

    let queryVec: number[] | null = null;
    let pgVectorReady = false;
    let chunksReady = false;
    const provider = !tagOnly && input.mode !== "keyword" ? (ctx.embeddingProvider ?? null) : null;

    if (provider && (await hasNodeEmbeddingsTable(c, ctx.pool))) {
      pgVectorReady = await hasPgVectorColumn(c, ctx.pool);
      chunksReady = await hasNodeChunksTable(c, ctx.pool);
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
    const semanticOnlyFloor = useLexical && CJK_RE.test(whole)
      ? MIN_CJK_HYBRID_SEMANTIC_ONLY_SIMILARITY
      : MIN_SEMANTIC_SIMILARITY;

    if (!useLexical && !useSemantic && !tagOnly) {
      const fallbackEngine: SearchEngine =
        input.mode === "semantic" ? "vector" : bm25Ready ? "bm25" : "trgm";
      return {
        hits: [],
        engine: fallbackEngine,
        ...(page ? { degraded: input.mode !== "keyword" } : {}),
      };
    }

    const scopedActors: typeof actors = [];
    for (const actor of actors) {
      if (!(await hasWorkspaceRelation(c, actor, "viewer"))) scopedActors.push(actor);
    }

    const runCandidatesQuery = async (allowBm25: boolean): Promise<{
      rows: SearchCandidateRow[];
      engine: SearchEngine;
    }> => {
      const params: unknown[] = [ctx.principal.workspace_id, input.spaceId ?? null];
      const actorAcl = scopedActors.map((actor) =>
        nodeViewerAclExistsSql(`$${params.push(subjectOf(actor.id))}`, "n", false, "$1"),
      ).join(" and ") || "true";
      const nodeMetadata = effectiveNodeTagsSql("n");
      const filters = [liveSpaceExistsSql("n.space_id", "$1"), actorAcl];
      if (page) filters.push("n.type = 'doc'");
      if (input.tags?.length) {
        filters.push(tagsMatchSql(nodeMetadata.tags, `$${params.push(input.tags)}`, `$${params.push(input.tagMatch ?? "all")}`));
      }
      if (input.sensitivity) filters.push(`${nodeMetadata.sensitivity} = $${params.push(input.sensitivity)}`);
      const aclSql = filters.map((filter) => `(${filter})`).join(" and ");
      const ctes: string[] = [];

      if (tagOnly) {
        ctes.push(`lexical as (
          select n.id, n.title, n.space_id, n.updated_at, n.doc, n.props,
                 n.review_state, n.stale_reason, up.kind as updated_by_kind,
                 0 as rank_score, row_number() over (order by n.updated_at desc, n.id) as lex_rank
            from nodes n left join principals up on up.id = n.updated_by
           where n.workspace_id = $1 and n.deleted_at is null and n.type <> 'record'
             and ($2::text is null or n.space_id = $2) ${trustFilterSql} and ${aclSql}
           order by n.updated_at desc, n.id limit ${candidateLimit}
        )`);
      } else if (useLexical) {
        if (allowBm25) {
          params.push(terms.join(" AND "));
          const bm25Idx = params.length;
          ctes.push(
            `lex_raw as (
              select n.id, n.title, n.space_id, n.updated_at, n.doc, n.props,
                     n.review_state, n.stale_reason, up.kind as updated_by_kind,
                     coalesce(paradedb.score(n.id), 0)::double precision as rank_score
                from nodes n
                left join principals up on up.id = n.updated_by
               where n.workspace_id = $1
                 and n.deleted_at is null
                 and ($2::text is null or n.space_id = $2)
                 ${trustFilterSql}
                 and (n.title @@@ $${bm25Idx} or n.plain_text @@@ $${bm25Idx})
                 and ${aclSql}
               order by rank_score desc, n.updated_at desc, n.id
               limit ${candidateLimit}
            )`,
            `lexical as (
              select id, title, space_id, updated_at, doc, props,
                     review_state, stale_reason, updated_by_kind, rank_score,
                     row_number() over (order by rank_score desc, updated_at desc, id) as lex_rank
                from lex_raw
            )`,
          );
        } else {
          const esc = (t: string) => `%${t.replace(/[%_\\]/g, (m) => `\\${m}`)}%`;
          const termPreds = terms.map((t) => {
            params.push(esc(t));
            const idx = params.length;
            return `(n.title ilike $${idx} escape '\\' or n.plain_text ilike $${idx} escape '\\' or (n.type = 'record' and n.props::text ilike $${idx} escape '\\') or (n.plain_text is null and n.doc::text ilike $${idx} escape '\\'))`;
          });
          const wholeIdx = params.push(whole);
          const rankExpr = `greatest(similarity(n.title, $${wholeIdx}), similarity(coalesce(n.plain_text, ''), $${wholeIdx}))::double precision`;

          ctes.push(
            `lex_raw as (
              select n.id, n.title, n.space_id, n.updated_at, n.doc, n.props,
                     n.review_state, n.stale_reason, up.kind as updated_by_kind,
                     ${rankExpr} as rank_score
                from nodes n
                left join principals up on up.id = n.updated_by
               where n.workspace_id = $1
                 and n.deleted_at is null
                 and ($2::text is null or n.space_id = $2)
                 ${trustFilterSql}
                 and ${termPreds.join(" and ")}
                 and ${aclSql}
               order by rank_score desc, n.updated_at desc, n.id
               limit ${candidateLimit}
            )`,
            `lexical as (
              select id, title, space_id, updated_at, doc, props,
                     review_state, stale_reason, updated_by_kind, rank_score,
                     row_number() over (order by rank_score desc, updated_at desc, id) as lex_rank
                from lex_raw
            )`,
          );
        }
      }

      if (useSemantic) {
        // Embeddings encode the full document. Exclude restricted nodes before ranking them.
        const semanticAcl = actors.map((actor) => {
          const subjectSet = `$${params.push(subjectsForPrincipal(actor))}`;
          const unrestricted = `not exists (select 1 from block_acl b where b.workspace_id = $1
            and b.node_id = n.id and b.effect = 'deny_read' and b.subject = any(${subjectSet}::text[]))`;
          if (actor.kind !== "human") return unrestricted;
          const subject = `$${params.push(subjectOf(actor.id))}`;
          return `(${unrestricted} or ${nodeAclExistsSql(subject, ["owner"], "n", false, "$1")})`;
        }).join(" and ");
        params.push(provider!.model);
        const modelIdx = params.length;

        let arrayVecIdx = -1;
        if (chunksReady || !pgVectorReady) {
          params.push(queryVec);
          arrayVecIdx = params.length;
        }

        let embSimExpr: string;
        if (pgVectorReady) {
          params.push(formatPgVectorLiteral(queryVec!));
          const pgVecIdx = params.length;
          embSimExpr = `coalesce(1.0 - (e.embedding_vec <=> $${pgVecIdx}::vector), 0.0)::double precision`;
        } else {
          embSimExpr = `syno_cosine_similarity(e.embedding, $${arrayVecIdx}::double precision[])::double precision`;
        }
        const vecReadyCond = pgVectorReady ? "and e.embedding_vec is not null" : "";

        if (chunksReady) {
          const chunkSimExpr = `syno_cosine_similarity(nc.embedding, $${arrayVecIdx}::double precision[])::double precision`;
          ctes.push(
            `sem_chunks as (
              select distinct on (nc.node_id)
                     nc.node_id,
                     ${chunkSimExpr} as sim_score,
                     nc.heading_path,
                     nc.content as chunk_content
                from node_chunks nc
                join node_embeddings ne on ne.node_id = nc.node_id and ne.model = nc.model
                join nodes n on n.id = nc.node_id
               where n.workspace_id = $1
                 and n.deleted_at is null
                 and ($2::text is null or n.space_id = $2)
                 ${trustFilterSql}
                 and nc.model = $${modelIdx}
                 and ${aclSql}
                 and ${semanticAcl}
                 and ${chunkSimExpr} >= ${MIN_SEMANTIC_SIMILARITY}
               order by nc.node_id, sim_score desc, nc.chunk_index asc
            )`,
            `sem_fallback as (
              select e.node_id,
                     ${embSimExpr} as sim_score,
                     null::text as heading_path,
                     null::text as chunk_content
                from node_embeddings e
                join nodes n on n.id = e.node_id
               where n.workspace_id = $1
                 and n.deleted_at is null
                 and ($2::text is null or n.space_id = $2)
                 ${trustFilterSql}
                 and e.model = $${modelIdx}
                 ${vecReadyCond}
                 and ${aclSql}
                 and ${semanticAcl}
                 and not exists (
                   select 1 from node_chunks nc2
                    where nc2.node_id = e.node_id
                      and nc2.model = $${modelIdx}
                 )
                 and ${embSimExpr} >= ${MIN_SEMANTIC_SIMILARITY}
            )`,
            `sem_union as (
              select * from sem_chunks
              union all
              select * from sem_fallback
            )`,
            `sem_raw as (
              select n.id, n.title, n.space_id, n.updated_at, n.doc, n.props,
                     n.review_state, n.stale_reason, up.kind as updated_by_kind,
                     u.sim_score,
                     u.heading_path as matched_heading_path,
                     u.chunk_content as matched_chunk_content
                from sem_union u
                join nodes n on n.id = u.node_id
                left join principals up on up.id = n.updated_by
               order by u.sim_score desc, n.updated_at desc, n.id
               limit ${candidateLimit}
            )`,
            `semantic as (
              select id, title, space_id, updated_at, doc, props,
                     review_state, stale_reason, updated_by_kind,
                     sim_score, matched_heading_path, matched_chunk_content,
                     row_number() over (order by sim_score desc, updated_at desc, id) as vec_rank
                from sem_raw
            )`,
          );
        } else {
          ctes.push(
            `sem_raw as (
              select n.id, n.title, n.space_id, n.updated_at, n.doc, n.props,
                     n.review_state, n.stale_reason, up.kind as updated_by_kind,
                     ${embSimExpr} as sim_score,
                     null::text as matched_heading_path,
                     null::text as matched_chunk_content
                from node_embeddings e
                join nodes n on n.id = e.node_id
                left join principals up on up.id = n.updated_by
               where n.workspace_id = $1
                 and n.deleted_at is null
                 and ($2::text is null or n.space_id = $2)
                 ${trustFilterSql}
                 and e.model = $${modelIdx}
                 ${vecReadyCond}
                 and ${aclSql}
                 and ${semanticAcl}
                 and ${embSimExpr} >= ${MIN_SEMANTIC_SIMILARITY}
               order by sim_score desc, n.updated_at desc, n.id
               limit ${candidateLimit}
            )`,
            `semantic as (
              select id, title, space_id, updated_at, doc, props,
                     review_state, stale_reason, updated_by_kind,
                     sim_score, matched_heading_path, matched_chunk_content,
                     row_number() over (order by sim_score desc, updated_at desc, id) as vec_rank
                from sem_raw
            )`,
          );
        }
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
                 coalesce(l.props, s.props) as props,
                 coalesce(l.review_state, s.review_state) as review_state,
                 coalesce(l.stale_reason, s.stale_reason) as stale_reason,
                 coalesce(l.updated_by_kind, s.updated_by_kind) as updated_by_kind,
                 coalesce(l.rank_score, 0)::double precision as rank_score,
                 l.lex_rank::int as lex_rank,
                 s.vec_rank::int as vec_rank,
                 coalesce(s.sim_score, 0)::double precision as sim_score,
                 (coalesce(1.0 / (60.0 + l.lex_rank), 0.0) + coalesce(1.0 / (60.0 + s.vec_rank), 0.0))::double precision as rrf_score,
                 s.matched_heading_path,
                 s.matched_chunk_content
            from lexical l
            full outer join semantic s on s.id = l.id
           where l.id is not null or s.sim_score >= ${semanticOnlyFloor}
           order by rrf_score desc, coalesce(l.updated_at, s.updated_at) desc, coalesce(l.id, s.id)
           limit ${candidateLimit}`;
      } else if (useSemantic) {
        engine = "vector";
        finalSelect = `
          select s.id, s.title, s.space_id, s.updated_at, s.doc, s.props,
                 s.review_state, s.stale_reason, s.updated_by_kind,
                 0.0::double precision as rank_score,
                 null::int as lex_rank,
                 s.vec_rank::int as vec_rank,
                 s.sim_score::double precision as sim_score,
                 (1.0 / (60.0 + s.vec_rank))::double precision as rrf_score,
                 s.matched_heading_path,
                 s.matched_chunk_content
            from semantic s
           order by rrf_score desc, s.updated_at desc, s.id
           limit ${candidateLimit}`;
      } else {
        engine = allowBm25 ? "bm25" : "trgm";
        finalSelect = `
          select l.id, l.title, l.space_id, l.updated_at, l.doc, l.props,
                 l.review_state, l.stale_reason, l.updated_by_kind,
                 l.rank_score::double precision as rank_score,
                 l.lex_rank::int as lex_rank,
                 null::int as vec_rank,
                 0.0::double precision as sim_score,
                 (1.0 / (60.0 + l.lex_rank))::double precision as rrf_score,
                 null::text as matched_heading_path,
                 null::text as matched_chunk_content
            from lexical l
           order by l.lex_rank asc
           limit ${candidateLimit}`;
      }

      const sql = `with ${ctes.join(",\n")} ${finalSelect}`;
      const res = await c.query<SearchCandidateRow>(sql, params);
      return { rows: res.rows, engine };
    };

    // Chinese substring matching also recalls terms inside longer unspaced text.
    let allowBm25 = bm25Ready && useLexical && !terms.some((term) => CJK_RE.test(term));
    const fetchCandidates = async () => {
      if (!allowBm25) return runCandidatesQuery(false);
      await c.query("savepoint search_bm25");
      try {
        const result = await runCandidatesQuery(true);
        await c.query("release savepoint search_bm25");
        return result;
      } catch (err) {
        await c.query("rollback to savepoint search_bm25");
        await c.query("release savepoint search_bm25");
        if (ctx.signal?.aborted) throw err;
        allowBm25 = false;
        return runCandidatesQuery(false);
      }
    };

    ctx.reportProgress?.(2, 3, "正在进行块级权限脱敏与可信层级加权排序");
    const agentPrincipalIds = await loadWorkspaceAgentPrincipalIds(c, ctx.principal.workspace_id);
    const scoreCandidates = (rows: SearchCandidateRow[], engine: SearchEngine, denyReadMap: Map<string, Set<string>>) => {
      const isHybridOrVector =
        engine === "bm25+vector-rrf" || engine === "trgm+vector-rrf" || engine === "vector";

      return rows.flatMap((r) => {
        const title = r.title.toLowerCase();
        const rawTree = isBlockTree(r.doc) ? r.doc : null;
        const denySet = denyReadMap.get(r.id);
        const hasDenyRead = Boolean(denySet && denySet.size > 0);
        const tree = rawTree && hasDenyRead ? redactBlockTree(rawTree, denySet!) : rawTree;

        const epistemicTier: EpistemicTier = computeEpistemicTier({
          reviewState: r.review_state,
          updatedByKind: r.updated_by_kind,
          hasUnreviewedAgentBlocks: detectUnreviewedAgentBlocks(tree, agentPrincipalIds),
        });
        if (!meetsMinTrustTier(epistemicTier, minTrustTier)) {
          return [];
        }

        const propsText = recordPropsToPlainText(r.props);
        const visibleText = `${title}\n${tree ? treeText(tree).toLowerCase() : ""}\n${propsText.toLowerCase()}`;
        const lexicalVerified =
          terms.length > 0 && terms.every((t) => visibleText.includes(t.toLowerCase()));
        const hasLexicalHit = useLexical && r.lex_rank !== null && lexicalVerified;
        // Reapply the semantic-only floor to candidates whose lexical hit was redacted.
        const hasSemantic = r.vec_rank !== null && (hasLexicalHit || r.sim_score >= semanticOnlyFloor);

        if (!tagOnly && !hasLexicalHit && !hasSemantic) {
          return [];
        }

        let hit: { blockId: string | null; snippet: string } | null = null;
        let matchIn: "title" | "body" = "body";
        let lexicalScore = 0;
        let titleRrfBoost = 0;

        if (tagOnly) {
          matchIn = "title";
          hit = findFirstVisibleBlock(tree);
        } else if (hasLexicalHit) {
          const blockHit = findBlock(tree, whole) ?? findBlockByTerms(tree, terms);
          const propsSnippet = !blockHit ? findPropsSnippet(propsText, whole, terms) : null;
          hit = blockHit ?? (propsSnippet ? { blockId: null, snippet: propsSnippet } : null);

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
          // 纯语义召回：优先提取匹配词元或语义分块对应的正文片段，其次回退到首个可见块
          const chunkBody = r.matched_chunk_content
            ? stripChunkPrefix(r.title, r.matched_heading_path ?? "", r.matched_chunk_content)
            : "";
          hit =
            (lexicalVerified ? (findBlock(tree, whole) ?? findBlockByTerms(tree, terms)) : null) ??
            (chunkBody ? findBlockMatchingChunk(tree, chunkBody, hasDenyRead) : null) ??
            findFirstVisibleBlock(tree) ??
            (propsText ? { blockId: null, snippet: propsText.slice(0, 140) } : null);
        }

        const matchSource: "keyword" | "semantic" | "hybrid" =
          hasLexicalHit && hasSemantic
            ? "hybrid"
            : hasLexicalHit || tagOnly
              ? "keyword"
              : "semantic";

        // 若原关键词仅命中了 deny_read 块（lexicalVerified 为 false），清空其词法 RRF 加成，消除侧信道
        const baseScore = isHybridOrVector
          ? computeRrfScore(hasLexicalHit ? r.lex_rank : null, r.vec_rank) + titleRrfBoost
          : lexicalScore + (!hasDenyRead && Number.isFinite(r.rank_score) ? Math.min(r.rank_score * 5, 5) : 0);

        // 施加可信层级权重：verified(1.35) > reviewed(1.15) > human_draft(1.0) > agent_unreviewed(0.72) > stale(0.55)
        const score = baseScore * epistemicWeight(epistemicTier);

        const matchedHeadingPath =
          (r.matched_heading_path && r.matched_heading_path.trim()) ||
          findHeadingPathForBlock(tree, hit?.blockId ?? null) ||
          null;

        return [{
          r,
          hit,
          score,
          matchIn,
          matchSource,
          epistemicTier,
          matchedHeadingPath,
        }];
      });

    };

    let result = await fetchCandidates();
    let scored;
    for (;;) {
      if (ctx.signal?.aborted) throw new AppError("cancelled", "检索已取消");
      const denied = await loadBulkDenyReadByNode(c, ctx.principal, result.rows.map((r) => r.id), ctx.actByPrincipal);
      scored = scoreCandidates(result.rows, result.engine, denied);
      if (page || scored.length >= windowSize || result.rows.length < candidateLimit || denied.size === 0) break;
      candidateLimit *= 2;
      result = await fetchCandidates();
    }
    const engine = result.engine;
    scored.sort((a, b) => b.score - a.score || b.r.updated_at.getTime() - a.r.updated_at.getTime() || a.r.id.localeCompare(b.r.id));
    ctx.reportProgress?.(3, 3, "检索完成");

    const selected = scored.slice(offset, offset + limit);
    const previous = offset ? scored[offset - 1]?.r : undefined;
    const subjects = accessSubjects(ctx.principal, ctx.actByPrincipal);
    const staleIds = selected.filter(({ r }) => r.stale_reason !== null).map(({ r }) => r.id);
    const staleReasons = new Map(staleIds.length ? (await c.query<{ id: string; reason: string | null }>(
      `select n.id, ${visibleStaleReasonSql("n", subjectParams(subjects, 3))} as reason
         from nodes n where n.workspace_id = $1 and n.id = any($2::text[])`,
      [ctx.principal.workspace_id, staleIds, ...subjects],
    )).rows.map(({ id, reason }) => [id, reason]) : []);
    const tags = effectiveNodeTagsSql("n");
    const metadata = selected.length ? (await c.query<{ id: string; revision: string; tags: string[]; sensitivity: import("@syno/db").Sensitivity }>(
      `select n.id, n.revision, ${tags.tags} as tags, ${tags.sensitivity} as sensitivity
         from nodes n where n.workspace_id = $1 and n.id = any($2::text[])`,
      [ctx.principal.workspace_id, selected.map(({ r }) => r.id)],
    )).rows : [];
    const metadataById = new Map(metadata.map(({ id, revision, ...tags }) => [id, { ...tags, revision: Number(revision) }]));
    return {
      ...(page ? {
        hasMore: scored.length > offset + limit,
        previousAnchor: previous ? previous.id + "@" + previous.updated_at.toISOString() : null,
        degraded: input.mode !== "keyword" && !useSemantic,
      } : {}),
      hits: selected.map(
        ({ r, hit, matchIn, matchSource, epistemicTier, matchedHeadingPath }) => ({
          nodeId: r.id,
          ...metadataById.get(r.id),
          title: r.title,
          spaceId: r.space_id,
          updatedAt: r.updated_at.toISOString(),
          snippet: hit && hit.snippet !== r.title ? hit.snippet : "",
          blockId: hit?.blockId ?? null,
          matchIn,
          matchSource,
          epistemicTier,
          reviewState: r.review_state,
          staleReason: staleReasons.get(r.id) ?? null,
          matchedHeadingPath,
        }),
      ),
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
 * - 中文先按标点分隔，再用 ICU 分词（如「设计看板」→ `["设计", "看板"]`）。
 */
export function tokenizeQuery(query: string): string[] {
  const spans = CJK_RE.test(query)
    ? query.match(/[\p{L}\p{M}\p{N}\p{Pc}]+/gu) ?? []
    : query.trim().split(/\s+/).filter(Boolean);
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (w: string) => {
    const key = w.toLowerCase();
    if (!key || seen.has(key)) return;
    seen.add(key);
    out.push(w);
  };
  for (const span of spans) {
    const words = ZH_SEGMENTER && span.length > 2 && CJK_RE.test(span)
      ? [...ZH_SEGMENTER.segment(span)].filter((s) => s.isWordLike).map((s) => s.segment)
      : [];
    // Keep compounds such as 长文档 intact when ICU splits off a single Han character.
    if (words.length === 0 || words.some((word) => word.length === 1 && CJK_RE.test(word))) {
      push(span);
    } else {
      words.forEach(push);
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

function stripChunkPrefix(title: string, headingPath: string, chunkContent: string): string {
  const nl = chunkContent.indexOf("\n");
  if (nl >= 0) {
    const firstLine = chunkContent.slice(0, nl).trim();
    const cleanTitle = title.replace(/\s+/g, " ").trim();
    const expected =
      cleanTitle && headingPath
        ? `${cleanTitle} / ${headingPath}`
        : cleanTitle || headingPath;
    if (expected && (firstLine === expected || firstLine.startsWith(expected.slice(0, 40)))) {
      return chunkContent.slice(nl + 1).trim();
    }
  }
  return chunkContent.trim();
}

function findBlockMatchingChunk(
  tree: BlockTree | null,
  chunkBody: string,
  hasDenyRead: boolean,
): { blockId: string | null; snippet: string } | null {
  const normalizedBody = chunkBody.replace(/\s+/g, " ").trim();
  if (!normalizedBody) return null;
  if (tree) {
    const firstLine = (chunkBody.split("\n")[0] ?? "").replace(/\s+/g, " ").trim().toLowerCase();
    const probe = normalizedBody.slice(0, 48).trim().toLowerCase();
    const order = flatten(tree);

    // 1. 优先在非标题块中精确命中分块前段（同时兼容滑窗切片，从命中偏移处截取片段）
    if (probe.length >= 6) {
      for (const id of order) {
        const block = tree.blocks[id];
        if (!block || block.type === "heading") continue;
        const text = blockSearchText(block);
        if (!text) continue;
        const idx = text.toLowerCase().indexOf(probe);
        if (idx >= 0) {
          const from = idx;
          const to = Math.min(text.length, from + 140);
          const snippet = `${from > 0 ? "…" : ""}${text.slice(from, to)}${to < text.length ? "…" : ""}`;
          return { blockId: id, snippet };
        }
      }
    }

    // 2. 分块首行属于短段落（<48 字）时，精确匹配首行文本所在的非标题块
    if (firstLine.length >= 4) {
      for (const id of order) {
        const block = tree.blocks[id];
        if (!block || block.type === "heading") continue;
        const text = blockSearchText(block);
        if (!text) continue;
        if (text.toLowerCase() === firstLine || text.toLowerCase().includes(firstLine)) {
          const snippet = text.length > 140 ? `${text.slice(0, 140)}…` : text;
          return { blockId: id, snippet };
        }
      }
    }
  }
  if (hasDenyRead) return null;
  const snippet = normalizedBody.length > 140 ? `${normalizedBody.slice(0, 140)}…` : normalizedBody;
  return { blockId: null, snippet };
}

function findPropsSnippet(propsText: string, whole: string, terms: string[]): string | null {
  if (!propsText) return null;
  const low = propsText.toLowerCase();
  let idx = whole ? low.indexOf(whole) : -1;
  let matchLen = whole.length;
  if (idx < 0) {
    for (const t of terms) {
      const pos = low.indexOf(t.toLowerCase());
      if (pos >= 0) {
        idx = pos;
        matchLen = t.length;
        break;
      }
    }
  }
  if (idx < 0) return null;
  const from = Math.max(0, idx - 30);
  const to = Math.min(propsText.length, idx + matchLen + 60);
  return `${from > 0 ? "…" : ""}${propsText.slice(from, to)}${to < propsText.length ? "…" : ""}`;
}

function findHeadingPathForBlock(tree: BlockTree | null, targetBlockId: string | null): string | null {
  if (!tree || !targetBlockId) return null;
  let h1: string | null = null;
  let h2: string | null = null;
  let found: string | null = null;

  const visit = (ids: string[]): boolean => {
    for (const id of ids) {
      const b = tree.blocks[id];
      if (!b) continue;
      const text = blockText(b).replace(/\s+/g, " ").trim();
      if (b.type === "heading" || (b.type === "toggle" && Number(b.props?.["level"] ?? 0) > 0)) {
        const lv = Number(b.props?.["level"] ?? 1);
        if (lv === 1) {
          h1 = text || null;
          h2 = null;
        } else if (lv === 2) {
          h2 = text || null;
        }
      }
      if (id === targetBlockId) {
        const path = [h1, h2].filter(Boolean).join(" > ");
        found = path || null;
        return true;
      }
      if (b.children.length > 0 && visit(b.children)) {
        return true;
      }
    }
    return false;
  };
  visit(tree.root);
  return found;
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
