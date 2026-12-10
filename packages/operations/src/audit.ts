import type { Pool, PoolClient } from "pg";
import { canonicalJson, sha256Hex, ulid } from "@syno/shared";
import type { ChangeRow } from "@syno/db";
import type { OpContext, RiskClass } from "./types.js";

const poolsWithChangesPhase2Cols = new WeakSet<Pool>();
const clientsWithChangesPhase2Cols = new WeakSet<PoolClient>();

async function hasChangesPhase2Columns(c: PoolClient, pool?: Pool): Promise<boolean> {
  if ((pool && poolsWithChangesPhase2Cols.has(pool)) || clientsWithChangesPhase2Cols.has(c)) {
    return true;
  }
  const colRes = await c.query<{ exists: boolean }>(
    `select exists (
       select 1 from pg_attribute
        where attrelid = 'public.changes'::regclass
          and attname = 'act_by'
          and not attisdropped
     ) as exists`,
  );
  const ok = colRes.rows[0]?.exists === true;
  if (ok) {
    clientsWithChangesPhase2Cols.add(c);
    if (pool) poolsWithChangesPhase2Cols.add(pool);
  }
  return ok;
}

export interface RecordChangeInput {
  op: string;
  riskClass: RiskClass;
  nodeId: string | null;
  proposalId?: string | null;
  payload: Record<string, unknown>;
  inverse: Record<string, unknown> | null;
  status?: "applied" | "pending_approval" | "rejected" | "reverted";
}

/**
 * 追加一条变更记录，并接到该工作空间的 hash 链上。
 *
 * 两个必须遵守的点：
 * 1. 用 advisory lock 串行化同一工作空间的链写入，否则并发写会分叉。
 * 2. hash 只覆盖不可变字段。不要把 updated_at 之类可变值放进 hash。
 */
export async function recordChange(
  c: PoolClient,
  ctx: OpContext,
  input: RecordChangeInput,
): Promise<ChangeRow> {
  const workspaceId = ctx.principal.workspace_id;

  // 同一工作空间的链必须串行；锁在事务结束时自动释放
  await c.query("select pg_advisory_xact_lock(hashtext($1))", [
    `changes:${workspaceId}`,
  ]);

  const prev = await c.query<{ hash: string }>(
    "select hash from changes where workspace_id = $1 order by seq desc limit 1",
    [workspaceId],
  );
  const prevHash = prev.rows[0]?.hash ?? null;

  const effectiveRisk = (
    ctx.effectiveRisk !== undefined && ctx.effectiveRisk > input.riskClass
      ? ctx.effectiveRisk
      : input.riskClass
  ) as RiskClass;

  const meta = {
    workspaceId,
    principalId: ctx.principal.id,
    credentialId: ctx.credentialId ?? null,
    sessionId: ctx.sessionId ?? null,
    nodeId: input.nodeId ?? null,
    op: input.op,
    riskClass: effectiveRisk,
    status: input.status ?? "applied",
  };
  const hash = sha256Hex(
    canonicalJson({ prevHash, meta, payload: input.payload, inverse: input.inverse }),
  );

  const id = ulid();
  const actBy = ctx.actByPrincipal?.id ?? null;
  const delegationChain =
    ctx.delegationChain && ctx.delegationChain.length > 0
      ? JSON.stringify(ctx.delegationChain)
      : null;
  const ipAddr = ctx.clientMeta?.ip ?? null;
  const userAgent = ctx.clientMeta?.userAgent ?? null;

  const hasPhase2Cols = await hasChangesPhase2Columns(c, ctx.pool);

  const res = hasPhase2Cols
    ? await c.query<ChangeRow>(
        `insert into changes
          (id, workspace_id, principal_id, credential_id, session_id, node_id, proposal_id,
           op, risk_class, payload, inverse, status, prev_hash, hash,
           act_by, delegation_chain, ip_addr, user_agent)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11::jsonb,$12,$13,$14,$15,$16::jsonb,$17,$18)
         returning *`,
        [
          id,
          workspaceId,
          ctx.principal.id,
          ctx.credentialId,
          ctx.sessionId,
          input.nodeId,
          input.proposalId ?? ctx.proposalId ?? null,
          input.op,
          effectiveRisk,
          JSON.stringify(input.payload),
          input.inverse ? JSON.stringify(input.inverse) : null,
          input.status ?? "applied",
          prevHash,
          hash,
          actBy,
          delegationChain,
          ipAddr,
          userAgent,
        ],
      )
    : await c.query<ChangeRow>(
        `insert into changes
          (id, workspace_id, principal_id, credential_id, session_id, node_id, proposal_id,
           op, risk_class, payload, inverse, status, prev_hash, hash)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11::jsonb,$12,$13,$14)
         returning *`,
        [
          id,
          workspaceId,
          ctx.principal.id,
          ctx.credentialId,
          ctx.sessionId,
          input.nodeId,
          input.proposalId ?? ctx.proposalId ?? null,
          input.op,
          effectiveRisk,
          JSON.stringify(input.payload),
          input.inverse ? JSON.stringify(input.inverse) : null,
          input.status ?? "applied",
          prevHash,
          hash,
        ],
      );
  const row = res.rows[0];
  if (!row) throw new Error("change insert returned no row");

  // 事务性 Outbox（docs/02-architecture.md §6.5）：
  // 与业务变更同事务写入 outbox_events，供异步 Webhook 投递器按过滤 DSL 唤醒外部 Runtime。
  // 排除 webhook.* 自身配置变更，避免管理动作反向触发投递风暴。
  if (!input.op.startsWith("webhook.")) {
    let spaceId: string | null =
      typeof input.payload["spaceId"] === "string" ? input.payload["spaceId"] : null;
    let nodeType: string | null =
      typeof input.payload["type"] === "string" ? input.payload["type"] : null;
    let nodeTitle: string | null =
      typeof input.payload["title"] === "string" ? input.payload["title"] : null;

    if (input.nodeId) {
      const nodeRes = await c.query<{ space_id: string; type: string; title: string }>(
        "select space_id, type, title from nodes where id = $1",
        [input.nodeId],
      );
      const n = nodeRes.rows[0];
      if (n) {
        spaceId = n.space_id;
        nodeType = n.type;
        nodeTitle = n.title;
      }
    }

    const outboxPayload =
      ctx.automationDepth && ctx.automationDepth > 0
        ? { ...input.payload, __automationDepth: ctx.automationDepth }
        : input.payload;

    await c.query(
      `insert into outbox_events
        (id, workspace_id, change_id, op, change_status, risk_class, actor_id, actor_kind,
         space_id, node_id, node_type, node_title, payload, status)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,'pending')`,
      [
        ulid(),
        workspaceId,
        row.id,
        input.op,
        input.status ?? "applied",
        effectiveRisk,
        ctx.principal.id,
        ctx.principal.kind,
        spaceId,
        input.nodeId,
        nodeType,
        nodeTitle,
        JSON.stringify(outboxPayload),
      ],
    );
  }

  ctx.audit.audited = true;
  return row;
}

export interface AuditChainVerification {
  ok: boolean;
  checked: number;
  brokenAt: string | null;
  headHash: string | null;
}

const AUDIT_VERIFY_BATCH_SIZE = 1000;

/**
 * 校验指定工作空间的审计哈希链完整性（与 change.verify 同源算法）。
 * 按 seq 游标分批拉取（每批 1000 条），避免工作空间审计记录增长后一次性加载全表引发 OOM。
 */
export async function verifyAuditChain(
  db: Pool | PoolClient,
  workspaceId: string,
): Promise<AuditChainVerification> {
  let prevHash: string | null = null;
  let checked = 0;
  let lastSeq = "0";

  while (true) {
    const res = await db.query<{
      seq: string;
      workspace_id: string;
      principal_id: string;
      credential_id: string | null;
      session_id: string | null;
      node_id: string | null;
      op: string;
      risk_class: number;
      payload: Record<string, unknown>;
      inverse: Record<string, unknown> | null;
      status: string;
      prev_hash: string | null;
      hash: string;
    }>(
      `select seq, workspace_id, principal_id, credential_id, session_id, node_id,
              op, risk_class, payload, inverse, status, prev_hash, hash
         from changes
        where workspace_id = $1
          and seq > $2::bigint
        order by seq asc
        limit $3`,
      [workspaceId, lastSeq, AUDIT_VERIFY_BATCH_SIZE],
    );

    if (res.rows.length === 0) break;

    for (const row of res.rows) {
      const meta = {
        workspaceId: row.workspace_id,
        principalId: row.principal_id,
        credentialId: row.credential_id,
        sessionId: row.session_id,
        nodeId: row.node_id,
        op: row.op,
        riskClass: row.risk_class,
        status: row.status,
      };
      const expected = sha256Hex(
        canonicalJson({ prevHash, meta, payload: row.payload, inverse: row.inverse }),
      );
      if (row.prev_hash !== prevHash || row.hash !== expected) {
        const headRes = await db.query<{ hash: string }>(
          "select hash from changes where workspace_id = $1 order by seq desc limit 1",
          [workspaceId],
        );
        return {
          ok: false,
          checked,
          brokenAt: row.seq,
          headHash: headRes.rows[0]?.hash ?? null,
        };
      }
      prevHash = row.hash;
      checked++;
      lastSeq = row.seq;
    }

    if (res.rows.length < AUDIT_VERIFY_BATCH_SIZE) break;
  }

  return {
    ok: true,
    checked,
    brokenAt: null,
    headHash: prevHash,
  };
}
