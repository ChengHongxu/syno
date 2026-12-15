/**
 * Outbox 消费与 Webhook 安全投递器（docs/developer/architecture.md & docs/agent-integration.md）。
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
import { setWorkspaceContext, withReadClient, withSystemClient, withSystemRead, withWorkspaceClient } from "@syno/db";
import type { Pool, PoolClient } from "pg";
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

/** 将合法 IPv6 字符串解析为 8 个 16-bit 分组（支持 :: 压缩与末尾嵌入式 IPv4） */
function parseIpv6Groups(raw: string): number[] | null {
  let addr = raw.trim().toLowerCase();
  const zoneIdx = addr.indexOf("%");
  if (zoneIdx >= 0) addr = addr.slice(0, zoneIdx);

  // 处理末尾嵌入式 IPv4（如 ::ffff:127.0.0.1 或 0:0:0:0:0:ffff:127.0.0.1）
  const lastColon = addr.lastIndexOf(":");
  if (lastColon >= 0 && addr.slice(lastColon + 1).includes(".")) {
    const v4Part = addr.slice(lastColon + 1);
    const octets = v4Part.split(".").map((n) => Number(n));
    if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      return null;
    }
    const hi = ((octets[0]! << 8) | octets[1]!).toString(16);
    const lo = ((octets[2]! << 8) | octets[3]!).toString(16);
    addr = `${addr.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = addr.split("::");
  if (halves.length > 2) return null;

  const parsePart = (part: string): number[] | null => {
    if (!part) return [];
    const segs = part.split(":");
    const nums: number[] = [];
    for (const s of segs) {
      if (!/^[0-9a-f]{1,4}$/.test(s)) return null;
      nums.push(parseInt(s, 16));
    }
    return nums;
  };

  const left = parsePart(halves[0]!);
  const right = halves.length === 2 ? parsePart(halves[1]!) : [];
  if (!left || !right) return null;

  if (halves.length === 1) {
    return left.length === 8 ? left : null;
  }
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...Array<number>(missing).fill(0), ...right];
}

function groupsToIpv4(hi: number, lo: number): string {
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

/** 判断 IPv4 / IPv6 是否属于回环、私网、链路本地或保留地址段。 */
export function isPrivateOrReservedIp(ip: string): boolean {
  const normalized = ip.trim().toLowerCase().replace(/^\[|\]$/g, "");
  const zoneIdx = normalized.indexOf("%");
  const clean = zoneIdx >= 0 ? normalized.slice(0, zoneIdx) : normalized;
  const family = isIP(clean);
  if (family === 4) {
    const parts = clean.split(".").map((n) => Number(n));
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
    const g = parseIpv6Groups(clean);
    if (!g) return true;
    const [g0, g1, g2, g3, g4, g5, g6, g7] = g as [
      number,
      number,
      number,
      number,
      number,
      number,
      number,
      number,
    ];
    // ::/128 (unspecified) & ::1/128 (loopback) & ::/96 (deprecated IPv4-compatible, e.g. ::127.0.0.1 / ::7f00:1)
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) return true;
    // ::ffff:0:0/96 (IPv4-mapped IPv6, both dotted and hex forms like ::ffff:7f00:1)
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
      return isPrivateOrReservedIp(groupsToIpv4(g6, g7));
    }
    // ::ffff:0:0:0/96 (IPv4-translated)
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) return true;
    // 64:ff9b::/96 (NAT64 well-known prefix)
    if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
      return isPrivateOrReservedIp(groupsToIpv4(g6, g7));
    }
    // 64:ff9b:1::/48 (NAT64 local-use)
    if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0x0001) return true;
    // 100::/64 (discard-only)
    if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return true;
    // 2001::/32 (Teredo) & 2001:db8::/32 (documentation)
    if (g0 === 0x2001 && (g1 === 0x0000 || g1 === 0x0db8)) return true;
    // 2002::/16 (6to4 embedded IPv4)
    if (g0 === 0x2002) return isPrivateOrReservedIp(groupsToIpv4(g1, g2));
    // fc00::/7 (ULA)
    if ((g0 & 0xfe00) === 0xfc00) return true;
    // fe80::/10 (link-local) & fec0::/10 (deprecated site-local)
    if ((g0 & 0xffc0) === 0xfe80 || (g0 & 0xffc0) === 0xfec0) return true;
    // ff00::/8 (multicast)
    if ((g0 & 0xff00) === 0xff00) return true;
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

  // fail-closed：必须显式设置 SYNO_ALLOW_LOCAL_WEBHOOKS=true 才允许本地/私网目标
  const localPermitted = allowLocal && process.env.SYNO_ALLOW_LOCAL_WEBHOOKS === "true";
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

/**
 * 有界读取 HTTP 响应体摘要：最多从响应流读取 maxBytes 字节后立即取消流，
 * 防止恶意或故障远端返回超大响应体耗尽内存。
 */
export async function readResponseExcerpt(
  response: Response,
  maxBytes = 65_536,
  maxChars = 500,
): Promise<string> {
  const body = response.body;
  if (!body) {
    const text = await response.text().catch(() => "");
    return text.slice(0, maxChars);
  }
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const remain = maxBytes - total;
      if (value.byteLength > remain) {
        chunks.push(value.subarray(0, remain));
        total += remain;
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } catch {
    // 忽略读取中途的流错误，保留已读取部分
  } finally {
    await reader.cancel().catch(() => {});
  }
  const buf = Buffer.concat(chunks, total);
  return buf.toString("utf8").slice(0, maxChars);
}

/** 执行单条 webhook_deliveries 的 HTTP 投递并写回结果。 */
export async function dispatchDelivery(
  pool: Pool,
  deliveryId: string,
  workspaceId?: string,
): Promise<DeliveryExecutionResult> {
  const ws = workspaceId ?? (await withSystemRead(pool, (c) => c.query<{ workspace_id: string }>(
    "select workspace_id from webhook_deliveries where id = $1", [deliveryId],
  ))).rows[0]?.workspace_id;
  if (!ws) throw new AppError("not_found", "投递记录不存在");
  const res = await withReadClient(pool, ws, (c) => c.query<{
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
  ));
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
    responseExcerpt = await readResponseExcerpt(response);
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

  await withWorkspaceClient(pool, ws, async (c) => {
    await c.query(
      `update webhook_deliveries
          set status = $2,
              http_status = $3,
              duration_ms = $4,
              response_excerpt = case when request_body = '{"scrubbed":true}'::jsonb then null else $5 end,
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

    await c.query(
      `update webhook_subscriptions
          set last_triggered_at = now(),
              last_status_code = $2,
              failure_count = case when $3 then 0 else failure_count + 1 end,
              updated_at = now()
        where id = $1`,
      [row.subscription_id, httpStatus, ok],
    );
  });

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

export interface ClaimedOutboxEvent {
  id: string;
  workspaceId: string;
  changeId: string;
  op: string;
  changeStatus: string;
  riskClass: number;
  actorId: string;
  actorKind: string;
  spaceId: string | null;
  nodeId: string | null;
  nodeType: string | null;
  nodeTitle: string | null;
  payload: Record<string, unknown>;
  createdAt: Date;
}

export interface ProcessOutboxOptions {
  workspaceId?: string;
  onEvent?: (event: ClaimedOutboxEvent) => Promise<void> | void;
  /**
   * 节流陈旧 pending / 失败重试扫描的最小间隔（ms）。
   * 仅当 claimedEvents === 0 且未显式指定 forceSweep 时生效；默认 0（不节流，确保显式刷新与测试立即重试）。
   */
  deliverySweepIntervalMs?: number;
  /** 强制立刻执行陈旧与失败重试扫描（如 webhook.flushOutbox） */
  forceSweep?: boolean;
}

const lastDeliverySweepByPool = new WeakMap<Pool, number>();

async function deliverAutomationWebhook(
  c: PoolClient,
  event: { workspace_id: string; attempts: number; payload: Record<string, unknown> },
) {
  const { targetUrl, allowLocal, body } = event.payload as {
    targetUrl: string; allowLocal: boolean;
    body: { runId: string; ruleId: string };
  };
  const pending = await c.query("select 1 from automation_runs where id = $1 and workspace_id = $2 and status = 'pending'",
    [body.runId, event.workspace_id]);
  if (!pending.rowCount) return;
  let status: "success" | "failed" = "success";
  let errorMessage: string | null = null;
  let summary: string;
  try {
    await validateWebhookTargetUrl(targetUrl, allowLocal, { resolveDns: true });
    const response = await fetch(targetUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json; charset=utf-8",
        "user-agent": "Syno-Automation/0.1",
        "x-syno-automation-rule": body.ruleId,
        "x-syno-automation-run": body.runId,
      },
      body: JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    });
    await response.body?.cancel();
    if (!response.ok) throw new Error(`Webhook 返回 HTTP ${response.status}`);
    summary = `Webhook 投递成功（HTTP ${response.status}）`;
  } catch (error) {
    if (event.attempts < 2) throw error;
    status = "failed";
    errorMessage = error instanceof Error ? error.message : String(error);
    summary = `Webhook 投递失败：${errorMessage}`;
  }
  await c.query("update automation_runs set status = $3, summary = $4, error = $5 where id = $1 and workspace_id = $2",
    [body.runId, event.workspace_id, status, summary, errorMessage]);
}

/** 扫描待处理的 outbox_events，按订阅过滤 DSL 匹配生成投递任务并执行（含到期重试）。 */
export async function processOutboxBatch(
  pool: Pool,
  limit = 50,
  opts?: ProcessOutboxOptions,
): Promise<OutboxFlushReport> {
  const createdDeliveries: { id: string; workspaceId: string }[] = [];
  const claimed: Array<{ event: ClaimedOutboxEvent; attempts: number; internalDelivery: boolean }> = [];
  let claimedEvents = 0;
  const withQueue = <T>(fn: (c: PoolClient) => Promise<T>) => opts?.workspaceId
    ? withWorkspaceClient(pool, opts.workspaceId, fn)
    : withSystemClient(pool, fn);

  await withQueue(async (client) => {
    const pending = await client.query<{
      seq: string;
      id: string;
      attempts: number;
      subscriptions_processed_at: Date | null;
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
              actor_id, actor_kind, space_id, node_id, node_type, node_title, payload, created_at,
              attempts, subscriptions_processed_at
         from outbox_events
        where status = 'pending' and retry_at <= now()
          and ($2::boolean or subscriptions_processed_at is null or op = 'automation.webhook.delivery')
        order by seq asc
        limit $1
        for update skip locked`,
      [limit, Boolean(opts?.onEvent)],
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
        if (!opts?.workspaceId) await setWorkspaceContext(client, ev.workspace_id);
        const internalDelivery = ev.op === "automation.webhook.delivery";
        const subs = ev.subscriptions_processed_at || internalDelivery ? [] : (subsByWs.get(ev.workspace_id) ?? []);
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
              (id, workspace_id, subscription_id, outbox_id, event_op, is_test, status, attempt, max_attempts, request_body, next_retry_at)
             values ($1,$2,$3,$4,$5,false,'pending',1,3,$6::jsonb, now() + interval '5 minutes')`,
            [deliveryId, ev.workspace_id, sub.id, ev.id, ev.op, JSON.stringify(body)],
          );
          createdDeliveries.push({ id: deliveryId, workspaceId: ev.workspace_id });
        }

        await client.query(`update outbox_events set subscriptions_processed_at = coalesce(subscriptions_processed_at, now()) where id = $1`, [ev.id]);
        if (!opts?.onEvent && !internalDelivery) continue;
        await client.query(`update outbox_events set attempts = attempts + 1,
          retry_at = now() + interval '5 minutes' where id = $1`, [ev.id]);
        claimed.push({ attempts: ev.attempts, internalDelivery, event: {
          id: ev.id,
          workspaceId: ev.workspace_id,
          changeId: ev.change_id,
          op: ev.op,
          changeStatus: ev.change_status,
          riskClass: ev.risk_class,
          actorId: ev.actor_id,
          actorKind: ev.actor_kind,
          spaceId: ev.space_id,
          nodeId: ev.node_id,
          nodeType: ev.node_type,
          nodeTitle: ev.node_title,
          payload: ev.payload ?? {},
          createdAt: ev.created_at,
        } });
      }
    }

  });

  for (const { event, attempts, internalDelivery } of claimed) {
    try {
      if (!internalDelivery) await opts?.onEvent?.(event);
      await withWorkspaceClient(pool, event.workspaceId, async (c) => {
        const ack = await c.query(`update outbox_events set status = 'processed', processed_at = now()
          where id = $1 and attempts = $2 and status = 'pending'`, [event.id, attempts + 1]);
        if (internalDelivery && ack.rowCount) {
          await deliverAutomationWebhook(c, { workspace_id: event.workspaceId, attempts, payload: event.payload });
        }
      });
    } catch (error) {
      console.error("[outbox] event failed", event.id, error);
      const delaySeconds = Math.min(300, 2 ** Math.min(attempts, 9));
      await withWorkspaceClient(pool, event.workspaceId, (c) => c.query(`update outbox_events
        set retry_at = now() + $2::integer * interval '1 second'
        where id = $1 and attempts = $3 and status = 'pending'`, [event.id, delaySeconds, attempts + 1]));
    }
  }

  for (const delivery of createdDeliveries) {
    await dispatchDelivery(pool, delivery.id, delivery.workspaceId).catch(() => {});
  }

  const sweepIntervalMs = opts?.deliverySweepIntervalMs ?? 0;
  const now = Date.now();
  const lastSweep = lastDeliverySweepByPool.get(pool) ?? 0;
  const shouldSweepDeliveries =
    claimedEvents > 0 ||
    opts?.forceSweep === true ||
    sweepIntervalMs <= 0 ||
    now - lastSweep >= sweepIntervalMs;

  if (!shouldSweepDeliveries) {
    return {
      claimedEvents,
      enqueuedDeliveries: createdDeliveries.length,
      retriedDeliveries: 0,
    };
  }
  if (!opts?.workspaceId) lastDeliverySweepByPool.set(pool, now);

  const dueRetries = await withQueue(async (c) => {
    // 将租约超时且已达最大尝试次数的陈旧 pending 投递标记为 dead，防止进程崩溃后永久卡死
    await c.query(
      `update webhook_deliveries
          set status = 'dead',
              next_retry_at = null,
              error_message = coalesce(error_message, '投递超时或进程重启中断')
        where status = 'pending'
          and is_test = false
          and attempt >= max_attempts
          and coalesce(next_retry_at, created_at + interval '5 minutes') <= now()`,
    );

    // 处理到期的失败重试与租约超时的陈旧 pending 投递
    return c.query<{ id: string; workspace_id: string }>(
      `update webhook_deliveries
          set attempt = attempt + 1,
              status = 'pending',
              next_retry_at = now() + interval '5 minutes'
        where id in (
          select id from webhook_deliveries
           where (status = 'failed' and next_retry_at is not null and next_retry_at <= now())
              or (status = 'pending' and is_test = false and attempt < max_attempts
                  and coalesce(next_retry_at, created_at + interval '5 minutes') <= now())
           order by coalesce(next_retry_at, created_at) asc
           limit 20
           for update skip locked
        )
        returning id, workspace_id`,
    );
  });
  for (const r of dueRetries.rows) {
    await dispatchDelivery(pool, r.id, r.workspace_id).catch(() => {});
  }

  return {
    claimedEvents,
    enqueuedDeliveries: createdDeliveries.length,
    retriedDeliveries: dueRetries.rows.length,
  };
}
