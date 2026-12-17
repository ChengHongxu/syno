/**
 * 信任阶梯（架构 §6.3、产品论证 §2.3）。
 *
 * 规则：
 * - 人类/服务主体：不经提案。
 * - Agent 的 L3（不可逆/高影响）：无论信任等级多高，一律生成提案——强制人工审批。
 * - Agent 的 L2（可逆但影响他人）：trust_level ≥ AUTO_EXECUTE_THRESHOLD 时直接执行，否则生成提案。
 * - 自动升级：自上次降级（trust_reset_at）以来被批准 ≥ PROMOTE_MIN_APPROVALS 次、
 *   被驳回 < PROMOTE_MAX_REJECTIONS 次，批准时把 trust_level 升到阈值。
 * - 降级：人类把 trust_level 调低时写入 trust_reset_at，统计窗口从零开始。
 *
 * 判定逻辑写成纯函数，方便单测；数据库读写在下方的 helper 里。
 */

import type { PoolClient } from "pg";
import { AppError } from "@syno/shared";
import type { AgentSpaceTrustRow, ChangeRow, PrincipalRow } from "@syno/db";
import type { RiskClass, Target } from "./types.js";
import { resolveSnapshotNodeId } from "./proposal-stale.js";

export const AUTO_EXECUTE_THRESHOLD = 3;
export const PROMOTE_MIN_APPROVALS = 10;
/** 驳回次数必须严格小于该值才可升级 */
export const PROMOTE_MAX_REJECTIONS = 2;
/** 空间内连续驳回达到该值且信任等级 >= 3 时，自动降级到 L2 */
export const AUTO_DEMOTE_CONSECUTIVE_REJECTIONS = 2;
/** 空间内连续驳回达到该值时触发熔断冻结 */
export const CIRCUIT_BREAKER_CONSECUTIVE_REJECTIONS = 3;
/** 熔断默认冻结时长（分钟） */
export const CIRCUIT_BREAKER_FREEZE_MINUTES = 30;

export interface TrustStats {
  approvals: number;
  rejections: number;
}

export interface EffectiveSpaceTrust {
  trustLevel: number;
  spaceId: string | null;
  consecutiveRejections: number;
  frozenUntil: Date | null;
  freezeReason: string | null;
  isSpaceScoped: boolean;
}

/** 本次操作是否必须走提案（仅人类豁免；Agent 与 service 均遵循信任阶梯与 L3 强制审批） */
export function requiresProposal(
  principal: Pick<PrincipalRow, "kind" | "trust_level">,
  risk: RiskClass,
): boolean {
  if (principal.kind === "human") return false;
  if (risk >= 3) return true;
  if (risk === 2) return principal.trust_level < AUTO_EXECUTE_THRESHOLD;
  return false;
}

/** 是否满足自动升级条件。已达阈值的不再升级（4 只能由人类手动设置） */
export function shouldPromote(trustLevel: number, stats: TrustStats): boolean {
  return (
    trustLevel < AUTO_EXECUTE_THRESHOLD &&
    stats.approvals >= PROMOTE_MIN_APPROVALS &&
    stats.rejections < PROMOTE_MAX_REJECTIONS
  );
}

/** 统计某 Agent 自 trust_reset_at 以来的批准 / 驳回次数 */
export async function loadTrustStats(c: PoolClient, agentId: string): Promise<TrustStats & { resetAt: Date | null }> {
  const res = await c.query<{ approvals: string; rejections: string; reset_at: Date | null }>(
    `select
       count(*) filter (where pr.status = 'approved') as approvals,
       count(*) filter (where pr.status = 'rejected') as rejections,
       p.trust_reset_at as reset_at
     from principals p
     left join proposals pr
       on pr.author_id = p.id
      and pr.reviewed_at is not null
      and pr.reviewed_at > coalesce(p.trust_reset_at, '-infinity'::timestamptz)
     where p.id = $1
     group by p.trust_reset_at`,
    [agentId],
  );
  const row = res.rows[0];
  return {
    approvals: Number(row?.approvals ?? 0),
    rejections: Number(row?.rejections ?? 0),
    resetAt: row?.reset_at ?? null,
  };
}

/** 从操作目标与输入参数解析所属空间 ID（工作空间级操作如 space.create 返回 null） */
export async function resolveTargetSpaceId(
  c: PoolClient,
  workspaceId: string,
  target: Target,
  rawInput?: unknown,
): Promise<string | null> {
  if (target.type === "space") return target.id;
  const input = (rawInput && typeof rawInput === "object" ? rawInput : {}) as Record<string, unknown>;
  const nodeId =
    target.type === "node"
      ? target.id
      : resolveSnapshotNodeId(null, input);
  if (nodeId) {
    const res = await c.query<{ space_id: string }>(
      "select space_id from nodes where id = $1 and workspace_id = $2",
      [nodeId, workspaceId],
    );
    if (res.rows[0]?.space_id) return res.rows[0].space_id;
  }
  if (typeof input.parentId === "string" && input.parentId) {
    const res = await c.query<{ space_id: string }>(
      "select space_id from nodes where id = $1 and workspace_id = $2",
      [input.parentId, workspaceId],
    );
    if (res.rows[0]?.space_id) return res.rows[0].space_id;
  }
  if (typeof input.spaceId === "string" && input.spaceId) {
    const res = await c.query<{ id: string }>(
      "select id from spaces where id = $1 and workspace_id = $2",
      [input.spaceId, workspaceId],
    );
    if (res.rows[0]?.id) return res.rows[0].id;
  }
  return null;
}

/** 解析一组提案待执行变更涉及的全部去重空间 ID（工作空间级变更返回空数组） */
export async function resolveProposalSpaceIds(
  c: PoolClient,
  workspaceId: string,
  pendingChanges: Array<Pick<ChangeRow, "op" | "node_id" | "payload">>,
): Promise<string[]> {
  const nodeIds = new Set<string>();
  const directSpaceIds = new Set<string>();

  for (const ch of pendingChanges) {
    const payload = (ch.payload ?? {}) as Record<string, unknown>;
    const nid = resolveSnapshotNodeId(ch.node_id, payload);
    if (nid) nodeIds.add(nid);
    if (typeof payload.parentId === "string" && payload.parentId) {
      nodeIds.add(payload.parentId);
    }
    if (typeof payload.spaceId === "string" && payload.spaceId) {
      directSpaceIds.add(payload.spaceId);
    }
  }

  const out = new Set<string>();
  if (nodeIds.size > 0) {
    const res = await c.query<{ space_id: string }>(
      "select distinct space_id from nodes where workspace_id = $1 and id = any($2::text[])",
      [workspaceId, [...nodeIds]],
    );
    for (const r of res.rows) {
      if (r.space_id) out.add(r.space_id);
    }
  }
  if (directSpaceIds.size > 0) {
    const res = await c.query<{ id: string }>(
      "select id from spaces where workspace_id = $1 and id = any($2::text[])",
      [workspaceId, [...directSpaceIds]],
    );
    for (const r of res.rows) {
      out.add(r.id);
    }
  }
  return [...out];
}

/**
 * 读取主体在目标空间下的有效信任等级，并校验空间级异常熔断器（agent_space_trust）。
 * - 若该空间存在 agent_space_trust 记录，优先使用空间级 trust_level（并在熔断期内阻断写入）。
 * - 若尚未建立空间级记录，则回退至 principals.trust_level（兼容人类全局手动授权）。
 */
export async function loadEffectiveTrustLevel(
  c: PoolClient,
  principal: PrincipalRow,
  spaceId: string | null,
  opts?: { enforceCircuitBreaker?: boolean },
): Promise<EffectiveSpaceTrust> {
  if (principal.kind === "human") {
    return {
      trustLevel: 4,
      spaceId,
      consecutiveRejections: 0,
      frozenUntil: null,
      freezeReason: null,
      isSpaceScoped: false,
    };
  }

  if (spaceId) {
    const res = await c.query<AgentSpaceTrustRow>(
      `select * from agent_space_trust
        where workspace_id = $1 and principal_id = $2 and space_id = $3`,
      [principal.workspace_id, principal.id, spaceId],
    );
    const row = res.rows[0];
    if (row) {
      if (
        opts?.enforceCircuitBreaker !== false &&
        row.frozen_until &&
        row.frozen_until.getTime() > Date.now()
      ) {
        throw new AppError(
          "forbidden",
          `该 Agent 在当前空间已被熔断暂停: ${row.freeze_reason || "连续提案被驳回"}`,
          {
            spaceId,
            frozenUntil: row.frozen_until.toISOString(),
            freezeReason: row.freeze_reason,
          },
        );
      }
      return {
        trustLevel: row.trust_level,
        spaceId,
        consecutiveRejections: row.consecutive_rejections,
        frozenUntil: row.frozen_until,
        freezeReason: row.freeze_reason,
        isSpaceScoped: true,
      };
    }
  }

  return {
    trustLevel: principal.trust_level,
    spaceId,
    consecutiveRejections: 0,
    frozenUntil: null,
    freezeReason: null,
    isSpaceScoped: false,
  };
}

export async function loadAllSpaceTrustRows(
  c: PoolClient,
  workspaceId: string,
  agentId: string,
  spaceIds: string[],
): Promise<Map<string, AgentSpaceTrustRow>> {
  const { rows } = await c.query<AgentSpaceTrustRow>(
    `select * from agent_space_trust
      where workspace_id = $1 and principal_id = $2 and space_id = any($3::text[])`,
    [workspaceId, agentId, spaceIds],
  );
  return new Map(rows.map((row) => [row.space_id, row]));
}

/** 按空间汇总提案，同一提案的多条变更在每个空间只计一次。 */
export async function loadBatchSpaceTrustStats(
  c: PoolClient,
  workspaceId: string,
  agentId: string,
  spaceIds: string[],
): Promise<Map<string, TrustStats & { resetAt: Date | null }>> {
  const { rows } = await c.query<{
    space_id: string;
    approvals: string;
    rejections: string;
    reset_at: Date | null;
  }>(
    `with bounds as (
       select ids.space_id, greatest(ast.trust_reset_at, p.trust_reset_at) as reset_at
         from principals p
         cross join unnest($3::text[]) ids(space_id)
         left join agent_space_trust ast
           on ast.workspace_id = p.workspace_id and ast.principal_id = p.id and ast.space_id = ids.space_id
        where p.workspace_id = $1 and p.id = $2
     ), reviewed as (
       select affected.space_id, pr.id, pr.status, pr.reviewed_at
         from proposals pr
         join changes ch on ch.proposal_id = pr.id
         left join nodes n on n.id = coalesce(
           ch.node_id,
           ch.payload->>'nodeId',
           ch.payload->>'recordId',
           ch.payload->>'collectionId',
           ch.payload->>'parentId'
         )
         cross join lateral (values (n.space_id), (ch.payload->>'spaceId')) affected(space_id)
        where pr.workspace_id = $1 and pr.author_id = $2 and pr.reviewed_at is not null
          and pr.status in ('approved', 'rejected') and affected.space_id = any($3::text[])
     )
     select b.space_id, b.reset_at,
            count(distinct pr.id) filter (where pr.status = 'approved') as approvals,
            count(distinct pr.id) filter (where pr.status = 'rejected') as rejections
       from bounds b
       left join reviewed pr on pr.space_id = b.space_id
         and pr.reviewed_at > coalesce(b.reset_at, '-infinity'::timestamptz)
      group by b.space_id, b.reset_at`,
    [workspaceId, agentId, spaceIds],
  );
  return new Map(rows.map((row) => [row.space_id, {
    approvals: Number(row.approvals),
    rejections: Number(row.rejections),
    resetAt: row.reset_at,
  }]));
}

/** 统计某 Agent 在指定空间内自最近一次重置（空间级或全局级）以来的批准 / 驳回次数 */
export async function loadSpaceTrustStats(
  c: PoolClient,
  workspaceId: string,
  agentId: string,
  spaceId: string,
): Promise<TrustStats & { resetAt: Date | null }> {
  const res = await c.query<{
    approvals: string;
    rejections: string;
    reset_at: Date | null;
  }>(
    `with bounds as (
       select
         case
           when ast.trust_reset_at is null and p.trust_reset_at is null then null
           else greatest(
             coalesce(ast.trust_reset_at, '-infinity'::timestamptz),
             coalesce(p.trust_reset_at, '-infinity'::timestamptz)
           )
         end as reset_at
       from principals p
       left join agent_space_trust ast
         on ast.workspace_id = p.workspace_id
        and ast.principal_id = p.id
        and ast.space_id = $3
       where p.id = $2 and p.workspace_id = $1
     )
     select
       count(*) filter (where pr.status = 'approved') as approvals,
       count(*) filter (where pr.status = 'rejected') as rejections,
       (select reset_at from bounds) as reset_at
     from proposals pr
     where pr.workspace_id = $1
       and pr.author_id = $2
       and pr.reviewed_at is not null
       and pr.reviewed_at > coalesce((select reset_at from bounds), '-infinity'::timestamptz)
       and exists (
         select 1
           from changes ch
           left join nodes n on n.id = coalesce(
             ch.node_id,
             ch.payload->>'nodeId',
             ch.payload->>'recordId',
             ch.payload->>'collectionId',
             ch.payload->>'parentId'
           )
          where ch.proposal_id = pr.id
            and (n.space_id = $3 or ch.payload->>'spaceId' = $3)
       )`,
    [workspaceId, agentId, spaceId],
  );
  const row = res.rows[0];
  return {
    approvals: Number(row?.approvals ?? 0),
    rejections: Number(row?.rejections ?? 0),
    resetAt: row?.reset_at ?? null,
  };
}
