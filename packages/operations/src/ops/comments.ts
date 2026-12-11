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
import { emitAgentMentionOutboxEvents, type NewlyMentionedAgent } from "../mentions.js";

const COMMENT_HANDLE_MENTION_RE = /(?<![A-Za-z0-9._+-])@([a-z0-9][a-z0-9_-]{0,62})(?![A-Za-z0-9_-])/gi;
const COMMENT_PRINCIPAL_LINK_RE = /\/u\/([0-9A-HJKMNP-TV-Z]{26})/gi;

function extractCommentMentions(body: string): { principalIds: string[]; handles: string[] } {
  const principalIds = new Set<string>();
  const handles = new Set<string>();

  COMMENT_PRINCIPAL_LINK_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = COMMENT_PRINCIPAL_LINK_RE.exec(body)) !== null) {
    if (m[1]) principalIds.add(m[1].toUpperCase());
  }

  if (body.includes("@")) {
    COMMENT_HANDLE_MENTION_RE.lastIndex = 0;
    while ((m = COMMENT_HANDLE_MENTION_RE.exec(body)) !== null) {
      const h = m[1]?.toLowerCase();
      if (h) handles.add(h);
    }
  }
  return { principalIds: [...principalIds], handles: [...handles] };
}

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

async function ensureNodeExists(c: PoolClient, workspaceId: string, nodeId: string): Promise<void> {
  const res = await c.query<{ id: string }>(
    "select id from nodes where id = $1 and workspace_id = $2 and deleted_at is null",
    [nodeId, workspaceId],
  );
  if (!res.rows[0]) {
    throw new AppError("not_found", "节点不存在");
  }
}

async function loadHiddenBlockIds(
  c: PoolClient,
  principal: PrincipalRow,
  nodeId: string,
): Promise<Set<string>> {
  const { denyRead } = await loadEffectiveBlockRestrictions(c, principal, nodeId);
  if (denyRead.size === 0) return new Set();
  const hidden = new Set(denyRead);
  const docRes = await c.query<{ doc: unknown }>(
    "select doc from nodes where id = $1 and workspace_id = $2 and deleted_at is null",
    [nodeId, principal.workspace_id],
  );
  const doc = docRes.rows[0]?.doc;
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
    await ensureNodeExists(c, ctx.principal.workspace_id, input.nodeId);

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

    const hiddenBlocks =
      res.rows.length > 0 ? await loadHiddenBlockIds(c, ctx.principal, input.nodeId) : new Set<string>();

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
    await ensureNodeExists(c, ctx.principal.workspace_id, input.nodeId);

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
      const hiddenBlocks = await loadHiddenBlockIds(c, ctx.principal, input.nodeId);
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

    const change = await recordChange(c, ctx, {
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
      inverse: { kind: "comment.delete", commentId: id, nodeId: input.nodeId },
    });

    // 从评论正文提取 @handle 与 /u/<principalId> 提及，写入 node_mentions 并通过 Outbox 唤醒被提及的 Agent
    const extracted = extractCommentMentions(input.body);
    if (extracted.principalIds.length > 0 || extracted.handles.length > 0) {
      const pRes = await c.query<{
        id: string;
        handle: string;
        display_name: string;
        kind: string;
        status: string;
      }>(
        `select id, lower(handle) as handle, display_name, kind, status
           from principals
          where workspace_id = $1
            and status <> 'revoked'
            and (id = any($2::text[]) or lower(handle) = any($3::text[]))`,
        [ctx.principal.workspace_id, extracted.principalIds, extracted.handles],
      );
      const snippet = input.body.replace(/\s+/g, " ").trim().slice(0, 160);
      const mentionBlockId = blockId ?? `comment:${id}`;
      const mentionedAgents: NewlyMentionedAgent[] = [];
      const seenTargetIds = new Set<string>();

      for (const p of pRes.rows) {
        if (seenTargetIds.has(p.id)) continue;
        seenTargetIds.add(p.id);
        await c.query(
          `insert into node_mentions
             (id, workspace_id, source_node_id, block_id, target_principal_id, author_principal_id, snippet, source)
           values ($1, $2, $3, $4, $5, $6, $7, 'comment')
           on conflict (source_node_id, block_id, target_principal_id, source) do update
             set author_principal_id = excluded.author_principal_id,
                 snippet = excluded.snippet,
                 read_at = null,
                 updated_at = now()`,
          [
            ulid(),
            ctx.principal.workspace_id,
            input.nodeId,
            mentionBlockId,
            p.id,
            ctx.principal.id,
            snippet,
          ],
        );
        if (p.kind === "agent" && p.status === "active" && p.id !== ctx.principal.id) {
          mentionedAgents.push({
            agentId: p.id,
            agentHandle: p.handle,
            agentName: p.display_name,
            blockId: mentionBlockId,
            authorPrincipalId: ctx.principal.id,
            snippet,
          });
        }
      }

      if (mentionedAgents.length > 0) {
        await emitAgentMentionOutboxEvents(c, {
          workspaceId: ctx.principal.workspace_id,
          changeId: change.id,
          nodeId: input.nodeId,
          actorId: ctx.principal.id,
          actorKind: ctx.principal.kind,
          mentions: mentionedAgents,
        });
      }
    }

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
      block_id: string | null;
      parent_block_id: string | null;
      status: "open" | "resolved";
    }>(
      `select cm.id, cm.node_id, cm.parent_id, cm.block_id, parent_cm.block_id as parent_block_id, cm.status
         from node_comments cm
         left join node_comments parent_cm on parent_cm.id = cm.parent_id
        where cm.id = $1 and cm.workspace_id = $2 and cm.deleted_at is null`,
      [input.commentId, ctx.principal.workspace_id],
    );
    const row = existing.rows[0];
    if (!row || row.node_id !== input.nodeId) {
      throw new AppError("not_found", "评论不存在");
    }
    const effectiveBlockId = row.block_id ?? row.parent_block_id;
    if (effectiveBlockId) {
      const hiddenBlocks = await loadHiddenBlockIds(c, ctx.principal, input.nodeId);
      if (hiddenBlocks.has(effectiveBlockId)) {
        throw new AppError("forbidden", "无法操作受保护或无权查看块上的评论");
      }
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
      inverse: {
        kind: "comment.setResolved",
        commentId: input.commentId,
        nodeId: input.nodeId,
        resolved: row.status === "resolved",
      },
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
      block_id: string | null;
      parent_block_id: string | null;
    }>(
      `select cm.id, cm.node_id, cm.author_id, cm.parent_id, cm.block_id, parent_cm.block_id as parent_block_id
         from node_comments cm
         left join node_comments parent_cm on parent_cm.id = cm.parent_id
        where cm.id = $1 and cm.workspace_id = $2 and cm.deleted_at is null`,
      [input.commentId, ctx.principal.workspace_id],
    );
    const row = existing.rows[0];
    if (!row || row.node_id !== input.nodeId) {
      throw new AppError("not_found", "评论不存在");
    }

    const effectiveBlockId = row.block_id ?? row.parent_block_id;
    if (effectiveBlockId) {
      const hiddenBlocks = await loadHiddenBlockIds(c, ctx.principal, input.nodeId);
      if (hiddenBlocks.has(effectiveBlockId)) {
        throw new AppError("forbidden", "无法删除受保护或无权查看块上的评论");
      }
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
      inverse: { kind: "comment.restore", commentId: input.commentId, nodeId: input.nodeId },
    });

    return { deleted: true, commentId: input.commentId };
  },
});
