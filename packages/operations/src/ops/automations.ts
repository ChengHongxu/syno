import { lockWorkspaceSetting } from "../policy.js";
/**
 * Phase 3 站内声明式自动化规则与执行引擎（automation_rules / automation_runs）。
 *
 * 复用与 Webhook 相同的过滤 DSL（compileWebhookFilter / matchesWebhookFilter），
 * 所有动作通过 OperationRegistry / ctx.runOp 执行，严格遵守 Zanzibar ACL、风险治理与 hash 链审计。
 */
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { AppError, ulid } from "@syno/shared";
import { withReadClient, withSystemRead, withWorkspaceClient, type PrincipalRow } from "@syno/db";
import { defineOp, type OpContext } from "../types.js";
import { recordChange } from "../audit.js";
import { assertAccess, assertDelegatedAccess, resolveNodeAccessSummary, subjectOf } from "../policy.js";
import {
  compileWebhookFilter,
  describeWebhookFilter,
  matchesWebhookFilter,
} from "../webhook-filter.js";
import { validateWebhookTargetUrl } from "../webhook-dispatch.js";

export type AutomationTriggerType = "event" | "schedule" | "manual";
export type AutomationActionType =
  | "set_prop"
  | "create_from_template"
  | "set_review_state"
  | "dispatch_agent"
  | "webhook";

export interface AutomationRuleView {
  id: string;
  workspaceId: string;
  spaceId: string | null;
  name: string;
  description: string;
  enabled: boolean;
  triggerType: AutomationTriggerType;
  filterDsl: string;
  filterSummary: string;
  cronExpr: string | null;
  actionType: AutomationActionType;
  actionConfig: Record<string, unknown>;
  lastRunAt: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface AutomationRunView {
  id: string;
  workspaceId: string;
  ruleId: string;
  ruleName?: string;
  triggerEventId: string | null;
  status: "pending" | "success" | "failed" | "skipped";
  summary: string;
  error: string | null;
  createdAt: string;
}

interface AutomationRuleRow {
  id: string;
  workspace_id: string;
  space_id: string | null;
  name: string;
  description: string;
  enabled: boolean;
  trigger_type: AutomationTriggerType;
  filter_dsl: string;
  cron_expr: string | null;
  action_type: AutomationActionType;
  action_config: Record<string, unknown> | null;
  last_run_at: Date | null;
  next_run_at: Date | null;
  execution_principal_id: string;
  created_by: string;
  created_at: Date;
  updated_at: Date;
}

interface AutomationRunRow {
  id: string;
  workspace_id: string;
  rule_id: string;
  rule_name?: string | null;
  trigger_event_id: string | null;
  status: "pending" | "success" | "failed" | "skipped";
  summary: string;
  error: string | null;
  created_at: Date;
}

const TriggerTypeSchema = z.enum(["event", "schedule", "manual"]);
const ActionTypeSchema = z.enum([
  "set_prop",
  "create_from_template",
  "set_review_state",
  "dispatch_agent",
  "webhook",
]);

const AutomationRuleViewSchema = z.object({
  id: z.string(),
  workspaceId: z.string(),
  spaceId: z.string().nullable(),
  name: z.string(),
  description: z.string(),
  enabled: z.boolean(),
  triggerType: TriggerTypeSchema,
  filterDsl: z.string(),
  filterSummary: z.string(),
  cronExpr: z.string().nullable(),
  actionType: ActionTypeSchema,
  actionConfig: z.record(z.string(), z.unknown()),
  lastRunAt: z.string().nullable(),
  createdBy: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

const AutomationRunViewSchema = z.object({
  id: z.string(),
  workspaceId: z.string(),
  ruleId: z.string(),
  ruleName: z.string().optional(),
  triggerEventId: z.string().nullable(),
  status: z.enum(["pending", "success", "failed", "skipped"]),
  summary: z.string(),
  error: z.string().nullable(),
  createdAt: z.string(),
});

function toRuleView(r: AutomationRuleRow): AutomationRuleView {
  let summary = "工作空间全部已生效变更";
  try {
    summary = describeWebhookFilter(compileWebhookFilter(r.filter_dsl || ""));
  } catch {
    summary = r.filter_dsl || "未配置过滤条件";
  }
  return {
    id: r.id,
    workspaceId: r.workspace_id,
    spaceId: r.space_id,
    name: r.name,
    description: r.description,
    enabled: r.enabled,
    triggerType: r.trigger_type,
    filterDsl: r.filter_dsl,
    filterSummary: summary,
    cronExpr: r.cron_expr,
    actionType: r.action_type,
    actionConfig:
      r.action_config && typeof r.action_config === "object" && !Array.isArray(r.action_config)
        ? r.action_config
        : {},
    lastRunAt: r.last_run_at?.toISOString() ?? null,
    createdBy: r.created_by,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
  };
}

function toRunView(r: AutomationRunRow): AutomationRunView {
  return {
    id: r.id,
    workspaceId: r.workspace_id,
    ruleId: r.rule_id,
    ...(typeof r.rule_name === "string" ? { ruleName: r.rule_name } : {}),
    triggerEventId: r.trigger_event_id,
    status: r.status,
    summary: r.summary,
    error: r.error,
    createdAt: r.created_at.toISOString(),
  };
}

function nonEmptyStr(v: unknown): string | null {
  return typeof v === "string" && v.trim().length > 0 ? v.trim() : null;
}

export function nextCronRun(expression: string, after = new Date()): Date {
  const fields = expression.trim().split(/\s+/);
  const limits = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]] as const;
  const invalid = () => new AppError("bad_request", `无效的 5 段 Cron 表达式：${expression}`);
  if (fields.length !== 5) throw invalid();
  const [minutes, hours, days, months, weekdays] = limits.map(([min, max], index) => {
    const values = new Set<number>();
    const names = index === 3 ? "JAN FEB MAR APR MAY JUN JUL AUG SEP OCT NOV DEC".split(" ")
      : index === 4 ? "SUN MON TUE WED THU FRI SAT".split(" ") : [];
    const field = fields[index]!.toUpperCase().replace(/[A-Z]{3}/g, (name) => {
      const offset = names.indexOf(name);
      return offset < 0 ? name : String(min + offset);
    });
    for (const item of field.split(",")) {
      const range = /^(\*|\d+)(?:-(\d+))?(?:\/(\d+))?$/.exec(item);
      if (!range) throw invalid();
      const start = range[1] === "*" ? min : Number(range[1]);
      const end = range[2] ? Number(range[2]) : (range[1] === "*" || range[3] ? max : start);
      const step = range[3] ? Number(range[3]) : 1;
      if (start < min || end > max || end < start || step < 1 || (range[1] === "*" && range[2])) throw invalid();
      for (let value = start; value <= end; value += step) values.add(index === 4 ? value % 7 : value);
    }
    return values;
  });
  const searchFrom = Math.floor(after.getTime() / 60_000) * 60_000 + 60_000;
  const day = new Date(searchFrom);
  day.setUTCHours(0, 0, 0, 0);
  const allowedHours = [...hours!].sort((a, b) => a - b);
  const allowedMinutes = [...minutes!].sort((a, b) => a - b);
  for (let i = 0; i < 366 * 8; i++, day.setUTCDate(day.getUTCDate() + 1)) {
    if (!months!.has(day.getUTCMonth() + 1)) continue;
    const dayMatch = days!.has(day.getUTCDate());
    const weekdayMatch = weekdays!.has(day.getUTCDay());
    const wildcard = fields[2]!.startsWith("*") || fields[4]!.startsWith("*");
    if (!(wildcard ? dayMatch && weekdayMatch : dayMatch || weekdayMatch)) continue;
    for (const hour of allowedHours) {
      for (const minute of allowedMinutes) {
        const time = day.getTime() + (hour * 60 + minute) * 60_000;
        if (time >= searchFrom) return new Date(time);
      }
    }
  }
  throw invalid();
}

function scheduleNext(trigger: AutomationTriggerType, cron: string | null, enabled: boolean) {
  if (trigger !== "schedule") return null;
  if (!cron) throw new AppError("bad_request", "定时规则需要 5 段 Cron 表达式");
  const next = nextCronRun(cron);
  return enabled ? next : null;
}

async function assertActionAccess(
  c: PoolClient, ctx: OpContext, type: AutomationActionType, config: Record<string, unknown>, scope: string | null,
) {
  const nodeId = nonEmptyStr(config.targetNodeId) ?? nonEmptyStr(config.nodeId);
  const spaceId = nonEmptyStr(config.spaceId) ?? scope;
  const canEdit = (target: { type: "node" | "space"; id: string }) =>
    assertDelegatedAccess(c, ctx.principal, ctx.actByPrincipal, "editor", target, ctx.pool);
  if (nodeId && ["set_prop", "set_review_state", "dispatch_agent"].includes(type)) {
    await canEdit({ type: "node", id: nodeId });
  }
  if (spaceId && (type === "create_from_template" || type === "dispatch_agent")) {
    await canEdit({ type: "space", id: spaceId });
  }
  const parentId = nonEmptyStr(config.parentId);
  if (type === "create_from_template" && parentId) await canEdit({ type: "node", id: parentId });
}

async function validateActionConfig(
  actionType: AutomationActionType,
  config: Record<string, unknown>,
): Promise<void> {
  if (actionType === "webhook") {
    const url = nonEmptyStr(config["targetUrl"]);
    if (!url) {
      throw new AppError("bad_request", "webhook 类型自动化必须在 actionConfig.targetUrl 中提供目标地址");
    }
    await validateWebhookTargetUrl(url, Boolean(config["allowLocal"]));
  }
}

export const automationList = defineOp({
  name: "automation.list",
  title: "列出自动化规则",
  description: "列出当前工作空间或指定空间下可查看的站内声明式自动化规则。",
  input: z.object({
    spaceId: z.string().min(1).optional(),
  }),
  output: z.object({
    rules: z.array(AutomationRuleViewSchema),
  }),
  relation: "viewer",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id, anyScope: true }),
  baseRisk: 0,
  reversible: true,
  mcp: true,
  async execute(input, ctx, c) {
    const wsId = ctx.principal.workspace_id;
    const subject = subjectOf(ctx.principal.id);

    if (input.spaceId) {
      await assertAccess(c, ctx.principal, "viewer", { type: "space", id: input.spaceId });
      const res = await c.query<AutomationRuleRow>(
        `select * from automation_rules
          where workspace_id = $1
            and (space_id is null or space_id = $2)
          order by created_at desc`,
        [wsId, input.spaceId],
      );
      return { rules: res.rows.map(toRuleView) };
    }

    const res = await c.query<AutomationRuleRow>(
      `select r.* from automation_rules r
        where r.workspace_id = $1
          and (
            r.space_id is null
            or exists (
              select 1 from grants g
               where g.workspace_id = r.workspace_id
                 and g.subject = $2
                 and g.object = any(array['workspace:' || r.workspace_id, 'space:' || r.space_id])
                 and g.relation = any(array['viewer','commenter','approver','editor','publisher','owner'])
                 and (g.expires_at is null or g.expires_at > now())
            )
          )
        order by r.created_at desc`,
      [wsId, subject],
    );
    return { rules: res.rows.map(toRuleView) };
  },
});

async function assertScheduleAllowed(
  c: PoolClient, workspaceId: string, trigger: AutomationTriggerType, action: AutomationActionType,
) {
  if (trigger !== "schedule" || action !== "dispatch_agent") return;
  await lockWorkspaceSetting(c, workspaceId, "scheduled_dispatch_enabled");
  const result = await c.query<{ scheduled_dispatch_enabled: boolean }>(
    "select scheduled_dispatch_enabled from workspaces where id = $1", [workspaceId],
  );
  if (result.rows[0]?.scheduled_dispatch_enabled === false) {
    throw new AppError("conflict", "Scheduled agent dispatch is disabled in this workspace");
  }
}

export const automationCreate = defineOp({
  name: "automation.create",
  title: "创建自动化规则",
  description:
    "创建一条站内声明式自动化规则（支持事件过滤 DSL、定时 Cron 或手动触发；动作支持设置属性、修改审阅状态、模板建页、派发 Agent 任务或调用 Webhook）。仅人类可配置。",
  input: z.object({
    name: z.string().trim().min(1).max(120),
    description: z.string().trim().max(500).default(""),
    spaceId: z.string().min(1).optional(),
    triggerType: TriggerTypeSchema,
    filterDsl: z.string().max(1000).default(""),
    cronExpr: z.string().max(100).nullable().optional(),
    actionType: ActionTypeSchema,
    actionConfig: z.record(z.string(), z.unknown()).default({}),
    enabled: z.boolean().default(true),
  }),
  output: z.object({
    rule: AutomationRuleViewSchema,
  }),
  relation: "editor",
  target: (input, ctx) =>
    input.spaceId
      ? { type: "space", id: input.spaceId }
      : { type: "workspace", id: ctx.principal.workspace_id },
  baseRisk: 2,
  reversible: true,
  mcp: false,
  humanOnly: true,
  async execute(input, ctx, c) {
    const wsId = ctx.principal.workspace_id;
    const trimmedDsl = input.filterDsl.trim();
    compileWebhookFilter(trimmedDsl);
    const cron = input.cronExpr?.trim() || null;
    if (input.enabled) await assertScheduleAllowed(c, wsId, input.triggerType, input.actionType);
    const nextRun = scheduleNext(input.triggerType, cron, input.enabled);
    await assertActionAccess(c, ctx, input.actionType, input.actionConfig, input.spaceId ?? null);
    await validateActionConfig(input.actionType, input.actionConfig);

    if (input.spaceId) {
      const sp = await c.query<{ id: string }>(
        "select id from spaces where id = $1 and workspace_id = $2",
        [input.spaceId, wsId],
      );
      if (!sp.rows[0]) throw new AppError("not_found", "目标空间不存在");
    }

    const id = ulid();
    const res = await c.query<AutomationRuleRow>(
      `insert into automation_rules
        (id, workspace_id, space_id, name, description, enabled, trigger_type, filter_dsl, cron_expr, action_type, action_config, created_by, execution_principal_id, next_run_at)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12,$12,$13)
       returning *`,
      [
        id,
        wsId,
        input.spaceId ?? null,
        input.name,
        input.description,
        input.enabled,
        input.triggerType,
        trimmedDsl,
        cron,
        input.actionType,
        JSON.stringify(input.actionConfig),
        ctx.principal.id,
        nextRun,
      ],
    );
    const row = res.rows[0]!;

    await recordChange(c, ctx, {
      op: "automation.create",
      riskClass: 2,
      nodeId: null,
      payload: {
        ruleId: id,
        spaceId: input.spaceId ?? null,
        name: input.name,
        triggerType: input.triggerType,
        filterDsl: trimmedDsl,
        actionType: input.actionType,
        enabled: input.enabled,
      },
      inverse: null,
    });

    return { rule: toRuleView(row) };
  },
});

export const automationUpdate = defineOp({
  name: "automation.update",
  title: "更新自动化规则",
  description: "修改自动化规则名称、启停状态、过滤 DSL、Cron 表达式或执行动作配置。",
  input: z.object({
    ruleId: z.string().min(1),
    name: z.string().trim().min(1).max(120).optional(),
    description: z.string().trim().max(500).optional(),
    enabled: z.boolean().optional(),
    filterDsl: z.string().max(1000).optional(),
    cronExpr: z.string().max(100).nullable().optional(),
    actionType: ActionTypeSchema.optional(),
    actionConfig: z.record(z.string(), z.unknown()).optional(),
  }),
  output: z.object({
    rule: AutomationRuleViewSchema,
  }),
  relation: "editor",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id, anyScope: true }),
  baseRisk: 2,
  reversible: true,
  mcp: false,
  humanOnly: true,
  async execute(input, ctx, c) {
    const wsId = ctx.principal.workspace_id;
    const curRes = await c.query<AutomationRuleRow>(
      "select * from automation_rules where id = $1 and workspace_id = $2 for update",
      [input.ruleId, wsId],
    );
    const cur = curRes.rows[0];
    if (!cur) throw new AppError("not_found", "自动化规则不存在");

    await assertDelegatedAccess(
      c,
      ctx.principal,
      ctx.actByPrincipal,
      "editor",
      cur.space_id ? { type: "space", id: cur.space_id } : { type: "workspace", id: wsId },
    );

    const nextDsl = input.filterDsl !== undefined ? input.filterDsl.trim() : cur.filter_dsl;
    if (input.filterDsl !== undefined) {
      compileWebhookFilter(nextDsl);
    }
    const nextCron =
      input.cronExpr !== undefined ? (input.cronExpr?.trim() || null) : cur.cron_expr;
    const nextActionType = input.actionType ?? cur.action_type;
    const nextActionConfig = input.actionConfig ?? cur.action_config ?? {};
    const executionChanged = input.name !== undefined || input.actionType !== undefined || input.actionConfig !== undefined ||
      input.filterDsl !== undefined || input.cronExpr !== undefined || input.enabled === true;
    if (executionChanged) {
      await assertActionAccess(c, ctx, nextActionType, nextActionConfig, cur.space_id);
      await validateActionConfig(nextActionType, nextActionConfig);
    }

    const enabled = input.enabled ?? cur.enabled;
    if (enabled) await assertScheduleAllowed(c, wsId, cur.trigger_type, nextActionType);
    const nextRun = input.enabled !== undefined || input.cronExpr !== undefined
      ? scheduleNext(cur.trigger_type, nextCron, enabled) : cur.next_run_at;
    const updated = await c.query<AutomationRuleRow>(
      `update automation_rules
          set name = $3,
              description = $4,
              enabled = $5,
              filter_dsl = $6,
              cron_expr = $7,
              action_type = $8,
              action_config = $9::jsonb,
              execution_principal_id = $10,
              next_run_at = $11,
              updated_at = now()
        where id = $1 and workspace_id = $2
        returning *`,
      [
        cur.id,
        wsId,
        input.name ?? cur.name,
        input.description ?? cur.description,
        input.enabled ?? cur.enabled,
        nextDsl,
        nextCron,
        nextActionType,
        JSON.stringify(nextActionConfig),
        executionChanged ? ctx.principal.id : cur.execution_principal_id,
        nextRun,
      ],
    );

    await recordChange(c, ctx, {
      op: "automation.update",
      riskClass: 2,
      nodeId: null,
      payload: {
        ruleId: cur.id,
        spaceId: cur.space_id,
        name: input.name ?? cur.name,
        enabled: input.enabled ?? cur.enabled,
        actionType: nextActionType,
      },
      inverse: null,
    });

    return { rule: toRuleView(updated.rows[0]!) };
  },
});

export const automationDelete = defineOp({
  name: "automation.delete",
  title: "删除自动化规则",
  description: "删除一条自动化规则及其运行历史。",
  input: z.object({
    ruleId: z.string().min(1),
  }),
  output: z.object({
    deleted: z.boolean(),
  }),
  relation: "editor",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id, anyScope: true }),
  baseRisk: 2,
  reversible: true,
  mcp: false,
  humanOnly: true,
  async execute(input, ctx, c) {
    const wsId = ctx.principal.workspace_id;
    const curRes = await c.query<AutomationRuleRow>(
      "select * from automation_rules where id = $1 and workspace_id = $2",
      [input.ruleId, wsId],
    );
    const cur = curRes.rows[0];
    if (!cur) throw new AppError("not_found", "自动化规则不存在");

    await assertAccess(
      c,
      ctx.principal,
      "editor",
      cur.space_id ? { type: "space", id: cur.space_id } : { type: "workspace", id: wsId },
    );

    await c.query("delete from automation_rules where id = $1 and workspace_id = $2", [
      cur.id,
      wsId,
    ]);

    await recordChange(c, ctx, {
      op: "automation.delete",
      riskClass: 2,
      nodeId: null,
      payload: { ruleId: cur.id, spaceId: cur.space_id, name: cur.name },
      inverse: null,
    });

    return { deleted: true };
  },
});

type AutomationExecutionContext = OpContext & { scheduled?: boolean };

export const automationRun = defineOp({
  name: "automation.run",
  title: "运行自动化规则",
  description:
    "立即执行指定自动化规则的动作（设置节点属性、更新审阅状态、按模板建页、向 Agent 派发任务或发送 Webhook），并写入 automation_runs 运行日志。",
  input: z.object({
    ruleId: z.string().min(1),
    targetNodeId: z.string().min(1).optional(),
    triggerEventId: z.string().min(1).optional(),
  }),
  output: z.object({
    run: AutomationRunViewSchema,
  }),
  relation: "editor",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id, anyScope: true }),
  baseRisk: 2,
  reversible: true,
  mcp: false,
  humanOnly: true,
  async execute(input, ctx, c) {
    const wsId = ctx.principal.workspace_id;
    const scheduled = (ctx as AutomationExecutionContext).scheduled === true;
    const automatic = scheduled || ctx.automationDepth !== undefined;
    if (!automatic && input.triggerEventId) {
      throw new AppError("bad_request", "触发事件 ID 由 Worker 指定");
    }
    const ruleRes = await c.query<AutomationRuleRow>(
      `select * from automation_rules where id = $1 and workspace_id = $2
       ${scheduled ? "and enabled and trigger_type = 'schedule' and next_run_at <= now() for update skip locked" : "for update"}`,
      [input.ruleId, wsId],
    );
    const rule = ruleRes.rows[0];
    if (!rule) throw new AppError("not_found", "自动化规则不存在");
    if (scheduled && rule.action_type === "dispatch_agent") {
      try {
        await assertScheduleAllowed(c, wsId, rule.trigger_type, rule.action_type);
      } catch (error) {
        if (!(error instanceof AppError) || error.code !== "conflict") throw error;
        throw new AppError("not_found", "Scheduled agent dispatch is disabled in this workspace");
      }
    }

    if (automatic && (!rule.enabled || ctx.principal.id !== rule.execution_principal_id)) {
      throw new AppError("conflict", "自动化规则的执行身份已变更");
    }
    await assertDelegatedAccess(
      c,
      ctx.principal,
      ctx.actByPrincipal,
      "editor",
      rule.space_id ? { type: "space", id: rule.space_id } : { type: "workspace", id: wsId },
    );

    if (!ctx.runOp) {
      throw new AppError("internal", "缺少内部操作执行器 runOp");
    }

    const cfg =
      rule.action_config && typeof rule.action_config === "object" && !Array.isArray(rule.action_config)
        ? rule.action_config
        : {};
    const runId = ulid();
    const triggerEventId = input.triggerEventId ?? null;

    let status: "pending" | "success" | "failed" | "skipped" = "success";
    let webhook: { targetUrl: string; allowLocal: boolean } | null = null;
    const existing = input.triggerEventId ? await c.query<AutomationRunRow>(
      "select * from automation_runs where rule_id = $1 and trigger_event_id = $2", [rule.id, triggerEventId],
    ) : null;
    if (existing?.rows[0]?.status === "failed") {
      await c.query("delete from automation_runs where id = $1", [existing.rows[0].id]);
    } else if (existing?.rows[0]) {
      ctx.audit.audited = true;
      return { run: toRunView({ ...existing.rows[0], rule_name: rule.name }) };
    }

    let summary = "";
    let errorMsg: string | null = null;

    // 递增递归深度，避免动作产生的 outbox 事件再次循环触发自动化
    const prevDepth = ctx.automationDepth;
    ctx.automationDepth = (prevDepth ?? 0) + 1;

    await c.query("savepoint syno_automation_action");
    try {
      switch (rule.action_type) {
        case "set_prop": {
          const nodeId =
            input.targetNodeId ?? nonEmptyStr(cfg["targetNodeId"]) ?? nonEmptyStr(cfg["nodeId"]);
          if (!nodeId) {
            throw new AppError("bad_request", "set_prop 自动化缺少目标节点 targetNodeId");
          }
          let propsPatch: Record<string, unknown> | null = null;
          if (cfg["props"] && typeof cfg["props"] === "object" && !Array.isArray(cfg["props"])) {
            propsPatch = cfg["props"] as Record<string, unknown>;
          } else {
            const key = nonEmptyStr(cfg["key"]);
            if (key) {
              propsPatch = { [key]: cfg["value"] ?? null };
            }
          }
          if (!propsPatch || Object.keys(propsPatch).length === 0) {
            throw new AppError("bad_request", "set_prop 自动化未配置有效的 props 或 key/value");
          }
          await ctx.runOp("node.updateProps", { nodeId, props: propsPatch }, ctx, c);
          summary = `已更新节点 ${nodeId} 属性（${Object.keys(propsPatch).join(", ")}）`;
          break;
        }
        case "set_review_state": {
          const nodeId =
            input.targetNodeId ?? nonEmptyStr(cfg["targetNodeId"]) ?? nonEmptyStr(cfg["nodeId"]);
          if (!nodeId) {
            throw new AppError("bad_request", "set_review_state 自动化缺少目标节点 targetNodeId");
          }
          const reviewState = nonEmptyStr(cfg["reviewState"]) ?? "reviewed";
          await ctx.runOp(
            "node.setReviewState",
            {
              nodeId,
              reviewState,
              ...(cfg["reviewDueAt"] !== undefined ? { reviewDueAt: cfg["reviewDueAt"] } : {}),
            },
            ctx,
            c,
          );
          summary = `已将节点 ${nodeId} 审阅状态设为 ${reviewState}`;
          break;
        }
        case "create_from_template": {
          const templateId = nonEmptyStr(cfg["templateId"]);
          if (!templateId) {
            throw new AppError("bad_request", "create_from_template 自动化缺少 templateId");
          }
          let spaceId = nonEmptyStr(cfg["spaceId"]) ?? rule.space_id;
          if (!spaceId && input.targetNodeId) {
            const nRes = await c.query<{ space_id: string }>(
              "select space_id from nodes where id = $1 and workspace_id = $2 and deleted_at is null",
              [input.targetNodeId, wsId],
            );
            spaceId = nRes.rows[0]?.space_id ?? null;
          }
          if (!spaceId) {
            throw new AppError("bad_request", "create_from_template 自动化缺少目标 spaceId");
          }
          const rawVars =
            cfg["variables"] && typeof cfg["variables"] === "object" && !Array.isArray(cfg["variables"])
              ? (cfg["variables"] as Record<string, unknown>)
              : {};
          const variables: Record<string, string> = {};
          for (const [k, v] of Object.entries(rawVars)) {
            if (v !== undefined && v !== null) variables[k] = String(v);
          }
          const created = (await ctx.runOp(
            "template.instantiate",
            {
              templateId,
              spaceId,
              ...(nonEmptyStr(cfg["parentId"]) ? { parentId: nonEmptyStr(cfg["parentId"])! } : {}),
              ...(nonEmptyStr(cfg["title"]) ? { title: nonEmptyStr(cfg["title"])! } : {}),
              variables,
            },
            ctx,
            c,
          )) as { node: { id: string; title: string } };
          summary = `已从模板创建页面「${created.node.title || "无标题"}」(${created.node.id})`;
          break;
        }
        case "dispatch_agent": {
          const agentId = nonEmptyStr(cfg["agentId"]);
          if (!agentId) {
            throw new AppError("bad_request", "dispatch_agent 自动化缺少 agentId");
          }
          const instruction =
            nonEmptyStr(cfg["instruction"]) ??
            nonEmptyStr(cfg["instructions"]) ??
            nonEmptyStr(cfg["prompt"]) ??
            `执行自动化规则「${rule.name}」`;
          const nodeId =
            input.targetNodeId ?? nonEmptyStr(cfg["nodeId"]) ?? nonEmptyStr(cfg["targetNodeId"]);
          const spaceId = nonEmptyStr(cfg["spaceId"]) ?? rule.space_id;
          const dispatched = (await ctx.runOp(
            "agent.dispatchTask",
            {
              agentId,
              title: nonEmptyStr(cfg["title"]) ?? `自动化：${rule.name}`,
              instruction,
              ...(nodeId ? { nodeId } : {}),
              ...(spaceId && !nodeId ? { spaceId } : {}),
            },
            ctx,
            c,
          )) as { taskId: string; agentHandle: string };
          summary = `已向 Agent @${dispatched.agentHandle} 派发任务 ${dispatched.taskId}`;
          break;
        }
        case "webhook": {
          const targetUrl = nonEmptyStr(cfg["targetUrl"]);
          if (!targetUrl) {
            throw new AppError("bad_request", "webhook 自动化缺少 targetUrl");
          }
          const allowLocal = Boolean(cfg["allowLocal"]);
          await validateWebhookTargetUrl(targetUrl, allowLocal);
          webhook = { targetUrl, allowLocal };
          status = "pending";
          summary = `待投递 Webhook 至 ${targetUrl}`;
          break;
        }
      }
      await c.query("release savepoint syno_automation_action");
    } catch (err: unknown) {
      await c.query("rollback to savepoint syno_automation_action");
      await c.query("release savepoint syno_automation_action");
      status = "failed";
      errorMsg = err instanceof Error ? err.message : "自动化动作执行失败";
      summary = `执行失败：${errorMsg}`;
    } finally {
      ctx.automationDepth = prevDepth;
    }

    const runRes = await c.query<AutomationRunRow>(
      `insert into automation_runs
        (id, workspace_id, rule_id, trigger_event_id, status, summary, error)
       values ($1,$2,$3,$4,$5,$6,$7)
       returning *`,
      [runId, wsId, rule.id, triggerEventId, status, summary, errorMsg],
    );
    await c.query(
      "update automation_rules set last_run_at = now(), next_run_at = $3 where id = $1 and workspace_id = $2",
      [rule.id, wsId, scheduled ? scheduleNext(rule.trigger_type, rule.cron_expr, true) : rule.next_run_at],
    );

    const change = await recordChange(c, ctx, {
      op: "automation.run",
      riskClass: 2,
      nodeId: input.targetNodeId ?? null,
      payload: {
        ruleId: rule.id,
        spaceId: rule.space_id,
        ruleName: rule.name,
        runId,
        actionType: rule.action_type,
        triggerEventId,
        status,
        summary,
      },
      inverse: null,
    });

    if (webhook && status === "pending") {
      await c.query(
        `insert into outbox_events (id, workspace_id, change_id, op, risk_class, actor_id, actor_kind, payload)
         values ($1,$2,$3,'automation.webhook.delivery',2,$4,$5,$6::jsonb)`,
        [ulid(), wsId, change.id, ctx.principal.id, ctx.principal.kind, JSON.stringify({ ...webhook,
          body: { type: "syno.automation", workspaceId: wsId, ruleId: rule.id, ruleName: rule.name,
            runId, triggerEventId, targetNodeId: input.targetNodeId ?? null, triggeredBy: ctx.principal.id,
            occurredAt: new Date().toISOString() },
        })],
      );
    }
    return { run: toRunView({ ...runRes.rows[0]!, rule_name: rule.name }) };
  },
});

export const automationListRuns = defineOp({
  name: "automation.listRuns",
  title: "查询自动化运行记录",
  description: "查看工作空间或指定自动化规则最近的执行历史与结果摘要。",
  input: z.object({
    ruleId: z.string().min(1).optional(),
    limit: z.number().int().min(1).max(100).default(30),
  }),
  output: z.object({
    runs: z.array(AutomationRunViewSchema),
  }),
  relation: "viewer",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id, anyScope: true }),
  baseRisk: 0,
  reversible: true,
  mcp: false,
  async execute(input, ctx, c) {
    const wsId = ctx.principal.workspace_id;
    const subject = subjectOf(ctx.principal.id);
    const params: unknown[] = [wsId, subject];
    let ruleFilterSql = "";
    if (input.ruleId) {
      params.push(input.ruleId);
      ruleFilterSql = `and ar.rule_id = $${params.length}`;
    }
    params.push(input.limit);
    const limitIdx = params.length;

    const res = await c.query<AutomationRunRow>(
      `select ar.id, ar.workspace_id, ar.rule_id, r.name as rule_name,
              ar.trigger_event_id, ar.status, ar.summary, ar.error, ar.created_at
         from automation_runs ar
         join automation_rules r on r.id = ar.rule_id
        where ar.workspace_id = $1
          ${ruleFilterSql}
          and (
            r.space_id is null
            or exists (
              select 1 from grants g
               where g.workspace_id = r.workspace_id
                 and g.subject = $2
                 and g.object = any(array['workspace:' || r.workspace_id, 'space:' || r.space_id])
                 and g.relation = any(array['viewer','commenter','approver','editor','publisher','owner'])
                 and (g.expires_at is null or g.expires_at > now())
            )
          )
        order by ar.created_at desc
        limit $${limitIdx}`,
      params,
    );

    return { runs: res.rows.map(toRunView) };
  },
});

export interface OutboxAutomationEvent {
  id: string;
  workspaceId: string;
  op: string;
  changeStatus: string;
  riskClass: number;
  actorId: string;
  actorKind: string;
  spaceId: string | null;
  nodeId: string | null;
  nodeType: string | null;
  nodeTitle?: string | null;
  payload?: Record<string, unknown>;
}

export interface AutomationRegistryExecutor {
  execute(name: string, rawInput: unknown, ctx: OpContext): Promise<unknown>;
}

const MAX_AUTOMATION_RECURSION_DEPTH = 1;
async function queueCriticReview(c: PoolClient, pool: Pool, event: OutboxAutomationEvent) {
  const proposalId = nonEmptyStr(event.payload?.proposalId);
  if (!proposalId) return;
  const result = await c.query<PrincipalRow & { critic_owner: string; author_id: string }>(
    `select agent.*, agent.owner_id as critic_owner, p.author_id from proposals p
       join workspaces w on w.id = p.workspace_id
       left join spaces s on s.id = $3 and s.workspace_id = w.id
       join principals agent on agent.id = coalesce(s.critic_agent_id, w.critic_agent_id)
      where p.id = $1 and p.workspace_id = $2 and p.status = 'open' and agent.id <> p.author_id
        and agent.workspace_id = w.id and agent.kind = 'agent' and agent.status = 'active'
        and agent.agent_kind = 'critic' and agent.owner_id is not null`, [proposalId, event.workspaceId, event.spaceId],
  );
  const agent = result.rows[0];
  if (!agent) return;
  const targets = await c.query<{ node_id: string | null; payload: Record<string, unknown> }>(
    "select node_id, payload from changes where proposal_id = $1 and status = 'pending_approval'", [proposalId],
  );
  for (const change of targets.rows) {
    const nodeId = change.node_id ?? nonEmptyStr(change.payload.nodeId) ?? nonEmptyStr(change.payload.recordId) ??
      nonEmptyStr(change.payload.collectionId) ?? nonEmptyStr(change.payload.parentId);
    if (nodeId) {
      const access = await resolveNodeAccessSummary(c, agent, nodeId);
      if (!access.canView || access.canEdit) return;
      continue;
    }
    const spaceId = nonEmptyStr(change.payload.spaceId) ?? event.spaceId;
    const target = spaceId ? { type: "space" as const, id: spaceId } : { type: "workspace" as const, id: event.workspaceId };
    try {
      await assertAccess(c, agent, "viewer", target);
    } catch (error) {
      if (error instanceof AppError && error.code === "forbidden") return;
      throw error;
    }
    try {
      await assertAccess(c, agent, "editor", target);
      return;
    } catch (error) {
      if (!(error instanceof AppError) || error.code !== "forbidden") throw error;
    }
  }
  const owner = (await c.query<PrincipalRow>(
    "select * from principals where id = $1 and workspace_id = $2 and status = 'active'",
    [agent.critic_owner, event.workspaceId],
  )).rows[0];
  if (!owner) return;
  const taskId = ulid();
  const title = "提案初审";
  const instruction = `审阅提案 ${proposalId} 并调用 proposal.annotateReview 追加初审意见。`;
  const scopeGrant = { relation: "viewer", proposalId };
  const task = await c.query(
    `insert into agent_tasks
       (id, workspace_id, assignee_agent_id, delegated_by_principal_id, space_id, title, instructions, scope_grant, review_proposal_id)
     values ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9) on conflict do nothing returning id`,
    [taskId, event.workspaceId, agent.id, owner.id, event.spaceId, title, instruction, JSON.stringify(scopeGrant), proposalId],
  );
  if (!task.rowCount) return;
  await recordChange(c, { principal: owner, credentialId: null, sessionId: null, pool, traceId: ulid(),
    audit: { audited: false }, automationDepth: 1 }, {
    op: "agent.dispatchTask", riskClass: 1, nodeId: null,
    payload: { taskId, agentId: agent.id, agentName: agent.display_name, agentHandle: agent.handle,
      title, instruction, proposalId, spaceId: event.spaceId, scopeGrant, parentTaskId: null, delegationDepth: 0 },
    inverse: { kind: "agent.cancelTask", taskId },
  });

}

/** Handles outbox events, or claims due schedules when called without an event. */
export async function evaluateAutomationsForOutboxEvent(
  pool: Pool,
  registry: AutomationRegistryExecutor,
  event: OutboxAutomationEvent | null,
  depth = 0,
): Promise<{ matched: number; executed: number; skipped: number; failed: number }> {
  const report = { matched: 0, executed: 0, skipped: 0, failed: 0 };
  if (event?.op === "proposal.review_requested") {
    await withWorkspaceClient(pool, event.workspaceId, async (c) => {
      await queueCriticReview(c, pool, event);
    });
    return report;
  }
  if (event && (event.op.startsWith("automation.") || event.op.startsWith("webhook.") ||
      depth >= MAX_AUTOMATION_RECURSION_DEPTH || Number(event.payload?.__automationDepth ?? 0) >= MAX_AUTOMATION_RECURSION_DEPTH)) {
    return report;
  }
  const rules = event
    ? await withReadClient(pool, event.workspaceId, (c) => c.query<AutomationRuleRow>(
        `select r.* from automation_rules r where r.workspace_id = $1 and r.enabled and r.trigger_type = 'event'
          and (r.space_id is null or r.space_id = $2)
          and not exists (select 1 from automation_runs a where a.rule_id = r.id and a.trigger_event_id = $3 and a.status <> 'failed')
          order by r.created_at, r.id`, [event.workspaceId, event.spaceId, event.id],
      ))
    : await withSystemRead(pool, (c) => c.query<AutomationRuleRow>(
          `select r.* from automation_rules r join workspaces w on w.id = r.workspace_id
            where r.enabled and r.trigger_type = 'schedule' and r.next_run_at <= now()
              and (w.scheduled_dispatch_enabled or r.action_type <> 'dispatch_agent')
            order by r.next_run_at, r.id limit 50`,
      ));
  const failures: unknown[] = [];
  for (const rule of rules.rows) {
    if (event && !matchesWebhookFilter(compileWebhookFilter(rule.filter_dsl), event)) continue;
    report.matched++;
    const principal = (await withReadClient(pool, rule.workspace_id, (c) => c.query<PrincipalRow>(
      "select * from principals where id = $1 and workspace_id = $2 and status = 'active' and kind = 'human'",
      [rule.execution_principal_id, rule.workspace_id],
    ))).rows[0];
    if (!principal) {
      report.skipped++;
      if (!event) {
        await withWorkspaceClient(pool, rule.workspace_id, async (c) => {
          await c.query("update automation_rules set next_run_at = $2 where id = $1 and next_run_at = $3 and execution_principal_id = $4",
            [rule.id, scheduleNext(rule.trigger_type, rule.cron_expr, true), rule.next_run_at, rule.execution_principal_id]);
        });
      }
      continue;
    }
    const ctx: AutomationExecutionContext = {
      principal, credentialId: null, sessionId: null, pool, traceId: ulid(), audit: { audited: false },
      automationDepth: depth + 1, scheduled: event === null,
    };
    try {
      const out = (await registry.execute("automation.run", {
        ruleId: rule.id, targetNodeId: event?.nodeId ?? undefined, triggerEventId: event?.id,
      }, ctx)) as { run: AutomationRunView };
      if (out.run.status === "failed") {
        if (event) throw new Error(out.run.error ?? "自动化规则执行失败");
        report.failed++;
      } else {
        report.executed++;
      }
    } catch (error) {
      if (!event && error instanceof AppError) {
        if (error.code === "not_found") continue;
        if (error.code === "forbidden") {
          await withWorkspaceClient(pool, rule.workspace_id, async (c) => {
            const advanced = await c.query(
              `update automation_rules set last_run_at = now(), next_run_at = $2
                where id = $1 and enabled and next_run_at = $3 and execution_principal_id = $4 returning id`,
              [rule.id, scheduleNext(rule.trigger_type, rule.cron_expr, true), rule.next_run_at, rule.execution_principal_id],
            );
            if (!advanced.rowCount) return;
            await c.query(`insert into automation_runs (id,workspace_id,rule_id,status,summary,error)
              values ($1,$2,$3,'failed',$4,$4)`, [ulid(), rule.workspace_id, rule.id, error.message]);
          });
          report.failed++;
          continue;
        }
      }
      report.failed++;
      failures.push(error);
    }
  }
  if (failures.length > 0) throw new AggregateError(failures, "自动化执行失败，保留重试");
  return report;
}
