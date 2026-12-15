/**
 * 事件订阅（Webhook）管理与演练操作（docs/developer/architecture.md & docs/agent-integration.md）。
 */
import { z } from "zod";
import { withReadClient, withWorkspaceClient } from "@syno/db";
import { AppError, ulid } from "@syno/shared";
import { defineOp } from "../types.js";
import { recordChange } from "../audit.js";
import {
  describeWebhookFilter,
  matchesWebhookFilter,
  parseWebhookFilterDsl,
  type WebhookFilterAst,
} from "../webhook-filter.js";
import {
  dispatchDelivery,
  generateWebhookSecret,
  maskWebhookSecret,
  processOutboxBatch,
  validateWebhookTargetUrl,
} from "../webhook-dispatch.js";

interface SubscriptionRow {
  id: string;
  workspace_id: string;
  name: string;
  description: string;
  target_url: string;
  signing_secret: string;
  filter_dsl: string;
  filter_ast: WebhookFilterAst;
  enabled: boolean;
  allow_local: boolean;
  created_by: string;
  last_triggered_at: Date | null;
  last_status_code: number | null;
  failure_count: number;
  created_at: Date;
  updated_at: Date;
}

const SubscriptionViewSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  targetUrl: z.string(),
  secretMasked: z.string(),
  filterDsl: z.string(),
  filterSummary: z.string(),
  enabled: z.boolean(),
  allowLocal: z.boolean(),
  createdBy: z.string(),
  lastTriggeredAt: z.string().nullable(),
  lastStatusCode: z.number().nullable(),
  failureCount: z.number(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

function toSubscriptionView(r: SubscriptionRow) {
  const ast =
    r.filter_ast && Object.keys(r.filter_ast).length > 0
      ? r.filter_ast
      : parseWebhookFilterDsl(r.filter_dsl || "");
  return {
    id: r.id,
    name: r.name,
    description: r.description,
    targetUrl: r.target_url,
    secretMasked: maskWebhookSecret(r.signing_secret),
    filterDsl: r.filter_dsl,
    filterSummary: describeWebhookFilter(ast),
    enabled: r.enabled,
    allowLocal: r.allow_local,
    createdBy: r.created_by,
    lastTriggeredAt: r.last_triggered_at?.toISOString() ?? null,
    lastStatusCode: r.last_status_code,
    failureCount: r.failure_count,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
  };
}

export const webhookList = defineOp({
  name: "webhook.list",
  title: "列出事件订阅",
  description: "列出当前工作空间的全部 Webhook 事件订阅与待处理 Outbox 队列计数。",
  input: z.object({}),
  output: z.object({
    subscriptions: z.array(SubscriptionViewSchema),
    pendingOutboxCount: z.number(),
  }),
  relation: "owner",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id }),
  baseRisk: 0,
  reversible: true,
  mcp: false,
  humanOnly: true,
  async execute(_input, ctx, c) {
    const rows = await c.query<SubscriptionRow>(
      `select * from webhook_subscriptions
        where workspace_id = $1
        order by created_at desc`,
      [ctx.principal.workspace_id],
    );
    const pending = await c.query<{ cnt: string }>(
      `select count(*)::text as cnt from outbox_events
        where workspace_id = $1 and status = 'pending'`,
      [ctx.principal.workspace_id],
    );
    return {
      subscriptions: rows.rows.map(toSubscriptionView),
      pendingOutboxCount: Number(pending.rows[0]?.cnt ?? "0"),
    };
  },
});

export const webhookCreate = defineOp({
  name: "webhook.create",
  title: "创建事件订阅",
  description: "新建一条 Webhook 事件订阅，校验目标地址（SSRF 防护）与过滤 DSL，并返回一次性明文 HMAC 签名密钥。",
  input: z.object({
    name: z.string().trim().min(1).max(100),
    description: z.string().trim().max(500).optional(),
    targetUrl: z.string().trim().min(1).max(1000),
    filterDsl: z.string().max(1000).default(""),
    enabled: z.boolean().default(true),
    allowLocal: z.boolean().default(false),
  }),
  output: z.object({
    subscription: SubscriptionViewSchema,
    signingSecret: z.string().describe("一次性展示的 HMAC-SHA256 签名密钥"),
  }),
  relation: "owner",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id }),
  baseRisk: 2,
  reversible: true,
  mcp: false,
  humanOnly: true,
  async execute(input, ctx, c) {
    await validateWebhookTargetUrl(input.targetUrl, input.allowLocal);
    const ast = parseWebhookFilterDsl(input.filterDsl);
    const id = ulid();
    const secret = generateWebhookSecret();

    const res = await c.query<SubscriptionRow>(
      `insert into webhook_subscriptions
        (id, workspace_id, name, description, target_url, signing_secret, filter_dsl, filter_ast, enabled, allow_local, created_by)
       values ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11)
       returning *`,
      [
        id,
        ctx.principal.workspace_id,
        input.name,
        input.description ?? "",
        input.targetUrl,
        secret,
        input.filterDsl.trim(),
        JSON.stringify(ast),
        input.enabled,
        input.allowLocal,
        ctx.principal.id,
      ],
    );
    const row = res.rows[0]!;

    await recordChange(c, ctx, {
      op: "webhook.create",
      riskClass: 2,
      nodeId: null,
      payload: {
        subscriptionId: id,
        name: input.name,
        targetUrl: input.targetUrl,
        filterDsl: input.filterDsl.trim(),
        enabled: input.enabled,
      },
      inverse: null,
    });

    return {
      subscription: toSubscriptionView(row),
      signingSecret: secret,
    };
  },
});

export const webhookUpdate = defineOp({
  name: "webhook.update",
  title: "更新事件订阅",
  description: "修改事件订阅的名称、目标 URL、过滤 DSL、启停状态，或轮换签名密钥。",
  input: z.object({
    subscriptionId: z.string().min(1),
    name: z.string().trim().min(1).max(100).optional(),
    description: z.string().trim().max(500).optional(),
    targetUrl: z.string().trim().min(1).max(1000).optional(),
    filterDsl: z.string().max(1000).optional(),
    enabled: z.boolean().optional(),
    allowLocal: z.boolean().optional(),
    rotateSecret: z.boolean().optional(),
  }),
  output: z.object({
    subscription: SubscriptionViewSchema,
    signingSecret: z.string().nullable(),
  }),
  relation: "owner",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id }),
  baseRisk: 2,
  reversible: true,
  mcp: false,
  humanOnly: true,
  async execute(input, ctx, c) {
    const curRes = await c.query<SubscriptionRow>(
      "select * from webhook_subscriptions where id = $1 and workspace_id = $2",
      [input.subscriptionId, ctx.principal.workspace_id],
    );
    const cur = curRes.rows[0];
    if (!cur) throw new AppError("not_found", "事件订阅不存在");

    const nextUrl = input.targetUrl ?? cur.target_url;
    const nextAllowLocal = input.allowLocal ?? cur.allow_local;
    if (input.targetUrl !== undefined || input.allowLocal !== undefined) {
      await validateWebhookTargetUrl(nextUrl, nextAllowLocal);
    }

    const nextDsl = input.filterDsl !== undefined ? input.filterDsl.trim() : cur.filter_dsl;
    const nextAst = input.filterDsl !== undefined ? parseWebhookFilterDsl(nextDsl) : cur.filter_ast;
    const rotatedSecret = input.rotateSecret ? generateWebhookSecret() : null;

    const updated = await c.query<SubscriptionRow>(
      `update webhook_subscriptions
          set name = $3,
              description = $4,
              target_url = $5,
              signing_secret = $6,
              filter_dsl = $7,
              filter_ast = $8::jsonb,
              enabled = $9,
              allow_local = $10,
              updated_at = now()
        where id = $1 and workspace_id = $2
        returning *`,
      [
        cur.id,
        ctx.principal.workspace_id,
        input.name ?? cur.name,
        input.description ?? cur.description,
        nextUrl,
        rotatedSecret ?? cur.signing_secret,
        nextDsl,
        JSON.stringify(nextAst),
        input.enabled ?? cur.enabled,
        nextAllowLocal,
      ],
    );

    await recordChange(c, ctx, {
      op: "webhook.update",
      riskClass: 2,
      nodeId: null,
      payload: {
        subscriptionId: cur.id,
        name: input.name ?? cur.name,
        targetUrl: nextUrl,
        filterDsl: nextDsl,
        enabled: input.enabled ?? cur.enabled,
        secretRotated: Boolean(rotatedSecret),
      },
      inverse: null,
    });

    return {
      subscription: toSubscriptionView(updated.rows[0]!),
      signingSecret: rotatedSecret,
    };
  },
});

export const webhookDelete = defineOp({
  name: "webhook.delete",
  title: "删除事件订阅",
  description: "删除一条 Webhook 事件订阅及其投递历史。",
  input: z.object({ subscriptionId: z.string().min(1) }),
  output: z.object({ deleted: z.boolean(), subscriptionId: z.string() }),
  relation: "owner",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id }),
  baseRisk: 2,
  reversible: false,
  mcp: false,
  humanOnly: true,
  async execute(input, ctx, c) {
    const cur = await c.query<{ id: string; name: string }>(
      "delete from webhook_subscriptions where id = $1 and workspace_id = $2 returning id, name",
      [input.subscriptionId, ctx.principal.workspace_id],
    );
    if (!cur.rows[0]) throw new AppError("not_found", "事件订阅不存在");

    await recordChange(c, ctx, {
      op: "webhook.delete",
      riskClass: 2,
      nodeId: null,
      payload: { subscriptionId: input.subscriptionId, name: cur.rows[0].name },
      inverse: null,
    });

    return { deleted: true, subscriptionId: input.subscriptionId };
  },
});

export const webhookDeliveries = defineOp({
  name: "webhook.deliveries",
  title: "查询事件投递记录",
  description: "查看指定订阅（或整个工作空间）最近的 Webhook 投递明细、状态码、耗时与响应摘要。",
  input: z.object({
    subscriptionId: z.string().optional(),
    limit: z.number().int().min(1).max(100).default(30),
  }),
  output: z.object({
    deliveries: z.array(
      z.object({
        id: z.string(),
        subscriptionId: z.string(),
        eventOp: z.string(),
        isTest: z.boolean(),
        status: z.enum(["pending", "success", "failed", "dead"]),
        attempt: z.number(),
        maxAttempts: z.number(),
        httpStatus: z.number().nullable(),
        durationMs: z.number().nullable(),
        requestBody: z.record(z.string(), z.unknown()),
        responseExcerpt: z.string().nullable(),
        errorMessage: z.string().nullable(),
        nextRetryAt: z.string().nullable(),
        deliveredAt: z.string().nullable(),
        createdAt: z.string(),
      }),
    ),
  }),
  relation: "owner",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id }),
  baseRisk: 0,
  reversible: true,
  mcp: false,
  humanOnly: true,
  async execute(input, ctx, c) {
    const params: unknown[] = [ctx.principal.workspace_id];
    let filterSql = "";
    if (input.subscriptionId) {
      params.push(input.subscriptionId);
      filterSql = `and subscription_id = $${params.length}`;
    }
    params.push(input.limit);
    const res = await c.query<{
      id: string;
      subscription_id: string;
      event_op: string;
      is_test: boolean;
      status: "pending" | "success" | "failed" | "dead";
      attempt: number;
      max_attempts: number;
      http_status: number | null;
      duration_ms: number | null;
      request_body: Record<string, unknown>;
      response_excerpt: string | null;
      error_message: string | null;
      next_retry_at: Date | null;
      delivered_at: Date | null;
      created_at: Date;
    }>(
      `select id, subscription_id, event_op, is_test, status, attempt, max_attempts,
              http_status, duration_ms, request_body, response_excerpt, error_message,
              next_retry_at, delivered_at, created_at
         from webhook_deliveries
        where workspace_id = $1 ${filterSql}
        order by created_at desc
        limit $${params.length}`,
      params,
    );
    return {
      deliveries: res.rows.map((r) => ({
        id: r.id,
        subscriptionId: r.subscription_id,
        eventOp: r.event_op,
        isTest: r.is_test,
        status: r.status,
        attempt: r.attempt,
        maxAttempts: r.max_attempts,
        httpStatus: r.http_status,
        durationMs: r.duration_ms,
        requestBody: r.request_body,
        responseExcerpt: r.response_excerpt,
        errorMessage: r.error_message,
        nextRetryAt: r.next_retry_at?.toISOString() ?? null,
        deliveredAt: r.delivered_at?.toISOString() ?? null,
        createdAt: r.created_at.toISOString(),
      })),
    };
  },
});

export const webhookPreviewFilter = defineOp({
  name: "webhook.previewFilter",
  title: "预览过滤 DSL 命中效果",
  description: "校验过滤 DSL 语法并针对最近 30 条工作空间事件试跑，返回中文规则说明与命中的样本事件。",
  input: z.object({
    filterDsl: z.string().max(1000).default(""),
  }),
  output: z.object({
    summary: z.string(),
    scannedCount: z.number(),
    matchedCount: z.number(),
    samples: z.array(
      z.object({
        id: z.string(),
        op: z.string(),
        riskClass: z.number(),
        actorKind: z.string(),
        nodeType: z.string().nullable(),
        nodeTitle: z.string().nullable(),
        createdAt: z.string(),
      }),
    ),
  }),
  relation: "owner",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id }),
  baseRisk: 0,
  reversible: true,
  mcp: false,
  humanOnly: true,
  async execute(input, ctx, c) {
    const ast = parseWebhookFilterDsl(input.filterDsl);
    const summary = describeWebhookFilter(ast);
    const evRes = await c.query<{
      id: string;
      op: string;
      change_status: string;
      risk_class: number;
      actor_id: string;
      actor_kind: string;
      space_id: string | null;
      node_id: string | null;
      node_type: string | null;
      node_title: string | null;
      created_at: Date;
    }>(
      `select id, op, change_status, risk_class, actor_id, actor_kind, space_id, node_id, node_type, node_title, created_at
         from outbox_events
        where workspace_id = $1
        order by seq desc
        limit 30`,
      [ctx.principal.workspace_id],
    );

    const matched = evRes.rows.filter((ev) =>
      matchesWebhookFilter(ast, {
        op: ev.op,
        changeStatus: ev.change_status,
        riskClass: ev.risk_class,
        actorId: ev.actor_id,
        actorKind: ev.actor_kind,
        spaceId: ev.space_id,
        nodeId: ev.node_id,
        nodeType: ev.node_type,
      }),
    );

    return {
      summary,
      scannedCount: evRes.rows.length,
      matchedCount: matched.length,
      samples: matched.slice(0, 6).map((m) => ({
        id: m.id,
        op: m.op,
        riskClass: m.risk_class,
        actorKind: m.actor_kind,
        nodeType: m.node_type,
        nodeTitle: m.node_title,
        createdAt: m.created_at.toISOString(),
      })),
    };
  },
});

export const webhookTest = defineOp({
  name: "webhook.test",
  title: "发送测试事件",
  description: "向指定 Webhook 订阅立即发送一条带真实 HMAC 签名的演练推送并返回远端响应。",
  input: z.object({ subscriptionId: z.string().min(1) }),
  output: z.object({
    deliveryId: z.string(),
    status: z.enum(["success", "failed", "dead"]),
    httpStatus: z.number().nullable(),
    durationMs: z.number(),
    responseExcerpt: z.string().nullable(),
    errorMessage: z.string().nullable(),
  }),
  relation: "owner",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id }),
  baseRisk: 1,
  reversible: true,
  mcp: false,
  humanOnly: true,
  async execute(input, ctx, c) {
    const subRes = await c.query<SubscriptionRow>(
      "select * from webhook_subscriptions where id = $1 and workspace_id = $2",
      [input.subscriptionId, ctx.principal.workspace_id],
    );
    const sub = subRes.rows[0];
    if (!sub) throw new AppError("not_found", "事件订阅不存在");

    const deliveryId = ulid();
    const testBody = {
      id: ulid(),
      type: "syno.ping",
      workspaceId: ctx.principal.workspace_id,
      op: "webhook.ping",
      status: "applied",
      riskClass: 0,
      actor: { id: ctx.principal.id, kind: ctx.principal.kind },
      subscription: { id: sub.id, name: sub.name, filterDsl: sub.filter_dsl },
      occurredAt: new Date().toISOString(),
    };

    await c.query(
      `insert into webhook_deliveries
        (id, workspace_id, subscription_id, outbox_id, event_op, is_test, status, attempt, max_attempts, request_body)
       values ($1,$2,$3,null,'webhook.ping',true,'pending',1,1,$4::jsonb)`,
      [deliveryId, ctx.principal.workspace_id, sub.id, JSON.stringify(testBody)],
    );

    await recordChange(c, ctx, {
      op: "webhook.test",
      riskClass: 1,
      nodeId: null,
      payload: { subscriptionId: sub.id, deliveryId },
      inverse: null,
    });

    // 事务仅记录 pending 投递与审计日志后立即提交，释放连接与工作空间级 advisory lock；
    // 真正的对外 HTTP 投递放在 afterCommit 中执行，避免网络 I/O 阻塞同工作空间全部写操作。
    return {
      deliveryId,
      status: "dead" as const,
      httpStatus: null,
      durationMs: 0,
      responseExcerpt: null,
      errorMessage: null,
    };
  },
  async afterCommit(input, txResult, ctx) {
    const { deliveryId } = txResult;
    const { sub, testBody } = await withReadClient(ctx.pool, ctx.principal.workspace_id, async (c) => {
      const subRes = await c.query<SubscriptionRow>(
        "select * from webhook_subscriptions where id = $1 and workspace_id = $2",
        [input.subscriptionId, ctx.principal.workspace_id],
      );
      const delRes = await c.query<{ request_body: Record<string, unknown> }>(
        "select request_body from webhook_deliveries where id = $1",
        [deliveryId],
      );
      return { sub: subRes.rows[0], testBody: delRes.rows[0]?.request_body ?? {} };
    });

    const startedAt = Date.now();
    let httpStatus: number | null = null;
    let responseExcerpt: string | null = null;
    let errorMessage: string | null = null;
    let ok = false;

    if (!sub) {
      errorMessage = "事件订阅已不存在";
    } else {
      try {
        await validateWebhookTargetUrl(sub.target_url, sub.allow_local, { resolveDns: true });
        const rawBody = JSON.stringify(testBody);
        const ts = Math.floor(Date.now() / 1000);
        const { readResponseExcerpt, signWebhookPayload } = await import("../webhook-dispatch.js");
        const sig = signWebhookPayload(sub.signing_secret, ts, rawBody);

        const response = await fetch(sub.target_url, {
          method: "POST",
          headers: {
            "content-type": "application/json; charset=utf-8",
            "user-agent": "Syno-Webhook/0.1",
            "x-syno-event": "webhook.ping",
            "x-syno-delivery": deliveryId,
            "x-syno-timestamp": String(ts),
            "x-syno-signature": sig,
          },
          body: rawBody,
          redirect: "error",
          signal: AbortSignal.timeout(5000),
        });
        httpStatus = response.status;
        responseExcerpt = await readResponseExcerpt(response);
        ok = response.status >= 200 && response.status < 300;
        if (!ok) errorMessage = `远端返回 HTTP ${response.status}`;
      } catch (err: unknown) {
        errorMessage = err instanceof Error ? err.message : "网络投递异常";
      }
    }

    const durationMs = Math.max(1, Date.now() - startedAt);
    const finalStatus: "success" | "dead" = ok ? "success" : "dead";

    await withWorkspaceClient(ctx.pool, ctx.principal.workspace_id, async (c) => {
      await c.query(
        `update webhook_deliveries
            set status = $2,
                http_status = $3,
                duration_ms = $4,
                response_excerpt = $5,
                error_message = $6,
                delivered_at = case when $2 = 'success' then now() else null end
          where id = $1`,
        [deliveryId, finalStatus, httpStatus, durationMs, responseExcerpt, errorMessage],
      );
      if (sub) {
        await c.query(
          `update webhook_subscriptions
              set last_triggered_at = now(),
                  last_status_code = $2,
                  failure_count = case when $3 then 0 else failure_count + 1 end,
                  updated_at = now()
            where id = $1`,
          [sub.id, httpStatus, ok],
        );
      }
    });

    return {
      deliveryId,
      status: finalStatus,
      httpStatus,
      durationMs,
      responseExcerpt,
      errorMessage,
    };
  },
});

export const webhookFlushOutbox = defineOp({
  name: "webhook.flushOutbox",
  title: "立即投递待发事件",
  description: "立即扫描工作空间待处理的 Outbox 事件队列并触发匹配的 Webhook 订阅投递。",
  input: z.object({}),
  output: z.object({
    claimedEvents: z.number(),
    enqueuedDeliveries: z.number(),
    retriedDeliveries: z.number(),
  }),
  relation: "owner",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id }),
  baseRisk: 0,
  reversible: true,
  mcp: false,
  humanOnly: true,
  async execute(_input, ctx) {
    return processOutboxBatch(ctx.pool, 100, { forceSweep: true, workspaceId: ctx.principal.workspace_id });
  },
});

export { dispatchDelivery };
