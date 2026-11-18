import type { PoolClient } from "pg";
import { canonicalJson, sha256Hex, ulid } from "@syno/shared";
import type { ChangeRow } from "@syno/db";
import type { OpContext, RiskClass } from "./types.js";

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

  const meta = {
    workspaceId,
    principalId: ctx.principal.id,
    credentialId: ctx.credentialId,
    sessionId: ctx.sessionId,
    nodeId: input.nodeId,
    op: input.op,
    riskClass: input.riskClass,
    status: input.status ?? "applied",
  };
  const hash = sha256Hex(
    canonicalJson({ prevHash, meta, payload: input.payload, inverse: input.inverse }),
  );

  const id = ulid();
  const res = await c.query<ChangeRow>(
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
      input.riskClass,
      JSON.stringify(input.payload),
      input.inverse ? JSON.stringify(input.inverse) : null,
      input.status ?? "applied",
      prevHash,
      hash,
    ],
  );
  const row = res.rows[0];
  if (!row) throw new Error("change insert returned no row");
  ctx.audit.audited = true;
  return row;
}
