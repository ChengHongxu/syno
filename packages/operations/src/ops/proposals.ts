import { z } from "zod";
import { defineOp } from "../types.js";
import { listProposals, approveProposal, rejectProposal } from "../proposal.js";
import { describeProposal } from "../proposal-describe.js";
import { subjectOf } from "../policy.js";

export const proposalList = defineOp({
  name: "proposal.list",
  title: "列出提案",
  description:
    "列出工作空间内的提案（待审/已批准/已拒绝）。" +
    "Agent 提交的操作被转为提案后，用 mine: true 查看自己的提案是否被批准；" +
    "被驳回的提案 rejectReason 字段给出人类的驳回理由，应据此调整后再提交。" +
    "人类用此查看收件箱中的待审项。只读操作。",
  input: z.object({
    status: z.enum(["open", "approved", "rejected"]).optional(),
    mine: z.boolean().optional().describe("只看当前主体自己发起的提案"),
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
        status: z.string(),
        reviewedBy: z.string().nullable(),
        reviewerName: z.string().nullable(),
        reviewedAt: z.string().nullable(),
        rejectReason: z.string().nullable(),
        createdAt: z.string(),
        changes: z
          .array(
            z.object({
              op: z.string(),
              effects: z.array(
                z.object({
                  kind: z.enum(["add", "remove", "change", "move", "info", "warn"]),
                  text: z.string(),
                }),
              ),
            }),
          )
          .describe("待审提案的逐条影响说明（按当前数据计算）；已处理的提案为空数组"),
      }),
    ),
  }),
  relation: "viewer",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id }),
  baseRisk: 0,
  reversible: false,
  mcp: true,
  async execute(input, ctx, c) {
    const rows = await listProposals(
      c,
      ctx.principal.workspace_id,
      input.status ?? null,
      input.limit,
      input.mine ? ctx.principal.id : null,
    );
    const x = { c, workspaceId: ctx.principal.workspace_id, viewerSubject: subjectOf(ctx.principal.id) };
    const proposals = [];
    for (const r of rows) {
      proposals.push({
        id: r.id,
        sessionId: r.session_id,
        authorId: r.author_id,
        authorName: r.author_name,
        title: r.title,
        rationale: r.rationale,
        riskClass: r.risk_class,
        status: r.status,
        reviewedBy: r.reviewed_by,
        reviewerName: r.reviewer_name,
        reviewedAt: r.reviewed_at?.toISOString() ?? null,
        rejectReason: r.reject_reason ?? null,
        createdAt: r.created_at.toISOString(),
        // 只给待审提案算：执行后再按当前数据描述会失真
        changes: r.status === "open" ? await describeProposal(x, r.id) : [],
      });
    }
    return { proposals };
  },
});

export const proposalApprove = defineOp({
  name: "proposal.approve",
  title: "批准提案",
  description:
    "批准一个待审提案，重新执行其中的变更。只有 approver 或 owner 角色可以批准。" +
    "批准后变更以提案作者的身份被真正执行；若该 Agent 满足信任阶梯条件会自动升级。" +
    "中风险操作，会记录审计。",
  input: z.object({
    proposalId: z.string(),
  }),
  output: z.object({
    ok: z.boolean(),
    appliedCount: z.number(),
    promoted: z
      .object({ agentId: z.string(), from: z.number(), to: z.number(), approvals: z.number(), rejections: z.number() })
      .nullable(),
  }),
  relation: "approver",
  // 审批人必须在本工作空间有 approver 以上权限；用 principal.workspace_id 而不是
  // proposalId（否则把提案 ID 当 workspace ID 查，永远 403）。
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id }),
  baseRisk: 2,
  reversible: false,
  mcp: true,
  // 审批是人类的职责：Agent 不能批准/驳回任何提案（产品论证 §2.4）
  humanOnly: true,
  async execute(input, ctx, c) {
    // approveProposal 内部调用 ctx.runOp 重放变更，并自行写入 proposal.approve 审计记录
    // → 满足 baseRisk >= 1 时 registry 要求的 ctx.audit.audited = true
    const { appliedCount, promoted } = await approveProposal(c, ctx, input.proposalId);
    return { ok: true, appliedCount, promoted };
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
  }),
  output: z.object({
    ok: z.boolean(),
  }),
  relation: "approver",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id }),
  baseRisk: 2,
  reversible: false,
  mcp: true,
  humanOnly: true,
  async execute(input, ctx, c) {
    // rejectProposal 自行写入 proposal.reject 审计记录 → ctx.audit.audited = true
    await rejectProposal(c, ctx, input.proposalId, input.reason?.trim() || null);
    return { ok: true };
  },
});
