import { z } from "zod";
import { defineOp } from "../types.js";

export interface ChangeView {
  seq: string;
  id: string;
  op: string;
  status: string;
  riskClass: number;
  principalId: string;
  sessionId: string | null;
  nodeId: string | null;
  payload: Record<string, unknown>;
  hash: string;
  prevHash: string | null;
  createdAt: string;
}

/**
 * 查看变更。把 payload 里的块树（doc）剥掉——审计视图给人看的是「改了什么」，
 * 不是「改完之后整篇长什么样」；要全文去 node.get。
 */
export const changeList = defineOp({
  name: "change.list",
  title: "查看变更记录",
  description:
    "按时间倒序列出变更记录，可按节点或会话过滤。用于回答「这个文档最近被谁改过」" +
    "以及「某个 Agent 的这次任务具体做了什么」。只读操作。",
  input: z.object({
    nodeId: z.string().optional(),
    sessionId: z.string().optional(),
    principalId: z.string().optional(),
    proposalId: z.string().optional(),
    limit: z.number().int().min(1).max(200).default(50),
  }),
  output: z.object({ changes: z.array(z.custom<ChangeView>()) }),
  relation: "viewer",
  target: (input, ctx) =>
    input.nodeId ? { type: "node", id: input.nodeId } : { type: "workspace", id: ctx.principal.workspace_id },
  baseRisk: 0,
  reversible: false,
  mcp: true,
  async execute(input, ctx, c) {
    const res = await c.query<{
      seq: string;
      id: string;
      op: string;
      status: string;
      risk_class: number;
      principal_id: string;
      session_id: string | null;
      node_id: string | null;
      payload: Record<string, unknown>;
      hash: string;
      prev_hash: string | null;
      created_at: Date;
    }>(
      `select seq, id, op, status, risk_class, principal_id, session_id, node_id,
              payload, hash, prev_hash, created_at
         from changes
        where workspace_id = $1
          and ($2::text is null or node_id = $2)
          and ($3::text is null or session_id = $3)
          and ($4::text is null or principal_id = $4)
          and ($5::text is null or proposal_id = $5)
        order by seq desc
        limit $6`,
      [
        ctx.principal.workspace_id,
        input.nodeId ?? null,
        input.sessionId ?? null,
        input.principalId ?? null,
        input.proposalId ?? null,
        input.limit,
      ],
    );
    return {
      changes: res.rows.map((r) => ({
        seq: r.seq,
        id: r.id,
        op: r.op,
        status: r.status,
        riskClass: r.risk_class,
        principalId: r.principal_id,
        sessionId: r.session_id,
        nodeId: r.node_id,
        payload: r.payload,
        hash: r.hash,
        prevHash: r.prev_hash,
        createdAt: r.created_at.toISOString(),
      })),
    };
  },
});

/**
 * 校验 hash 链。这是审计可信度的最低保证：
 * 任何人可以对任意时间点重放一遍，确认中间没有被篡改。
 */
export const changeVerify = defineOp({
  name: "change.verify",
  title: "校验审计链",
  description:
    "重新计算本工作空间的变更 hash 链，确认没有被篡改。返回首个断点的序号，" +
    "以及链头 hash（用于外部存证比对）。只读操作。",
  input: z.object({ workspaceId: z.string().optional() }),
  output: z.object({
    ok: z.boolean(),
    checked: z.number(),
    brokenAtSeq: z.string().nullable(),
    headHash: z.string().nullable(),
  }),
  relation: "viewer",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id }),
  baseRisk: 0,
  reversible: false,
  mcp: true,
  async execute(_input, ctx, c) {
    const { canonicalJson, sha256Hex } = await import("@syno/shared");
    const res = await c.query<{
      seq: string;
      id: string;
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
      `select seq, id, workspace_id, principal_id, credential_id, session_id, node_id,
              op, risk_class, payload, inverse, status, prev_hash, hash
         from changes where workspace_id = $1 order by seq`,
      [ctx.principal.workspace_id],
    );

    let prevHash: string | null = null;
    let checked = 0;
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
        return {
          ok: false,
          checked,
          brokenAtSeq: row.seq,
          headHash: res.rows.at(-1)?.hash ?? null,
        };
      }
      prevHash = row.hash;
      checked++;
    }
    return {
      ok: true,
      checked,
      brokenAtSeq: null,
      headHash: prevHash,
    };
  },
});
