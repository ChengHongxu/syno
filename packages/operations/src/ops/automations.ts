/**
 * Phase 3 站内声明式自动化规则与执行引擎（automation_rules / automation_runs）。
 *
 * 复用与 Webhook 相同的过滤 DSL（compileWebhookFilter / matchesWebhookFilter），
 * 所有动作通过 OperationRegistry / ctx.runOp 执行，严格遵守 Zanzibar ACL、风险治理与 hash 链审计。
 */
import type { Pool } from "pg";
import { z } from "zod";
import { AppError, ulid } from "@syno/shared";
import type { PrincipalRow } from "@syno/db";
import { defineOp, type OpContext } from "../types.js";
import { recordChange } from "../audit.js";
import { assertAccess, subjectOf } from "../policy.js";
import {
  compileWebhookFilter,
  describeWebhookFilter,
  matchesWebhookFilter,
} from "../webhook-filter.js";
import { readResponseExcerpt, validateWebhookTargetUrl } from "../webhook-dispatch.js";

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
  status: "success" | "failed" | "skipped";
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
  status: "success" | "failed" | "skipped";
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
  status: z.enum(["success", "failed", "skipped"]),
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

function validateCronExpr(cronExpr: string | null | undefined): string | null {
  if (!cronExpr || !cronExpr.trim()) return null;
  const trimmed = cronExpr.trim();
  const fields = trimmed.split(/\s+/);
  if (fields.length !== 5 || fields.some((f) => !/^[0-9*,/-]+$/.test(f))) {
    throw new AppError("bad_request", `无效的 5 段 Cron 表达式: "${cronExpr}"`);
  }
  return trimmed;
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
    const cron = validateCronExpr(input.cronExpr);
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
        (id, workspace_id, space_id, name, description, enabled, trigger_type, filter_dsl, cron_expr, action_type, action_config, created_by)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12)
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

    const nextDsl = input.filterDsl !== undefined ? input.filterDsl.trim() : cur.filter_dsl;
    if (input.filterDsl !== undefined) {
      compileWebhookFilter(nextDsl);
    }
    const nextCron =
      input.cronExpr !== undefined ? validateCronExpr(input.cronExpr) : cur.cron_expr;
    const nextActionType = input.actionType ?? cur.action_type;
    const nextActionConfig = input.actionConfig ?? cur.action_config ?? {};
    if (input.actionType !== undefined || input.actionConfig !== undefined) {
      await validateActionConfig(nextActionType, nextActionConfig);
    }

    const updated = await c.query<AutomationRuleRow>(
      `update automation_rules
          set name = $3,
              description = $4,
              enabled = $5,
              filter_dsl = $6,
              cron_expr = $7,
              action_type = $8,
              action_config = $9::jsonb,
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
      ],
    );

    await recordChange(c, ctx, {
      op: "automation.update",
      riskClass: 2,
      nodeId: null,
      payload: {
        ruleId: cur.id,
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
      payload: { ruleId: cur.id, name: cur.name },
      inverse: null,
    });

    return { deleted: true };
  },
});

interface PendingAutomationWebhook {
  runId: string;
  ruleId: string;
  ruleName: string;
  targetUrl: string;
  allowLocal: boolean;
  payload: Record<string, unknown>;
}

const pendingWebhookDeliveries = new Map<string, PendingAutomationWebhook>();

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
    const ruleRes = await c.query<AutomationRuleRow>(
      "select * from automation_rules where id = $1 and workspace_id = $2",
      [input.ruleId, wsId],
    );
    const rule = ruleRes.rows[0];
    if (!rule) throw new AppError("not_found", "自动化规则不存在");

    await assertAccess(
      c,
      ctx.principal,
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

    let status: "success" | "failed" | "skipped" = "success";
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
          pendingWebhookDeliveries.set(runId, {
            runId,
            ruleId: rule.id,
            ruleName: rule.name,
            targetUrl,
            allowLocal,
            payload: {
              type: "syno.automation",
              workspaceId: wsId,
              ruleId: rule.id,
              ruleName: rule.name,
              runId,
              triggerEventId,
              targetNodeId: input.targetNodeId ?? null,
              triggeredBy: ctx.principal.id,
              occurredAt: new Date().toISOString(),
            },
          });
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
      "update automation_rules set last_run_at = now(), updated_at = now() where id = $1 and workspace_id = $2",
      [rule.id, wsId],
    );

    await recordChange(c, ctx, {
      op: "automation.run",
      riskClass: 2,
      nodeId: input.targetNodeId ?? null,
      payload: {
        ruleId: rule.id,
        ruleName: rule.name,
        runId,
        actionType: rule.action_type,
        triggerEventId,
        status,
        summary,
      },
      inverse: null,
    });

    return {
      run: toRunView({ ...runRes.rows[0]!, rule_name: rule.name }),
    };
  },
  async afterCommit(_input, txResult, ctx) {
    const pending = pendingWebhookDeliveries.get(txResult.run.id);
    if (!pending) return txResult;
    pendingWebhookDeliveries.delete(txResult.run.id);

    let nextStatus: "success" | "failed" = "success";
    let nextSummary = "";
    let nextError: string | null = null;
    try {
      await validateWebhookTargetUrl(pending.targetUrl, pending.allowLocal, { resolveDns: true });
      const res = await fetch(pending.targetUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json; charset=utf-8",
          "user-agent": "Syno-Automation/0.1",
          "x-syno-automation-rule": pending.ruleId,
          "x-syno-automation-run": pending.runId,
        },
        body: JSON.stringify(pending.payload),
        redirect: "error",
        signal: AbortSignal.timeout(5000),
      });
      const excerpt = await readResponseExcerpt(res, 16_384, 200);
      if (res.status >= 200 && res.status < 300) {
        nextStatus = "success";
        nextSummary = `Webhook 投递成功（HTTP ${res.status}）${excerpt ? `：${excerpt.slice(0, 80)}` : ""}`;
      } else {
        nextStatus = "failed";
        nextError = `Webhook 远端返回 HTTP ${res.status}`;
        nextSummary = nextError;
      }
    } catch (err: unknown) {
      nextStatus = "failed";
      nextError = err instanceof Error ? err.message : "Webhook 网络投递失败";
      nextSummary = `Webhook 投递失败：${nextError}`;
    }

    await ctx.pool.query(
      `update automation_runs
          set status = $2, summary = $3, error = $4
        where id = $1 and workspace_id = $5`,
      [pending.runId, nextStatus, nextSummary, nextError, ctx.principal.workspace_id],
    );

    return {
      run: {
        ...txResult.run,
        status: nextStatus,
        summary: nextSummary,
        error: nextError,
      },
    };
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
const activeEventGuards = new Set<string>();

/**
 * Outbox 事件驱动自动化求值器（由服务端 Outbox 刷盘时调用）。
 *
 * 防环保护：
 * 1. 自动跳过 automation.* 与 webhook.* 管理/执行事件；
 * 2. 检查 depth 与 payload.__automationDepth，严格限制最大递归深度；
 * 3. 对同一 (workspaceId, eventId) 去重，防止并发重入。
 */
export async function evaluateAutomationsForOutboxEvent(
  pool: Pool,
  registry: AutomationRegistryExecutor,
  event: OutboxAutomationEvent,
  depth = 0,
): Promise<{ matched: number; executed: number; skipped: number; failed: number }> {
  if (
    event.op.startsWith("automation.") ||
    event.op.startsWith("webhook.") ||
    depth >= MAX_AUTOMATION_RECURSION_DEPTH
  ) {
    return { matched: 0, executed: 0, skipped: 0, failed: 0 };
  }

  const payloadDepth = Number(event.payload?.["__automationDepth"] ?? 0);
  if (Number.isFinite(payloadDepth) && payloadDepth >= MAX_AUTOMATION_RECURSION_DEPTH) {
    return { matched: 0, executed: 0, skipped: 0, failed: 0 };
  }

  const guardKey = `${event.workspaceId}:${event.id}`;
  if (activeEventGuards.has(guardKey)) {
    return { matched: 0, executed: 0, skipped: 0, failed: 0 };
  }
  activeEventGuards.add(guardKey);

  let matched = 0;
  let executed = 0;
  let skipped = 0;
  let failed = 0;

  try {
    const rulesRes = await pool.query<AutomationRuleRow>(
      `select * from automation_rules
        where workspace_id = $1
          and enabled = true
          and trigger_type = 'event'
        order by created_at asc`,
      [event.workspaceId],
    );
    if (rulesRes.rows.length === 0) {
      return { matched: 0, executed: 0, skipped: 0, failed: 0 };
    }

    for (const rule of rulesRes.rows) {
      if (rule.space_id && rule.space_id !== event.spaceId) {
        continue;
      }
      let hit = false;
      try {
        const ast = compileWebhookFilter(rule.filter_dsl || "");
        hit = matchesWebhookFilter(ast, {
          op: event.op,
          changeStatus: event.changeStatus,
          riskClass: event.riskClass,
          actorId: event.actorId,
          actorKind: event.actorKind,
          spaceId: event.spaceId,
          nodeId: event.nodeId,
          nodeType: event.nodeType,
        });
      } catch {
        continue;
      }
      if (!hit) continue;
      matched++;

      // 防止同一规则针对同一 outbox 事件重复触发
      const dupCheck = await pool.query<{ id: string }>(
        `select id from automation_runs
          where workspace_id = $1 and rule_id = $2 and trigger_event_id = $3
          limit 1`,
        [event.workspaceId, rule.id, event.id],
      );
      if (dupCheck.rows[0]) {
        skipped++;
        continue;
      }

      const creatorRes = await pool.query<PrincipalRow>(
        "select * from principals where id = $1 and workspace_id = $2 and status = 'active' limit 1",
        [rule.created_by, event.workspaceId],
      );
      const creator = creatorRes.rows[0];
      if (!creator || creator.kind !== "human") {
        skipped++;
        await pool.query(
          `insert into automation_runs (id, workspace_id, rule_id, trigger_event_id, status, summary, error)
           values ($1,$2,$3,$4,'skipped','规则创建者已停用或非人类主体，跳过执行',null)`,
          [ulid(), event.workspaceId, rule.id, event.id],
        );
        continue;
      }

      const ctx: OpContext = {
        principal: creator,
        credentialId: null,
        sessionId: null,
        pool,
        traceId: ulid(),
        audit: { audited: false },
        automationDepth: depth + 1,
      };
      try {
        const out = (await registry.execute(
          "automation.run",
          {
            ruleId: rule.id,
            ...(event.nodeId ? { targetNodeId: event.nodeId } : {}),
            triggerEventId: event.id,
          },
          ctx,
        )) as { run?: { status?: string } };
        if (out.run?.status === "failed") {
          failed++;
        } else {
          executed++;
        }
      } catch (err: unknown) {
        failed++;
        const msg = err instanceof Error ? err.message : "自动化触发异常";
        await pool.query(
          `insert into automation_runs (id, workspace_id, rule_id, trigger_event_id, status, summary, error)
           values ($1,$2,$3,$4,'failed',$5,$6)`,
          [ulid(), event.workspaceId, rule.id, event.id, `触发异常：${msg}`, msg],
        );
      }
    }
  } finally {
    activeEventGuards.delete(guardKey);
  }

  return { matched, executed, skipped, failed };
}
