/**
 * Phase 2 知识可信层级（Epistemic Tiers）、依赖级联过期传播（Cascade Staleness）
 * 与高信噪比上下文编译器（context.pack）。
 */
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { listVisibleMemories, memoryFragmentSchema, memoryView } from "./ops/memories.js";
import { isBlockTree, treeText, type BlockTree } from "@syno/blocks";
import { AppError, ulid } from "@syno/shared";
import { defineOp } from "./types.js";
import { accessSubjects, allSubjectsViewNodeSql, allSubjectsViewSpaceSql, subjectParams, visibleNodeRefSql,
  TagsSchema, TagMatchSchema, effectiveNodeTagsSql, tagsMatchSql,
} from "./policy.js";
import { loadBulkDenyReadByNode, redactBlockTree } from "./block-acl.js";
import { recordPropsToPlainText } from "./plain-text.js";
import { queryOneHopNeighborNodeIds } from "./links.js";

/* ------------------------ 1. Epistemic Tiers ------------------------ */

export const REDACTED_STALE_REASON = "引用的上游知识源已变更，需复核";

export function visibleStaleReasonSql(alias: string, subjects: string[]): string {
  const source = `${alias}.tainted_by_node_id`;
  return `case when ${source} is not null and not ${visibleNodeRefSql(subjects, `${alias}.workspace_id`, source)}
    then '${REDACTED_STALE_REASON}' else ${alias}.stale_reason end`;
}

export const EPISTEMIC_TIERS = [
  "verified",
  "reviewed",
  "human_draft",
  "agent_unreviewed",
  "stale",
] as const;

export type EpistemicTier = (typeof EPISTEMIC_TIERS)[number];

export const MIN_TRUST_TIERS = [
  "any",
  "human_or_reviewed",
  "reviewed",
  "verified",
] as const;

export type MinTrustTier = (typeof MIN_TRUST_TIERS)[number];

/** 检索融合排序中的可信层级权重倍率 */
export const EPISTEMIC_TIER_WEIGHT: Record<EpistemicTier, number> = {
  verified: 1.35,
  reviewed: 1.15,
  human_draft: 1.0,
  agent_unreviewed: 0.72,
  stale: 0.55,
};

/** 上下文编译打包时的严格优先级序（数值越大越优先） */
export const EPISTEMIC_TIER_PRIORITY: Record<EpistemicTier, number> = {
  verified: 5,
  reviewed: 4,
  human_draft: 3,
  agent_unreviewed: 2,
  stale: 1,
};

export interface ComputeEpistemicTierInput {
  reviewState: string | null | undefined;
  updatedByKind?: string | null;
  hasUnreviewedAgentBlocks?: boolean;
}

/**
 * 纯函数计算节点知识可信层级：
 * - `stale` → `"stale"`
 * - `verified` → `"verified"`
 * - `reviewed` → `"reviewed"`
 * - 其余（`draft`）若最后修改者为 Agent 或正文存在未审阅 Agent 块 → `"agent_unreviewed"`，否则 `"human_draft"`
 */
export function computeEpistemicTier(input: ComputeEpistemicTierInput): EpistemicTier {
  const state = (input.reviewState ?? "draft").trim().toLowerCase();
  if (state === "stale") return "stale";
  if (state === "verified") return "verified";
  if (state === "reviewed") return "reviewed";
  if (input.updatedByKind === "agent" || input.hasUnreviewedAgentBlocks) {
    return "agent_unreviewed";
  }
  return "human_draft";
}

export function epistemicWeight(tier: EpistemicTier): number {
  return EPISTEMIC_TIER_WEIGHT[tier];
}

export function meetsMinTrustTier(
  tier: EpistemicTier,
  minTrustTier: MinTrustTier = "any",
): boolean {
  switch (minTrustTier) {
    case "any":
      return true;
    case "verified":
      return tier === "verified";
    case "reviewed":
      return tier === "verified" || tier === "reviewed";
    case "human_or_reviewed":
      return tier === "verified" || tier === "reviewed" || tier === "human_draft";
  }
}

/**
 * 检测块树中是否存在由 Agent 撰写或修改、尚未经人类覆写的块。
 * 优先依据工作区 Agent 主体集合精准识别 `lastEdit`/`author`；未传入主体集合时按 provenance.source 前缀兜底。
 */
export function detectUnreviewedAgentBlocks(
  doc: unknown,
  agentPrincipalIds?: ReadonlySet<string>,
): boolean {
  if (!isBlockTree(doc)) return false;
  for (const block of Object.values(doc.blocks)) {
    const editor = block.lastEdit || block.author;
    if (agentPrincipalIds && editor && agentPrincipalIds.has(editor)) {
      return true;
    }
    if (!agentPrincipalIds) {
      const src = block.provenance?.source ?? "";
      if (src.startsWith("agent:") || src.startsWith("session:")) {
        return true;
      }
    }
  }
  return false;
}

/** 统计可见块树中带有有效 provenance 溯源元数据的块数量 */
export function countVisibleProvenanceBlocks(doc: BlockTree | null): number {
  if (!doc) return 0;
  let count = 0;
  for (const block of Object.values(doc.blocks)) {
    const p = block.provenance;
    if (p && (p.source || p.tool || p.rationale)) {
      count += 1;
    }
  }
  return count;
}

/** 加载工作空间内所有 Agent 主体 ID（用于块级未审阅 Agent 痕迹精准判定） */
export async function loadWorkspaceAgentPrincipalIds(
  c: PoolClient,
  workspaceId: string,
): Promise<Set<string>> {
  const res = await c.query<{ id: string }>(
    "select id from principals where workspace_id = $1 and kind = 'agent'",
    [workspaceId],
  );
  return new Set(res.rows.map((r) => r.id));
}

/* --------------- 2. Dependency Cascade Staleness Propagation --------------- */

const DEFAULT_STALENESS_MAX_FANOUT = 50;

export interface PropagateStalenessOptions {
  changeId?: string;
  actorId?: string;
  actorKind?: string;
  pool?: Pool;
  maxFanout?: number;
}

export interface PropagateStalenessResult {
  taintedNodeIds: string[];
  count: number;
}

interface DependentNodeRow {
  id: string;
  space_id: string;
  type: string;
  title: string;
  review_state: string;
}

/**
 * 依赖感知的级联过期与污染传播：
 * 当一个权威源节点（`verified` / `reviewed`）正文发生实质变更或被降级为 `stale` 时，
 * 查找同工作空间内通过 `edges`（references / embeds / block_ref / rel_field）或块级 `provenance.source`
 * 依赖该源节点的下游 `verified` / `reviewed` 节点（单次传播扇出上限默认 50），
 * 将其流转为 `stale`、写入 `stale_reason` 与 `tainted_by_node_id`，并写入轻量级 `outbox_events`（`op: "node.taintedStale"`）。
 */
export async function propagateDependencyStaleness(
  c: PoolClient,
  workspaceId: string,
  sourceNodeId: string,
  sourceTitle: string,
  reason?: string,
  opts?: PropagateStalenessOptions,
): Promise<PropagateStalenessResult> {
  const maxFanout = Math.max(1, Math.min(opts?.maxFanout ?? DEFAULT_STALENESS_MAX_FANOUT, 200));
  const cleanTitle = sourceTitle.trim() || "未命名文档";
  const effectiveReason = reason?.trim() || `引用源「${cleanTitle}」已变更，需复核`;

  const dependentMap = new Map<string, DependentNodeRow>();

  // 1. 经由物化关系边（references / embeds / block_ref / rel_field）查找直接下游依赖
  const edgeDeps = await c.query<DependentNodeRow>(
    `select distinct n.id, n.space_id, n.type, n.title, n.review_state
       from edges e
       join nodes n on n.id = e.src_node
      where e.workspace_id = $1
        and e.dst_node = $2
        and e.src_node <> $2
        and e.kind in ('references', 'embeds', 'block_ref', 'rel_field')
        and n.workspace_id = $1
        and n.deleted_at is null
        and n.review_state in ('verified', 'reviewed')
      order by n.id asc
      limit $3`,
    [workspaceId, sourceNodeId, maxFanout],
  );
  for (const row of edgeDeps.rows) {
    dependentMap.set(row.id, row);
  }

  // 2. 补充查找块级 provenance.source 中显式引用源节点 ID 的下游文档
  const remainingBudget = maxFanout - dependentMap.size;
  if (remainingBudget > 0) {
    const provDeps = await c.query<DependentNodeRow>(
      `select n.id, n.space_id, n.type, n.title, n.review_state
         from nodes n
        where n.workspace_id = $1
          and n.id <> $2
          and n.deleted_at is null
          and n.review_state in ('verified', 'reviewed')
          and n.doc is not null
          and jsonb_typeof(n.doc->'blocks') = 'object'
          and exists (
            select 1
              from jsonb_each(n.doc->'blocks') as b(k, v)
             where position($2 in coalesce(v->'provenance'->>'source', '')) > 0
          )
        order by n.id asc
        limit $3`,
      [workspaceId, sourceNodeId, remainingBudget],
    );
    for (const row of provDeps.rows) {
      if (dependentMap.size >= maxFanout) break;
      if (!dependentMap.has(row.id)) {
        dependentMap.set(row.id, row);
      }
    }
  }

  if (dependentMap.size === 0) {
    return { taintedNodeIds: [], count: 0 };
  }

  const dependents = [...dependentMap.values()];
  const targetIds = dependents.map((d) => d.id);
  await c.query(
    `update nodes
        set review_state = 'stale',
            stale_reason = $3,
            tainted_by_node_id = $4,
            updated_at = now()
      where workspace_id = $1
        and id = any($2::text[])
        and deleted_at is null
        and review_state in ('verified', 'reviewed')`,
    [workspaceId, targetIds, effectiveReason, sourceNodeId],
  );

  // 关联父 changeId 写入轻量 outbox_events，便于 Webhook / 订阅器监听知识污染事件
  if (opts?.changeId && opts?.actorId) {
    for (const dep of dependents) {
      await c.query(
        `insert into outbox_events
          (id, workspace_id, change_id, op, change_status, risk_class, actor_id, actor_kind,
           space_id, node_id, node_type, node_title, payload, status)
         values ($1,$2,$3,'node.taintedStale','applied',1,$4,$5,$6,$7,$8,$9,$10::jsonb,'pending')`,
        [
          ulid(),
          workspaceId,
          opts.changeId,
          opts.actorId,
          opts.actorKind ?? "human",
          dep.space_id,
          dep.id,
          dep.type,
          dep.title,
          JSON.stringify({
            nodeId: dep.id,
            previousReviewState: dep.review_state,
            taintedByNodeId: sourceNodeId,
            taintedByTitle: cleanTitle,
            staleReason: effectiveReason,
          }),
        ],
      );
    }
  }

  return {
    taintedNodeIds: targetIds,
    count: targetIds.length,
  };
}

/* --------------------- 3. Context Pack Compiler --------------------- */

const CHARS_PER_TOKEN = 3.5;

/** 估算文本 token 数（按中英文混合约 3.5 字符 / token 估算） */
export function estimateTokenCount(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

const SOURCE_PRIORITY: Record<"seed" | "search" | "neighbor", number> = {
  seed: 3,
  search: 2,
  neighbor: 1,
};

interface ContextCandidateMeta {
  nodeId: string;
  source: "seed" | "search" | "neighbor";
  searchRank: number;
}

interface HydratedContextRow {
  id: string;
  title: string;
  space_id: string;
  doc: unknown;
  props: Record<string, unknown> | null;
  review_state: string;
  stale_reason?: string | null;
  updated_by_kind: string | null;
  updated_at: Date;
}

export const contextPack = defineOp({
  name: "context.pack",
  title: "编译知识上下文包",
  description:
    "在给定 token 预算内为 Agent 编译高信噪比、经过权限过滤与块级脱敏的知识上下文包。" +
    "自动汇集目标空间的协作准则（space_guidelines）、种子节点及其 1-hop 关系邻接节点、" +
    "以及按可信层级排序的检索命中，并严格按 verified > reviewed > human_draft > agent_unreviewed 优先级贪心装包。" +
    "只读操作，适用于起草、评审或跨文档综合分析前一次性加载可信上下文。",
  input: z.object({
    query: z.string().max(400).optional().describe("可选检索主题，用于语义与关键词召回相关文档"),
    includeMemories: z.boolean().default(true),
    tags: TagsSchema.optional(),
    tagMatch: TagMatchSchema.default("all"),
    nodeId: z.string().min(1).optional().describe("可选种子节点 ID，将同时收集该节点与其 1-hop 邻接图谱"),
    spaceId: z.string().min(1).optional().describe("可选空间 ID，限定检索范围并加载该空间协作准则"),
    tokenBudget: z
      .number()
      .int()
      .min(50)
      .max(32000)
      .default(4000)
      .describe("上下文总 token 预算（默认 4000，上限 32000，按 ~3.5 字符/token 估算）"),
    minTrustTier: z
      .enum(MIN_TRUST_TIERS)
      .default("any")
      .describe("最低可信层级过滤：any / human_or_reviewed / reviewed / verified"),
    includeGuidelines: z
      .boolean()
      .default(true)
      .describe("是否自动附带相关空间已启用的协作准则（space_guidelines）"),
  }),
  output: z.object({
    memories: z.array(memoryFragmentSchema.extend({ estimatedTokens: z.number().int().nonnegative() })),
    guidelines: z.array(
      z.object({
        id: z.string(),
        spaceId: z.string(),
        title: z.string(),
        ruleText: z.string(),
      }),
    ),
    items: z.array(
      z.object({
        nodeId: z.string(),
        title: z.string(),
        spaceId: z.string(),
        source: z.enum(["seed", "neighbor", "search"]),
        epistemicTier: z.enum(EPISTEMIC_TIERS),
        reviewState: z.string(),
        staleReason: z.string().nullable(),
        provenanceCount: z.number().int().min(0),
        content: z.string(),
        estimatedTokens: z.number().int().min(0),
      }),
    ),
    estimatedTokens: z.number().int().min(0),
    truncatedCount: z.number().int().min(0),
  }),
  relation: "viewer",
  target: (input, ctx) =>
    input.nodeId
      ? { type: "node", id: input.nodeId }
      : input.spaceId
        ? { type: "space", id: input.spaceId }
        : { type: "workspace", id: ctx.principal.workspace_id, anyScope: true },
  baseRisk: 0,
  reversible: true,
  mcp: true,
  async execute(input, ctx, c) {
    if (ctx.signal?.aborted) {
      throw new AppError("cancelled", "上下文编译已取消");
    }

    const wsId = ctx.principal.workspace_id;
    const subjects = accessSubjects(ctx.principal, ctx.actByPrincipal);
    const viewers = subjectParams(subjects, 3);
    const canViewNode = allSubjectsViewNodeSql(viewers, "n");
    const tagFilter = tagsMatchSql(effectiveNodeTagsSql("n").tags, "$" + (subjects.length + 3), "$" + (subjects.length + 4));
    const canViewSpace = allSubjectsViewSpaceSql(viewers, "sg.space_id", "$1");
    const candidates = new Map<string, ContextCandidateMeta>();

    const registerCandidate = (
      nodeId: string,
      source: "seed" | "search" | "neighbor",
      searchRank: number,
    ) => {
      const existing = candidates.get(nodeId);
      if (!existing) {
        candidates.set(nodeId, { nodeId, source, searchRank });
        return;
      }
      if (SOURCE_PRIORITY[source] > SOURCE_PRIORITY[existing.source]) {
        existing.source = source;
      }
      if (searchRank < existing.searchRank) {
        existing.searchRank = searchRank;
      }
    };

    // 1. 种子节点 + 1-hop 物化图谱邻接节点（均经过 ACL 与 block_acl 过滤）
    if (input.nodeId) {
      registerCandidate(input.nodeId, "seed", 0);
      const neighborIds = await queryOneHopNeighborNodeIds(
        c,
        wsId,
        input.nodeId,
        subjects[0]!,
        20,
        ctx.principal,
        ctx.actByPrincipal,
      );
      for (let i = 0; i < neighborIds.length; i++) {
        registerCandidate(neighborIds[i]!, "neighbor", i + 1);
      }
    }

    // 2. 检索相关命中（复用 search 的混合检索、chunk 向量与可信层级加权）
    const cleanQuery = input.query?.trim() ?? "";
    if (cleanQuery) {
      const { search } = await import("./ops/search.js");
      const searchRes = await search.execute(
        {
          query: cleanQuery.slice(0, 200),
          limit: 20,
          spaceId: input.spaceId,
          mode: "hybrid",
          minTrustTier: input.minTrustTier,
          tags: input.tags,
          tagMatch: input.tagMatch,
        },
        ctx,
        c,
      );
      for (let i = 0; i < searchRes.hits.length; i++) {
        registerCandidate(searchRes.hits[i]!.nodeId, "search", i);
      }
    } else if (!input.nodeId) {
      // 未提供 query 与 nodeId 时，按空间或工作区选取最高可信度与近期活跃文档
      const fallbackRes = await c.query<{ id: string }>(
        `select n.id
           from nodes n
          where n.workspace_id = $1
            and n.deleted_at is null
            and n.type in ('doc', 'record')
            and ($2::text is null or n.space_id = $2)
            and ${canViewNode} and ${tagFilter}
          order by case n.review_state
                     when 'verified' then 0
                     when 'reviewed' then 1
                     when 'draft' then 2
                     else 3
                   end,
                   n.updated_at desc
          limit 20`,
        [wsId, input.spaceId ?? null, ...subjects, input.tags ?? [], input.tagMatch],
      );
      for (let i = 0; i < fallbackRes.rows.length; i++) {
        registerCandidate(fallbackRes.rows[i]!.id, "search", i);
      }
    }

    // 3. 批量加载候选节点完整数据（再次以行级 ACL 兜底 + 批量 block_acl 脱敏）
    const candidateIds = [...candidates.keys()];

    let hydratedRows: HydratedContextRow[] = [];
    if (candidateIds.length > 0) {
      const res = await c.query<HydratedContextRow>(
        `select n.id, n.title, n.space_id, n.doc, n.props,
                n.review_state, ${visibleStaleReasonSql("n", viewers)} as stale_reason,
                up.kind as updated_by_kind,
                n.updated_at
           from nodes n
           left join principals up on up.id = n.updated_by
          where n.workspace_id = $1
            and n.id = any($2::text[])
            and n.deleted_at is null
            and ${canViewNode} and ${tagFilter}`,
        [wsId, candidateIds, ...subjects, input.tags ?? [], input.tagMatch],
      );
      hydratedRows = res.rows;
    }

    const targetSpaceIds = new Set<string>();
    if (input.spaceId) targetSpaceIds.add(input.spaceId);
    for (const row of hydratedRows) {
      targetSpaceIds.add(row.space_id);
    }

    const agentPrincipalIds =
      hydratedRows.length > 0
        ? await loadWorkspaceAgentPrincipalIds(c, wsId)
        : new Set<string>();
    const denyReadMap = await loadBulkDenyReadByNode(
      c,
      ctx.principal,
      hydratedRows.map((r) => r.id),
      ctx.actByPrincipal,
    );

    // 4. 加载相关空间已启用的协作准则（space_guidelines）
    const budget = input.tokenBudget;
    let usedTokens = 0;
    let truncatedCount = 0;

    const guidelines: Array<{
      id: string;
      spaceId: string;
      title: string;
      ruleText: string;
    }> = [];

    if (input.includeGuidelines && targetSpaceIds.size > 0) {
      const gRes = await c.query<{
        id: string;
        space_id: string;
        title: string;
        rule_text: string;
      }>(
        `select id, space_id, title, rule_text
           from space_guidelines sg
          where workspace_id = $1
            and space_id = any($2::text[])
            and enabled = true
            and ${canViewSpace}
          order by created_at asc
          limit 30`,
        [wsId, [...targetSpaceIds], ...subjects],
      );
      for (const g of gRes.rows) {
        const gTokens = estimateTokenCount(`${g.title}\n${g.rule_text}`);
        if (usedTokens + gTokens <= budget) {
          guidelines.push({
            id: g.id,
            spaceId: g.space_id,
            title: g.title,
            ruleText: g.rule_text,
          });
          usedTokens += gTokens;
        } else {
          truncatedCount += 1;
        }
      }
    }

    // 5. 构建候选条目并按可信层级优先排序（verified > reviewed > human_draft > agent_unreviewed > stale）
    interface PreparedItem {
      nodeId: string;
      title: string;
      spaceId: string;
      source: "seed" | "neighbor" | "search";
      searchRank: number;
      epistemicTier: EpistemicTier;
      reviewState: string;
      staleReason: string | null;
      provenanceCount: number;
      content: string;
      updatedAtMs: number;
    }

    const prepared: PreparedItem[] = [];
    for (const row of hydratedRows) {
      const meta = candidates.get(row.id);
      if (!meta) continue;
      const rawTree = isBlockTree(row.doc) ? row.doc : null;
      const denySet = denyReadMap.get(row.id);
      const visibleTree = rawTree && denySet ? redactBlockTree(rawTree, denySet) : rawTree;

      const epistemicTier = computeEpistemicTier({
        reviewState: row.review_state,
        updatedByKind: row.updated_by_kind,
        hasUnreviewedAgentBlocks: detectUnreviewedAgentBlocks(visibleTree, agentPrincipalIds),
      });
      if (!meetsMinTrustTier(epistemicTier, input.minTrustTier)) {
        continue;
      }

      const bodyText = visibleTree ? treeText(visibleTree).trim() : "";
      const propsText = recordPropsToPlainText(row.props);
      const content = [bodyText, propsText].filter(Boolean).join("\n").trim();

      prepared.push({
        nodeId: row.id,
        title: row.title || "未命名页面",
        spaceId: row.space_id,
        source: meta.source,
        searchRank: meta.searchRank,
        epistemicTier,
        reviewState: row.review_state,
        staleReason: row.stale_reason ?? null,
        provenanceCount: countVisibleProvenanceBlocks(visibleTree),
        content,
        updatedAtMs: row.updated_at.getTime(),
      });
    }

    prepared.sort(
      (a, b) =>
        EPISTEMIC_TIER_PRIORITY[b.epistemicTier] - EPISTEMIC_TIER_PRIORITY[a.epistemicTier] ||
        SOURCE_PRIORITY[b.source] - SOURCE_PRIORITY[a.source] ||
        a.searchRank - b.searchRank ||
        b.updatedAtMs - a.updatedAtMs,
    );

    // 6. 在 tokenBudget 内贪心装包（超预算时对单条做截断摘录，超出条目计入 truncatedCount）
    const items: Array<{
      nodeId: string;
      title: string;
      spaceId: string;
      source: "seed" | "neighbor" | "search";
      epistemicTier: EpistemicTier;
      reviewState: string;
      staleReason: string | null;
      provenanceCount: number;
      content: string;
      estimatedTokens: number;
    }> = [];

    for (const item of prepared) {
      const remaining = budget - usedTokens;
      if (remaining <= 0) {
        truncatedCount += 1;
        continue;
      }

      const fullText = item.content ? `${item.title}\n${item.content}` : item.title;
      const fullTokens = estimateTokenCount(fullText);
      if (fullTokens <= remaining) {
        items.push({
          nodeId: item.nodeId,
          title: item.title,
          spaceId: item.spaceId,
          source: item.source,
          epistemicTier: item.epistemicTier,
          reviewState: item.reviewState,
          staleReason: item.staleReason,
          provenanceCount: item.provenanceCount,
          content: item.content,
          estimatedTokens: fullTokens,
        });
        usedTokens += fullTokens;
        continue;
      }

      const maxChars = Math.floor(remaining * CHARS_PER_TOKEN) - item.title.length - 4;
      if (maxChars >= 40 && item.content.length > 0) {
        const clipped = `${item.content.slice(0, maxChars - 1).trimEnd()}…`;
        const clippedTokens = Math.min(
          remaining,
          estimateTokenCount(`${item.title}\n${clipped}`),
        );
        items.push({
          nodeId: item.nodeId,
          title: item.title,
          spaceId: item.spaceId,
          source: item.source,
          epistemicTier: item.epistemicTier,
          reviewState: item.reviewState,
          staleReason: item.staleReason,
          provenanceCount: item.provenanceCount,
          content: clipped,
          estimatedTokens: clippedTokens,
        });
        usedTokens += clippedTokens;
        truncatedCount += 1;
      } else {
        truncatedCount += 1;
      }
    }

    const memories: Array<z.infer<typeof memoryFragmentSchema> & { estimatedTokens: number }> = [];
    if (input.includeMemories && usedTokens < budget) {
      const rows = await listVisibleMemories(c, ctx, { status: "active", tags: input.tags, tagMatch: input.tagMatch, includeOutOfWindow: false, spaceId: input.spaceId, limit: 100 });
      for (const row of rows.slice(0, 100)) {
        const estimatedTokens = estimateTokenCount(row.content);
        if (usedTokens + estimatedTokens > budget) {
          truncatedCount++;
          continue;
        }
        memories.push({ ...memoryFragmentSchema.parse(memoryView(row)), estimatedTokens });
        usedTokens += estimatedTokens;
      }
    }
    return {
      memories,
      guidelines,
      items,
      estimatedTokens: usedTokens,
      truncatedCount,
    };
  },
});
