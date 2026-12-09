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
import type { ChangeRow, PrincipalRow, ProposalResolution, ProposalRow } from "@syno/db";
import type { OpContext } from "./types.js";
import { recordChange } from "./audit.js";
import { assertAccess, subjectOf } from "./policy.js";
import { planProposalExecution, type ProposalSelection } from "./proposal-partial.js";
import {
  captureProposalBaseSnapshots,
  evaluateProposalChangesStaleness,
  resolveSnapshotNodeId,
} from "./proposal-stale.js";
import { AUTO_EXECUTE_THRESHOLD, loadTrustStats, shouldPromote } from "./trust.js";

/** 批准后若触发信任阶梯升级，返回升级详情 */
export interface TrustPromotion {
  agentId: string;
  from: number;
  to: number;
  approvals: number;
  rejections: number;
}

export interface ApproveProposalOptions {
  /** 按条目部分接受；省略或覆盖全量时按完整批准处理 */
  selections?: ProposalSelection[];
  /** 部分接受时回传给 Agent 的说明（解释为何跳过其余条目） */
  reason?: string | null;
  /** 显式忽略基线冲突强制覆写（默认 false） */
  force?: boolean;
  /** force 的语义别名：允许忽略过期基线冲突强制执行 */
  allowStale?: boolean;
}

export interface ApproveProposalResult {
  status: "approved" | "partial";
  appliedCount: number;
  resolution: ProposalResolution | null;
  promoted: TrustPromotion | null;
}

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
  baseRisk: number = riskClass,
  riskReasons: string[] = [],
): Promise<string> {
  const proposalId = ulid();
  const baseSnapshots = await captureProposalBaseSnapshots(c, ctx.principal.workspace_id, changes);

  await c.query(
    `insert into proposals
       (id, workspace_id, session_id, author_id, title, rationale, risk_class, base_risk, risk_reasons, base_snapshots, status)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10::jsonb, 'open')`,
    [
      proposalId,
      ctx.principal.workspace_id,
      ctx.sessionId,
      ctx.principal.id,
      title,
      rationale,
      riskClass,
      baseRisk,
      JSON.stringify(riskReasons),
      baseSnapshots ? JSON.stringify(baseSnapshots) : null,
    ],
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
 * 校验审批人是否对提案涉及的全部目标节点/空间均持有 approver 权限；
 * 若提案包含工作空间级变更（如 space.create / file.delete）或无具体节点/空间目标，
 * 则回退要求工作空间级 approver。
 */
async function assertCanApproveProposal(
  c: PoolClient,
  ctx: OpContext,
  pendingChanges: Array<Pick<ChangeRow, "op" | "node_id" | "payload">>,
): Promise<void> {
  const wsTarget = { type: "workspace" as const, id: ctx.principal.workspace_id };
  if (pendingChanges.length === 0) {
    await assertAccess(c, ctx.principal, "approver", wsTarget);
    return;
  }

  let checkedAny = false;
  const checkedNodes = new Set<string>();
  const checkedSpaces = new Set<string>();
  let needsWorkspace = false;

  for (const ch of pendingChanges) {
    const payload = (ch.payload ?? {}) as Record<string, unknown>;
    const targetNodeId = resolveSnapshotNodeId(ch.node_id, payload);

    if (targetNodeId) {
      checkedAny = true;
      checkedNodes.add(targetNodeId);
      if (ch.op === "node.move") {
        if (typeof payload.parentId === "string" && payload.parentId) {
          checkedNodes.add(payload.parentId);
        } else if (typeof payload.spaceId === "string" && payload.spaceId) {
          checkedSpaces.add(payload.spaceId);
        }
      }
      continue;
    }

    if (typeof payload.parentId === "string" && payload.parentId) {
      checkedAny = true;
      checkedNodes.add(payload.parentId);
      continue;
    }

    if (typeof payload.spaceId === "string" && payload.spaceId) {
      checkedAny = true;
      checkedSpaces.add(payload.spaceId);
      continue;
    }

    needsWorkspace = true;
  }

  if (!checkedAny || needsWorkspace) {
    await assertAccess(c, ctx.principal, "approver", wsTarget);
  }
  for (const nodeId of checkedNodes) {
    await assertAccess(c, ctx.principal, "approver", {
      type: "node",
      id: nodeId,
      includeDeleted: true,
    });
  }
  for (const spaceId of checkedSpaces) {
    await assertAccess(c, ctx.principal, "approver", { type: "space", id: spaceId });
  }
}

/**
 * 批准提案：通过 proposal_id FK 找到所有关联变更，逐一重放执行；
 * 更新提案状态为 approved，并为本次审批动作写入审计记录。
 *
 * ctx 是审批人的上下文。ctx.runOp 由 OperationRegistry.execute 在进入事务前注入，
 * 用于在已开启的事务内直接调用 op.execute，绕过 needsApproval 分流。
 *
 * 重放用的是**原作者**的身份（principal = 提案作者、session = 提案会话、proposalId = 本提案），
 * 所以：①变更记录的 principal_id 是真正发起改动的 Agent，审批人只出现在 proposal.approve 记录里；
 * ②重放仍受作者自身权限约束——审批不会把审批人的权限借给 Agent。
 */
export async function approveProposal(
  c: PoolClient,
  ctx: OpContext,
  proposalId: string,
  options?: ApproveProposalOptions,
): Promise<ApproveProposalResult> {
  const res = await c.query<ProposalRow>(
    `select * from proposals where id = $1 and workspace_id = $2 for update`,
    [proposalId, ctx.principal.workspace_id],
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

  // 细粒度校验：审批人必须对提案涉及的所有空间/节点持有 approver 权限
  await assertCanApproveProposal(c, ctx, pendingRes.rows);

  if (!ctx.runOp) {
    throw new AppError("internal", "approveProposal 需要 ctx.runOp，请通过 OperationRegistry 执行");
  }

  if (proposal.author_id === ctx.principal.id) {
    throw new AppError("forbidden", "不能批准自己发起的提案");
  }

  const authorRes = await c.query<PrincipalRow>(
    `select * from principals where id = $1`,
    [proposal.author_id],
  );
  const author = authorRes.rows[0];
  if (!author) throw new AppError("not_found", "提案作者不存在");

  // 在重放修改数据库之前规划要执行的变更与载荷（并生成部分接受快照）
  const plan = await planProposalExecution(
    c,
    ctx.principal.workspace_id,
    subjectOf(ctx.principal.id),
    pendingRes.rows,
    options?.selections,
  );

  const ignoreStale = options?.force === true || options?.allowStale === true;
  let replayItems = plan.executions;

  if (ignoreStale) {
    replayItems = plan.executions.map((item) => {
      if (
        (item.change.op === "node.setBlocks" || item.change.op === "node.patchBlocks") &&
        "expectedUpdatedAt" in item.payload
      ) {
        const nextPayload = { ...item.payload };
        delete nextPayload.expectedUpdatedAt;
        return { change: item.change, payload: nextPayload };
      }
      return item;
    });
  } else if (proposal.base_snapshots) {
    const staleness = await evaluateProposalChangesStaleness(
      c,
      ctx.principal.workspace_id,
      proposal.base_snapshots,
      plan.executions,
      author.id,
    );
    if (staleness.stale) {
      const conflictedBlockIds = [
        ...new Set(staleness.staleConflicts.flatMap((item) => item.blockIds)),
      ];
      const suffix =
        conflictedBlockIds.length > 0
          ? `冲突块: ${conflictedBlockIds.join(", ")}`
          : `冲突节点: ${staleness.staleConflicts.map((item) => item.nodeId).join(", ")}`;
      throw new AppError(
        "conflict",
        `PROPOSAL_STALE_CONFLICT: 提案基线已过期，目标内容存在并发修改冲突（${suffix}）`,
        {
          reason: "PROPOSAL_STALE_CONFLICT",
          conflicts: staleness.staleConflicts,
          blockIds: conflictedBlockIds,
        },
      );
    }
    replayItems = staleness.executions.map((it) => ({ change: it.change, payload: it.payload }));
  }

  const replayCtx: OpContext = {
    ...ctx,
    principal: author,
    credentialId: null,
    sessionId: proposal.session_id,
    proposalId,
    audit: { audited: false },
  };

  // 重放每个被选中的变更（runOp 内部会按作者身份重新做权限与风险判定）
  for (const item of replayItems) {
    await ctx.runOp(item.change.op, item.payload, replayCtx, c);
  }

  const appliedCount = replayItems.length;
  const finalStatus = plan.isPartial ? "partial" : "approved";
  const note = options?.reason?.trim() || null;

  if (plan.isPartial) {
    await c.query(
      `update proposals
       set status = 'partial', reviewed_by = $1, reviewed_at = now(),
           reject_reason = $3, resolution = $4::jsonb
       where id = $2`,
      [ctx.principal.id, proposalId, note, JSON.stringify(plan.resolution)],
    );

    await recordChange(c, ctx, {
      op: "proposal.partial",
      nodeId: null,
      riskClass: 2,
      payload: {
        proposalId,
        appliedCount,
        resolution: plan.resolution,
        reason: note,
        authorId: proposal.author_id,
      },
      inverse: null,
      status: "applied",
    });

    // 部分接受说明仍需人工介入剔除不合适的改动，不计入自动升级的完整批准次数
    return { status: "partial", appliedCount, resolution: plan.resolution, promoted: null };
  }

  // 完整批准：更新提案状态为 approved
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
    payload: { proposalId, appliedCount, authorId: proposal.author_id },
    inverse: null,
    status: "applied",
  });

  // 信任阶梯：本次完整批准已计入统计，满足条件则升级到自动执行阈值
  let promoted: TrustPromotion | null = null;
  if (author.kind === "agent") {
    const stats = await loadTrustStats(c, author.id);
    if (shouldPromote(author.trust_level, stats)) {
      await c.query(`update principals set trust_level = $2 where id = $1`, [
        author.id,
        AUTO_EXECUTE_THRESHOLD,
      ]);
      promoted = {
        agentId: author.id,
        from: author.trust_level,
        to: AUTO_EXECUTE_THRESHOLD,
        approvals: stats.approvals,
        rejections: stats.rejections,
      };
      await recordChange(c, ctx, {
        op: "agent.trust.promote",
        nodeId: null,
        riskClass: 2,
        payload: { ...promoted, trigger: "proposal.approve", proposalId },
        inverse: { kind: "agent.update", agentId: author.id, trustLevel: author.trust_level },
        status: "applied",
      });
    }
  }

  return { status: finalStatus, appliedCount, resolution: null, promoted };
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
    `select * from proposals where id = $1 and workspace_id = $2 for update`,
    [proposalId, ctx.principal.workspace_id],
  );
  const proposal = res.rows[0];

  if (!proposal) {
    throw new AppError("not_found", "提案不存在");
  }
  if (proposal.status !== "open") {
    throw new AppError("bad_request", `提案已处理（状态: ${proposal.status}）`);
  }

  const pendingRes = await c.query<Pick<ChangeRow, "op" | "node_id" | "payload">>(
    `select op, node_id, payload from changes
      where proposal_id = $1 and status = 'pending_approval'
      order by seq`,
    [proposalId],
  );
  await assertCanApproveProposal(c, ctx, pendingRes.rows);

  // 注意：changes.hash 包含了 status 字段，不能在原地更新 status，否则 chain.verify 断链。
  // 拒绝只更新提案本身；pending_approval 变更记录保持原状作为提案提交的证据。
  await c.query(
    `update proposals
     set status = 'rejected', reviewed_by = $1, reviewed_at = now(),
         reject_reason = $3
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
 * 列出提案。authorId 非空时只返回该主体发起的；nodeId 非空时仅返回涉及该节点的提案。
 */
export async function listProposals(
  c: PoolClient,
  workspaceId: string,
  status: string | null,
  limit: number,
  authorId: string | null = null,
  nodeId: string | null = null,
): Promise<Array<ProposalRow & { author_name: string; reviewer_name: string | null }>> {
  const res = await c.query<ProposalRow & { author_name: string; reviewer_name: string | null }>(
    `select p.*, pr.display_name as author_name, rv.display_name as reviewer_name
       from proposals p
       join principals pr on pr.id = p.author_id
       left join principals rv on rv.id = p.reviewed_by
      where p.workspace_id = $1
        and ($2::text is null or p.status = $2)
        and ($3::text is null or p.author_id = $3)
        and ($5::text is null or exists (
          select 1 from changes c
           where c.proposal_id = p.id
             and (
               c.node_id = $5
               or c.payload->>'nodeId' = $5
               or c.payload->>'recordId' = $5
               or c.payload->>'collectionId' = $5
             )
        ))
      order by p.created_at desc
      limit $4`,
    [workspaceId, status, authorId, limit, nodeId],
  );

  return res.rows;
}
