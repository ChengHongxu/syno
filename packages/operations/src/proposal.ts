/**
 * 提案服务：中高风险操作的审批流程。
 *
 * 风险分级（架构 §2.3）：
 * - L0 只读：直接执行
 * - L1 可逆低风险：直接执行 + 留痕
 * - L2 可逆但影响他人：生成提案，默认待审
 * - L3 不可逆/高影响：强制人工审批
 */

import { ulid, AppError } from "@syno/shared";
import type { PoolClient } from "pg";
import type { ChangeRow, ProposalRow } from "@syno/db";
import type { OpContext } from "./types.js";

export interface ProposalWithChanges {
  proposal: ProposalRow;
  changes: ChangeRow[];
}

/**
 * 创建提案。把一组待执行的变更包装成提案，状态为 open。
 * 变更记录的 status 设为 pending_approval。
 */
export async function createProposal(
  c: PoolClient,
  ctx: OpContext,
  changes: Array<{ id: string; op: string; payload: Record<string, unknown>; nodeId: string | null }>,
  title: string,
  rationale: string | null,
  riskClass: number,
): Promise<string> {
  const proposalId = ulid();

  await c.query(
    `insert into proposals (id, workspace_id, session_id, author_id, title, rationale, risk_class, status)
     values ($1, $2, $3, $4, $5, $6, $7, 'open')`,
    [proposalId, ctx.principal.workspace_id, ctx.sessionId, ctx.principal.id, title, rationale, riskClass],
  );

  // 把变更记录的状态改为 pending_approval，并关联到提案
  for (const change of changes) {
    await c.query(
      `update changes set status = 'pending_approval' where id = $1`,
      [change.id],
    );
  }

  return proposalId;
}

/**
 * 批准提案：把所有关联的变更状态改为 applied，执行它们，并将提案状态改为 approved。
 *
 * 当前实现查找关联变更的方式：通过 workspace_id + 变更时间窗口（创建提案前后2秒）。
 * M2 优化：给 changes 表加 proposal_id 列建立直接关联。
 */
export async function approveProposal(
  c: PoolClient,
  proposalId: string,
  reviewerId: string,
): Promise<void> {
  const res = await c.query<ProposalRow>(
    `select * from proposals where id = $1`,
    [proposalId],
  );
  const proposal = res.rows[0];

  if (!proposal) {
    throw new AppError("not_found", "提案不存在");
  }

  if (proposal.status !== "open") {
    throw new AppError("bad_request", `提案已处理（状态: ${proposal.status}）`);
  }

  // 查找关联的变更：按时间窗口匹配（提案创建前后2秒内的 pending_approval 变更）
  const changes = await c.query<ChangeRow>(
    `select * from changes
     where workspace_id = $1
       and status = 'pending_approval'
       and created_at between $2::timestamptz - interval '2 seconds' and $2::timestamptz + interval '2 seconds'
     order by created_at`,
    [proposal.workspace_id, proposal.created_at],
  );

  // 标记变更为已应用
  for (const change of changes.rows) {
    await c.query(
      `update changes set status = 'applied' where id = $1`,
      [change.id],
    );
  }

  // 标记提案为已批准
  await c.query(
    `update proposals
     set status = 'approved', reviewed_by = $1, reviewed_at = now()
     where id = $2`,
    [reviewerId, proposalId],
  );
}

/**
 * 拒绝提案：把关联变更标记为 rejected，提案状态改为 rejected。
 */
export async function rejectProposal(
  c: PoolClient,
  proposalId: string,
  reviewerId: string,
  reason: string | null,
): Promise<void> {
  const res = await c.query<ProposalRow>(
    `select * from proposals where id = $1`,
    [proposalId],
  );
  const proposal = res.rows[0];

  if (!proposal) {
    throw new AppError("not_found", "提案不存在");
  }

  if (proposal.status !== "open") {
    throw new AppError("bad_request", `提案已处理（状态: ${proposal.status}）`);
  }

  const changes = await c.query<ChangeRow>(
    `select * from changes
     where workspace_id = $1
       and status = 'pending_approval'
       and created_at between $2::timestamptz - interval '2 seconds' and $2::timestamptz + interval '2 seconds'
     order by created_at`,
    [proposal.workspace_id, proposal.created_at],
  );

  for (const change of changes.rows) {
    await c.query(
      `update changes set status = 'rejected' where id = $1`,
      [change.id],
    );
  }

  await c.query(
    `update proposals
     set status = 'rejected', reviewed_by = $1, reviewed_at = now(), rationale = coalesce($3, rationale)
     where id = $2`,
    [reviewerId, proposalId, reason],
  );
}

/**
 * 列出待审提案。
 */
export async function listProposals(
  c: PoolClient,
  workspaceId: string,
  status: string | null,
  limit: number,
): Promise<ProposalRow[]> {
  const res = await c.query<ProposalRow>(
    status
      ? `select * from proposals where workspace_id = $1 and status = $2 order by created_at desc limit $3`
      : `select * from proposals where workspace_id = $1 order by created_at desc limit $2`,
    status ? [workspaceId, status, limit] : [workspaceId, limit],
  );

  return res.rows;
}
