import { AppError, ulid } from "@syno/shared";
import { z } from "zod";
import { defineOp } from "../types.js";
import { recordChange } from "../audit.js";
import type { PrincipalRow } from "@syno/db";
import {
  AUTO_EXECUTE_THRESHOLD,
  PROMOTE_MAX_REJECTIONS,
  PROMOTE_MIN_APPROVALS,
  loadTrustStats,
} from "../trust.js";

// token 生成（mintToken）在 server 包，避免循环依赖，不在此 import。
// credential.create 的 token 明文由 HTTP 层负责生成并返回给调用方；
// 这里只处理主体与会话的 CRUD。

export interface AgentView {
  id: string;
  kind: "agent";
  handle: string;
  displayName: string;
  agentKind: string | null;
  ownerId: string;
  trustLevel: number;
  status: string;
  createdAt: string;
}

export interface SessionView {
  id: string;
  principalId: string;
  title: string;
  status: string;
  startedAt: string;
  closedAt: string | null;
}

function toAgentView(r: PrincipalRow): AgentView {
  return {
    id: r.id,
    kind: "agent",
    handle: r.handle,
    displayName: r.display_name,
    agentKind: r.agent_kind,
    ownerId: r.owner_id!,
    trustLevel: r.trust_level,
    status: r.status,
    createdAt: (r as unknown as { created_at: Date }).created_at.toISOString(),
  };
}

/** 创建 Agent 主体。只有人类可以创建 Agent，且成为其 owner。 */
export const agentCreate = defineOp({
  name: "agent.create",
  title: "创建 Agent 主体",
  description:
    "在工作空间内注册一个新的 Agent 主体。创建者自动成为 owner。" +
    "新建的 Agent 信任等级默认为 0，所有 L2+ 操作会进入提案流程。" +
    "只有人类可以创建 Agent。",
  input: z.object({
    handle: z.string().min(2).max(40).regex(/^[a-z0-9_-]+$/, "handle 只允许小写字母、数字、_ 和 -"),
    displayName: z.string().min(1).max(80),
    agentKind: z.string().max(40).optional().describe("如 'claude-code', 'codex', 'custom'"),
    trustLevel: z.number().int().min(0).max(4).default(0),
  }),
  output: z.object({ agent: z.custom<AgentView>() }),
  relation: "owner",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id }),
  baseRisk: 2,
  reversible: true,
  mcp: false,
  async execute(input, ctx, c) {
    if (ctx.principal.kind !== "human") {
      throw new AppError("forbidden", "只有人类可以创建 Agent 主体");
    }
    // 检查 handle 唯一性
    const existing = await c.query<{ id: string }>(
      "select id from principals where workspace_id = $1 and handle = $2",
      [ctx.principal.workspace_id, input.handle],
    );
    if (existing.rows[0]) {
      throw new AppError("conflict", `handle @${input.handle} 已被使用`);
    }

    const id = ulid();
    const res = await c.query<PrincipalRow & { created_at: Date }>(
      `insert into principals
         (id, workspace_id, kind, handle, display_name, owner_id, agent_kind, trust_level, status)
       values ($1,$2,'agent',$3,$4,$5,$6,$7,'active')
       returning *`,
      [
        id,
        ctx.principal.workspace_id,
        input.handle,
        input.displayName,
        ctx.principal.id,
        input.agentKind ?? null,
        input.trustLevel,
      ],
    );

    // 自动授予新 Agent workspace-level editor 权限，使其 PAT 能通过 auth 解析并调用 session.create 等 op
    await c.query(
      `insert into grants (id, workspace_id, subject, relation, object, granted_by)
       values ($1, $2, $3, 'editor', $4, $5)
       on conflict (subject, relation, object) do nothing`,
      [
        ulid(),
        ctx.principal.workspace_id,
        `principal:${id}`,
        `workspace:${ctx.principal.workspace_id}`,
        ctx.principal.id,
      ],
    );

    await recordChange(c, ctx, {
      op: "agent.create",
      riskClass: 2,
      nodeId: null,
      payload: {
        agentId: id,
        handle: input.handle,
        displayName: input.displayName,
        agentKind: input.agentKind ?? null,
        trustLevel: input.trustLevel,
        ownerId: ctx.principal.id,
      },
      inverse: { kind: "agent.delete", agentId: id },
    });

    return { agent: toAgentView(res.rows[0]!) };
  },
});

/** 更新 Agent 信任等级或状态。只有 owner 或 workspace owner 可以操作。 */
export const agentUpdate = defineOp({
  name: "agent.update",
  title: "更新 Agent 信任等级",
  description:
    "修改 Agent 的信任等级（0–4）或状态（active/suspended）。" +
    "只有该 Agent 的 owner 或工作空间 owner 可以操作。" +
    `trust_level ≥ ${AUTO_EXECUTE_THRESHOLD} 时 L2 操作不经审批直接执行；L3 无论等级一律审批。` +
    "调低等级视为降级：信任阶梯的批准/驳回计数从此刻重新开始。",
  input: z.object({
    agentId: z.string(),
    trustLevel: z.number().int().min(0).max(4).optional(),
    status: z.enum(["active", "suspended"]).optional(),
    displayName: z.string().min(1).max(80).optional(),
  }),
  output: z.object({ agent: z.custom<AgentView>() }),
  relation: "owner",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id }),
  baseRisk: 2,
  reversible: true,
  mcp: false,
  humanOnly: true,
  async execute(input, ctx, c) {
    const row = await c.query<PrincipalRow & { created_at: Date }>(
      "select * from principals where id = $1 and workspace_id = $2 and kind = 'agent'",
      [input.agentId, ctx.principal.workspace_id],
    );
    const agent = row.rows[0];
    if (!agent) throw new AppError("not_found", "Agent 不存在");

    // 只有 owner 可以修改
    if (agent.owner_id !== ctx.principal.id) {
      // 检查是否是工作空间 owner（有 workspace:xxx owner 授权）
      const wsOwner = await c.query<{ id: string }>(
        `select id from grants
          where workspace_id = $1 and subject = $2 and relation = 'owner'
            and object = $3`,
        [
          ctx.principal.workspace_id,
          `principal:${ctx.principal.id}`,
          `workspace:${ctx.principal.workspace_id}`,
        ],
      );
      if (!wsOwner.rows[0]) {
        throw new AppError("forbidden", "只有 Agent 的 owner 才能修改其属性");
      }
    }

    const before = { trustLevel: agent.trust_level, status: agent.status, displayName: agent.display_name };

    // 降级：重置信任阶梯的统计窗口
    const updated = await c.query<PrincipalRow & { created_at: Date }>(
      `update principals set
         trust_reset_at = case when $2::smallint < trust_level then now() else trust_reset_at end,
         trust_level  = coalesce($2::smallint, trust_level),
         status       = coalesce($3, status),
         display_name = coalesce($4, display_name)
       where id = $1 returning *`,
      [
        input.agentId,
        input.trustLevel ?? null,
        input.status ?? null,
        input.displayName ?? null,
      ],
    );

    const demoted = input.trustLevel !== undefined && input.trustLevel < agent.trust_level;
    await recordChange(c, ctx, {
      op: demoted ? "agent.trust.demote" : "agent.update",
      riskClass: 2,
      nodeId: null,
      payload: { agentId: input.agentId, before, after: input },
      inverse: { kind: "agent.update", agentId: input.agentId, ...before },
    });

    return { agent: toAgentView(updated.rows[0]!) };
  },
});

export interface TrustStatusView {
  agentId: string;
  trustLevel: number;
  /** 当前 L2 操作是否自动执行 */
  autoExecuteL2: boolean;
  threshold: number;
  approvals: number;
  rejections: number;
  minApprovals: number;
  maxRejections: number;
  /** 统计窗口起点（最近一次降级）；null = 从未降级 */
  resetAt: string | null;
}

/** 信任阶梯进度：Agent 离自动执行还差多少次批准。人类和 Agent 自己都可查。 */
export const agentTrustStatus = defineOp({
  name: "agent.trustStatus",
  title: "查看信任阶梯进度",
  description:
    "返回 Agent 的信任等级、L2 是否自动执行，以及自上次降级以来的批准/驳回次数和升级门槛。" +
    `规则：被批准 ≥ ${PROMOTE_MIN_APPROVALS} 次且被驳回 < ${PROMOTE_MAX_REJECTIONS} 次时，` +
    `自动升到 L${AUTO_EXECUTE_THRESHOLD}（L2 操作免审批）；L3 操作始终需要审批。` +
    "不传 agentId 时查询自己。只读操作。",
  input: z.object({ agentId: z.string().optional() }),
  output: z.object({ status: z.custom<TrustStatusView>() }),
  relation: "viewer",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id }),
  baseRisk: 0,
  reversible: false,
  mcp: true,
  async execute(input, ctx, c) {
    const agentId = input.agentId ?? ctx.principal.id;
    const row = await c.query<PrincipalRow>(
      "select * from principals where id = $1 and workspace_id = $2 and kind = 'agent'",
      [agentId, ctx.principal.workspace_id],
    );
    const agent = row.rows[0];
    if (!agent) throw new AppError("not_found", "Agent 不存在");
    const stats = await loadTrustStats(c, agentId);
    return {
      status: {
        agentId,
        trustLevel: agent.trust_level,
        autoExecuteL2: agent.trust_level >= AUTO_EXECUTE_THRESHOLD,
        threshold: AUTO_EXECUTE_THRESHOLD,
        approvals: stats.approvals,
        rejections: stats.rejections,
        minApprovals: PROMOTE_MIN_APPROVALS,
        maxRejections: PROMOTE_MAX_REJECTIONS,
        resetAt: stats.resetAt?.toISOString() ?? null,
      },
    };
  },
});
