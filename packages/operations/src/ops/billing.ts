import { AppError, ulid } from "@syno/shared";
import { z } from "zod";
import type { PoolClient } from "pg";
import { defineOp } from "../types.js";
import { recordChange } from "../audit.js";

// ---- 类型 ----

export interface BillingPlanRow {
  id: string;
  name: string;
  max_seats: number | null;
  max_agents: number | null;
  max_writes_per_agent_day: number | null;
  price_monthly_cny: string | null;
}

export interface SubscriptionRow {
  id: string;
  workspace_id: string;
  plan_id: string;
  status: string;
  trial_ends_at: Date | null;
  period_start: Date;
  period_end: Date | null;
  canceled_at: Date | null;
  external_ref: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface BillingStatusView {
  plan: { id: string; name: string; maxSeats: number | null; maxAgents: number | null; maxWritesPerAgentDay: number | null; priceMonthly: number | null };
  subscription: { status: string; periodStart: string; periodEnd: string | null; trialEndsAt: string | null };
  usage: { humanSeats: number; agentCount: number; writesLastDay: number };
  limits: { seatsExceeded: boolean; agentsExceeded: boolean; writesExceeded: boolean };
}

async function loadBillingStatus(c: PoolClient, workspaceId: string): Promise<BillingStatusView> {
  // 订阅
  const subR = await c.query<SubscriptionRow & { plan_name: string; max_seats: number | null; max_agents: number | null; max_writes_per_agent_day: number | null; price_monthly_cny: string | null }>(
    `select bs.*, bp.name as plan_name, bp.max_seats, bp.max_agents, bp.max_writes_per_agent_day, bp.price_monthly_cny
     from billing_subscriptions bs
     join billing_plans bp on bp.id = bs.plan_id
     where bs.workspace_id = $1`,
    [workspaceId],
  );
  let sub = subR.rows[0];
  if (!sub) {
    // 自动补 free 订阅
    const newId = `bs_${ulid()}`;
    await c.query(
      `insert into billing_subscriptions (id, workspace_id, plan_id) values ($1, $2, 'free') on conflict (workspace_id) do nothing`,
      [newId, workspaceId],
    );
    const sub2 = await c.query<NonNullable<typeof sub>>(
      `select bs.*, bp.name as plan_name, bp.max_seats, bp.max_agents, bp.max_writes_per_agent_day, bp.price_monthly_cny
       from billing_subscriptions bs
       join billing_plans bp on bp.id = bs.plan_id
       where bs.workspace_id = $1`,
      [workspaceId],
    );
    sub = sub2.rows[0]!;
  }

  // 用量
  const usageR = await c.query<{ human_count: string; agent_count: string; writes_last_day: string }>(
    `select
       count(*) filter (where kind = 'human' and status = 'active') as human_count,
       count(*) filter (where kind = 'agent' and status = 'active') as agent_count,
       0::bigint as writes_last_day
     from principals where workspace_id = $1`,
    [workspaceId],
  );
  const usage = usageR.rows[0]!;

  const writesR = await c.query<{ cnt: string }>(
    `select count(*) as cnt from changes
     where workspace_id = $1 and created_at >= now() - interval '24 hours'
       and principal_id in (select id from principals where workspace_id = $1 and kind = 'agent')`,
    [workspaceId],
  );
  const writesLastDay = parseInt(writesR.rows[0]?.cnt ?? "0", 10);

  const humanSeats = parseInt(usage.human_count, 10);
  const agentCount = parseInt(usage.agent_count, 10);
  const maxSeats = sub.max_seats;
  const maxAgents = sub.max_agents;
  const maxWrites = sub.max_writes_per_agent_day;

  return {
    plan: {
      id: sub.plan_id,
      name: sub.plan_name,
      maxSeats: maxSeats ?? null,
      maxAgents: maxAgents ?? null,
      maxWritesPerAgentDay: maxWrites ?? null,
      priceMonthly: sub.price_monthly_cny != null ? parseFloat(sub.price_monthly_cny) : null,
    },
    subscription: {
      status: sub.status,
      periodStart: (sub.period_start as unknown as Date).toISOString(),
      periodEnd: sub.period_end ? (sub.period_end as unknown as Date).toISOString() : null,
      trialEndsAt: sub.trial_ends_at ? (sub.trial_ends_at as unknown as Date).toISOString() : null,
    },
    usage: { humanSeats, agentCount, writesLastDay },
    limits: {
      seatsExceeded: maxSeats != null && humanSeats > maxSeats,
      agentsExceeded: maxAgents != null && agentCount > maxAgents,
      writesExceeded: maxWrites != null && writesLastDay > maxWrites,
    },
  };
}

// ---- Ops ----

/** 查看当前计费状态、套餐与用量。工作空间 owner 专属。 */
export const billingStatus = defineOp({
  name: "billing.status",
  title: "查看计费状态",
  description: "返回当前套餐、席位与 Agent 配额用量。只有工作空间 owner 可调用。",
  input: z.object({}),
  output: z.object({ billing: z.custom<BillingStatusView>() }),
  relation: "owner",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id }),
  baseRisk: 0,
  reversible: false,
  mcp: false,
  humanOnly: true,
  async execute(_input, ctx, c) {
    return { billing: await loadBillingStatus(c, ctx.principal.workspace_id) };
  },
});

/** 更换套餐。管理员可在界面发起，实际支付由外部系统处理；这里只更新内部状态。 */
export const billingChangePlan = defineOp({
  name: "billing.changePlan",
  title: "更换套餐",
  description: "切换工作空间到指定套餐（free / pro / team / enterprise）。只有工作空间 owner 可操作。",
  input: z.object({
    planId: z.enum(["free", "pro", "team", "enterprise"]),
    externalRef: z.string().max(200).optional().describe("外部支付平台订单号"),
  }),
  output: z.object({ billing: z.custom<BillingStatusView>() }),
  relation: "owner",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id }),
  baseRisk: 2,
  reversible: true,
  mcp: false,
  humanOnly: true,
  async execute(input, ctx, c) {
    const sub = await c.query<{ plan_id: string }>(
      `select plan_id from billing_subscriptions where workspace_id = $1`,
      [ctx.principal.workspace_id],
    );
    const prevPlan = sub.rows[0]?.plan_id ?? "free";
    await c.query(
      `update billing_subscriptions
       set plan_id = $2, status = 'active', external_ref = coalesce($3, external_ref), updated_at = now()
       where workspace_id = $1`,
      [ctx.principal.workspace_id, input.planId, input.externalRef ?? null],
    );
    // 记计费事件
    await c.query(
      `insert into billing_events (id, workspace_id, kind, payload, created_by)
       values ($1, $2, 'plan_changed', $3::jsonb, $4)`,
      [
        ulid(),
        ctx.principal.workspace_id,
        JSON.stringify({ from: prevPlan, to: input.planId, externalRef: input.externalRef }),
        ctx.principal.id,
      ],
    );
    await recordChange(c, ctx, {
      op: "billing.changePlan",
      riskClass: 2,
      nodeId: null,
      payload: { from: prevPlan, to: input.planId },
      inverse: { kind: "billing.changePlan", planId: prevPlan },
    });
    return { billing: await loadBillingStatus(c, ctx.principal.workspace_id) };
  },
});

/** 查看席位与配额用量历史快照（近 30 天，每日一条）。 */
export const billingSeatUsage = defineOp({
  name: "billing.seatUsage",
  title: "查看席位用量历史",
  description: "返回近 30 天每日席位快照（人类成员 + Agent 数）。只有工作空间 owner 可调用。",
  input: z.object({ days: z.number().int().min(1).max(90).default(30) }),
  output: z.object({
    snapshots: z.array(z.object({
      date: z.string(),
      humanCount: z.number(),
      agentCount: z.number(),
      planId: z.string(),
    })),
  }),
  relation: "owner",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id }),
  baseRisk: 0,
  reversible: false,
  mcp: false,
  humanOnly: true,
  async execute(input, ctx, c) {
    const rows = await c.query<{ snapshotted_at: Date; human_count: number; agent_count: number; plan_id: string }>(
      `select snapshotted_at, human_count, agent_count, plan_id
       from seat_usage_snapshots
       where workspace_id = $1 and snapshotted_at >= now() - ($2 || ' days')::interval
       order by snapshotted_at desc`,
      [ctx.principal.workspace_id, input.days],
    );
    return {
      snapshots: rows.rows.map((r) => ({
        date: r.snapshotted_at.toISOString().slice(0, 10),
        humanCount: r.human_count,
        agentCount: r.agent_count,
        planId: r.plan_id,
      })),
    };
  },
});
