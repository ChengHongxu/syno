import { lockNodesAndAncestors, resolveMoveParentId } from "./node-ancestry.js";
import { lockJournalCollections } from "./journal-records.js";
/**
 * 提案服务：中高风险操作的审批流程。
 *
 * 风险分级（架构 `2.3）：
 * - L0 只读：直接执行
 * - L1 可逆低风险：直接执行 + 留痕
 * - L2 可逆但影响他人：生成提案，默认待审
 * - L3 不可逆/高影响：强制人工审批
 *
 * 变更关联：changes.proposal_id FK（migration 0010）取代之前的时间窗口 hack。
 */

import { EMPTY_TREE, blockText, diffTrees, normalizeTree, patchTree, treeText, type InputBlock, type BlockPatch } from "@syno/blocks";
import { ulid, AppError } from "@syno/shared";
import type { PoolClient } from "pg";
import type { AgentSpaceTrustRow, ChangeRow, PrincipalRow, ProposalResolution, ProposalRow } from "@syno/db";
import type { OpContext } from "./types.js";
import { recordChange } from "./audit.js";
import { assertAccess, lockWorkspaceSetting, subjectOf, subjectParams, visibleProposalTargetsSql } from "./policy.js";
import { planProposalExecution, type ProposalSelection } from "./proposal-partial.js";
import {
  captureProposalBaseSnapshots,
  evaluateProposalChangesStaleness,
  normalizeBaseSnapshots,
  resolveSnapshotNodeId,
} from "./proposal-stale.js";
import {
  AUTO_DEMOTE_CONSECUTIVE_REJECTIONS,
  AUTO_EXECUTE_THRESHOLD,
  CIRCUIT_BREAKER_CONSECUTIVE_REJECTIONS,
  CIRCUIT_BREAKER_FREEZE_MINUTES,
  loadEffectiveTrustLevel,
  loadSpaceTrustStats,
  loadTrustStats,
  resolveProposalSpaceIds,
  shouldPromote,
} from "./trust.js";

/** 批准后若触发信任阶梯升级，返回升级详情 */
export interface TrustPromotion {
  agentId: string;
  spaceId?: string;
  from: number;
  to: number;
  approvals: number;
  rejections: number;
}

export interface RejectProposalOptions {
  /** 可选：将驳回理由同步沉淀为目标空间的持久化协作准则 */
  saveAsGuideline?: {
    title?: string;
  };
}

export interface RejectProposalResult {
  guidelineIds: string[];
  autoDemotedSpaces: string[];
  trippedCircuitBreakerSpaces: string[];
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

  for (const change of changes) {
    const nodeId = resolveSnapshotNodeId(change.nodeId, change.payload);
    const expected = change.payload.expectedUpdatedAt;
    if (nodeId && typeof expected === "string" && baseSnapshots?.[nodeId]?.updatedAt !== expected) {
      throw new AppError("conflict", "提案的文档基线已过期，请检查并重新提交");
    }
  }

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

  const spaces = await resolveProposalSpaceIds(c, ctx.principal.workspace_id,
    changes.map((change) => ({ ...change, node_id: change.nodeId })));
  const guidelines = await c.query<{ id: string; space_id: string; rule_text: string }>(
    "select id, space_id, rule_text from space_guidelines where workspace_id = $1 and space_id = any($2::text[]) and enabled order by id",
    [ctx.principal.workspace_id, spaces],
  );
  const findings: Array<{ severity: "medium" | "high"; message: string; category: string; changeId: string; blockId?: string }> = [];
  for (const change of changes) {
    const nodeId = resolveSnapshotNodeId(change.nodeId, change.payload);
    const before = (nodeId && baseSnapshots?.[nodeId]?.tree) || EMPTY_TREE;
    const { blocks, patches } = change.payload;
    let after;
    try {
      if (Array.isArray(blocks)) after = normalizeTree(blocks as InputBlock[], ctx.principal.id);
      else if (change.op === "node.patchBlocks" && Array.isArray(patches)) {
        after = patchTree(before, patches as BlockPatch[], ctx.principal.id);
      }
    } catch {
      findings.push({ severity: "high", category: "invalid_edit", message: "正文修改无法应用到提案基线", changeId: change.id });
    }
    if (!after) continue;
    const diff = diffTrees(before, after);
    if (diff.before >= 3 && diff.removed.length / diff.before >= 0.5) {
      findings.push({ severity: "high", category: "large_deletion", message: "提案删除了至少一半的原有块", changeId: change.id });
    }
    if (!treeText(after).trim() && Object.values(after.blocks).every((block) => block.type === "paragraph")) {
      findings.push({ severity: "high", category: "empty_document", message: "提案会写入空正文", changeId: change.id });
    }
    for (const blockId of [...diff.added, ...diff.changed]) {
      const block = after.blocks[blockId];
      if (block && !block.provenance) {
        findings.push({ severity: "medium", category: "missing_provenance", message: "块缺少 provenance",
          changeId: change.id, ...(before.blocks[blockId] ? { blockId } : {}) });
      }
    }
    const changeSpaces = await resolveProposalSpaceIds(c, ctx.principal.workspace_id, [{ ...change, node_id: change.nodeId }]);
    const blockTexts = Object.values(after.blocks).map((block) => ({
      id: block.id,
      text: blockText(block).normalize("NFKC").toLowerCase(),
    }));
    for (const rule of guidelines.rows) {
      if (!changeSpaces.includes(rule.space_id)) continue;
      const prohibited = /(?:禁止|禁用|不得|forbid(?:den)?|ban(?:ned)?)\s*[:：]?\s*["“「]?([^\n。；;"”」]+)/gi;
      const keywords = [...rule.rule_text.matchAll(prohibited)].map((match) =>
        match[1]!.trim().normalize("NFKC").toLowerCase(),
      ).filter(Boolean);
      for (const { id: blockId, text } of blockTexts) {
        if (!keywords.some((keyword) => text.includes(keyword))) continue;
        findings.push({ severity: "high", category: "space_guideline", message: `命中空间准则 ${rule.id}`, changeId: change.id, blockId });
      }
    }
  }
  await c.query(
    `insert into proposal_reviews
       (id, workspace_id, proposal_id, reviewer_kind, verdict, risk_summary, findings, system_preflight)
     values ($1,$2,$3,'service',$4,$5,$6::jsonb,true) on conflict do nothing`,
    [ulid(), ctx.principal.workspace_id, proposalId,
      findings.some((finding) => finding.severity === "high") ? "block_recommended" : findings.length ? "warn" : "pass",
      findings.length ? `系统预检发现 ${findings.length} 项需复核问题` : "系统预检规则未发现问题",
      JSON.stringify(findings.slice(0, 50))],
  );
  if (changes[0]) {
    await c.query(
      `insert into outbox_events (id, workspace_id, change_id, op, change_status, risk_class, actor_id, actor_kind, space_id, payload)
       values ($1,$2,$3,'proposal.review_requested','pending_approval',$4,$5,$6,$7,$8::jsonb)`,
      [ulid(), ctx.principal.workspace_id, changes[0].id, riskClass, ctx.principal.id, ctx.principal.kind,
        spaces.length === 1 ? spaces[0] : null, JSON.stringify({ proposalId })],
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

  if (author.status !== "active") throw new AppError("forbidden", "提案作者已停用");
  if (author.kind === "agent") {
    await lockWorkspaceSetting(c, ctx.principal.workspace_id, "agents_frozen");
    const workspace = await c.query<{ agents_frozen: boolean }>(
      "select agents_frozen from workspaces where id = $1", [ctx.principal.workspace_id],
    );
    if (workspace.rows[0]?.agents_frozen) throw new AppError("forbidden", "工作空间已停用 Agent 写入");
  }
  const workspaceId = ctx.principal.workspace_id;
  const nodeIds: string[] = [];
  const ancestryRoots: string[] = [];
  const journalLocks: string[] = [];
  const initialLocations = new Map<string, { parent_id: string | null; space_id: string }>();
  for (const { node_id, payload, op } of pendingRes.rows) {
    const nodeId = resolveSnapshotNodeId(node_id, payload);
    if (nodeId) nodeIds.push(nodeId);
    if (typeof payload.parentId === "string") {
      (op === "node.move" ? ancestryRoots : nodeIds).push(payload.parentId);
    }
    if (op === "journal.getOrCreate" && payload.createIfMissing !== false) {
      if (nodeId) {
        ancestryRoots.push(nodeId);
        journalLocks.push(nodeId);
      } else if (typeof payload.spaceId === "string") {
        journalLocks.push(payload.spaceId);
      }
    } else if (op === "record.create" && nodeId) {
      journalLocks.push(nodeId);
    } else if ((op === "record.update" || (op === "node.move" && payload.parentId === undefined)) && nodeId) {
      const { rows: [initial] } = await c.query<{ parent_id: string | null; space_id: string }>(
        "select parent_id, space_id from nodes where id = $1", [nodeId],
      );
      if (!initial) continue;
      initialLocations.set(nodeId, initial);
      if (op === "record.update" && initial.parent_id) {
        nodeIds.push(initial.parent_id);
        journalLocks.push(initial.parent_id);
      } else if (op === "node.move") {
        const parentId = resolveMoveParentId({ spaceId: typeof payload.spaceId === "string" ? payload.spaceId : undefined }, initial);
        if (parentId) ancestryRoots.push(parentId);
      }
    }
  }
  const locked = await lockNodesAndAncestors(c, workspaceId, ancestryRoots, nodeIds, "update");
  for (const { id, parent_id, space_id } of locked) {
    const initial = initialLocations.get(id);
    if (initial && (initial.parent_id !== parent_id || initial.space_id !== space_id)) {
      throw new AppError("conflict", "提案目标的位置已变更，请重新提交");
    }
  }
  // 细粒度校验：审批人必须对提案涉及的所有空间/节点持有 approver 权限
  await assertCanApproveProposal(c, ctx, pendingRes.rows);

  const affectedSpaceIds = await resolveProposalSpaceIds(c, workspaceId, pendingRes.rows);
  if (author.kind === "agent") {
    for (const spaceId of affectedSpaceIds) {
      await loadEffectiveTrustLevel(c, author, spaceId);
    }
  }

  // 在重放修改数据库之前规划要执行的变更与载荷（传入审批人主体确保隐藏块不泄漏至 resolution）
  const plan = await planProposalExecution(
    c,
    ctx.principal.workspace_id,
    subjectOf(ctx.principal.id),
    pendingRes.rows,
    options?.selections,
    ctx.principal,
  );

  const ignoreStale = options?.force === true || options?.allowStale === true;
  let replayItems = plan.executions;

  const snapshots = normalizeBaseSnapshots(proposal.base_snapshots);
  for (const { change, payload } of plan.executions) {
    const nodeId = resolveSnapshotNodeId(change.node_id, payload);
    if ((change.op === "node.setBlocks" || change.op === "node.patchBlocks") && (!nodeId || !snapshots[nodeId])) {
      throw new AppError("conflict", "提案缺少正文基线，请检查并重新提交");
    }
  }
  if (!ignoreStale) {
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

  // D11 委托重放：若提案提交时带有 act_by（人类触发共享 Agent），重放阶段仍强制校验 Invoker ∩ Agent 权限交集
  let replayActBy: PrincipalRow | null = ctx.actByPrincipal ?? null;
  const recordedActById = pendingRes.rows.find((ch) => Boolean(ch.act_by))?.act_by ?? null;
  if (recordedActById) {
    const actRes = await c.query<PrincipalRow>(
      "select * from principals where id = $1",
      [recordedActById],
    );
    const actPrincipal = actRes.rows[0];
    if (!actPrincipal) {
      throw new AppError("forbidden", "委托权限不足：触发者主体不存在，无法重放委托提案");
    }
    replayActBy = actPrincipal;
  }

  const replayCtx: OpContext = {
    ...ctx,
    principal: author,
    actByPrincipal: replayActBy,
    credentialId: null,
    sessionId: proposal.session_id,
    proposalId,
    audit: { audited: false },
  };

  await lockJournalCollections(c, workspaceId, journalLocks);
  if (affectedSpaceIds.length) {
    await c.query("select id from spaces where workspace_id = $1 and id = any($2::text[]) order by id for share",
      [workspaceId, affectedSpaceIds]);
  }

  // 重放每个被选中的变更（runOp 内部会按作者身份重新做权限与风险判定）
  for (const item of replayItems) {
    const payload = { ...item.payload };
    if (item.change.op === "node.setBlocks" || item.change.op === "node.patchBlocks") {
      const nodeId = resolveSnapshotNodeId(item.change.node_id, payload);
      const current = await c.query<{ updated_at: Date }>(
        "select updated_at from nodes where id = $1 and workspace_id = $2 and deleted_at is null",
        [nodeId, ctx.principal.workspace_id],
      );
      if (!current.rows[0]) throw new AppError("conflict", "提案目标文档已删除");
      payload.expectedUpdatedAt = current.rows[0].updated_at.toISOString();
    }
    await ctx.runOp(item.change.op, payload, replayCtx, c);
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

  // 信任阶梯：空间级隔离升级（绝不跨空间解锁）；工作空间级提案（如 space.create）沿用全局信任升级
  let promoted: TrustPromotion | null = null;
  if (author.kind === "agent") {
    const affectedSpaceIds = await resolveProposalSpaceIds(
      c,
      ctx.principal.workspace_id,
      pendingRes.rows,
    );

    if (affectedSpaceIds.length > 0) {
      for (const sid of affectedSpaceIds) {
        const curTrust = await loadEffectiveTrustLevel(c, author, sid, {
          enforceCircuitBreaker: false,
        });
        await c.query(
          `insert into agent_space_trust
             (workspace_id, principal_id, space_id, trust_level, consecutive_rejections, updated_at)
           values ($1, $2, $3, $4, 0, now())
           on conflict (workspace_id, principal_id, space_id) do update
             set consecutive_rejections = 0,
                 updated_at = now()`,
          [ctx.principal.workspace_id, author.id, sid, curTrust.trustLevel],
        );

        const stats = await loadSpaceTrustStats(
          c,
          ctx.principal.workspace_id,
          author.id,
          sid,
        );
        if (shouldPromote(curTrust.trustLevel, stats)) {
          await c.query(
            `update agent_space_trust
                set trust_level = $4,
                    consecutive_rejections = 0,
                    updated_at = now()
              where workspace_id = $1 and principal_id = $2 and space_id = $3`,
            [ctx.principal.workspace_id, author.id, sid, AUTO_EXECUTE_THRESHOLD],
          );
          const promo: TrustPromotion = {
            agentId: author.id,
            spaceId: sid,
            from: curTrust.trustLevel,
            to: AUTO_EXECUTE_THRESHOLD,
            approvals: stats.approvals,
            rejections: stats.rejections,
          };
          if (!promoted) promoted = promo;
          await recordChange(c, ctx, {
            op: "agent.trust.promote",
            nodeId: null,
            riskClass: 2,
            payload: { ...promo, trigger: "proposal.approve", proposalId },
            inverse: {
              kind: "agent.update",
              agentId: author.id,
              spaceId: sid,
              trustLevel: curTrust.trustLevel,
            },
            status: "applied",
          });
        }
      }
    } else {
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
  }

  return { status: finalStatus, appliedCount, resolution: null, promoted };
}

/**
 * 拒绝提案：通过 proposal_id FK 找到所有关联变更，更新提案为 rejected；
 * 同时触发空间级连续驳回统计（连续 2 次自动降级、连续 3 次触发熔断暂停）与可选空间准则沉淀。
 */
export async function rejectProposal(
  c: PoolClient,
  ctx: OpContext,
  proposalId: string,
  reason: string | null,
  options?: RejectProposalOptions,
): Promise<RejectProposalResult> {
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

  const affectedSpaceIds = await resolveProposalSpaceIds(
    c,
    ctx.principal.workspace_id,
    pendingRes.rows,
  );

  // 可选：将人类驳回理由自动沉淀为目标空间的持久化协作准则
  const guidelineIds: string[] = [];
  if (options?.saveAsGuideline && reason && reason.trim().length > 0 && affectedSpaceIds.length > 0) {
    const guidelineTitle =
      options.saveAsGuideline.title?.trim() || `驳回规范：${proposal.title.slice(0, 60)}`;
    for (const sid of affectedSpaceIds) {
      const gid = ulid();
      await c.query(
        `insert into space_guidelines
           (id, workspace_id, space_id, title, rule_text, source_proposal_id, created_by, enabled)
         values ($1, $2, $3, $4, $5, $6, $7, true)`,
        [gid, ctx.principal.workspace_id, sid, guidelineTitle, reason.trim(), proposalId, ctx.principal.id],
      );
      guidelineIds.push(gid);
    }
  }

  // 为拒绝动作本身写入审计记录
  await recordChange(c, ctx, {
    op: "proposal.reject",
    nodeId: null,
    riskClass: 2,
    payload: {
      proposalId,
      reason,
      ...(guidelineIds.length > 0 ? { guidelineIds } : {}),
    },
    inverse: null,
    status: "applied",
  });

  // 空间级自动降级（连续 2 次驳回且 >= L3 → 降至 L2）与异常熔断器（连续 3 次驳回 → 冻结 30 分钟）
  const autoDemotedSpaces: string[] = [];
  const trippedCircuitBreakerSpaces: string[] = [];
  const authorRes = await c.query<PrincipalRow>(
    "select * from principals where id = $1 and workspace_id = $2",
    [proposal.author_id, ctx.principal.workspace_id],
  );
  const author = authorRes.rows[0];
  if (author && author.kind === "agent" && affectedSpaceIds.length > 0) {
    for (const sid of affectedSpaceIds) {
      const curRowRes = await c.query<AgentSpaceTrustRow>(
        `select * from agent_space_trust
          where workspace_id = $1 and principal_id = $2 and space_id = $3`,
        [ctx.principal.workspace_id, author.id, sid],
      );
      const curRow = curRowRes.rows[0];
      const curTrustLevel = curRow ? curRow.trust_level : author.trust_level;
      const nextConsec = (curRow?.consecutive_rejections ?? 0) + 1;

      const shouldAutoDemote =
        nextConsec >= AUTO_DEMOTE_CONSECUTIVE_REJECTIONS &&
        curTrustLevel >= AUTO_EXECUTE_THRESHOLD;
      const nextTrustLevel = shouldAutoDemote ? 2 : curTrustLevel;

      const shouldTrip = nextConsec >= CIRCUIT_BREAKER_CONSECUTIVE_REJECTIONS;
      const frozenUntil = shouldTrip
        ? new Date(Date.now() + CIRCUIT_BREAKER_FREEZE_MINUTES * 60_000)
        : null;
      const freezeReason = shouldTrip ? "连续 3 次提案被驳回，触发自动熔断" : null;

      await c.query(
        `insert into agent_space_trust
           (workspace_id, principal_id, space_id, trust_level, consecutive_rejections,
            frozen_until, freeze_reason, trust_reset_at, updated_at)
         values ($1, $2, $3, $4, $5, $6, $7, case when $8::boolean then now() else null end, now())
         on conflict (workspace_id, principal_id, space_id) do update
           set trust_level = excluded.trust_level,
               consecutive_rejections = excluded.consecutive_rejections,
               frozen_until = coalesce(excluded.frozen_until, agent_space_trust.frozen_until),
               freeze_reason = coalesce(excluded.freeze_reason, agent_space_trust.freeze_reason),
               trust_reset_at = case when $8::boolean then now() else agent_space_trust.trust_reset_at end,
               updated_at = now()`,
        [
          ctx.principal.workspace_id,
          author.id,
          sid,
          nextTrustLevel,
          nextConsec,
          frozenUntil,
          freezeReason,
          shouldAutoDemote,
        ],
      );

      if (shouldAutoDemote) {
        autoDemotedSpaces.push(sid);
        await recordChange(c, ctx, {
          op: "agent.trust.auto_demote",
          nodeId: null,
          riskClass: 2,
          payload: {
            agentId: author.id,
            spaceId: sid,
            from: curTrustLevel,
            to: 2,
            consecutiveRejections: nextConsec,
            proposalId,
          },
          inverse: null,
          status: "applied",
        });
      }

      if (shouldTrip) {
        trippedCircuitBreakerSpaces.push(sid);
        await recordChange(c, ctx, {
          op: "agent.circuit_breaker.trip",
          nodeId: null,
          riskClass: 3,
          payload: {
            agentId: author.id,
            spaceId: sid,
            consecutiveRejections: nextConsec,
            frozenUntil: frozenUntil!.toISOString(),
            freezeReason,
            proposalId,
          },
          inverse: null,
          status: "applied",
        });
      }
    }
  }

  return {
    guidelineIds,
    autoDemotedSpaces,
    trippedCircuitBreakerSpaces,
  };
}

/**
 * 列出提案。authorId 非空时只返回该主体发起的；nodeId 非空时仅返回涉及该节点的提案。
 * scopedSubjects 只包含仍需逐个校验目标权限的主体。
 */
export async function listProposals(
  c: PoolClient,
  workspaceId: string,
  status: string | null,
  limit: number,
  authorId: string | null,
  nodeId: string | null,
  scopedSubjects: string[],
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
        and ${visibleProposalTargetsSql(subjectParams(scopedSubjects, 6), "p.id")}
      order by p.created_at desc
      limit $4`,
    [workspaceId, status, authorId, limit, nodeId, ...scopedSubjects],
  );

  return res.rows;
}
