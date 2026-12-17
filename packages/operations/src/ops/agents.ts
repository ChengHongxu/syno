import { accessSubjects, ExternalRefSchema, subjectParams, TagsSchema, visibleSpaceSql } from "../policy.js";
import { AppError, ulid } from "@syno/shared";
import { z } from "zod";
import type { PoolClient } from "pg";
import { defineOp } from "../types.js";
import { recordChange } from "../audit.js";
import type { AgentSpaceTrustRow, PrincipalRow } from "@syno/db";
import {
  AUTO_EXECUTE_THRESHOLD,
  PROMOTE_MAX_REJECTIONS,
  PROMOTE_MIN_APPROVALS,
  loadAllSpaceTrustRows,
  loadBatchSpaceTrustStats,
  loadSpaceTrustStats,
  loadTrustStats,
  type TrustStats,
} from "../trust.js";
export { agentDispatchTask, type DispatchTaskResult } from "./tasks.js";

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

  // 按主体加事务级咨询锁，消除并发写入配额检查的 TOCTOU 竞态
  await c.query("select pg_advisory_xact_lock(hashtext($1))", [
    `agent_quota:${principal.workspace_id}:${principal.id}`,
  ]);

  // 排除已批准/已处理的 pending_approval 行，避免提案提交 + 审批重放导致双倍扣减配额
  const stats = await c.query<{ hour_cnt: number; day_cnt: number }>(
    `select
       count(*) filter (where c.created_at >= now() - interval '1 hour')::int as hour_cnt,
       count(*) filter (where c.created_at >= now() - interval '24 hours')::int as day_cnt
     from changes c
     where c.principal_id = $1
       and (
         c.status <> 'pending_approval'
         or (
           c.status = 'pending_approval'
           and c.proposal_id in (
             select p.id from proposals p
              where p.workspace_id = $2 and p.status = 'open'
           )
         )
       )`,
    [principal.id, principal.workspace_id],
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

const agentPolicyInput = {
  externalRef: ExternalRefSchema.nullable().optional(),
  allowTags: TagsSchema.nullable().optional(),
  denyTags: TagsSchema.optional(),
};

export interface AgentView {
  externalRef: string | null;
  allowTags: string[] | null;
  denyTags: string[];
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
    externalRef: r.external_ref ?? null,
    allowTags: r.allow_tags ?? null,
    denyTags: r.deny_tags ?? [],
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
    ...agentPolicyInput,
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
  humanOnly: true,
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
         (id, workspace_id, kind, handle, display_name, owner_id, agent_kind, trust_level, quota, status, external_ref, allow_tags, deny_tags)
       values ($1,$2,'agent',$3,$4,$5,$6,$7,$8::jsonb,'active',$9,$10,$11)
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
        input.externalRef ?? null,
        input.allowTags ?? null,
        input.denyTags ?? [],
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
        externalRef: input.externalRef ?? null,
        allowTags: input.allowTags ?? null,
        denyTags: input.denyTags ?? [],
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
    ...agentPolicyInput,
    agentId: z.string(),
    spaceId: z.string().min(1).optional().describe("可选：仅针对指定空间调整信任等级或解除熔断"),
    trustLevel: z.number().int().min(0).max(4).optional(),
    status: z.enum(["active", "suspended"]).optional(),
    displayName: z.string().min(1).max(80).optional(),
    quota: AgentQuotaSchema.optional(),
    resetTrustWindow: z.boolean().optional().describe("可选：重置信任阶梯统计窗口与连续驳回计数"),
    unfreeze: z.boolean().optional().describe("可选：解除空间级异常熔断冻结"),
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
      "select * from principals where id = $1 and workspace_id = $2 and kind = 'agent' for update",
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
      externalRef: agent.external_ref ?? null,
      allowTags: agent.allow_tags ?? null,
      denyTags: agent.deny_tags ?? [],
    };
    const nextQuota =
      input.quota !== undefined
        ? normalizeAgentQuota({
            ...before.quota,
            ...input.quota,
          })
        : null;

    const externalRef = input.externalRef === undefined ? before.externalRef : input.externalRef;
    const allowTags = input.allowTags === undefined ? before.allowTags : input.allowTags;
    const denyTags = input.denyTags ?? before.denyTags;

    let demoted = false;
    let updatedAgent: PrincipalRow & { created_at: Date } = agent;

    if (input.spaceId) {
      const spRes = await c.query<{ id: string }>(
        "select id from spaces where id = $1 and workspace_id = $2",
        [input.spaceId, ctx.principal.workspace_id],
      );
      if (!spRes.rows[0]) throw new AppError("not_found", "空间不存在");

      const curSpaceRes = await c.query<AgentSpaceTrustRow>(
        `select * from agent_space_trust
          where workspace_id = $1 and principal_id = $2 and space_id = $3`,
        [ctx.principal.workspace_id, input.agentId, input.spaceId],
      );
      const curSpace = curSpaceRes.rows[0];
      const prevSpaceTrust = curSpace ? curSpace.trust_level : agent.trust_level;
      const nextSpaceTrust = input.trustLevel ?? prevSpaceTrust;
      demoted = input.trustLevel !== undefined && input.trustLevel < prevSpaceTrust;
      const shouldReset = demoted || input.resetTrustWindow === true;
      const shouldUnfreeze = input.unfreeze === true || shouldReset;

      await c.query(
        `insert into agent_space_trust
           (workspace_id, principal_id, space_id, trust_level, consecutive_rejections,
            frozen_until, freeze_reason, trust_reset_at, updated_at)
         values (
           $1, $2, $3, $4,
           case when $5::boolean or $6::boolean or $7::boolean then 0 else 0 end,
           null, null,
           case when $5::boolean then now() else null end,
           now()
         )
         on conflict (workspace_id, principal_id, space_id) do update
           set trust_level = excluded.trust_level,
               consecutive_rejections = case
                 when $5::boolean or $6::boolean or $7::boolean then 0
                 else agent_space_trust.consecutive_rejections
               end,
               frozen_until = case
                 when $6::boolean then null
                 else agent_space_trust.frozen_until
               end,
               freeze_reason = case
                 when $6::boolean then null
                 else agent_space_trust.freeze_reason
               end,
               trust_reset_at = case
                 when $5::boolean then now()
                 else agent_space_trust.trust_reset_at
               end,
               updated_at = now()`,
        [
          ctx.principal.workspace_id,
          input.agentId,
          input.spaceId,
          nextSpaceTrust,
          shouldReset,
          shouldUnfreeze,
          input.trustLevel !== undefined,
        ],
      );

      if (input.externalRef !== undefined || input.allowTags !== undefined || input.denyTags !== undefined || input.status !== undefined || input.displayName !== undefined || nextQuota !== null) {
        const up = await c.query<PrincipalRow & { created_at: Date }>(
          `update principals set
             status       = coalesce($2, status),
             display_name = coalesce($3, display_name),
             quota        = coalesce($4::jsonb, quota),
             external_ref = $5,
             allow_tags = $6,
             deny_tags = $7
           where id = $1 returning *`,
          [
            input.agentId,
            input.status ?? null,
            input.displayName ?? null,
            nextQuota ? JSON.stringify(nextQuota) : null,
            externalRef,
            allowTags,
            denyTags,
          ],
        );
        updatedAgent = up.rows[0]!;
      }
    } else {
      demoted = input.trustLevel !== undefined && input.trustLevel < agent.trust_level;
      const shouldResetWindow = demoted || input.resetTrustWindow === true;

      // 降级或显式重置：重置信任阶梯的统计窗口
      const updated = await c.query<PrincipalRow & { created_at: Date }>(
        `update principals set
           trust_reset_at = case when $6::boolean then now() else trust_reset_at end,
           trust_level  = coalesce($2::smallint, trust_level),
           status       = coalesce($3, status),
           display_name = coalesce($4, display_name),
           quota        = coalesce($5::jsonb, quota),
           external_ref = $7,
           allow_tags = $8,
           deny_tags = $9
         where id = $1 returning *`,
        [
          input.agentId,
          input.trustLevel ?? null,
          input.status ?? null,
          input.displayName ?? null,
          nextQuota ? JSON.stringify(nextQuota) : null,
          shouldResetWindow,
          externalRef,
          allowTags,
          denyTags,
        ],
      );
      updatedAgent = updated.rows[0]!;

      if (demoted && input.trustLevel !== undefined) {
        await c.query(
          `update agent_space_trust
              set trust_level = least(trust_level, $3::smallint),
                  consecutive_rejections = 0,
                  trust_reset_at = now(),
                  updated_at = now()
            where workspace_id = $1 and principal_id = $2`,
          [ctx.principal.workspace_id, input.agentId, input.trustLevel],
        );
      }
      if (input.resetTrustWindow) {
        await c.query(
          `update agent_space_trust
              set consecutive_rejections = 0,
                  trust_reset_at = now(),
                  updated_at = now()
            where workspace_id = $1 and principal_id = $2`,
          [ctx.principal.workspace_id, input.agentId],
        );
      }
      if (input.unfreeze) {
        await c.query(
          `update agent_space_trust
              set consecutive_rejections = 0,
                  frozen_until = null,
                  freeze_reason = null,
                  updated_at = now()
            where workspace_id = $1 and principal_id = $2`,
          [ctx.principal.workspace_id, input.agentId],
        );
      }
    }

    await recordChange(c, ctx, {
      op: demoted ? "agent.trust.demote" : "agent.update",
      riskClass: 2,
      nodeId: null,
      payload: { agentId: input.agentId, before, after: input },
      inverse: { kind: "agent.update", agentId: input.agentId, ...before },
    });

    return { agent: toAgentView(updatedAgent) };
  },
});

/** 人类重置 Agent 信任窗口并解除空间级熔断器（避免 L0 Agent 被永久锁死在驳回计数中） */
export const agentResetTrust = defineOp({
  name: "agent.resetTrust",
  title: "重置 Agent 信任窗口并解除熔断",
  description:
    "将指定 Agent 在某空间（或全工作区）的信任阶梯统计窗口归零、清空连续驳回计数并解除异常熔断冻结，可选同步调整信任等级。仅人类 owner 可调用。",
  input: z.object({
    agentId: z.string().min(1),
    spaceId: z.string().min(1).optional(),
    trustLevel: z.number().int().min(0).max(4).optional(),
    unfreeze: z.boolean().default(true),
  }),
  output: z.object({
    ok: z.boolean(),
    agentId: z.string(),
    spaceId: z.string().nullable(),
    trustLevel: z.number(),
    unfrozen: z.boolean(),
  }),
  relation: "owner",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id }),
  baseRisk: 2,
  reversible: true,
  mcp: false,
  humanOnly: true,
  async execute(input, ctx, c) {
    const row = await c.query<PrincipalRow>(
      "select * from principals where id = $1 and workspace_id = $2 and kind = 'agent'",
      [input.agentId, ctx.principal.workspace_id],
    );
    const agent = row.rows[0];
    if (!agent) throw new AppError("not_found", "Agent 不存在");

    if (agent.owner_id !== ctx.principal.id) {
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
        throw new AppError("forbidden", "只有 Agent 的 owner 或工作空间 owner 才能重置其信任状态");
      }
    }

    let finalTrust = input.trustLevel ?? agent.trust_level;

    if (input.spaceId) {
      const spRes = await c.query<{ id: string }>(
        "select id from spaces where id = $1 and workspace_id = $2",
        [input.spaceId, ctx.principal.workspace_id],
      );
      if (!spRes.rows[0]) throw new AppError("not_found", "空间不存在");

      const cur = await c.query<AgentSpaceTrustRow>(
        "select * from agent_space_trust where workspace_id = $1 and principal_id = $2 and space_id = $3",
        [ctx.principal.workspace_id, input.agentId, input.spaceId],
      );
      finalTrust = input.trustLevel ?? cur.rows[0]?.trust_level ?? agent.trust_level;

      await c.query(
        `insert into agent_space_trust
           (workspace_id, principal_id, space_id, trust_level, consecutive_rejections,
            frozen_until, freeze_reason, trust_reset_at, updated_at)
         values ($1, $2, $3, $4, 0, null, null, now(), now())
         on conflict (workspace_id, principal_id, space_id) do update
           set trust_level = excluded.trust_level,
               consecutive_rejections = 0,
               frozen_until = case when $5::boolean then null else agent_space_trust.frozen_until end,
               freeze_reason = case when $5::boolean then null else agent_space_trust.freeze_reason end,
               trust_reset_at = now(),
               updated_at = now()`,
        [ctx.principal.workspace_id, input.agentId, input.spaceId, finalTrust, input.unfreeze],
      );
    } else {
      await c.query(
        `update principals
            set trust_reset_at = now(),
                trust_level = coalesce($2::smallint, trust_level)
          where id = $1`,
        [input.agentId, input.trustLevel ?? null],
      );
      await c.query(
        `update agent_space_trust
            set trust_level = coalesce($3::smallint, trust_level),
                consecutive_rejections = 0,
                frozen_until = case when $4::boolean then null else frozen_until end,
                freeze_reason = case when $4::boolean then null else freeze_reason end,
                trust_reset_at = now(),
                updated_at = now()
          where workspace_id = $1 and principal_id = $2`,
        [ctx.principal.workspace_id, input.agentId, input.trustLevel ?? null, input.unfreeze],
      );
    }

    await recordChange(c, ctx, {
      op: "agent.trust.reset",
      riskClass: 2,
      nodeId: null,
      payload: {
        agentId: input.agentId,
        spaceId: input.spaceId ?? null,
        trustLevel: finalTrust,
        unfreeze: input.unfreeze,
      },
      inverse: null,
    });

    return {
      ok: true,
      agentId: input.agentId,
      spaceId: input.spaceId ?? null,
      trustLevel: finalTrust,
      unfrozen: input.unfreeze,
    };
  },
});

export interface TrustStatusView {
  agentId: string;
  spaceId?: string | null;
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
  consecutiveRejections?: number;
  frozenUntil?: string | null;
  freezeReason?: string | null;
}

function trustStatusView(
  agent: PrincipalRow,
  stats: TrustStats & { resetAt: Date | null },
  spaceId?: string,
  spaceTrust?: AgentSpaceTrustRow,
): TrustStatusView {
  const trustLevel = spaceTrust?.trust_level ?? agent.trust_level;
  return {
    agentId: agent.id,
    trustLevel,
    autoExecuteL2: trustLevel >= AUTO_EXECUTE_THRESHOLD,
    threshold: AUTO_EXECUTE_THRESHOLD,
    approvals: stats.approvals,
    rejections: stats.rejections,
    minApprovals: PROMOTE_MIN_APPROVALS,
    maxRejections: PROMOTE_MAX_REJECTIONS,
    resetAt: stats.resetAt?.toISOString() ?? null,
    ...(spaceId === undefined ? {} : {
      spaceId,
      consecutiveRejections: spaceTrust?.consecutive_rejections ?? 0,
      frozenUntil: spaceTrust?.frozen_until?.toISOString() ?? null,
      freezeReason: spaceTrust?.freeze_reason ?? null,
    }),
  };
}

/** 信任阶梯进度：Agent 离自动执行还差多少次批准。支持可选 spaceId 查询空间级状态。 */
export const agentTrustStatus = defineOp({
  name: "agent.trustStatus",
  title: "查看信任阶梯进度",
  description:
    "返回 Agent 的信任等级、L2 是否自动执行，以及自上次降级以来的批准/驳回次数和升级门槛。" +
    "传入 spaceId 时返回该空间下的独立信任等级与熔断状态；includeSpaces 可随全局状态返回可见空间的状态。" +
    `规则：被批准 ≥ ${PROMOTE_MIN_APPROVALS} 次且被驳回 < ${PROMOTE_MAX_REJECTIONS} 次时，` +
    `自动升到 L${AUTO_EXECUTE_THRESHOLD}（L2 操作免审批）；L3 操作始终需要审批。` +
    "不传 agentId 时查询自己。只读操作。",
  input: z.object({
    agentId: z.string().optional(),
    spaceId: z.string().min(1).optional(),
    includeSpaces: z.boolean().optional(),
  }),
  output: z.object({
    status: z.custom<TrustStatusView>(),
    spaceStatuses: z.record(z.string(), z.custom<TrustStatusView>()).optional(),
  }),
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

    if (input.spaceId) {
      const rows = await loadAllSpaceTrustRows(c, agent.workspace_id, agentId, [input.spaceId]);
      const stats = await loadSpaceTrustStats(c, agent.workspace_id, agentId, input.spaceId);
      return { status: trustStatusView(agent, stats, input.spaceId, rows.get(input.spaceId)) };
    }

    const status = trustStatusView(agent, await loadTrustStats(c, agentId));
    if (!input.includeSpaces) return { status };

    const subjects = accessSubjects(ctx.principal, ctx.actByPrincipal);
    const spaces = await c.query<{ id: string }>(
      `select s.id from spaces s
        where s.workspace_id = $1 and ${visibleSpaceSql(subjectParams(subjects, 2))}`,
      [agent.workspace_id, ...subjects],
    );
    const spaceIds = spaces.rows.map((space) => space.id);
    if (spaceIds.length === 0) return { status, spaceStatuses: {} };

    const rows = await loadAllSpaceTrustRows(c, agent.workspace_id, agentId, spaceIds);
    const stats = await loadBatchSpaceTrustStats(c, agent.workspace_id, agentId, spaceIds);
    const spaceStatuses = Object.fromEntries(Array.from(stats, ([spaceId, spaceStats]) => [
      spaceId, trustStatusView(agent, spaceStats, spaceId, rows.get(spaceId)),
    ]));
    return { status, spaceStatuses };
  },
});
