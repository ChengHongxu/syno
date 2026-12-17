import type { NodeRow } from "@syno/db";
import { assertDelegatedAccess, resolveScopedViewerSubjects, subjectParams, visibleChangeTargetSql, visibleNodeRefSql } from "../policy.js";
import { AppError, ulid } from "@syno/shared";
import { EMPTY_TREE, isBlockTree, treeText, type BlockTree } from "@syno/blocks";
import { z } from "zod";
import { defineOp } from "../types.js";
import { recordChange } from "../audit.js";
import { clearOutgoingLinks, syncNodeLinks, syncRecordRelationEdges } from "../links.js";
import { syncNodeMentions } from "../mentions.js";
import { hasNodesPlainTextColumn } from "../plain-text.js";
import { clearDeletedRecordRelations, restoreRecordRelations } from "./collections.js";
import { restoreNodeProps, type NodePropsInverse } from "./nodes.js";
import { computeThreeWayUndoDoc } from "./changes.js";
import { canDeactivateSpace, lockSpaceLifecycle } from "./spaces.js";

export interface SessionView {
  id: string;
  principalId: string;
  title: string;
  status: "open" | "closed" | "reverted" | "failed";
  errorMessage: string | null;
  failedOp: string | null;
  targetNodeId: string | null;
  acknowledgedAt: string | null;
  startedAt: string;
  closedAt: string | null;
}

interface SessionRow {
  id: string;
  principal_id: string;
  title: string;
  status: "open" | "closed" | "reverted" | "failed";
  error_message?: string | null;
  failed_op?: string | null;
  target_node_id?: string | null;
  acknowledged_at?: Date | null;
  started_at: Date;
  closed_at: Date | null;
}

function toSessionView(r: SessionRow): SessionView {
  return {
    id: r.id,
    principalId: r.principal_id,
    title: r.title,
    status: r.status,
    errorMessage: r.error_message ?? null,
    failedOp: r.failed_op ?? null,
    targetNodeId: r.target_node_id ?? null,
    acknowledgedAt: r.acknowledged_at ? r.acknowledged_at.toISOString() : null,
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
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id, anyScope: true }),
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
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id, anyScope: true }),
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
  input: z.object({
    sessionId: z.string(),
    force: z.boolean().optional().describe("为 true 时忽略 3-way 冲突保护强退正文块"),
  }),
  output: z.object({
    reverted: z.number().describe("成功撤销的变更数"),
    skipped: z.number().describe("因无 inverse 或已撤销而跳过的变更数"),
    sessionId: z.string(),
    skippedBlocks: z.array(z.string()).optional(),
  }),
  relation: "owner",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id }),
  baseRisk: 3,
  reversible: false,
  mcp: false,
  humanOnly: true,
  async execute(input, ctx, c) {
    if (ctx.principal.kind !== "human") {
      throw new AppError("forbidden", "只有人类可以发起会话撤销");
    }
    const row = await c.query<SessionRow>(
      "select * from agent_sessions where id = $1 and workspace_id = $2 for update",
      [input.sessionId, ctx.principal.workspace_id],
    );
    const session = row.rows[0];
    if (!session) throw new AppError("not_found", "会话不存在");
    if (session.status === "reverted") {
      throw new AppError("bad_request", "会话已被撤销");
    }

    // 逆序取所有已应用且带 inverse 的变更
    const changes = await c.query<{
      seq: string;
      id: string;
      op: string;
      principal_id: string;
      node_id: string | null;
      payload: Record<string, unknown>;
      inverse: Record<string, unknown> | null;
      risk_class: number;
      created_at: Date;
    }>(
      `select seq, id, op, principal_id, node_id, payload, inverse, risk_class, created_at
         from changes
        where session_id = $1 and status = 'applied' and inverse is not null
        order by seq desc for update`,
      [input.sessionId],
    );

    // 查出已被 change.undo 单独撤销过的 changeId，避免重复回滚覆盖后续编辑
    const undoneRes = await c.query<{ cid: string }>(
      `select coalesce(payload->>'undoOf', payload->>'revertedChangeId') as cid
         from changes
        where workspace_id = $1
          and op = 'change.undo'
          and status = 'applied'
          and (payload->>'undoOf' is not null or payload->>'revertedChangeId' is not null)`,
      [ctx.principal.workspace_id],
    );
    const alreadyUndoneIds = new Set(undoneRes.rows.map((r) => r.cid).filter(Boolean));

    let reverted = 0;
    let skipped = 0;
    const revertedChangeIds: string[] = [];
    const allSkippedBlocks: string[] = [];
    const totalChanges = changes.rows.length;

    for (let idx = 0; idx < totalChanges; idx++) {
      if (ctx.signal?.aborted) {
        throw new AppError("cancelled", "会话回滚已取消");
      }
      ctx.reportProgress?.(idx + 1, Math.max(1, totalChanges), `正在回滚变更 (${idx + 1}/${totalChanges})`);
      const ch = changes.rows[idx]!;
      if (!ch.inverse || alreadyUndoneIds.has(ch.id)) {
        skipped++;
        continue;
      }

      const inv = ch.inverse as {
        kind: string;
        nodeId?: string;
        doc?: unknown;
        spaceId?: string;
        parentId?: string | null;
        sortKey?: string;
        title?: string;
        props?: NodePropsInverse["props"];
        tags?: NodePropsInverse["tags"];
        sensitivity?: NodePropsInverse["sensitivity"];
        reviewState?: string;
        reviewDueAt?: string | null;
        nodeIds?: string[];
        recordId?: string;
        values?: Record<string, unknown>;
        collectionId?: string;
        fields?: unknown[];
        templates?: unknown[];
        fileId?: string;
        commentId?: string;
        resolved?: boolean;
        taskId?: string;
        reviewId?: string;
        guidelineId?: string;
      };
      if (inv.kind === "node.restoreDoc" && inv.nodeId && inv.doc) {
        let finalDoc: unknown = inv.doc;
        if (isBlockTree(inv.doc)) {
          const liveNodeRes = await c.query<{ doc: unknown }>(
            "select doc from nodes where id = $1 and workspace_id = $2 and deleted_at is null for update",
            [inv.nodeId, ctx.principal.workspace_id],
          );
          const liveDoc: BlockTree = isBlockTree(liveNodeRes.rows[0]?.doc)
            ? (liveNodeRes.rows[0]!.doc as BlockTree)
            : EMPTY_TREE;
          const merged = await computeThreeWayUndoDoc(
            c,
            ctx.principal.workspace_id,
            ch.seq,
            inv.doc,
            liveDoc,
            input.force === true,
          );
          finalDoc = merged.doc;
          for (const bid of merged.skippedBlocks) {
            if (!allSkippedBlocks.includes(bid)) allSkippedBlocks.push(bid);
          }
        }
        const plainText = isBlockTree(finalDoc) ? treeText(finalDoc) : null;
        if (await hasNodesPlainTextColumn(c, ctx.pool)) {
          await c.query(
            `update nodes set doc = $2::jsonb, plain_text = $3, updated_by = $4, updated_at = now()
              where id = $1`,
            [inv.nodeId, JSON.stringify(finalDoc), plainText, ctx.principal.id],
          );
        } else {
          await c.query(
            `update nodes set doc = $2::jsonb, updated_by = $3, updated_at = now()
              where id = $1`,
            [inv.nodeId, JSON.stringify(finalDoc), ctx.principal.id],
          );
        }
        await syncNodeLinks(c, ctx.principal.workspace_id, inv.nodeId, finalDoc);
        await syncNodeMentions(c, ctx.principal.workspace_id, inv.nodeId, finalDoc, ctx.principal.id);
        (ctx.externalDocUpdates ??= []).push({
          workspaceId: ctx.principal.workspace_id,
          nodeId: inv.nodeId,
          doc: finalDoc,
          editorId: ctx.principal.id,
        });
        reverted++;
      } else if (inv.kind === "node.delete" && inv.nodeId) {
        await c.query(
          `update nodes set deleted_at = now(), updated_by = $2, updated_at = now()
            where id = $1 and deleted_at is null`,
          [inv.nodeId, ctx.principal.id],
        );
        await clearDeletedRecordRelations(c, ctx, [inv.nodeId]);
        await c.query("delete from node_links where workspace_id = $1 and source_node_id = $2", [
          ctx.principal.workspace_id,
          inv.nodeId,
        ]);
        reverted++;
      } else if (inv.kind === "node.restore" && Array.isArray(inv.nodeIds)) {
        const restored = await c.query<{ id: string; doc: unknown }>(
          `update nodes set deleted_at = null, updated_by = $2, updated_at = now()
            where id = any($1::text[])
            returning id, doc`,
          [inv.nodeIds, ctx.principal.id],
        );
        await restoreRecordRelations(c, ctx, restored.rows.map(({ id }) => id));
        for (const r of restored.rows) {
          await syncNodeLinks(c, ctx.principal.workspace_id, r.id, r.doc);
          await syncNodeMentions(c, ctx.principal.workspace_id, r.id, r.doc, ctx.principal.id);
        }
        reverted++;
      } else if (inv.kind === "node.restorePlacement" && inv.nodeId && inv.spaceId && typeof inv.sortKey === "string") {
        await c.query(
          `update nodes
              set space_id = $2, parent_id = $3, sort_key = $4, updated_by = $5, updated_at = now()
            where id = $1`,
          [inv.nodeId, inv.spaceId, inv.parentId ?? null, inv.sortKey, ctx.principal.id],
        );
        await c.query(
          `with recursive d as (
             select id from nodes where parent_id = $1
             union all
             select n.id from nodes n join d on n.parent_id = d.id
           )
           update nodes set space_id = $2, updated_by = $3, updated_at = now()
            where id in (select id from d) and space_id <> $2`,
          [inv.nodeId, inv.spaceId, ctx.principal.id],
        );
        reverted++;
      } else if (inv.kind === "node.updateTitle" && inv.nodeId && typeof inv.title === "string") {
        await c.query(
          `update nodes set title = $2, updated_by = $3, updated_at = now()
            where id = $1`,
          [inv.nodeId, inv.title, ctx.principal.id],
        );
        reverted++;
      } else if (inv.kind === "node.updateProps" && inv.nodeId && inv.props) {
        const { rows: [node] } = await c.query<NodeRow>(
          "select * from nodes where id = $1 and workspace_id = $2 for update", [inv.nodeId, ctx.principal.workspace_id],
        );
        if (!node) {
          skipped++;
          continue;
        }
        await assertDelegatedAccess(c, ctx.principal, ctx.actByPrincipal, "editor", { type: "node", id: node.id, includeDeleted: true });
        await restoreNodeProps(c, ctx, node, { props: inv.props, tags: inv.tags, sensitivity: inv.sensitivity });
        reverted++;
      } else if (inv.kind === "node.setReviewState" && inv.nodeId && typeof inv.reviewState === "string") {
        await c.query(
          `update nodes
              set review_state = $2,
                  review_due_at = $3,
                  updated_by = $4,
                  updated_at = now()
            where id = $1`,
          [inv.nodeId, inv.reviewState, inv.reviewDueAt ?? null, ctx.principal.id],
        );
        reverted++;
      } else if (inv.kind === "record.delete" && inv.recordId) {
        await c.query(
          `update nodes set deleted_at = now(), updated_by = $2, updated_at = now()
            where id = $1 and deleted_at is null`,
          [inv.recordId, ctx.principal.id],
        );
        await clearDeletedRecordRelations(c, ctx, [inv.recordId]);
        await clearOutgoingLinks(c, [inv.recordId]);
        reverted++;
      } else if (inv.kind === "record.update" && inv.recordId && inv.values) {
        const recRow = await c.query<{ parent_id: string | null }>(
          `update nodes set props = $2::jsonb, updated_by = $3, updated_at = now()
            where id = $1 returning parent_id`,
          [inv.recordId, JSON.stringify(inv.values), ctx.principal.id],
        );
        const parentId = recRow.rows[0]?.parent_id;
        if (parentId) {
          const colRes = await c.query<{ props: Record<string, unknown> }>(
            "select props from nodes where id = $1",
            [parentId],
          );
          const schemaObj = colRes.rows[0]?.props?.["schema"] as { fields?: Array<{ id: string; name: string; type: string }> } | undefined;
          await syncRecordRelationEdges(
            c,
            ctx.principal.workspace_id,
            inv.recordId,
            schemaObj?.fields ?? [],
            inv.values as Record<string, unknown>,
            ctx.principal.id,
          );
        }
        reverted++;
      } else if (inv.kind === "collection.updateSchema" && inv.collectionId && Array.isArray(inv.fields)) {
        await c.query(
          `update nodes
              set props = jsonb_set(coalesce(props, '{}'::jsonb), '{schema,fields}', $2::jsonb, true),
                  updated_by = $3,
                  updated_at = now()
            where id = $1`,
          [inv.collectionId, JSON.stringify(inv.fields), ctx.principal.id],
        );
        reverted++;
      } else if (inv.kind === "collection.restoreTemplates" && inv.collectionId && Array.isArray(inv.templates)) {
        await c.query(
          `update nodes
              set props = jsonb_set(coalesce(props, '{}'::jsonb), '{templates}', $2::jsonb, true),
                  updated_by = $3,
                  updated_at = now()
            where id = $1`,
          [inv.collectionId, JSON.stringify(inv.templates), ctx.principal.id],
        );
        reverted++;
      } else if (inv.kind === "file.delete" && inv.fileId) {
        await c.query(
          `update files set deleted_at = now()
            where id = $1 and workspace_id = $2 and deleted_at is null`,
          [inv.fileId, ctx.principal.workspace_id],
        );
        reverted++;
      } else if (inv.kind === "file.restore" && inv.fileId) {
        await c.query(
          `update files set deleted_at = null
            where id = $1 and workspace_id = $2`,
          [inv.fileId, ctx.principal.workspace_id],
        );
        reverted++;
      } else if (inv.kind === "comment.delete" && inv.commentId) {
        await c.query(
          `update node_comments
              set deleted_at = now(), updated_at = now()
            where workspace_id = $1 and deleted_at is null and (id = $2 or parent_id = $2)`,
          [ctx.principal.workspace_id, inv.commentId],
        );
        reverted++;
      } else if (inv.kind === "comment.setResolved" && inv.commentId && typeof inv.resolved === "boolean") {
        const nextStatus = inv.resolved ? "resolved" : "open";
        await c.query(
          `update node_comments
              set status = $2,
                  resolved_by = case when $2 = 'resolved' then $3 else null end,
                  resolved_at = case when $2 = 'resolved' then now() else null end,
                  updated_at = now()
            where id = $1 and workspace_id = $4 and deleted_at is null`,
          [inv.commentId, nextStatus, ctx.principal.id, ctx.principal.workspace_id],
        );
        reverted++;
      } else if (inv.kind === "comment.restore" && inv.commentId) {
        await c.query(
          `update node_comments
              set deleted_at = null, updated_at = now()
            where id = $1 and workspace_id = $2`,
          [inv.commentId, ctx.principal.workspace_id],
        );
        reverted++;
      } else if (inv.kind === "agent.cancelTask" && inv.taskId) {
        await c.query(
          `update agent_tasks
              set status = 'cancelled', updated_at = now()
            where id = $1 and workspace_id = $2 and status in ('queued', 'running', 'input_required')`,
          [inv.taskId, ctx.principal.workspace_id],
        );
        reverted++;
      } else if (inv.kind === "proposal.deleteReview" && inv.reviewId) {
        await c.query(
          `delete from proposal_reviews where id = $1 and workspace_id = $2`,
          [inv.reviewId, ctx.principal.workspace_id],
        );
        reverted++;
      } else if (inv.kind === "space.remove" && inv.spaceId) {
        const workspaceId = ctx.principal.workspace_id;
        const space = await lockSpaceLifecycle(c, workspaceId, inv.spaceId);
        if (!space || !await canDeactivateSpace(c, workspaceId, space)) {
          skipped++;
          continue;
        }
        const removed = await c.query(`delete from spaces s where s.workspace_id = $1 and s.id = $2
          and not exists (select 1 from nodes n where n.workspace_id = s.workspace_id and n.space_id = s.id and n.deleted_at is null)
          and not exists (select 1 from memories m where m.workspace_id = s.workspace_id and m.space_id = s.id)`,
        [workspaceId, inv.spaceId]);
        if (removed.rowCount) {
          reverted++;
        } else {
          skipped++;
          continue;
        }
      } else {
        skipped++;
        continue;
      }

      // 注意：changes.hash 包含 status 字段，审计链只追加不原地改 status（否则 change.verify 断链）
      revertedChangeIds.push(ch.id);
    }

    // 标记会话为已撤销（若原先是失败任务，同步记为已在收件箱处理），记录审计
    await c.query(
      `update agent_sessions
          set status = 'reverted',
              closed_at = coalesce(closed_at, now()),
              acknowledged_at = coalesce(acknowledged_at, now()),
              acknowledged_by = coalesce(acknowledged_by, $2)
        where id = $1`,
      [input.sessionId, ctx.principal.id],
    );

    await recordChange(c, ctx, {
      op: "session.undo",
      riskClass: 3,
      nodeId: null,
      payload: {
        sessionId: input.sessionId,
        reverted,
        skipped,
        revertedChangeIds,
        ...(allSkippedBlocks.length > 0 ? { skippedBlocks: allSkippedBlocks } : {}),
      },
      inverse: null,
    });

    return {
      reverted,
      skipped,
      sessionId: input.sessionId,
      ...(allSkippedBlocks.length > 0 ? { skippedBlocks: allSkippedBlocks } : {}),
    };
  },
});

/** 标记一个 Agent 会话因错误中止（进入收件箱「失败任务」分栏，供人类排查或一键回滚）。 */
export const sessionFail = defineOp({
  name: "session.fail",
  title: "报告 Agent 任务失败",
  description:
    "将进行中的 Agent 会话标记为 failed 并记录失败原因与出错操作。失败任务会进入收件箱「失败任务」分栏，" +
    "供人类查看上下文、一键回滚该会话产生的部分变更或确认归档。",
  input: z.object({
    sessionId: z.string(),
    errorMessage: z.string().min(1).max(2000).describe("人类可读的失败原因说明"),
    failedOp: z.string().max(120).optional().describe("失败时正在执行的操作名（如 node.patchBlocks）"),
    nodeId: z.string().optional().describe("失败时涉及的目标节点 ID（可选）"),
  }),
  output: z.object({ session: z.custom<SessionView>() }),
  relation: "editor",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id, anyScope: true }),
  baseRisk: 0,
  reversible: false,
  mcp: true,
  async execute(input, ctx, c) {
    const row = await c.query<SessionRow>(
      "select * from agent_sessions where id = $1 and workspace_id = $2 for update",
      [input.sessionId, ctx.principal.workspace_id],
    );
    const session = row.rows[0];
    if (!session) throw new AppError("not_found", "会话不存在");
    if (session.status !== "open") {
      throw new AppError("bad_request", `会话已是 ${session.status} 状态`);
    }
    if (ctx.principal.kind === "agent" && session.principal_id !== ctx.principal.id) {
      throw new AppError("forbidden", "只能标记自己的会话失败");
    }

    if (input.nodeId) {
      await assertDelegatedAccess(c, ctx.principal, ctx.actByPrincipal, "viewer", { type: "node", id: input.nodeId });
    }

    const updated = await c.query<SessionRow>(
      `update agent_sessions
          set status = 'failed',
              error_message = $2,
              failed_op = $3,
              target_node_id = $4,
              acknowledged_at = null,
              acknowledged_by = null,
              closed_at = now()
        where id = $1
        returning *`,
      [input.sessionId, input.errorMessage.trim(), input.failedOp ?? null, input.nodeId ?? null],
    );
    // The session target FK is cleared on purge. Keep the original scope in the audit chain.
    await recordChange(c, { ...ctx, sessionId: session.id }, {
      op: "session.fail", riskClass: 0, nodeId: input.nodeId ?? null,
      payload: { sessionId: session.id }, inverse: null,
    });
    return { session: toSessionView(updated.rows[0]!) };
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
    status: z.enum(["open", "closed", "reverted", "failed"]).optional(),
    limit: z.number().int().min(1).max(100).default(20),
  }),
  output: z.object({ sessions: z.array(z.custom<SessionView>()) }),
  relation: "viewer",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id }),
  baseRisk: 0,
  reversible: false,
  mcp: true,
  async execute(input, ctx, c) {
    const scoped = await resolveScopedViewerSubjects(c, ctx.principal, ctx.actByPrincipal);
    const viewers = subjectParams(scoped, 5);
    const res = await c.query<SessionRow>(
      `select s.* from agent_sessions s
        where workspace_id = $1
          and ($2::text is null or principal_id = $2)
          and ($3::text is null or status = $3)
          and (s.target_node_id is null or ${visibleNodeRefSql(viewers, "s.workspace_id", "s.target_node_id", true)})
          and not exists (select 1 from changes ch where ch.session_id = s.id
            and not ${visibleChangeTargetSql(viewers, "ch")})
        order by created_at desc
        limit $4`,
      [
        ctx.principal.workspace_id,
        input.principalId ?? null,
        input.status ?? null,
        input.limit,
        ...scoped,
      ],
    );
    return { sessions: res.rows.map(toSessionView) };
  },
});
