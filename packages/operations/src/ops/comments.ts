/**
 * 评论操作（N6-A）：页面级评论 + 块级/行内评论 + 线程回复 + 解决/重新打开 + 权限校验软删。
 *
 * 权限契约：
 * - `comment.list`: viewer
 * - `comment.create`: commenter
 * - `comment.resolve`: commenter
 * - `comment.delete`: commenter（进一步校验必须是评论作者本人，或对目标节点具备 editor/owner 权限）
 */
import type { PoolClient } from "pg";
import { z } from "zod";
import { AppError, ulid } from "@syno/shared";
import { isBlockTree } from "@syno/blocks";
import type { PrincipalRow } from "@syno/db";
import { defineOp } from "../types.js";
import { recordChange } from "../audit.js";
import { assertAccess } from "../policy.js";
import { expandWithDescendants, loadEffectiveBlockRestrictions } from "../block-acl.js";

export interface CommentView {
  id: string;
  nodeId: string;
  parentId: string | null;
  blockId: string | null;
  quote: string | null;
  authorId: string;
  authorName: string;
  body: string;
  status: "open" | "resolved";
  resolvedBy: string | null;
  resolvedByName: string | null;
  resolvedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

interface CommentQueryRow {
  id: string;
  node_id: string;
  parent_id: string | null;
  block_id: string | null;
  quote: string | null;
  author_id: string;
  author_name: string | null;
  body: string;
  status: "open" | "resolved";
  resolved_by: string | null;
  resolved_by_name: string | null;
  resolved_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

function toCommentView(r: CommentQueryRow): CommentView {
  return {
    id: r.id,
    nodeId: r.node_id,
    parentId: r.parent_id,
    blockId: r.block_id,
    quote: r.quote,
    authorId: r.author_id,
    authorName: r.author_name ?? "未知成员",
    body: r.body,
    status: r.status,
    resolvedBy: r.resolved_by,
    resolvedByName: r.resolved_by_name ?? null,
    resolvedAt: r.resolved_at ? r.resolved_at.toISOString() : null,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
  };
}

async function ensureNodeExists(c: PoolClient, workspaceId: string, nodeId: string): Promise<{ doc: unknown }> {
  const res = await c.query<{ id: string; doc: unknown }>(
    "select id, doc from nodes where id = $1 and workspace_id = $2 and deleted_at is null",
    [nodeId, workspaceId],
  );
  if (!res.rows[0]) {
    throw new AppError("not_found", "节点不存在");
  }
  return { doc: res.rows[0].doc };
}

async function loadHiddenBlockIds(
  c: PoolClient,
  principal: PrincipalRow,
  nodeId: string,
  doc: unknown,
): Promise<Set<string>> {
  const { denyRead } = await loadEffectiveBlockRestrictions(c, principal, nodeId);
  if (denyRead.size === 0) return new Set();
  const hidden = new Set(denyRead);
  if (isBlockTree(doc)) {
    for (const id of expandWithDescendants(doc, denyRead)) {
      hidden.add(id);
    }
  }
  return hidden;
}

async function loadCommentViewById(
  c: PoolClient,
  workspaceId: string,
  commentId: string,
): Promise<CommentView | null> {
  const res = await c.query<CommentQueryRow>(
    `select cm.id,
            cm.node_id,
            cm.parent_id,
            cm.block_id,
            cm.quote,
            cm.author_id,
            ap.display_name as author_name,
            cm.body,
            cm.status,
            cm.resolved_by,
            rp.display_name as resolved_by_name,
            cm.resolved_at,
            cm.created_at,
            cm.updated_at
       from node_comments cm
       left join principals ap on ap.id = cm.author_id
       left join principals rp on rp.id = cm.resolved_by
      where cm.id = $1 and cm.workspace_id = $2 and cm.deleted_at is null`,
    [commentId, workspaceId],
  );
  return res.rows[0] ? toCommentView(res.rows[0]) : null;
}

export const commentList = defineOp({
  name: "comment.list",
  title: "查询节点评论列表",
  description:
    "查询指定页面/节点的未删除评论与线程回复，含作者名与解决人信息，支持按 status（open/resolved/all）与 blockId 过滤。",
  input: z.object({
    nodeId: z.string(),
    status: z.enum(["open", "resolved", "all"]).default("all"),
    blockId: z.string().max(64).optional(),
  }),
  output: z.object({
    comments: z.array(z.custom<CommentView>()),
  }),
  relation: "viewer",
  target: (input) => ({ type: "node", id: input.nodeId }),
  baseRisk: 0,
  reversible: false,
  mcp: true,
  async execute(input, ctx, c) {
    const { doc } = await ensureNodeExists(c, ctx.principal.workspace_id, input.nodeId);
    const hiddenBlocks = await loadHiddenBlockIds(c, ctx.principal, input.nodeId, doc);

    const conditions = [
      "cm.workspace_id = $1",
      "cm.node_id = $2",
      "cm.deleted_at is null",
    ];
    const params: unknown[] = [ctx.principal.workspace_id, input.nodeId];

    if (input.status !== "all") {
      params.push(input.status);
      const idx = params.length;
      conditions.push(
        `((cm.parent_id is null and cm.status = $${idx}) or (cm.parent_id is not null and exists (
            select 1 from node_comments parent
             where parent.id = cm.parent_id
               and parent.workspace_id = cm.workspace_id
               and parent.deleted_at is null
               and parent.status = $${idx}
          )))`,
      );
    }

    if (input.blockId !== undefined && input.blockId.trim() !== "") {
      params.push(input.blockId.trim());
      const idx = params.length;
      conditions.push(
        `((cm.parent_id is null and cm.block_id = $${idx}) or (cm.parent_id is not null and (cm.block_id = $${idx} or exists (
            select 1 from node_comments parent
             where parent.id = cm.parent_id
               and parent.workspace_id = cm.workspace_id
               and parent.deleted_at is null
               and parent.block_id = $${idx}
          ))))`,
      );
    }

    const res = await c.query<CommentQueryRow & { parent_block_id: string | null }>(
      `select cm.id,
              cm.node_id,
              cm.parent_id,
              cm.block_id,
              parent_cm.block_id as parent_block_id,
              cm.quote,
              cm.author_id,
              ap.display_name as author_name,
              cm.body,
              cm.status,
              cm.resolved_by,
              rp.display_name as resolved_by_name,
              cm.resolved_at,
              cm.created_at,
              cm.updated_at
         from node_comments cm
         left join node_comments parent_cm on parent_cm.id = cm.parent_id
         left join principals ap on ap.id = cm.author_id
         left join principals rp on rp.id = cm.resolved_by
        where ${conditions.join(" and ")}
        order by cm.created_at asc, cm.id asc`,
      params,
    );

    const visibleRows =
      hiddenBlocks.size === 0
        ? res.rows
        : res.rows.filter(
            (r) =>
              !(r.block_id && hiddenBlocks.has(r.block_id)) &&
              !(r.parent_block_id && hiddenBlocks.has(r.parent_block_id)),
          );

    return {
      comments: visibleRows.map(toCommentView),
    };
  },
});

export const commentCreate = defineOp({
  name: "comment.create",
  title: "创建评论或线程回复",
  description:
    "在指定页面/节点创建页面级评论、块/行内锚定评论，或回复已有的根评论线程。需具备 commenter 及以上权限，写入审计日志。",
  input: z.object({
    nodeId: z.string(),
    body: z.string().trim().min(1, "评论内容不能为空").max(10000),
    parentId: z.string().max(64).nullish(),
    blockId: z.string().max(64).nullish(),
    quote: z.string().max(1000).nullish(),
  }),
  output: z.object({
    comment: z.custom<CommentView>(),
  }),
  relation: "commenter",
  target: (input) => ({ type: "node", id: input.nodeId }),
  baseRisk: 1,
  reversible: true,
  mcp: true,
  async execute(input, ctx, c) {
    const { doc } = await ensureNodeExists(c, ctx.principal.workspace_id, input.nodeId);

    let parentId: string | null = input.parentId?.trim() || null;
    let blockId: string | null = input.blockId?.trim() || null;
    const quote: string | null = input.quote?.trim() || null;

    if (parentId) {
      const parentRes = await c.query<{
        id: string;
        node_id: string;
        parent_id: string | null;
        block_id: string | null;
      }>(
        `select id, node_id, parent_id, block_id
           from node_comments
          where id = $1 and workspace_id = $2 and deleted_at is null`,
        [parentId, ctx.principal.workspace_id],
      );
      const parent = parentRes.rows[0];
      if (!parent) {
        throw new AppError("not_found", "父评论不存在");
      }
      if (parent.node_id !== input.nodeId) {
        throw new AppError("bad_request", "父评论不属于当前节点");
      }
      if (parent.parent_id !== null) {
        throw new AppError("bad_request", "仅支持回复主评论，不允许超过两级的嵌套回复");
      }
      if (!blockId && parent.block_id) {
        blockId = parent.block_id;
      }
    }

    if (blockId) {
      const hiddenBlocks = await loadHiddenBlockIds(c, ctx.principal, input.nodeId, doc);
      if (hiddenBlocks.has(blockId)) {
        throw new AppError("forbidden", "无法对受保护或无权查看的块发表评论");
      }
    }

    const id = ulid();
    await c.query(
      `insert into node_comments (id, workspace_id, node_id, parent_id, block_id, quote, author_id, body)
       values ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [id, ctx.principal.workspace_id, input.nodeId, parentId, blockId, quote, ctx.principal.id, input.body],
    );

    const view = await loadCommentViewById(c, ctx.principal.workspace_id, id);
    if (!view) {
      throw new AppError("internal", "创建评论后读取失败");
    }

    await recordChange(c, ctx, {
      op: "comment.create",
      riskClass: 1,
      nodeId: input.nodeId,
      payload: {
        nodeId: input.nodeId,
        commentId: id,
        parentId,
        blockId,
        quote,
        body: input.body,
      },
      inverse: null,
    });

    return { comment: view };
  },
});

export const commentResolve = defineOp({
  name: "comment.resolve",
  title: "解决或重新打开评论线程",
  description:
    "将根评论线程标记为已解决（resolved）或重新打开（open），记录解决人与时间。需具备 commenter 及以上权限。",
  input: z.object({
    nodeId: z.string(),
    commentId: z.string(),
    resolved: z.boolean(),
  }),
  output: z.object({
    comment: z.custom<CommentView>(),
  }),
  relation: "commenter",
  target: (input) => ({ type: "node", id: input.nodeId }),
  baseRisk: 1,
  reversible: true,
  mcp: true,
  async execute(input, ctx, c) {
    await ensureNodeExists(c, ctx.principal.workspace_id, input.nodeId);

    const existing = await c.query<{
      id: string;
      node_id: string;
      parent_id: string | null;
      status: "open" | "resolved";
    }>(
      `select id, node_id, parent_id, status
         from node_comments
        where id = $1 and workspace_id = $2 and deleted_at is null`,
      [input.commentId, ctx.principal.workspace_id],
    );
    const row = existing.rows[0];
    if (!row || row.node_id !== input.nodeId) {
      throw new AppError("not_found", "评论不存在");
    }
    if (row.parent_id !== null) {
      throw new AppError("bad_request", "只能对主评论执行解决或重新打开操作");
    }

    const nextStatus = input.resolved ? "resolved" : "open";
    await c.query(
      `update node_comments
          set status = $2,
              resolved_by = $3,
              resolved_at = case when $2 = 'resolved' then now() else null end,
              updated_at = now()
        where id = $1`,
      [input.commentId, nextStatus, input.resolved ? ctx.principal.id : null],
    );

    const view = await loadCommentViewById(c, ctx.principal.workspace_id, input.commentId);
    if (!view) {
      throw new AppError("internal", "更新评论后读取失败");
    }

    await recordChange(c, ctx, {
      op: "comment.resolve",
      riskClass: 1,
      nodeId: input.nodeId,
      payload: {
        nodeId: input.nodeId,
        commentId: input.commentId,
        beforeStatus: row.status,
        afterStatus: nextStatus,
      },
      inverse: null,
    });

    return { comment: view };
  },
});

export const commentDelete = defineOp({
  name: "comment.delete",
  title: "删除评论",
  description:
    "软删除指定评论（若为主评论则连带隐藏其线程回复）。仅允许评论作者本人或对目标节点具备 editor/owner 权限的用户删除。",
  input: z.object({
    nodeId: z.string(),
    commentId: z.string(),
  }),
  output: z.object({
    deleted: z.boolean(),
    commentId: z.string(),
  }),
  relation: "commenter",
  target: (input) => ({ type: "node", id: input.nodeId }),
  baseRisk: 1,
  reversible: true,
  mcp: true,
  async execute(input, ctx, c) {
    await ensureNodeExists(c, ctx.principal.workspace_id, input.nodeId);

    const existing = await c.query<{
      id: string;
      node_id: string;
      author_id: string;
      parent_id: string | null;
    }>(
      `select id, node_id, author_id, parent_id
         from node_comments
        where id = $1 and workspace_id = $2 and deleted_at is null`,
      [input.commentId, ctx.principal.workspace_id],
    );
    const row = existing.rows[0];
    if (!row || row.node_id !== input.nodeId) {
      throw new AppError("not_found", "评论不存在");
    }

    if (row.author_id !== ctx.principal.id) {
      await assertAccess(c, ctx.principal, "editor", { type: "node", id: input.nodeId });
    }

    await c.query(
      `update node_comments
          set deleted_at = now(), updated_at = now()
        where workspace_id = $1 and deleted_at is null and (id = $2 or parent_id = $2)`,
      [ctx.principal.workspace_id, input.commentId],
    );

    await recordChange(c, ctx, {
      op: "comment.delete",
      riskClass: 1,
      nodeId: input.nodeId,
      payload: {
        nodeId: input.nodeId,
        commentId: input.commentId,
        authorId: row.author_id,
      },
      inverse: null,
    });

    return { deleted: true, commentId: input.commentId };
  },
});
