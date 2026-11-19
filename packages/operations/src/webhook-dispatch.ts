/**
 * Outbox 消费与 Webhook 安全投递器（docs/02-architecture.md §6.5 & §9）。
 *
 * 三条安全与可靠性边界：
 * 1. 防 SSRF：默认拒绝回环、私网、链路本地与元数据网段（含 DNS 解析后校验与禁止 HTTP 30x 跳转绕过）；
 *    仅在订阅显式开启 allow_local 且服务端未禁用本地演练时放行本地调试地址。
 * 2. 防伪造：每次请求附带 X-Syno-Timestamp 与 X-Syno-Signature: sha256=<HMAC-SHA256(secret, ts + "." + body)>。
 * 3. 可靠投递：事务认领 outbox_events（FOR UPDATE SKIP LOCKED），投递失败按指数退避重试，超过上限标为 dead。
 */
import { createHmac, randomBytes } from "node:crypto";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import type { Pool } from "pg";
import { AppError, ulid } from "@syno/shared";
import {
  matchesWebhookFilter,
  parseWebhookFilterDsl,
  type WebhookFilterAst,
} from "./webhook-filter.js";

export function generateWebhookSecret(): string {
  return `whsec_${randomBytes(24).toString("hex")}`;
}

export function maskWebhookSecret(secret: string): string {
  if (secret.length <= 10) return "whsec_••••••••";
  return `${secret.slice(0, 6)}••••••••${secret.slice(-4)}`;
}

export function signWebhookPayload(secret: string, timestampSec: number, rawBody: string): string {
  const digest = createHmac("sha256", secret)
    .update(`${timestampSec}.${rawBody}`, "utf8")
    .digest("hex");
  return `sha256=${digest}`;
}

/** 判断 IPv4 / IPv6 是否属于回环、私网、链路本地或保留地址段。 */
export function isPrivateOrReservedIp(ip: string): boolean {
  const normalized = ip.trim().toLowerCase();
  if (normalized.startsWith("::ffff:")) {
    return isPrivateOrReservedIp(normalized.slice("::ffff:".length));
  }
  const family = isIP(normalized);
  if (family === 4) {
    const parts = normalized.split(".").map((n) => Number(n));
    if (parts.length !== 4 || parts.some((n) => Number.isNaN(n))) return true;
    const [a, b] = [parts[0]!, parts[1]!];
    if (a === 0) return true; // 0.0.0.0/8
    if (a === 10) return true; // 10.0.0.0/8
    if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
    if (a === 127) return true; // 127.0.0.0/8 loopback
    if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
    if (a === 192 && b === 168) return true; // 192.168.0.0/16
    if (a >= 224) return true; // multicast / reserved
    return false;
  }
  if (family === 6) {
    if (normalized === "::" || normalized === "::1") return true;
    if (normalized.startsWith("fc") || normalized.startsWith("fd")) return true; // fc00::/7 ULA
    if (
      normalized.startsWith("fe8") ||
      normalized.startsWith("fe9") ||
      normalized.startsWith("fea") ||
      normalized.startsWith("feb")
    ) {
      return true; // fe80::/10 link-local
    }
    return false;
  }
  return true;
}

/** 校验目标 URL 合法性并执行 SSRF 地址检查。 */
export async function validateWebhookTargetUrl(
  targetUrl: string,
  allowLocal: boolean,
  opts?: { resolveDns?: boolean },
): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(targetUrl);
  } catch {
    throw new AppError("bad_request", "目标 URL 格式无效");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new AppError("bad_request", "Webhook 目标仅支持 http:// 或 https:// 协议");
  }
  if (parsed.username || parsed.password) {
    throw new AppError("bad_request", "Webhook 目标 URL 不允许包含内嵌账号密码");
  }

  const localPermitted = allowLocal && process.env.SYNO_ALLOW_LOCAL_WEBHOOKS !== "false";
  const host = parsed.hostname.replace(/^\[|\]$/g, "");

  if (!localPermitted) {
    if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) {
      throw new AppError(
        "bad_request",
        "出于 SSRF 安全限制，默认禁止投递至本地或内网地址（本地调试请勾选「允许本地演练地址」）",
      );
    }
    if (isIP(host) !== 0 && isPrivateOrReservedIp(host)) {
      throw new AppError(
        "bad_request",
        "出于 SSRF 安全限制，默认禁止投递至私网、回环或云元数据 IP（本地调试请勾选「允许本地演练地址」）",
      );
    }
    if (opts?.resolveDns) {
      const records = await lookup(host, { all: true });
      if (records.length === 0) {
        throw new AppError("bad_request", `无法解析域名: ${host}`);
      }
      for (const r of records) {
        if (isPrivateOrReservedIp(r.address)) {
          throw new AppError(
            "forbidden",
            `SSRF 拦截：域名 ${host} 解析到受限内网地址 ${r.address}`,
          );
        }
      }
    }
  }

  return parsed;
}

const RETRY_DELAYS_SEC = [15, 60, 300];

export interface DeliveryExecutionResult {
  deliveryId: string;
  status: "success" | "failed" | "dead";
  httpStatus: number | null;
  durationMs: number;
  responseExcerpt: string | null;
  errorMessage: string | null;
}

/** 执行单条 webhook_deliveries 的 HTTP 投递并写回结果。 */
export async function dispatchDelivery(
  pool: Pool,
  deliveryId: string,
): Promise<DeliveryExecutionResult> {
  const res = await pool.query<{
    id: string;
    subscription_id: string;
    event_op: string;
    attempt: number;
    max_attempts: number;
    request_body: Record<string, unknown>;
    target_url: string;
    signing_secret: string;
    allow_local: boolean;
    enabled: boolean;
  }>(
    `select d.id, d.subscription_id, d.event_op, d.attempt, d.max_attempts, d.request_body,
            s.target_url, s.signing_secret, s.allow_local, s.enabled
       from webhook_deliveries d
       join webhook_subscriptions s on s.id = d.subscription_id
      where d.id = $1`,
    [deliveryId],
  );
  const row = res.rows[0];
  if (!row) throw new AppError("not_found", "投递记录不存在");

  const startedAt = Date.now();
  let httpStatus: number | null = null;
  let responseExcerpt: string | null = null;
  let errorMessage: string | null = null;
  let ok = false;

  try {
    await validateWebhookTargetUrl(row.target_url, row.allow_local, { resolveDns: true });
    const rawBody = JSON.stringify(row.request_body);
    const ts = Math.floor(Date.now() / 1000);
    const sig = signWebhookPayload(row.signing_secret, ts, rawBody);

    const response = await fetch(row.target_url, {
      method: "POST",
      headers: {
        "content-type": "application/json; charset=utf-8",
        "user-agent": "Syno-Webhook/0.1",
        "x-syno-event": row.event_op,
        "x-syno-delivery": row.id,
        "x-syno-timestamp": String(ts),
        "x-syno-signature": sig,
      },
      body: rawBody,
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    });
    httpStatus = response.status;
    const text = await response.text().catch(() => "");
    responseExcerpt = text.slice(0, 500);
    ok = response.status >= 200 && response.status < 300;
    if (!ok) {
      errorMessage = `远端返回 HTTP ${response.status}`;
    }
  } catch (err: unknown) {
    errorMessage = err instanceof Error ? err.message : "网络投递异常";
  }

  const durationMs = Math.max(1, Date.now() - startedAt);
  let nextStatus: "success" | "failed" | "dead";
  let nextRetryAt: Date | null = null;

  if (ok) {
    nextStatus = "success";
  } else if (row.attempt >= row.max_attempts) {
    nextStatus = "dead";
  } else {
    nextStatus = "failed";
    const delaySec = RETRY_DELAYS_SEC[Math.min(row.attempt - 1, RETRY_DELAYS_SEC.length - 1)] ?? 60;
    nextRetryAt = new Date(Date.now() + delaySec * 1000);
  }

  await pool.query(
    `update webhook_deliveries
        set status = $2,
            http_status = $3,
            duration_ms = $4,
            response_excerpt = $5,
            error_message = $6,
            next_retry_at = $7,
            delivered_at = case when $2 = 'success' then now() else delivered_at end
      where id = $1`,
    [
      row.id,
      nextStatus,
      httpStatus,
      durationMs,
      responseExcerpt,
      errorMessage,
      nextRetryAt ? nextRetryAt.toISOString() : null,
    ],
  );

  await pool.query(
    `update webhook_subscriptions
        set last_triggered_at = now(),
            last_status_code = $2,
            failure_count = case when $3 then 0 else failure_count + 1 end,
            updated_at = now()
      where id = $1`,
    [row.subscription_id, httpStatus, ok],
  );

  return {
    deliveryId: row.id,
    status: nextStatus,
    httpStatus,
    durationMs,
    responseExcerpt,
    errorMessage,
  };
}

export interface OutboxFlushReport {
  claimedEvents: number;
  enqueuedDeliveries: number;
  retriedDeliveries: number;
}

/** 扫描待处理的 outbox_events，按订阅过滤 DSL 匹配生成投递任务并执行（含到期重试）。 */
export async function processOutboxBatch(
  pool: Pool,
  limit = 50,
): Promise<OutboxFlushReport> {
  const client = await pool.connect();
  const createdDeliveryIds: string[] = [];
  let claimedEvents = 0;

  try {
    await client.query("begin");
    const pending = await client.query<{
      seq: string;
      id: string;
      workspace_id: string;
      change_id: string;
      op: string;
      change_status: string;
      risk_class: number;
      actor_id: string;
      actor_kind: string;
      space_id: string | null;
      node_id: string | null;
      node_type: string | null;
      node_title: string | null;
      payload: Record<string, unknown>;
      created_at: Date;
    }>(
      `select seq, id, workspace_id, change_id, op, change_status, risk_class,
              actor_id, actor_kind, space_id, node_id, node_type, node_title, payload, created_at
         from outbox_events
        where status = 'pending'
        order by seq asc
        limit $1
        for update skip locked`,
      [limit],
    );

    claimedEvents = pending.rows.length;
    if (claimedEvents > 0) {
      const wsIds = [...new Set(pending.rows.map((r) => r.workspace_id))];
      const subsRes = await client.query<{
        id: string;
        workspace_id: string;
        filter_dsl: string;
        filter_ast: WebhookFilterAst | null;
      }>(
        `select id, workspace_id, filter_dsl, filter_ast
           from webhook_subscriptions
          where workspace_id = any($1::text[]) and enabled = true`,
        [wsIds],
      );

      const subsByWs = new Map<
        string,
        Array<{ id: string; ast: WebhookFilterAst }>
      >();
      for (const s of subsRes.rows) {
        const ast =
          s.filter_ast && Object.keys(s.filter_ast).length > 0
            ? s.filter_ast
            : parseWebhookFilterDsl(s.filter_dsl ?? "");
        const arr = subsByWs.get(s.workspace_id) ?? [];
        arr.push({ id: s.id, ast });
        subsByWs.set(s.workspace_id, arr);
      }

      for (const ev of pending.rows) {
        const subs = subsByWs.get(ev.workspace_id) ?? [];
        for (const sub of subs) {
          const hit = matchesWebhookFilter(sub.ast, {
            op: ev.op,
            changeStatus: ev.change_status,
            riskClass: ev.risk_class,
            actorId: ev.actor_id,
            actorKind: ev.actor_kind,
            spaceId: ev.space_id,
            nodeId: ev.node_id,
            nodeType: ev.node_type,
          });
          if (!hit) continue;

          const deliveryId = ulid();
          const body = {
            id: ev.id,
            type: "syno.change",
            workspaceId: ev.workspace_id,
            changeId: ev.change_id,
            op: ev.op,
            status: ev.change_status,
            riskClass: ev.risk_class,
            actor: { id: ev.actor_id, kind: ev.actor_kind },
            resource: {
              spaceId: ev.space_id,
              nodeId: ev.node_id,
              nodeType: ev.node_type,
              nodeTitle: ev.node_title,
            },
            payload: ev.payload,
            occurredAt: ev.created_at.toISOString(),
          };
          await client.query(
            `insert into webhook_deliveries
              (id, workspace_id, subscription_id, outbox_id, event_op, is_test, status, attempt, max_attempts, request_body)
             values ($1,$2,$3,$4,$5,false,'pending',1,3,$6::jsonb)`,
            [deliveryId, ev.workspace_id, sub.id, ev.id, ev.op, JSON.stringify(body)],
          );
          createdDeliveryIds.push(deliveryId);
        }

        await client.query(
          "update outbox_events set status = 'processed', processed_at = now() where id = $1",
          [ev.id],
        );
      }
    }

    await client.query("commit");
  } catch (e) {
    await client.query("rollback").catch(() => {});
    throw e;
  } finally {
    client.release();
  }

  for (const dId of createdDeliveryIds) {
    await dispatchDelivery(pool, dId).catch(() => {});
  }

  // 处理到期的失败重试
  const dueRetries = await pool.query<{ id: string }>(
    `update webhook_deliveries
        set attempt = attempt + 1,
            status = 'pending',
            next_retry_at = null
      where id in (
        select id from webhook_deliveries
         where status = 'failed' and next_retry_at is not null and next_retry_at <= now()
         order by next_retry_at asc
         limit 20
         for update skip locked
      )
      returning id`,
  );
  for (const r of dueRetries.rows) {
    await dispatchDelivery(pool, r.id).catch(() => {});
  }

  return {
    claimedEvents,
    enqueuedDeliveries: createdDeliveryIds.length,
    retriedDeliveries: dueRetries.rows.length,
  };
}
