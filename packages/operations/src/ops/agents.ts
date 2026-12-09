import { AppError, ulid } from "@syno/shared";
import { z } from "zod";
import type { PoolClient } from "pg";
import { defineOp } from "../types.js";
import { recordChange } from "../audit.js";
import type { PrincipalRow } from "@syno/db";
import {
  matchesWebhookFilter,
  parseWebhookFilterDsl,
  type WebhookFilterAst,
} from "../webhook-filter.js";
import {
  AUTO_EXECUTE_THRESHOLD,
  PROMOTE_MAX_REJECTIONS,
  PROMOTE_MIN_APPROVALS,
  loadTrustStats,
} from "../trust.js";

// token 生成（mintToken）在 server 包，避免循环依赖，不在此 import。
// credential.create 的 token 明文由 HTTP 层负责生成并返回给调用方；
// 这里只处理主体与会话的 CRUD。

export interface AgentQuota {
  maxWritesPerHour: number | null;
  maxWritesPerDay: number | null;
}

export const AgentQuotaSchema = z.object({
  maxWritesPerHour: z.number().int().min(1).max(100_000).nullable().optional(),
  maxWritesPerDay: z.number().int().min(1).max(1_000_000).nullable().optional(),
});

export function normalizeAgentQuota(raw: unknown): AgentQuota {
  if (!raw || typeof raw !== "object") {
    return { maxWritesPerHour: null, maxWritesPerDay: null };
  }
  const obj = raw as Record<string, unknown>;
  const h = typeof obj.maxWritesPerHour === "number" && obj.maxWritesPerHour > 0 ? Math.floor(obj.maxWritesPerHour) : null;
  const d = typeof obj.maxWritesPerDay === "number" && obj.maxWritesPerDay > 0 ? Math.floor(obj.maxWritesPerDay) : null;
  return { maxWritesPerHour: h, maxWritesPerDay: d };
}

/**
 * 校验 Agent 写操作配额（基于审计表 changes 统计窗口）。
 * 实时回表读取 principals.quota，确保人类下调配额或暂停 Agent 后立即生效。
 */
export async function enforceAgentQuota(c: PoolClient, principal: PrincipalRow): Promise<void> {
  if (principal.kind !== "agent") return;
  const row = await c.query<{ status: string; quota: Record<string, unknown> }>(
    "select status, quota from principals where id = $1 and workspace_id = $2",
    [principal.id, principal.workspace_id],
  );
  const current = row.rows[0];
  if (!current || current.status !== "active") {
    throw new AppError("forbidden", "该 Agent 已被暂停或吊销，无法执行写操作");
  }
  const quota = normalizeAgentQuota(current.quota);
  if (quota.maxWritesPerHour === null && quota.maxWritesPerDay === null) return;

  const stats = await c.query<{ hour_cnt: number; day_cnt: number }>(
    `select
       count(*) filter (where created_at >= now() - interval '1 hour')::int as hour_cnt,
       count(*) filter (where created_at >= now() - interval '24 hours')::int as day_cnt
     from changes
     where principal_id = $1`,
    [principal.id],
  );
  const hourCnt = stats.rows[0]?.hour_cnt ?? 0;
  const dayCnt = stats.rows[0]?.day_cnt ?? 0;

  if (quota.maxWritesPerHour !== null && hourCnt >= quota.maxWritesPerHour) {
    throw new AppError(
      "rate_limited",
      `已触发 Agent 每小时写操作配额上限（近 1 小时已执行 ${hourCnt}/${quota.maxWritesPerHour} 次）`,
      { window: "1h", used: hourCnt, limit: quota.maxWritesPerHour },
    );
  }
  if (quota.maxWritesPerDay !== null && dayCnt >= quota.maxWritesPerDay) {
    throw new AppError(
      "rate_limited",
      `已触发 Agent 每日写操作配额上限（近 24 小时已执行 ${dayCnt}/${quota.maxWritesPerDay} 次）`,
      { window: "24h", used: dayCnt, limit: quota.maxWritesPerDay },
    );
  }
}

export interface AgentView {
  id: string;
  kind: "agent";
  handle: string;
  displayName: string;
  agentKind: string | null;
  ownerId: string;
  trustLevel: number;
  quota: AgentQuota;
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
    quota: normalizeAgentQuota(r.quota),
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
    "遵循最小权限原则：默认仅授予 viewer（只读）权限，可显式指定 initialRelation 与 spaceIds 收敛作用域；" +
    "新建的 Agent 信任等级默认为 0，所有 L2+ 操作会进入提案流程。" +
    "只有人类可以创建 Agent。",
  input: z.object({
    handle: z.string().min(2).max(40).regex(/^[a-z0-9_-]+$/, "handle 只允许小写字母、数字、_ 和 -"),
    displayName: z.string().min(1).max(80),
    agentKind: z.string().max(40).optional().describe("如 'claude-code', 'codex', 'custom'"),
    trustLevel: z.number().int().min(0).max(4).default(0),
    quota: AgentQuotaSchema.optional(),
    initialRelation: z
      .enum(["viewer", "commenter", "editor"])
      .optional()
      .describe("初始授权关系，默认 viewer（最小权限原则）"),
    spaceIds: z
      .array(z.string().min(1))
      .max(50)
      .optional()
      .describe("可选：限定初始权限到指定空间 ID 列表；省略时作用于当前工作空间"),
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
    const quota = normalizeAgentQuota(input.quota);
    const res = await c.query<PrincipalRow & { created_at: Date }>(
      `insert into principals
         (id, workspace_id, kind, handle, display_name, owner_id, agent_kind, trust_level, quota, status)
       values ($1,$2,'agent',$3,$4,$5,$6,$7,$8::jsonb,'active')
       returning *`,
      [
        id,
        ctx.principal.workspace_id,
        input.handle,
        input.displayName,
        ctx.principal.id,
        input.agentKind ?? null,
        input.trustLevel,
        JSON.stringify(quota),
      ],
    );

    const initialRelation = input.initialRelation ?? "viewer";
    const targetSpaceIds = input.spaceIds
      ? [...new Set(input.spaceIds.map((s) => s.trim()).filter(Boolean))]
      : [];

    if (targetSpaceIds.length > 0) {
      const validSpaces = await c.query<{ id: string }>(
        "select id from spaces where workspace_id = $1 and id = any($2::text[])",
        [ctx.principal.workspace_id, targetSpaceIds],
      );
      const validSet = new Set(validSpaces.rows.map((r) => r.id));
      for (const sid of targetSpaceIds) {
        if (!validSet.has(sid)) {
          throw new AppError("not_found", `空间不存在或不属于当前工作空间: ${sid}`);
        }
      }
      for (const sid of targetSpaceIds) {
        await c.query(
          `insert into grants (id, workspace_id, subject, relation, object, granted_by)
           values ($1, $2, $3, $4, $5, $6)
           on conflict (subject, relation, object) do nothing`,
          [
            ulid(),
            ctx.principal.workspace_id,
            `principal:${id}`,
            initialRelation,
            `space:${sid}`,
            ctx.principal.id,
          ],
        );
      }
    } else {
      // 遵循最小权限原则（D10 / 原则 #3），默认授予 viewer，由人类按需显式放权
      await c.query(
        `insert into grants (id, workspace_id, subject, relation, object, granted_by)
         values ($1, $2, $3, $4, $5, $6)
         on conflict (subject, relation, object) do nothing`,
        [
          ulid(),
          ctx.principal.workspace_id,
          `principal:${id}`,
          initialRelation,
          `workspace:${ctx.principal.workspace_id}`,
          ctx.principal.id,
        ],
      );
    }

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
        initialRelation,
        spaceIds: targetSpaceIds,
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
    quota: AgentQuotaSchema.optional(),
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

    const before = {
      trustLevel: agent.trust_level,
      status: agent.status,
      displayName: agent.display_name,
      quota: normalizeAgentQuota(agent.quota),
    };
    const nextQuota =
      input.quota !== undefined
        ? normalizeAgentQuota({
            ...before.quota,
            ...input.quota,
          })
        : null;

    // 降级：重置信任阶梯的统计窗口
    const updated = await c.query<PrincipalRow & { created_at: Date }>(
      `update principals set
         trust_reset_at = case when $2::smallint < trust_level then now() else trust_reset_at end,
         trust_level  = coalesce($2::smallint, trust_level),
         status       = coalesce($3, status),
         display_name = coalesce($4, display_name),
         quota        = coalesce($5::jsonb, quota)
       where id = $1 returning *`,
      [
        input.agentId,
        input.trustLevel ?? null,
        input.status ?? null,
        input.displayName ?? null,
        nextQuota ? JSON.stringify(nextQuota) : null,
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
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id, anyScope: true }),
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

export interface DispatchTaskResult {
  changeId: string;
  agentId: string;
  agentName: string;
  agentHandle: string;
  nodeId: string | null;
  matchedWebhooks: number;
}

/** 人类主动向指定 Agent 派发一条可审计任务（同步写 outbox 唤醒 Webhook 与收件箱提及）。 */
export const agentDispatchTask = defineOp({
  name: "agent.dispatchTask",
  title: "向 Agent 派发任务",
  description:
    "向工作空间内已启用的 Agent 发送一条带作用域（可选当前页面）的任务指令。" +
    "会记录可审计变更并触发 agent.dispatchTask Outbox 事件以唤醒匹配 Webhook，同时写入 Agent 收件箱提及。",
  input: z.object({
    agentId: z.string().min(1),
    instruction: z.string().trim().min(1).max(2000),
    nodeId: z.string().min(1).optional(),
    spaceId: z.string().min(1).optional(),
  }),
  output: z.custom<DispatchTaskResult>(),
  relation: "viewer",
  target: (input, ctx) =>
    input.nodeId
      ? { type: "node", id: input.nodeId }
      : input.spaceId
        ? { type: "space", id: input.spaceId }
        : { type: "workspace", id: ctx.principal.workspace_id, anyScope: true },
  baseRisk: 1,
  reversible: false,
  mcp: false,
  humanOnly: true,
  async execute(input, ctx, c) {
    const agentRes = await c.query<PrincipalRow>(
      "select * from principals where id = $1 and workspace_id = $2 and kind = 'agent'",
      [input.agentId, ctx.principal.workspace_id],
    );
    const agent = agentRes.rows[0];
    if (!agent) {
      throw new AppError("not_found", "目标 Agent 不存在");
    }
    if (agent.status !== "active") {
      throw new AppError("bad_request", "只能向已启用的 Agent 派发任务");
    }

    let node: { id: string; space_id: string; type: string; title: string } | null = null;
    if (input.nodeId) {
      const nodeRes = await c.query<{ id: string; space_id: string; type: string; title: string }>(
        `select id, space_id, type, title
           from nodes
          where id = $1 and workspace_id = $2 and deleted_at is null`,
        [input.nodeId, ctx.principal.workspace_id],
      );
      node = nodeRes.rows[0] ?? null;
      if (!node) {
        throw new AppError("not_found", "目标页面不存在或已删除");
      }
    }

    const resolvedSpaceId = node?.space_id ?? input.spaceId ?? null;
    const change = await recordChange(c, ctx, {
      op: "agent.dispatchTask",
      riskClass: 1,
      nodeId: node?.id ?? null,
      payload: {
        agentId: agent.id,
        agentHandle: agent.handle,
        agentName: agent.display_name,
        instruction: input.instruction,
        nodeId: node?.id ?? null,
        nodeTitle: node?.title ?? null,
        spaceId: resolvedSpaceId,
      },
      inverse: null,
    });

    if (node) {
      await c.query(
        `insert into node_mentions
           (id, workspace_id, source_node_id, block_id, target_principal_id, author_principal_id, snippet)
         values ($1, $2, $3, $4, $5, $6, $7)
         on conflict (source_node_id, block_id, target_principal_id) do update
           set snippet = excluded.snippet,
               updated_at = now()`,
        [
          ulid(),
          ctx.principal.workspace_id,
          node.id,
          `task:${change.id}`,
          agent.id,
          ctx.principal.id,
          input.instruction.slice(0, 240),
        ],
      );
    }

    const subs = await c.query<{ filter_dsl: string; filter_ast: WebhookFilterAst | null }>(
      `select filter_dsl, filter_ast
         from webhook_subscriptions
        where workspace_id = $1 and enabled = true`,
      [ctx.principal.workspace_id],
    );
    const candidate = {
      op: "agent.dispatchTask",
      changeStatus: "applied",
      riskClass: 1,
      actorId: ctx.principal.id,
      actorKind: ctx.principal.kind,
      spaceId: resolvedSpaceId,
      nodeId: node?.id ?? null,
      nodeType: node?.type ?? null,
    };
    let matchedWebhooks = 0;
    for (const sub of subs.rows) {
      const ast =
        sub.filter_ast && Object.keys(sub.filter_ast).length > 0
          ? sub.filter_ast
          : parseWebhookFilterDsl(sub.filter_dsl || "");
      if (matchesWebhookFilter(ast, candidate)) {
        matchedWebhooks += 1;
      }
    }

    return {
      changeId: change.id,
      agentId: agent.id,
      agentName: agent.display_name,
      agentHandle: agent.handle,
      nodeId: node?.id ?? null,
      matchedWebhooks,
    };
  },
});
