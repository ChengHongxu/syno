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
import type { PrincipalRow } from "@syno/db";
import type { RiskClass } from "./types.js";

export const AUTO_EXECUTE_THRESHOLD = 3;
export const PROMOTE_MIN_APPROVALS = 10;
/** 驳回次数必须严格小于该值才可升级 */
export const PROMOTE_MAX_REJECTIONS = 2;

export interface TrustStats {
  approvals: number;
  rejections: number;
}

/** 本次操作是否必须走提案 */
export function requiresProposal(
  principal: Pick<PrincipalRow, "kind" | "trust_level">,
  risk: RiskClass,
): boolean {
  if (principal.kind !== "agent") return false;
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
