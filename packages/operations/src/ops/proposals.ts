import type { PoolClient } from "pg";
import { isBlockTree } from "@syno/blocks";
import { expandWithDescendants, loadBulkDenyReadByNode } from "../block-acl.js";
import { z } from "zod";
import { AppError, ulid } from "@syno/shared";
import { defineOp, type RiskClass, type OpContext } from "../types.js";
import { createProposal, listProposals, approveProposal, rejectProposal } from "../proposal.js";
import { describeProposal, resolveTargetNodeId } from "../proposal-describe.js";
import { evaluateProposalChangesStaleness, type ProposalStaleConflict } from "../proposal-stale.js";
import type { ChangeRow, ProposalReviewRow } from "@syno/db";
import { accessSubjects, assertDelegatedAccess, resolveScopedViewerSubjects, subjectOf, subjectParams, visibleChangeTargetSql } from "../policy.js";
import { loadEffectiveTrustLevel, resolveTargetSpaceId } from "../trust.js";
import { assessOpRisk, proposalWrite } from "../risk.js";
import { prepareJournalProposalTargets, type JournalRequest } from "./journal.js";
import { proposalTitle } from "../proposal-title.js";
import { recordChange } from "../audit.js";

const EffectKindSchema = z.enum(["add", "remove", "change", "move", "info", "warn"]);

const ReviewFindingSchema = z.object({
  severity: z.enum(["info", "low", "medium", "high", "critical"]).default("medium"),
  category: z.string().trim().min(1).max(80),
  blockId: z.string().max(64).optional(),
  nodeId: z.string().max(64).optional(),
  message: z.string().trim().min(1).max(1000),
});

const ProposalReviewSchema = z.object({
  id: z.string(),
  proposalId: z.string(),
  reviewerPrincipalId: z.string(),
  reviewerName: z.string(),
  reviewerKind: z.enum(["human", "agent", "service"]),
  verdict: z.enum(["pass", "warn", "block_recommended"]),
  riskSummary: z.string(),
  findings: z.array(ReviewFindingSchema),
  createdAt: z.string(),
});

export type ProposalReviewView = z.output<typeof ProposalReviewSchema>;

type ReviewChangeTarget = { id: string; node_id: string | null; payload: Record<string, unknown> | null };
type ReviewRow = ProposalReviewRow & { reviewer_name: string | null };

async function loadReviewVisibility(c: PoolClient, ctx: OpContext, changes: ReviewChangeTarget[]) {
  const targets = new Map(changes.map((change) => [change.id, change.node_id ?? resolveTargetNodeId(change.payload ?? {})]));
  const nodeIds = [...new Set([...targets.values()].filter((id): id is string => Boolean(id)))];
  const hidden = await loadBulkDenyReadByNode(c, ctx.principal, nodeIds);
  if (ctx.actByPrincipal) {
    const delegated = await loadBulkDenyReadByNode(c, ctx.actByPrincipal, nodeIds);
    for (const [id, denied] of delegated) hidden.set(id, new Set([...(hidden.get(id) ?? []), ...denied]));
  }
  if (hidden.size > 0) {
    const docs = await c.query<{ id: string; doc: unknown }>(
      "select id, doc from nodes where id = any($1::text[]) and workspace_id = $2",
      [[...hidden.keys()], ctx.principal.workspace_id],
    );
    for (const { id, doc } of docs.rows) {
      const denied = hidden.get(id)!;
      if (isBlockTree(doc)) hidden.set(id, new Set([...denied, ...expandWithDescendants(doc, denied)]));
    }
  }
  return { targets, nodeIds, hidden };
}

function reviewView(
  row: ReviewRow,
  visibility: Awaited<ReturnType<typeof loadReviewVisibility>>,
  nodeId?: string,
): ProposalReviewView {
  const findings = (Array.isArray(row.findings) ? row.findings : []).flatMap((finding) => {
    const { changeId, nodeId: referencedNode } = finding as typeof finding & { changeId?: string; nodeId?: string };
    const target = changeId ? visibility.targets.get(changeId)
      : referencedNode ?? (visibility.nodeIds.length === 1 ? visibility.nodeIds[0] : undefined);
    if (nodeId && target !== nodeId) return [];
    if (target && !visibility.nodeIds.includes(target)) return [];
    const candidates = target ? [target] : visibility.nodeIds;
    if (finding.blockId && candidates.some((id) => visibility.hidden.get(id)?.has(finding.blockId!))) return [];
    const parsed = ReviewFindingSchema.safeParse({
      ...finding,
      ...(target ? { nodeId: target } : {}),
      severity: ["info", "low", "medium", "high", "critical"].includes(finding.severity) ? finding.severity : "medium",
    });
    return parsed.success ? [parsed.data] : [];
  });
  return {
    id: row.id,
    proposalId: row.proposal_id,
    reviewerPrincipalId: row.reviewer_principal_id ?? "system",
    reviewerName: row.reviewer_name ?? "未知审阅者",
    reviewerKind: row.reviewer_kind,
    verdict: row.verdict,
    riskSummary: row.risk_summary,
    findings,
    createdAt: row.created_at.toISOString(),
  };
}

const ProposalResolutionSchema = z.object({
  acceptedCount: z.number(),
  skippedCount: z.number(),
  acceptedItems: z.array(z.string()),
  skippedItems: z.array(z.string()),
});

const InlineBlockSuggestionSchema = z.object({
  itemKey: z.string().optional(),
  op: z.enum(["insert", "update", "delete", "move"]),
  blockId: z.string().optional(),
  afterBlockId: z.string().nullable().optional(),
  beforeText: z.string().optional(),
  afterText: z.string().optional(),
  blockType: z.string().optional(),
  provenance: z
    .object({
      source: z.string().optional(),
      tool: z.string().optional(),
      rationale: z.string().optional(),
    })
    .optional(),
});

export const proposalCreate = defineOp({
  name: "proposal.create",
  title: "提交变更提案",
  description:
    "主动提交一份包含 1 至多条写操作的变更提案（propose_change），不直接修改数据，" +
    "送入收件箱由人类审阅、整批批准、按条目部分接受或驳回。" +
    "适合：跨多篇文档/记录的成套整理、L3 已授信 Agent 在不确定时主动请人类把关。" +
    "每条子操作会按提交者身份校验权限并计算动态风险等级。",
  input: z.object({
    title: z.string().min(1).max(200).optional().describe("可选自定义提案标题；省略时按所含变更自动生成"),
    rationale: z.string().max(2000).optional().describe("为什么提交这组变更；会原样展示给审批人"),
    changes: z
      .array(
        z.object({
          op: z
            .string()
            .min(1)
            .describe("要提议执行的写操作名（如 node.patchBlocks、record.update、node.delete，也兼容 MCP 下划线名）"),
          input: z.record(z.string(), z.unknown()).describe("该子操作的输入参数"),
        }),
      )
      .min(1)
      .max(50)
      .describe("按顺序打包进同一份提案的变更列表"),
  }),
  output: z.object({
    proposal: z.object({
      id: z.string(),
      status: z.literal("pending_approval"),
      changeCount: z.number(),
      riskClass: z.number(),
      baseRisk: z.number(),
      riskReasons: z.array(z.string()),
      message: z.string(),
    }),
  }),
  relation: "viewer",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id, anyScope: true }),
  baseRisk: 1,
  reversible: true,
  mcp: true,
  async execute(input, ctx, c) {
    if (!ctx.resolveOp) {
      throw new AppError("internal", "proposal.create 需要通过 OperationRegistry 执行");
    }
    const ops = input.changes.map(({ op }) => ctx.resolveOp!(op));
    if (input.changes.some(({ op }, index) => (ops[index]?.name ?? op).startsWith("memory."))) {
      throw new AppError("bad_request", "记忆操作必须通过记忆候选审核流程执行");
    }

    const recordedChanges: Array<{
      id: string;
      op: string;
      payload: Record<string, unknown>;
      nodeId: string | null;
    }> = [];

    let maxRisk: RiskClass = 1;
    let maxBaseRisk: RiskClass = 1;
    const reasons: string[] = [];
    let firstTitle: string | null = null;

    const validated = [];
    for (const [idx, item] of input.changes.entries()) {
      const innerOp = ops[idx];
      if (!innerOp) {
        throw new AppError("bad_request", `第 ${idx + 1} 项使用了未知操作: ${item.op}`);
      }
      if (innerOp.baseRisk < 1) {
        throw new AppError("bad_request", `只读操作 ${innerOp.name} 无需放入变更提案`);
      }
      if (innerOp.humanOnly) {
        throw new AppError("forbidden", `${innerOp.title}只能由人类直接执行，不能放入提案`);
      }
      if (innerOp.name.startsWith("proposal.") || innerOp.name.startsWith("session.")) {
        throw new AppError("bad_request", `治理与会话操作 ${innerOp.name} 不能嵌套放入提案`);
      }

      const parsed = innerOp.input.safeParse(item.input ?? {});
      if (!parsed.success) {
        throw new AppError(
          "bad_request",
          `第 ${idx + 1} 项操作（${innerOp.name}）参数校验失败`,
          parsed.error.issues,
        );
      }
      const innerInput = parsed.data as never;
      const innerTarget = innerOp.target(innerInput, ctx);
      await assertDelegatedAccess(c, ctx.principal, ctx.actByPrincipal, innerOp.relation, innerTarget);
      if (ctx.principal.kind !== "human") {
        const subSpaceId = await resolveTargetSpaceId(
          c,
          ctx.principal.workspace_id,
          innerTarget,
          innerInput,
        );
        await loadEffectiveTrustLevel(c, ctx.principal, subSpaceId, {
          enforceCircuitBreaker: true,
        });
      }

      validated.push({ innerOp, innerInput, innerTarget });
    }

    const journalInputs = validated.flatMap(({ innerOp, innerInput }) =>
      innerOp.name === "journal.getOrCreate" && (innerInput as JournalRequest).createIfMissing ? [innerInput as JournalRequest] : []);
    await prepareJournalProposalTargets(c, ctx, journalInputs);

    const assessed = [];
    for (const [idx, { innerOp, innerInput, innerTarget }] of validated.entries()) {
      const assessment = await assessOpRisk(c, innerOp, innerInput, ctx);
      if (assessment.risk > maxRisk) maxRisk = assessment.risk;
      if (assessment.baseRisk > maxBaseRisk) maxBaseRisk = assessment.baseRisk;
      for (const r of assessment.reasons) {
        if (!reasons.includes(r)) reasons.push(r);
      }

      const { payload, nodeId } = proposalWrite(innerInput as Record<string, unknown>, innerTarget, assessment);
      if (idx === 0) firstTitle = await proposalTitle(innerOp, payload, c);
      assessed.push({ op: innerOp.name, payload, nodeId, risk: assessment.risk });
    }

    // Acquire every operation's locks before taking the workspace audit-chain lock.
    for (const { op, payload, nodeId, risk } of assessed) {
      if (nodeId) (ctx.externalProposalUpdates ??= []).push(nodeId);
      const prevEffective = ctx.effectiveRisk;
      ctx.effectiveRisk = risk;
      try {
        const change = await recordChange(c, ctx, {
          op,
          nodeId,
          riskClass: risk,
          payload,
          inverse: null,
          status: "pending_approval",
        });
        recordedChanges.push({
          id: change.id,
          op,
          payload,
          nodeId: change.node_id,
        });
      } finally {
        ctx.effectiveRisk = prevEffective;
      }
    }

    const customTitle = input.title?.trim();
    const finalTitle = customTitle
      ? customTitle
      : recordedChanges.length === 1
        ? (firstTitle ?? "变更提案")
        : `${firstTitle ?? "批量变更"} 等 ${recordedChanges.length} 项变更`;

    const proposalId = await createProposal(
      c,
      ctx,
      recordedChanges,
      finalTitle,
      input.rationale?.trim() || null,
      maxRisk,
      maxBaseRisk,
      reasons,
    );

    ctx.audit.audited = true;

    return {
      proposal: {
        id: proposalId,
        status: "pending_approval" as const,
        changeCount: recordedChanges.length,
        riskClass: maxRisk,
        baseRisk: maxBaseRisk,
        riskReasons: reasons,
        message:
          "变更提案已提交至收件箱，尚未执行。可调用 proposal.list（mine: true）查看结果：" +
          "status 为 approved 表示全部接受，partial 表示部分接受（详见 resolution 与 rejectReason），rejected 表示已驳回。",
      },
    };
  },
});

export const proposalList = defineOp({
  name: "proposal.list",
  title: "列出提案",
  description:
    "列出工作空间内的提案（待审 open / 已批准 approved / 部分接受 partial / 已驳回 rejected）。" +
    "Agent 提交的操作被转为提案后，用 mine: true 查看自己的提案处理结果：" +
    "partial 时 resolution 列出已接受条目与已跳过条目，rejectReason 给出人类的说明；" +
    "rejected 时 rejectReason 给出驳回理由，应据此调整后再提交。" +
    "人类用此查看收件箱中的待审项与历史记录。只读操作。",
  input: z.object({
    status: z.enum(["open", "approved", "rejected", "partial"]).optional(),
    mine: z.boolean().optional().describe("只看当前主体自己发起的提案"),
    nodeId: z.string().optional().describe("可选：仅返回涉及指定节点的提案（用于编辑器行内建议）"),
    limit: z.number().int().min(1).max(100).default(20),
  }),
  output: z.object({
    proposals: z.array(
      z.object({
        id: z.string(),
        sessionId: z.string().nullable(),
        authorId: z.string(),
        authorName: z.string(),
        title: z.string(),
        rationale: z.string().nullable(),
        riskClass: z.number(),
        baseRisk: z.number().describe("操作声明的基础风险等级；若小于 riskClass 说明被风险分级引擎抬升"),
        riskReasons: z.array(z.string()).describe("触发高风险或自动抬升的中文原因"),
        status: z.string(),
        reviewedBy: z.string().nullable(),
        reviewerName: z.string().nullable(),
        reviewedAt: z.string().nullable(),
        rejectReason: z.string().nullable(),
        resolution: ProposalResolutionSchema.nullable().describe("部分接受时的已执行/已跳过条目明细"),
        createdAt: z.string(),
        targetNodeId: z.string().optional().describe("提案涉及的主要文档/集合节点 ID，便于审阅时直达原文档"),
        spaceId: z.string().nullable().optional().describe("提案涉及的主要所属空间 ID"),
        spaceName: z.string().nullable().optional().describe("提案涉及的主要所属空间名称"),
        spaceIds: z.array(z.string()).optional().describe("提案涉及的全部去重空间 ID 列表（支持跨空间提案）"),
        spaceNames: z.array(z.string()).optional().describe("提案涉及的全部去重空间名称列表"),
        stale: z.boolean().optional().describe("待审提案是否存在并发编辑基线冲突"),
        staleConflicts: z
          .array(
            z.object({
              nodeId: z.string(),
              blockIds: z.array(z.string()),
            }),
          )
          .optional()
          .describe("存在并发修改冲突的节点与块 ID 列表"),
        changes: z
          .array(
            z.object({
              changeId: z.string(),
              op: z.string(),
              targetTitle: z.string().optional(),
              targetNodeId: z.string().optional(),
              effects: z.array(
                z.object({
                  kind: EffectKindSchema,
                  text: z.string(),
                }),
              ),
              items: z
                .array(
                  z.object({
                    key: z.string(),
                    kind: EffectKindSchema,
                    text: z.string(),
                  }),
                )
                .optional(),
              blockSuggestions: z.array(InlineBlockSuggestionSchema).optional(),
              stale: z.boolean().optional(),
              staleBlockIds: z.array(z.string()).optional(),
            }),
          )
          .describe("待审提案的逐条影响说明与可勾选子项（按当前数据计算）；已处理的提案为空数组"),
        reviews: z
          .array(ProposalReviewSchema)
          .optional()
          .describe("Critic Agent 或人类审阅人附加的初审批注列表"),
      }),
    ),
  }),
  relation: "viewer",
  target: (input, ctx) =>
    input.nodeId
      ? { type: "node", id: input.nodeId }
      : {
          type: "workspace",
          id: ctx.principal.workspace_id,
          anyScope: input.mine === true,
        },
  baseRisk: 0,
  reversible: false,
  mcp: true,
  async execute(input, ctx, c) {
    const scoped = await resolveScopedViewerSubjects(c, ctx.principal, ctx.actByPrincipal);
    const rows = await listProposals(
      c,
      ctx.principal.workspace_id,
      input.status ?? null,
      input.limit,
      input.mine ? ctx.principal.id : null,
      input.nodeId ?? null,
      scoped,
    );
    const x = {
      c,
      workspaceId: ctx.principal.workspace_id,
      viewerSubject: subjectOf(ctx.principal.id),
      viewerPrincipal: ctx.principal,
      actByPrincipal: ctx.actByPrincipal,
    };
    const allProposalIds = rows.map((r) => r.id);
    const resolvedTargetByProposal = new Map<string, string>();
    const nodeIdsByProposal = new Map<string, string[]>();
    const directSpaceIdsByProposal = new Map<string, string[]>();
    const allNodeIds = new Set<string>();
    const allDirectSpaceIds = new Set<string>();

    const changesByProposal = new Map<string, ChangeRow[]>();
    const pendingChangesByProposal = new Map<string, ChangeRow[]>();
    if (allProposalIds.length > 0) {
      const changeRows = await c.query<ChangeRow>(
        `select *
           from changes
          where proposal_id = any($1::text[])
          order by proposal_id, seq, id`,
        [allProposalIds],
      );
      for (const row of changeRows.rows) {
        const pid = row.proposal_id!;
        const records = changesByProposal.get(pid) ?? [];
        records.push(row);
        changesByProposal.set(pid, records);
        if (row.status === "pending_approval") {
          const plist = pendingChangesByProposal.get(pid) ?? [];
          plist.push(row);
          pendingChangesByProposal.set(pid, plist);
        }
        const payload = row.payload ?? {};
        const nid = row.node_id ?? resolveTargetNodeId(payload);
        if (nid) {
          if (!resolvedTargetByProposal.has(pid)) {
            resolvedTargetByProposal.set(pid, nid);
          }
          const list = nodeIdsByProposal.get(pid) ?? [];
          list.push(nid);
          nodeIdsByProposal.set(pid, list);
          allNodeIds.add(nid);
        }
        const directSpaceId =
          typeof payload.spaceId === "string" && payload.spaceId.trim()
            ? payload.spaceId.trim()
            : null;
        if (directSpaceId) {
          const list = directSpaceIdsByProposal.get(pid) ?? [];
          list.push(directSpaceId);
          directSpaceIdsByProposal.set(pid, list);
          allDirectSpaceIds.add(directSpaceId);
        }
      }
    }

    const describedByProposal = new Map<string, Awaited<ReturnType<typeof describeProposal>>>();
    const stalenessByProposal = new Map<string, { stale: boolean; staleConflicts: ProposalStaleConflict[] }>();
    for (const r of rows) {
      // 只给待审提案算：执行后再按当前数据描述会失真；指定 nodeId 时只描述目标节点所属变更避免越权泄露多节点内容
      const rawChanges = r.status === "open" ? await describeProposal(x, r.id) : [];
      const changes = input.nodeId
        ? rawChanges.filter((ch) => ch.targetNodeId === input.nodeId)
        : rawChanges;
      describedByProposal.set(r.id, changes);
      for (const ch of changes) {
        if (ch.targetNodeId) {
          const list = nodeIdsByProposal.get(r.id) ?? [];
          list.push(ch.targetNodeId);
          nodeIdsByProposal.set(r.id, list);
          allNodeIds.add(ch.targetNodeId);
        }
      }

      if (r.status === "open" && r.base_snapshots) {
        const rawPending = pendingChangesByProposal.get(r.id) ?? [];
        const scopedPending = input.nodeId
          ? rawPending.filter((ch) => (ch.node_id ?? resolveTargetNodeId(ch.payload ?? {})) === input.nodeId)
          : rawPending;
        if (scopedPending.length > 0) {
          const evalRes = await evaluateProposalChangesStaleness(
            c,
            ctx.principal.workspace_id,
            r.base_snapshots,
            scopedPending.map((ch) => ({ change: ch, payload: ch.payload ?? {} })),
            r.author_id,
          );
          stalenessByProposal.set(r.id, {
            stale: evalRes.stale,
            staleConflicts: evalRes.staleConflicts,
          });
        } else {
          stalenessByProposal.set(r.id, { stale: false, staleConflicts: [] });
        }
      } else {
        stalenessByProposal.set(r.id, { stale: false, staleConflicts: [] });
      }
    }

    const spaceByNodeId = new Map<string, { id: string; name: string }>();
    if (allNodeIds.size > 0) {
      const nodeSpaceRows = await c.query<{ id: string; space_id: string; space_name: string }>(
        `select n.id, n.space_id, sp.name as space_name
           from nodes n
           join spaces sp on sp.id = n.space_id
          where n.id = any($1::text[])`,
        [[...allNodeIds]],
      );
      for (const nr of nodeSpaceRows.rows) {
        spaceByNodeId.set(nr.id, { id: nr.space_id, name: nr.space_name });
      }
    }

    const spaceNameByDirectId = new Map<string, string>();
    if (allDirectSpaceIds.size > 0) {
      const spaceRows = await c.query<{ id: string; name: string }>(
        `select id, name from spaces where workspace_id = $1 and id = any($2::text[])`,
        [ctx.principal.workspace_id, [...allDirectSpaceIds]],
      );
      for (const sr of spaceRows.rows) {
        spaceNameByDirectId.set(sr.id, sr.name);
      }
    }

    const reviewsByProposal = new Map<string, ProposalReviewView[]>();
    if (allProposalIds.length > 0) {
      const revRows = await c.query<
        ProposalReviewRow & { reviewer_name: string | null }
      >(
        `select pr.*, coalesce(p.display_name, case when pr.system_preflight then '系统预检' else '未知审阅者' end) as reviewer_name
           from proposal_reviews pr
           left join principals p on p.id = pr.reviewer_principal_id
          where pr.workspace_id = $1
            and pr.proposal_id = any($2::text[])
          order by pr.created_at desc`,
        [ctx.principal.workspace_id, allProposalIds],
      );
      const visibilityByProposal = new Map<string, Awaited<ReturnType<typeof loadReviewVisibility>>>();
      for (const rv of revRows.rows) {
        let visibility = visibilityByProposal.get(rv.proposal_id);
        if (!visibility) {
          visibility = await loadReviewVisibility(c, ctx, changesByProposal.get(rv.proposal_id) ?? []);
          visibilityByProposal.set(rv.proposal_id, visibility);
        }
        const list = reviewsByProposal.get(rv.proposal_id) ?? [];
        list.push(reviewView(rv, visibility, input.nodeId));
        reviewsByProposal.set(rv.proposal_id, list);
      }
    }

    const proposals = [];
    for (const r of rows) {
      const changes = describedByProposal.get(r.id) ?? [];
      const targetNodeId =
        changes.find((ch) => ch.targetNodeId)?.targetNodeId ?? resolvedTargetByProposal.get(r.id);

      const spaceIds: string[] = [];
      const spaceNames: string[] = [];
      const seenSpaces = new Set<string>();
      for (const nid of nodeIdsByProposal.get(r.id) ?? []) {
        const sp = spaceByNodeId.get(nid);
        if (sp && !seenSpaces.has(sp.id)) {
          seenSpaces.add(sp.id);
          spaceIds.push(sp.id);
          spaceNames.push(sp.name);
        }
      }
      for (const sid of directSpaceIdsByProposal.get(r.id) ?? []) {
        const sname = spaceNameByDirectId.get(sid);
        if (sname && !seenSpaces.has(sid)) {
          seenSpaces.add(sid);
          spaceIds.push(sid);
          spaceNames.push(sname);
        }
      }

      const staleness = stalenessByProposal.get(r.id) ?? { stale: false, staleConflicts: [] };
      proposals.push({
        id: r.id,
        sessionId: r.session_id,
        authorId: r.author_id,
        authorName: r.author_name,
        title: r.title,
        rationale: r.rationale,
        riskClass: r.risk_class,
        baseRisk: r.base_risk ?? r.risk_class,
        riskReasons: Array.isArray(r.risk_reasons) ? r.risk_reasons : [],
        status: r.status,
        reviewedBy: r.reviewed_by,
        reviewerName: r.reviewer_name,
        reviewedAt: r.reviewed_at?.toISOString() ?? null,
        rejectReason: r.reject_reason ?? null,
        resolution: r.resolution ?? null,
        createdAt: r.created_at.toISOString(),
        ...(targetNodeId ? { targetNodeId } : {}),
        spaceId: spaceIds[0] ?? null,
        spaceName: spaceNames[0] ?? null,
        spaceIds,
        spaceNames,
        stale: staleness.stale,
        staleConflicts: staleness.staleConflicts,
        changes,
        reviews: reviewsByProposal.get(r.id) ?? [],
      });
    }
    return { proposals };
  },
});

async function collectProposalTargetNodeIds(
  c: import("pg").PoolClient,
  proposalId: string,
): Promise<string[]> {
  const res = await c.query<{ node_id: string | null; payload: Record<string, unknown> | null }>(
    "select node_id, payload from changes where proposal_id = $1",
    [proposalId],
  );
  const out = new Set<string>();
  for (const row of res.rows) {
    const nid = row.node_id ?? (row.payload ? resolveTargetNodeId(row.payload) : undefined);
    if (nid) out.add(nid);
  }
  return [...out];
}

export const proposalApprove = defineOp({
  name: "proposal.approve",
  title: "批准提案",
  description:
    "批准或部分接受一个待审提案，执行其中勾选的变更。只有 approver 或 owner 角色可以调用。" +
    "不传 selections 时整批批准（status = approved，计入信任阶梯）；" +
    "传入 selections 时仅执行勾选的变更条目或子项，其余跳过（status = partial，可通过 reason 回传跳过说明）。" +
    "变更以提案作者的身份执行并记录哈希审计。",
  input: z.object({
    proposalId: z.string(),
    selections: z
      .array(
        z.object({
          changeId: z.string().describe("要执行的变更记录 ID（来自 proposal.list 的 changes[].changeId）"),
          itemKeys: z
            .array(z.string())
            .min(1)
            .optional()
            .describe("可选：仅接受该变更下的部分子项键（来自 changes[].items[].key）；省略表示整条变更全部接受"),
        }),
      )
      .min(1)
      .optional()
      .describe("可选：按条目部分接受；省略时批准提案中的全部变更"),
    reason: z
      .string()
      .max(500)
      .optional()
      .describe("部分接受时附带给 Agent 的说明（例如为什么跳过其余条目）"),
    force: z
      .boolean()
      .optional()
      .describe("可选：显式忽略并发修改冲突强制执行提案（默认 false）"),
    allowStale: z
      .boolean()
      .optional()
      .describe("可选：与 force 等价，允许在目标文档已过期时强制执行提案"),
  }),
  output: z.object({
    ok: z.boolean(),
    status: z.enum(["approved", "partial"]),
    appliedCount: z.number(),
    resolution: ProposalResolutionSchema.nullable(),
    promoted: z
      .object({
        agentId: z.string(),
        spaceId: z.string().optional(),
        from: z.number(),
        to: z.number(),
        approvals: z.number(),
        rejections: z.number(),
      })
      .nullable(),
  }),
  relation: "approver",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id, anyScope: true }),
  baseRisk: 2,
  reversible: false,
  mcp: false,
  humanOnly: true,
  async execute(input, ctx, c) {
    const targetNodeIds = await collectProposalTargetNodeIds(c, input.proposalId);
    const { status, appliedCount, resolution, promoted } = await approveProposal(
      c,
      ctx,
      input.proposalId,
      {
        selections: input.selections,
        reason: input.reason,
        force: input.force,
        allowStale: input.allowStale,
      },
    );
    if (targetNodeIds.length > 0) {
      (ctx.externalProposalUpdates ??= []).push(...targetNodeIds);
    }
    return { ok: true, status, appliedCount, resolution, promoted };
  },
});

export const proposalReject = defineOp({
  name: "proposal.reject",
  title: "拒绝提案",
  description:
    "拒绝一个待审提案，不执行其中的变更。可以附上拒绝理由。" +
    "拒绝后 Agent 会收到通知，可以根据理由修改后重新提交。" +
    "中风险操作，会记录审计。",
  input: z.object({
    proposalId: z.string(),
    reason: z.string().max(500).optional(),
    saveAsGuideline: z
      .object({
        title: z.string().trim().min(1).max(200).optional(),
      })
      .optional()
      .describe("可选：将本次驳回理由自动沉淀为目标空间的持久化协作准则（space_guidelines）"),
  }),
  output: z.object({
    ok: z.boolean(),
    guidelineIds: z.array(z.string()).optional(),
  }),
  relation: "approver",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id, anyScope: true }),
  baseRisk: 2,
  reversible: false,
  mcp: false,
  humanOnly: true,
  async execute(input, ctx, c) {
    const targetNodeIds = await collectProposalTargetNodeIds(c, input.proposalId);
    const rejectRes = await rejectProposal(
      c,
      ctx,
      input.proposalId,
      input.reason?.trim() || null,
      input.saveAsGuideline ? { saveAsGuideline: input.saveAsGuideline } : undefined,
    );
    if (targetNodeIds.length > 0) {
      (ctx.externalProposalUpdates ??= []).push(...targetNodeIds);
    }
    return {
      ok: true,
      ...(rejectRes.guidelineIds.length > 0 ? { guidelineIds: rejectRes.guidelineIds } : {}),
    };
  },
});

async function assertCanViewProposal(
  c: import("pg").PoolClient,
  ctx: import("../types.js").OpContext,
  proposalId: string,
  authorId: string,
): Promise<{ primaryNodeId: string | null }> {
  const subjects = accessSubjects(ctx.principal, ctx.actByPrincipal);
  const chRes = await c.query<{ node_id: string | null; payload: Record<string, unknown> | null; visible: boolean }>(
    `select ch.node_id, ch.payload, ${visibleChangeTargetSql(subjectParams(subjects, 2), "ch")} as visible
       from changes ch where ch.proposal_id = $1 order by ch.seq asc`,
    [proposalId, ...subjects],
  );
  if (chRes.rows.some((row) => !row.visible)) throw new AppError("forbidden", "Proposal target is not visible");
  const primaryNodeId = chRes.rows.map((row) => row.node_id ?? resolveTargetNodeId(row.payload ?? {})).find(Boolean) ?? null;
  if (!primaryNodeId && !chRes.rows.some((row) => row.payload?.spaceId) && authorId !== ctx.principal.id) {
    await assertDelegatedAccess(c, ctx.principal, ctx.actByPrincipal, "viewer", {
      type: "workspace", id: ctx.principal.workspace_id,
    });
  }
  return { primaryNodeId };
}

/** Critic Agent 只读初审批注（人类保留最终批准/驳回权，禁止自审） */
export const proposalAnnotateReview = defineOp({
  name: "proposal.annotateReview",
  title: "提交提案初审批注",
  description:
    "允许只读/评论者角色的 Critic Agent 或人类审阅人为待审提案附带结构化初审批注（pass / warn / block_recommended 与具体 findings）。" +
    "禁止提案作者自审；本操作仅追加评审意见，不会批准或驳回提案（最终审批权归人类）。",
  input: z.object({
    proposalId: z.string().min(1),
    verdict: z.enum(["pass", "warn", "block_recommended"]),
    riskSummary: z.string().trim().min(1).max(2000),
    findings: z.array(ReviewFindingSchema).max(50).default([]),
  }),
  output: z.object({
    review: ProposalReviewSchema,
  }),
  relation: "viewer",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id, anyScope: true }),
  baseRisk: 1,
  reversible: true,
  mcp: true,
  async execute(input, ctx, c) {
    const pRes = await c.query<{ id: string; author_id: string; status: string }>(
      "select id, author_id, status from proposals where id = $1 and workspace_id = $2",
      [input.proposalId, ctx.principal.workspace_id],
    );
    const proposal = pRes.rows[0];
    if (!proposal) {
      throw new AppError("not_found", "提案不存在");
    }
    if (proposal.author_id === ctx.principal.id) {
      throw new AppError("forbidden", "禁止自审：不能对本人发起的提案提交初审批注");
    }

    const { primaryNodeId } = await assertCanViewProposal(
      c,
      ctx,
      proposal.id,
      proposal.author_id,
    );

    const reviewId = ulid();
    const ins = await c.query<{ created_at: Date }>(
      `insert into proposal_reviews
         (id, workspace_id, proposal_id, reviewer_principal_id, reviewer_kind,
          verdict, risk_summary, findings)
       values ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)
       returning created_at`,
      [
        reviewId,
        ctx.principal.workspace_id,
        proposal.id,
        ctx.principal.id,
        ctx.principal.kind,
        input.verdict,
        input.riskSummary,
        JSON.stringify(input.findings),
      ],
    );

    await recordChange(c, ctx, {
      op: "proposal.annotateReview",
      riskClass: 1,
      nodeId: primaryNodeId,
      proposalId: proposal.id,
      payload: {
        proposalId: proposal.id,
        reviewId,
        verdict: input.verdict,
        riskSummary: input.riskSummary,
        findingCount: input.findings.length,
      },
      inverse: { kind: "proposal.deleteReview", reviewId },
    });

    return {
      review: {
        id: reviewId,
        proposalId: proposal.id,
        reviewerPrincipalId: ctx.principal.id,
        reviewerName: ctx.principal.display_name,
        reviewerKind: ctx.principal.kind,
        verdict: input.verdict,
        riskSummary: input.riskSummary,
        findings: input.findings,
        createdAt: ins.rows[0]!.created_at.toISOString(),
      },
    };
  },
});

export const proposalListReviews = defineOp({
  name: "proposal.listReviews",
  title: "查看提案初审批注",
  description: "列出指定提案下的全部 Critic Agent 与人类初审批注。只读操作。",
  input: z.object({
    proposalId: z.string().min(1),
  }),
  output: z.object({
    reviews: z.array(ProposalReviewSchema),
  }),
  relation: "viewer",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id, anyScope: true }),
  baseRisk: 0,
  reversible: false,
  mcp: true,
  async execute(input, ctx, c) {
    const pRes = await c.query<{ id: string; author_id: string }>(
      "select id, author_id from proposals where id = $1 and workspace_id = $2",
      [input.proposalId, ctx.principal.workspace_id],
    );
    const proposal = pRes.rows[0];
    if (!proposal) {
      throw new AppError("not_found", "提案不存在");
    }
    await assertCanViewProposal(c, ctx, proposal.id, proposal.author_id);

    const revRows = await c.query<
      ProposalReviewRow & { reviewer_name: string | null }
    >(
      `select pr.*, coalesce(p.display_name, case when pr.system_preflight then '系统预检' else '未知审阅者' end) as reviewer_name
         from proposal_reviews pr
         left join principals p on p.id = pr.reviewer_principal_id
        where pr.workspace_id = $1 and pr.proposal_id = $2
        order by pr.created_at desc`,
      [ctx.principal.workspace_id, proposal.id],
    );
    const changes = await c.query<ReviewChangeTarget>(
      "select id, node_id, payload from changes where proposal_id = $1", [proposal.id],
    );
    const visibility = await loadReviewVisibility(c, ctx, changes.rows);
    return { reviews: revRows.rows.map((row) => reviewView(row, visibility)) };
  },
});
