import { AppError, ulid } from "@syno/shared";
import { z } from "zod";
import { defineOp } from "../types.js";
import { recordChange } from "../audit.js";

export interface SessionView {
  id: string;
  principalId: string;
  title: string;
  status: "open" | "closed" | "reverted";
  startedAt: string;
  closedAt: string | null;
}

interface SessionRow {
  id: string;
  principal_id: string;
  title: string;
  status: "open" | "closed" | "reverted";
  started_at: Date;
  closed_at: Date | null;
}

function toSessionView(r: SessionRow): SessionView {
  return {
    id: r.id,
    principalId: r.principal_id,
    title: r.title,
    status: r.status,
    startedAt: r.started_at.toISOString(),
    closedAt: r.closed_at ? r.closed_at.toISOString() : null,
  };
}

/** 开启一个 Agent 会话，后续的 change 可以挂在同一个 session_id 下。 */
export const sessionCreate = defineOp({
  name: "session.create",
  title: "开启 Agent 会话",
  description:
    "创建一个 Agent 会话。一次任务 = 一个会话。把 sessionId 传入后续工具调用（_meta.sessionId），" +
    "审计记录会自动关联到这次会话，从而支持整体撤销。",
  input: z.object({
    title: z.string().min(1).max(200).describe("本次任务的简短描述，显示在审计面板"),
  }),
  output: z.object({ session: z.custom<SessionView>() }),
  relation: "editor",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id }),
  baseRisk: 0,
  reversible: false,
  mcp: true,
  async execute(input, ctx, c) {
    if (ctx.principal.kind !== "agent") {
      throw new AppError("bad_request", "session.create 只供 Agent 调用；人类操作不需要会话");
    }
    const id = ulid();
    const res = await c.query<SessionRow>(
      `insert into agent_sessions (id, workspace_id, principal_id, title, status)
       values ($1, $2, $3, $4, 'open') returning *`,
      [id, ctx.principal.workspace_id, ctx.principal.id, input.title],
    );
    return { session: toSessionView(res.rows[0]!) };
  },
});

/** 关闭会话（标记结束，不撤销内容）。 */
export const sessionClose = defineOp({
  name: "session.close",
  title: "关闭 Agent 会话",
  description:
    "把一个 open 状态的会话标记为 closed。后续不再向这个会话里追加 change。" +
    "关闭不撤销任何内容；撤销请用 session.undo。",
  input: z.object({ sessionId: z.string() }),
  output: z.object({ session: z.custom<SessionView>() }),
  relation: "editor",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id }),
  baseRisk: 0,
  reversible: false,
  mcp: true,
  async execute(input, ctx, c) {
    const row = await c.query<SessionRow>(
      "select * from agent_sessions where id = $1 and workspace_id = $2",
      [input.sessionId, ctx.principal.workspace_id],
    );
    const session = row.rows[0];
    if (!session) throw new AppError("not_found", "会话不存在");
    if (session.status !== "open") {
      throw new AppError("bad_request", `会话已是 ${session.status} 状态`);
    }
    // Agent 只能关闭自己的会话；人类可以关闭任何会话
    if (ctx.principal.kind === "agent" && session.principal_id !== ctx.principal.id) {
      throw new AppError("forbidden", "只能关闭自己的会话");
    }
    const updated = await c.query<SessionRow>(
      `update agent_sessions set status = 'closed', closed_at = now()
       where id = $1 returning *`,
      [input.sessionId],
    );
    return { session: toSessionView(updated.rows[0]!) };
  },
});

/** 整体撤销一个 Agent 会话：逆序重放所有带 inverse 的 change，生成新 change 记录。 */
export const sessionUndo = defineOp({
  name: "session.undo",
  title: "撤销 Agent 会话",
  description:
    "把整个会话里的可逆变更全部撤回。逆序重放每条 change 的 inverse 操作，" +
    "生成新的 change 记录（历史不删，只追加）。不可逆操作（如文件删除）会跳过并列入报告。" +
    "只有人类可以调用；高风险操作，会记录审计。",
  input: z.object({ sessionId: z.string() }),
  output: z.object({
    reverted: z.number().describe("成功撤销的变更数"),
    skipped: z.number().describe("因无 inverse 而跳过的变更数"),
    sessionId: z.string(),
  }),
  relation: "owner",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id }),
  baseRisk: 3,
  reversible: false,
  mcp: false,
  async execute(input, ctx, c) {
    if (ctx.principal.kind === "agent") {
      throw new AppError("forbidden", "Agent 不能发起会话撤销；请由人类操作");
    }
    const row = await c.query<SessionRow>(
      "select * from agent_sessions where id = $1 and workspace_id = $2",
      [input.sessionId, ctx.principal.workspace_id],
    );
    const session = row.rows[0];
    if (!session) throw new AppError("not_found", "会话不存在");
    if (session.status === "reverted") {
      throw new AppError("bad_request", "会话已被撤销");
    }

    // 逆序取所有已应用且带 inverse 的变更
    const changes = await c.query<{
      id: string;
      op: string;
      node_id: string | null;
      payload: Record<string, unknown>;
      inverse: Record<string, unknown> | null;
      risk_class: number;
    }>(
      `select id, op, node_id, payload, inverse, risk_class
         from changes
        where session_id = $1 and status = 'applied' and inverse is not null
        order by seq desc`,
      [input.sessionId],
    );

    let reverted = 0;
    let skipped = 0;

    for (const ch of changes.rows) {
      if (!ch.inverse) { skipped++; continue; }

      // 仅支持文档块树回滚：kind=node.restoreDoc
      const inv = ch.inverse as { kind: string; nodeId?: string; doc?: unknown };
      if (inv.kind === "node.restoreDoc" && inv.nodeId && inv.doc) {
        await c.query(
          `update nodes set doc = $2::jsonb, updated_by = $3, updated_at = now()
            where id = $1`,
          [inv.nodeId, JSON.stringify(inv.doc), ctx.principal.id],
        );
        reverted++;
      } else if (inv.kind === "node.delete" && inv.nodeId) {
        await c.query(
          `update nodes set deleted_at = now(), updated_by = $2, updated_at = now()
            where id = $1 and deleted_at is null`,
          [inv.nodeId, ctx.principal.id],
        );
        reverted++;
      } else if (inv.kind === "node.restore" && Array.isArray((inv as unknown as { nodeIds?: string[] }).nodeIds)) {
        const nodeIds = (inv as unknown as { nodeIds: string[] }).nodeIds;
        await c.query(
          `update nodes set deleted_at = null, updated_by = $2, updated_at = now()
            where id = any($1::text[])`,
          [nodeIds, ctx.principal.id],
        );
        reverted++;
      } else {
        skipped++;
        continue;
      }

      // 把对应 change 标记为 reverted
      await c.query(
        "update changes set status = 'reverted' where id = $1",
        [ch.id],
      );
    }

    // 标记会话为已撤销，记录审计
    await c.query(
      "update agent_sessions set status = 'reverted', closed_at = now() where id = $1",
      [input.sessionId],
    );

    await recordChange(c, ctx, {
      op: "session.undo",
      riskClass: 3,
      nodeId: null,
      payload: { sessionId: input.sessionId, reverted, skipped },
      inverse: null,
    });

    return { reverted, skipped, sessionId: input.sessionId };
  },
});

/** 列出工作空间内最近的 Agent 会话（用于审计面板）。 */
export const sessionList = defineOp({
  name: "session.list",
  title: "列出 Agent 会话",
  description:
    "列出工作空间内最近的 Agent 会话，可按主体过滤。用于审计面板和 Agent 主页。只读操作。",
  input: z.object({
    principalId: z.string().optional(),
    status: z.enum(["open", "closed", "reverted"]).optional(),
    limit: z.number().int().min(1).max(100).default(20),
  }),
  output: z.object({ sessions: z.array(z.custom<SessionView>()) }),
  relation: "viewer",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id }),
  baseRisk: 0,
  reversible: false,
  mcp: true,
  async execute(input, ctx, c) {
    const res = await c.query<SessionRow>(
      `select * from agent_sessions
        where workspace_id = $1
          and ($2::text is null or principal_id = $2)
          and ($3::text is null or status = $3)
        order by created_at desc
        limit $4`,
      [
        ctx.principal.workspace_id,
        input.principalId ?? null,
        input.status ?? null,
        input.limit,
      ],
    );
    return { sessions: res.rows.map(toSessionView) };
  },
});
