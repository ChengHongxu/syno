import { z } from "zod";
import { defineOp } from "../types.js";
import { listProposals, approveProposal, rejectProposal } from "../proposal.js";

export const proposalList = defineOp({
  name: "proposal.list",
  title: "列出提案",
  description:
    "列出工作空间内的提案（待审/已批准/已拒绝）。" +
    "Agent 可用此查看自己提交的提案是否被批准；人类用此查看收件箱中的待审项。" +
    "只读操作。",
  input: z.object({
    status: z.enum(["open", "approved", "rejected"]).optional(),
    limit: z.number().int().min(1).max(100).default(20),
  }),
  output: z.object({
    proposals: z.array(
      z.object({
        id: z.string(),
        sessionId: z.string().nullable(),
        authorId: z.string(),
        title: z.string(),
        rationale: z.string().nullable(),
        riskClass: z.number(),
        status: z.string(),
        reviewedBy: z.string().nullable(),
        reviewedAt: z.string().nullable(),
        createdAt: z.string(),
      }),
    ),
  }),
  relation: "viewer",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id }),
  baseRisk: 0,
  reversible: false,
  mcp: true,
  async execute(input, ctx, c) {
    const rows = await listProposals(c, ctx.principal.workspace_id, input.status ?? null, input.limit);
    return {
      proposals: rows.map((r) => ({
        id: r.id,
        sessionId: r.session_id,
        authorId: r.author_id,
        title: r.title,
        rationale: r.rationale,
        riskClass: r.risk_class,
        status: r.status,
        reviewedBy: r.reviewed_by,
        reviewedAt: r.reviewed_at?.toISOString() ?? null,
        createdAt: r.created_at.toISOString(),
      })),
    };
  },
});

export const proposalApprove = defineOp({
  name: "proposal.approve",
  title: "批准提案",
  description:
    "批准一个待审提案，执行其中的变更。只有 approver 或 owner 角色可以批准。" +
    "批准后变更状态变为 applied，Agent 可以继续工作。" +
    "中风险操作，会记录审计。",
  input: z.object({
    proposalId: z.string(),
  }),
  output: z.object({
    ok: z.boolean(),
  }),
  relation: "approver",
  target: (input) => ({ type: "workspace", id: input.proposalId }), // 实际需要查库拿 workspace_id
  baseRisk: 2,
  reversible: false,
  mcp: true,
  async execute(input, ctx, c) {
    await approveProposal(c, input.proposalId, ctx.principal.id);
    return { ok: true };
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
  target: (input) => ({ type: "workspace", id: input.proposalId }),
  baseRisk: 2,
  reversible: false,
  mcp: true,
  async execute(input, ctx, c) {
    await rejectProposal(c, input.proposalId, ctx.principal.id, input.reason ?? null);
    return { ok: true };
  },
});
