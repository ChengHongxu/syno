/**
 * 提案服务：中高风险操作的审批流程。
 *
 * 风险分级（架构 §2.3）：
 * - L0 只读：直接执行
 * - L1 可逆低风险：直接执行 + 留痕
 * - L2 可逆但影响他人：生成提案，默认待审
 * - L3 不可逆/高影响：强制人工审批
 *
 * 变更关联：changes.proposal_id FK（migration 0010）取代之前的时间窗口 hack。
 */

import { ulid, AppError } from "@syno/shared";
import type { PoolClient } from "pg";
import type { ChangeRow, ProposalRow } from "@syno/db";
import type { OpContext } from "./types.js";
import { recordChange } from "./audit.js";

export interface ProposalWithChanges {
  proposal: ProposalRow;
  changes: ChangeRow[];
}

/**
 * 创建提案。把一组待执行的变更包装成提案，状态为 open。
 * 变更记录的 status 设为 pending_approval，proposal_id 写入 FK。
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

  // 把变更记录的状态改为 pending_approval，并关联到提案（FK）
  for (const change of changes) {
    await c.query(
      `update changes set status = 'pending_approval', proposal_id = $2 where id = $1`,
      [change.id, proposalId],
    );
  }

  return proposalId;
}

/**
 * 批准提案：通过 proposal_id FK 找到所有关联变更，逐一重放执行；
 * 更新提案状态为 approved，并为本次审批动作写入审计记录。
 *
 * ctx 是审批人的上下文。ctx.runOp 由 OperationRegistry.execute 在进入事务前注入，
 * 用于在已开启的事务内直接调用 op.execute，绕过 needsApproval 分流。
 */
export async function approveProposal(
  c: PoolClient,
  ctx: OpContext,
  proposalId: string,
): Promise<{ appliedCount: number }> {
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

  // 通过 FK 直接查找关联变更，不再依赖时间窗口
  const pendingRes = await c.query<ChangeRow>(
    `select * from changes
     where proposal_id = $1 and status = 'pending_approval'
     order by seq`,
    [proposalId],
  );

  if (!ctx.runOp) {
    throw new AppError("internal", "approveProposal 需要 ctx.runOp，请通过 OperationRegistry 执行");
  }

  // 重放每个待审变更
  for (const change of pendingRes.rows) {
    await ctx.runOp(change.op, change.payload, ctx, c);
  }

  const appliedCount = pendingRes.rows.length;

  // 更新提案状态
  await c.query(
    `update proposals
     set status = 'approved', reviewed_by = $1, reviewed_at = now()
     where id = $2`,
    [ctx.principal.id, proposalId],
  );

  // 为审批动作本身写入审计记录（满足 baseRisk >= 1 的 audited 检查）
  await recordChange(c, ctx, {
    op: "proposal.approve",
    nodeId: null,
    riskClass: 2,
    payload: { proposalId, appliedCount },
    inverse: null,
    status: "applied",
  });

  return { appliedCount };
}

/**
 * 拒绝提案：通过 proposal_id FK 找到所有关联变更，标记为 rejected。
 * 写入审计记录。
 */
export async function rejectProposal(
  c: PoolClient,
  ctx: OpContext,
  proposalId: string,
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

  // 注意：changes.hash 包含了 status 字段，不能在原地更新 status，否则 chain.verify 断链。
  // 拒绝只更新提案本身；pending_approval 变更记录保持原状作为提案提交的证据。
  await c.query(
    `update proposals
     set status = 'rejected', reviewed_by = $1, reviewed_at = now(),
         rationale = coalesce($3, rationale)
     where id = $2`,
    [ctx.principal.id, proposalId, reason],
  );

  // 为拒绝动作本身写入审计记录
  await recordChange(c, ctx, {
    op: "proposal.reject",
    nodeId: null,
    riskClass: 2,
    payload: { proposalId, reason },
    inverse: null,
    status: "applied",
  });
}

/**
 * 列出待审提案。
 */
export async function listProposals(
  c: PoolClient,
  workspaceId: string,
  status: string | null,
  limit: number,
): Promise<Array<ProposalRow & { author_name: string }>> {
  const res = await c.query<ProposalRow & { author_name: string }>(
    status
      ? `select p.*, pr.display_name as author_name
         from proposals p
         join principals pr on pr.id = p.author_id
         where p.workspace_id = $1 and p.status = $2
         order by p.created_at desc limit $3`
      : `select p.*, pr.display_name as author_name
         from proposals p
         join principals pr on pr.id = p.author_id
         where p.workspace_id = $1
         order by p.created_at desc limit $2`,
    status ? [workspaceId, status, limit] : [workspaceId, limit],
  );

  return res.rows;
}
