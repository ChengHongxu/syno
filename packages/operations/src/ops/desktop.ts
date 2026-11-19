import { AppError, ulid } from "@syno/shared";
import { z } from "zod";
import { defineOp } from "../types.js";
import { recordChange } from "../audit.js";

// ---- Ops ----

/** 更新或创建离线同步检查点（客户端断线重连后上报 lastSeq）。 */
export const syncCheckpointUpsert = defineOp({
  name: "desktop.syncCheckpointUpsert",
  title: "更新同步检查点",
  description: "客户端上报最后同步到的 change seq，服务端用于增量推送。",
  input: z.object({
    deviceId: z.string().min(1).max(200),
    lastSeq: z.number().int().min(0),
    userAgent: z.string().max(500).optional(),
  }),
  output: z.object({ ok: z.boolean() }),
  relation: "viewer",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id }),
  baseRisk: 0,
  reversible: false,
  mcp: false,
  async execute(input, ctx, c) {
    await c.query(
      `insert into sync_checkpoints (id, workspace_id, principal_id, device_id, last_seq, user_agent, last_synced_at)
       values ($1, $2, $3, $4, $5, $6, now())
       on conflict (workspace_id, principal_id, device_id)
       do update set last_seq = $5, user_agent = coalesce($6, sync_checkpoints.user_agent), last_synced_at = now()`,
      [ulid(), ctx.principal.workspace_id, ctx.principal.id, input.deviceId, input.lastSeq, input.userAgent ?? null],
    );
    return { ok: true };
  },
});

/** 查询当前主体在某设备上的同步检查点。 */
export const syncCheckpointGet = defineOp({
  name: "desktop.syncCheckpointGet",
  title: "查询同步检查点",
  description: "返回指定设备的最后同步 seq 与时间戳，用于客户端启动时决定从哪里增量拉取。",
  input: z.object({ deviceId: z.string().min(1).max(200) }),
  output: z.object({
    lastSeq: z.number(),
    lastSyncedAt: z.string().nullable(),
  }),
  relation: "viewer",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id }),
  baseRisk: 0,
  reversible: false,
  mcp: false,
  async execute(input, ctx, c) {
    const r = await c.query<{ last_seq: string; last_synced_at: Date }>(
      `select last_seq, last_synced_at from sync_checkpoints
       where workspace_id = $1 and principal_id = $2 and device_id = $3`,
      [ctx.principal.workspace_id, ctx.principal.id, input.deviceId],
    );
    const row = r.rows[0];
    return {
      lastSeq: row ? parseInt(row.last_seq, 10) : 0,
      lastSyncedAt: row?.last_synced_at?.toISOString() ?? null,
    };
  },
});

/** 注册或更新桌面端推送通知令牌。 */
export const pushTokenRegister = defineOp({
  name: "desktop.pushTokenRegister",
  title: "注册推送令牌",
  description: "为当前设备注册原生推送通知令牌（桌面端、iOS、Android 或 Web）。",
  input: z.object({
    deviceId: z.string().min(1).max(200),
    platform: z.enum(["tauri", "web", "ios", "android"]),
    token: z.string().min(1).max(2000),
    enabled: z.boolean().default(true),
  }),
  output: z.object({ ok: z.boolean() }),
  relation: "viewer",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id }),
  baseRisk: 0,
  reversible: false,
  mcp: false,
  async execute(input, ctx, c) {
    await c.query(
      `insert into push_tokens (id, principal_id, device_id, platform, token, enabled)
       values ($1, $2, $3, $4, $5, $6)
       on conflict (token)
       do update set principal_id = $2, device_id = $3, platform = $4, enabled = $6, updated_at = now()`,
      [ulid(), ctx.principal.id, input.deviceId, input.platform, input.token, input.enabled],
    );
    return { ok: true };
  },
});

/** 离线草稿批量提交（幂等）。客户端网络恢复后调用；令牌防重放。 */
export const offlineSubmit = defineOp({
  name: "desktop.offlineSubmit",
  title: "离线草稿提交",
  description: "客户端带幂等令牌一次性提交离线期间积累的操作，服务端去重后执行。",
  input: z.object({
    idempotencyToken: z.string().min(1).max(200),
    ops: z.array(z.object({
      name: z.string(),
      input: z.record(z.string(), z.unknown()),
    })).min(1).max(200),
  }),
  output: z.object({
    accepted: z.boolean(),
    duplicate: z.boolean(),
    opCount: z.number(),
  }),
  relation: "editor",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id }),
  baseRisk: 1,
  reversible: false,
  mcp: false,
  async execute(input, ctx, c) {
    // 检查幂等令牌是否已用过
    const dup = await c.query<{ op_count: number }>(
      `select op_count from offline_submission_tokens where token = $1`,
      [input.idempotencyToken],
    );
    if (dup.rows[0]) {
      await recordChange(c, ctx, {
        op: "desktop.offlineSubmit",
        riskClass: 1,
        nodeId: null,
        inverse: null,
        payload: { idempotencyToken: input.idempotencyToken, duplicate: true, opCount: dup.rows[0].op_count },
      });
      return { accepted: false, duplicate: true, opCount: dup.rows[0].op_count };
    }
    // 先占位令牌，防止并发重放
    await c.query(
      `insert into offline_submission_tokens (token, workspace_id, principal_id, op_count)
       values ($1, $2, $3, $4) on conflict (token) do nothing`,
      [input.idempotencyToken, ctx.principal.workspace_id, ctx.principal.id, input.ops.length],
    );
    // 依序重放离线积累的操作（服务端真正执行，各自产生各自的审计记录）
    if (ctx.runOp) {
      for (const queuedOp of input.ops) {
        await ctx.runOp(queuedOp.name, queuedOp.input, ctx, c);
      }
    }
    // 外层批量审计记录（dispatcher 要求 baseRisk >= 1 的 op 必须写入）
    await recordChange(c, ctx, {
      op: "desktop.offlineSubmit",
      riskClass: 1,
      nodeId: null,
      inverse: null,
      payload: { idempotencyToken: input.idempotencyToken, opCount: input.ops.length },
    });
    return { accepted: true, duplicate: false, opCount: input.ops.length };
  },
});
