import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { AppError } from "@syno/shared";
import { isBlockTree } from "@syno/blocks";
import type { PrincipalRow } from "@syno/db";
import { defineOp } from "../types.js";
import { assertAccess, hasWorkspaceRelation, nodeViewerAclExistsSql, subjectOf } from "../policy.js";
import { recordChange } from "../audit.js";
import { expandWithDescendants, loadBulkDenyReadByNode, subjectsForPrincipal } from "../block-acl.js";

/**
 * 自动时效巡检（docs/01-product-thesis.md）：
 * 凡声明了 review_due_at 且已到期的未删除节点，自动降级为 review_state = 'stale' 进入收件箱。
 */
export async function sweepExpiredNodes(c: PoolClient, workspaceId: string): Promise<number> {
  const res = await c.query(
    `update nodes
        set review_state = 'stale'
      where workspace_id = $1
        and deleted_at is null
        and review_state <> 'stale'
        and review_due_at is not null
        and review_due_at <= now()`,
    [workspaceId],
  );
  return res.rowCount ?? 0;
}

export interface InboxCounts {
  proposals: number;
  mentions: number;
  stale: number;
  failedTasks: number;
  total: number;
}

export interface MentionInboxItem {
  id: string;
  sourceNodeId: string;
  sourceTitle: string;
  sourceType: string;
  spaceId: string;
  spaceName: string;
  blockId: string;
  snippet: string;
  authorId: string;
  authorName: string;
  authorKind: string;
  readAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface StaleNodeInboxItem {
  nodeId: string;
  title: string;
  type: string;
  spaceId: string;
  spaceName: string;
  verifiedByName: string | null;
  verifiedAt: string | null;
  reviewDueAt: string | null;
  updatedAt: string;
  updatedByName: string;
  backlinkCount: number;
  reason: string;
}

export interface FailedTaskInboxItem {
  sessionId: string;
  title: string;
  agentId: string;
  agentName: string;
  agentHandle: string;
  errorMessage: string;
  failedOp: string | null;
  targetNodeId: string | null;
  targetNodeTitle: string | null;
  spaceId: string | null;
  spaceName: string | null;
  reversibleChangeCount: number;
  startedAt: string;
  failedAt: string;
  acknowledgedAt: string | null;
  acknowledgedByName: string | null;
}

const NODE_VIEWER_ACL_SQL = nodeViewerAclExistsSql("$2", "n", false, "$1");

const WORKSPACE_VIEWER_ACL_SQL = `
  exists (
    select 1 from grants g
     where g.workspace_id = $1
       and g.subject = $2
       and g.object = 'workspace:' || $1
       and g.relation = any(array['viewer','commenter','approver','editor','publisher','owner'])
       and (g.expires_at is null or g.expires_at > now())
  )
`;

async function filterVisibleMentions<T extends { source_node_id: string; block_id: string }>(
  c: PoolClient,
  workspaceId: string,
  principal: PrincipalRow,
  rows: T[],
): Promise<T[]> {
  if (rows.length === 0) return rows;
  const nodeIds = [...new Set(rows.map((r) => r.source_node_id))];
  const denyMap = await loadBulkDenyReadByNode(c, principal, nodeIds);
  if (denyMap.size === 0) return rows;

  const docRes = await c.query<{ id: string; doc: unknown }>(
    "select id, doc from nodes where workspace_id = $1 and id = any($2::text[])",
    [workspaceId, [...denyMap.keys()]],
  );
  const docByNode = new Map(docRes.rows.map((r) => [r.id, r.doc]));

  const hiddenByNode = new Map<string, Set<string>>();
  for (const [nid, denySet] of denyMap) {
    const doc = docByNode.get(nid);
    const hidden = new Set(denySet);
    if (isBlockTree(doc)) {
      for (const id of expandWithDescendants(doc, denySet)) {
        hidden.add(id);
      }
    }
    hiddenByNode.set(nid, hidden);
  }
  return rows.filter((r) => !hiddenByNode.get(r.source_node_id)?.has(r.block_id));
}

async function computeInboxCounts(
  c: PoolClient,
  workspaceId: string,
  principal: PrincipalRow,
  pool?: Pool,
  knownHasWsViewer?: boolean,
): Promise<InboxCounts> {
  const principalId = principal.id;
  const viewerSubject = subjectOf(principalId);
  const hasWsViewer =
    knownHasWsViewer ?? (await hasWorkspaceRelation(c, principal, "viewer", pool));

  const res = hasWsViewer
    ? await c.query<{
        proposals: number | string;
        mentions: number | string;
        stale: number | string;
        failed_tasks: number | string;
      }>(
        `select
           (
             select count(*)::int
               from proposals p
              where p.workspace_id = $1
                and p.status = 'open'
           ) as proposals,
           (
             select count(*)::int
               from node_mentions m
               join nodes n on n.id = m.source_node_id
              where m.workspace_id = $1
                and m.target_principal_id = $2
                and m.read_at is null
                and n.deleted_at is null
           ) as mentions,
           (
             select count(*)::int
               from nodes n
              where n.workspace_id = $1
                and n.deleted_at is null
                and n.review_state = 'stale'
           ) as stale,
           (
             select count(*)::int
               from agent_sessions s
              where s.workspace_id = $1
                and s.status = 'failed'
                and s.acknowledged_at is null
           ) as failed_tasks`,
        [workspaceId, principalId],
      )
    : await c.query<{
        proposals: number | string;
        mentions: number | string;
        stale: number | string;
        failed_tasks: number | string;
      }>(
        `select
           (
             select count(*)::int
               from proposals p
              where p.workspace_id = $1
                and p.status = 'open'
                and (p.author_id = $3 or ${WORKSPACE_VIEWER_ACL_SQL})
           ) as proposals,
           (
             select count(*)::int
               from node_mentions m
               join nodes n on n.id = m.source_node_id
              where m.workspace_id = $1
                and m.target_principal_id = $3
                and m.read_at is null
                and n.deleted_at is null
                and ${NODE_VIEWER_ACL_SQL}
           ) as mentions,
           (
             select count(*)::int
               from nodes n
              where n.workspace_id = $1
                and n.deleted_at is null
                and n.review_state = 'stale'
                and ${NODE_VIEWER_ACL_SQL}
           ) as stale,
           (
             select count(*)::int
               from agent_sessions s
              where s.workspace_id = $1
                and s.status = 'failed'
                and s.acknowledged_at is null
                and (
                  s.principal_id = $3
                  or ${WORKSPACE_VIEWER_ACL_SQL}
                  or exists (
                    select 1 from nodes n
                     where n.id = s.target_node_id
                       and n.deleted_at is null
                       and ${NODE_VIEWER_ACL_SQL}
                  )
                )
           ) as failed_tasks`,
        [workspaceId, viewerSubject, principalId],
      );

  const row = res.rows[0];
  const proposals = Number(row?.proposals ?? 0);
  let mentions = Number(row?.mentions ?? 0);
  if (mentions > 0) {
    // 先极速探测主体是否存在任何 block_acl deny_read 例外，无例外时绝不加载大 JSONB nodes.doc
    const denyProbe = await c.query<{ ok: boolean }>(
      `select exists (
         select 1 from block_acl
          where workspace_id = $1
            and subject = any($2::text[])
            and effect = 'deny_read'
       ) as ok`,
      [workspaceId, subjectsForPrincipal(principal)],
    );
    if (denyProbe.rows[0]?.ok === true) {
      const unreadMentions = hasWsViewer
        ? await c.query<{ source_node_id: string; block_id: string }>(
            `select m.source_node_id, m.block_id
               from node_mentions m
               join nodes n on n.id = m.source_node_id
              where m.workspace_id = $1
                and m.target_principal_id = $2
                and m.read_at is null
                and n.deleted_at is null`,
            [workspaceId, principalId],
          )
        : await c.query<{ source_node_id: string; block_id: string }>(
            `select m.source_node_id, m.block_id
               from node_mentions m
               join nodes n on n.id = m.source_node_id
              where m.workspace_id = $1
                and m.target_principal_id = $3
                and m.read_at is null
                and n.deleted_at is null
                and ${NODE_VIEWER_ACL_SQL}`,
            [workspaceId, viewerSubject, principalId],
          );
      const visibleUnread = await filterVisibleMentions(c, workspaceId, principal, unreadMentions.rows);
      mentions = visibleUnread.length;
    }
  }
  const stale = Number(row?.stale ?? 0);
  const failedTasks = Number(row?.failed_tasks ?? 0);

  return {
    proposals,
    mentions,
    stale,
    failedTasks,
    total: proposals + mentions + stale + failedTasks,
  };
}

const InboxCountsSchema = z.object({
  proposals: z.number(),
  mentions: z.number(),
  stale: z.number(),
  failedTasks: z.number(),
  total: z.number(),
});

const MentionInboxItemSchema = z.object({
  id: z.string(),
  sourceNodeId: z.string(),
  sourceTitle: z.string(),
  sourceType: z.string(),
  spaceId: z.string(),
  spaceName: z.string(),
  blockId: z.string(),
  snippet: z.string(),
  authorId: z.string(),
  authorName: z.string(),
  authorKind: z.string(),
  readAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

const StaleNodeInboxItemSchema = z.object({
  nodeId: z.string(),
  title: z.string(),
  type: z.string(),
  spaceId: z.string(),
  spaceName: z.string(),
  verifiedByName: z.string().nullable(),
  verifiedAt: z.string().nullable(),
  reviewDueAt: z.string().nullable(),
  updatedAt: z.string(),
  updatedByName: z.string(),
  backlinkCount: z.number(),
  reason: z.string(),
});

const FailedTaskInboxItemSchema = z.object({
  sessionId: z.string(),
  title: z.string(),
  agentId: z.string(),
  agentName: z.string(),
  agentHandle: z.string(),
  errorMessage: z.string(),
  failedOp: z.string().nullable(),
  targetNodeId: z.string().nullable(),
  targetNodeTitle: z.string().nullable(),
  spaceId: z.string().nullable(),
  spaceName: z.string().nullable(),
  reversibleChangeCount: z.number(),
  startedAt: z.string(),
  failedAt: z.string(),
  acknowledgedAt: z.string().nullable(),
  acknowledgedByName: z.string().nullable(),
});

export const inboxSummary = defineOp({
  name: "inbox.summary",
  title: "收件箱待办计数",
  description:
    "自动巡检已过期的知识节点，并返回当前主体在收件箱四类分栏（待批提案、未读提及、过期知识、未处理失败任务）中的待处理计数。",
  input: z.object({}),
  output: z.object({
    counts: InboxCountsSchema,
  }),
  relation: "viewer",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id, anyScope: true }),
  baseRisk: 0,
  reversible: false,
  mcp: true,
  async execute(_input, ctx, c) {
    await sweepExpiredNodes(c, ctx.principal.workspace_id);
    const counts = await computeInboxCounts(c, ctx.principal.workspace_id, ctx.principal, ctx.pool);
    return { counts };
  },
});

export const inboxList = defineOp({
  name: "inbox.list",
  title: "查询收件箱四类明细",
  description:
    "自动巡检已到期的知识节点，并返回收件箱四类计数及「提及」「过期知识」「失败任务」的完整列表（提案明细由 proposal.list 提供）。只读操作。",
  input: z.object({
    includeReadMentions: z.boolean().default(true).describe("是否同时返回已读提及"),
    includeAckedTasks: z.boolean().default(true).describe("是否同时返回已归档的失败任务"),
    limit: z.number().int().min(1).max(100).default(50),
  }),
  output: z.object({
    counts: InboxCountsSchema,
    mentions: z.array(MentionInboxItemSchema),
    staleNodes: z.array(StaleNodeInboxItemSchema),
    failedTasks: z.array(FailedTaskInboxItemSchema),
  }),
  relation: "viewer",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id, anyScope: true }),
  baseRisk: 0,
  reversible: false,
  mcp: true,
  async execute(input, ctx, c) {
    const wsId = ctx.principal.workspace_id;
    const viewerSubject = subjectOf(ctx.principal.id);

    await sweepExpiredNodes(c, wsId);
    const hasWsViewer = await hasWorkspaceRelation(c, ctx.principal, "viewer", ctx.pool);
    const counts = await computeInboxCounts(c, wsId, ctx.principal, ctx.pool, hasWsViewer);

    const mentionRows = hasWsViewer
      ? await c.query<{
          id: string;
          source_node_id: string;
          source_title: string;
          source_type: string;
          space_id: string;
          space_name: string;
          block_id: string;
          snippet: string;
          author_id: string;
          author_name: string;
          author_kind: string;
          read_at: Date | null;
          created_at: Date;
          updated_at: Date;
        }>(
          `select m.id,
                  m.source_node_id,
                  n.title as source_title,
                  n.type as source_type,
                  n.space_id as space_id,
                  sp.name as space_name,
                  m.block_id,
                  m.snippet,
                  m.author_principal_id as author_id,
                  ap.display_name as author_name,
                  ap.kind as author_kind,
                  m.read_at,
                  m.created_at,
                  m.updated_at
             from node_mentions m
             join nodes n on n.id = m.source_node_id
             join spaces sp on sp.id = n.space_id
             join principals ap on ap.id = m.author_principal_id
            where m.workspace_id = $1
              and m.target_principal_id = $2
              and ($3::boolean = true or m.read_at is null)
              and n.deleted_at is null
            order by (m.read_at is not null) asc, m.updated_at desc
            limit $4`,
          [wsId, ctx.principal.id, input.includeReadMentions, input.limit],
        )
      : await c.query<{
          id: string;
          source_node_id: string;
          source_title: string;
          source_type: string;
          space_id: string;
          space_name: string;
          block_id: string;
          snippet: string;
          author_id: string;
          author_name: string;
          author_kind: string;
          read_at: Date | null;
          created_at: Date;
          updated_at: Date;
        }>(
          `select m.id,
                  m.source_node_id,
                  n.title as source_title,
                  n.type as source_type,
                  n.space_id as space_id,
                  sp.name as space_name,
                  m.block_id,
                  m.snippet,
                  m.author_principal_id as author_id,
                  ap.display_name as author_name,
                  ap.kind as author_kind,
                  m.read_at,
                  m.created_at,
                  m.updated_at
             from node_mentions m
             join nodes n on n.id = m.source_node_id
             join spaces sp on sp.id = n.space_id
             join principals ap on ap.id = m.author_principal_id
            where m.workspace_id = $1
              and m.target_principal_id = $3
              and ($4::boolean = true or m.read_at is null)
              and n.deleted_at is null
              and ${NODE_VIEWER_ACL_SQL}
            order by (m.read_at is not null) asc, m.updated_at desc
            limit $5`,
          [wsId, viewerSubject, ctx.principal.id, input.includeReadMentions, input.limit],
        );

    const visibleMentionRows = await filterVisibleMentions(c, wsId, ctx.principal, mentionRows.rows);
    const mentions: MentionInboxItem[] = visibleMentionRows.map((r) => ({
      id: r.id,
      sourceNodeId: r.source_node_id,
      sourceTitle: r.source_title || "无标题",
      sourceType: r.source_type,
      spaceId: r.space_id,
      spaceName: r.space_name,
      blockId: r.block_id,
      snippet: r.snippet,
      authorId: r.author_id,
      authorName: r.author_name,
      authorKind: r.author_kind,
      readAt: r.read_at ? r.read_at.toISOString() : null,
      createdAt: r.created_at.toISOString(),
      updatedAt: r.updated_at.toISOString(),
    }));

    const staleRows = hasWsViewer
      ? await c.query<{
          id: string;
          title: string;
          type: string;
          space_id: string;
          space_name: string;
          verified_by_name: string | null;
          verified_at: Date | null;
          review_due_at: Date | null;
          stale_reason: string | null;
          updated_at: Date;
          updated_by_name: string;
          backlink_count: string;
        }>(
          `select n.id,
                  n.title,
                  n.type,
                  n.space_id as space_id,
                  sp.name as space_name,
                  vp.display_name as verified_by_name,
                  n.verified_at,
                  n.review_due_at,
                  n.stale_reason,
                  n.updated_at,
                  up.display_name as updated_by_name,
                  (
                    select count(distinct l.source_node_id)::text
                      from node_links l
                      join nodes sn on sn.id = l.source_node_id
                     where l.workspace_id = n.workspace_id
                       and l.target_node_id = n.id
                       and sn.deleted_at is null
                  ) as backlink_count
             from nodes n
             join spaces sp on sp.id = n.space_id
             join principals up on up.id = n.updated_by
             left join principals vp on vp.id = n.verified_by
            where n.workspace_id = $1
              and n.deleted_at is null
              and n.review_state = 'stale'
            order by coalesce(n.review_due_at, n.updated_at) asc
            limit $2`,
          [wsId, input.limit],
        )
      : await c.query<{
          id: string;
          title: string;
          type: string;
          space_id: string;
          space_name: string;
          verified_by_name: string | null;
          verified_at: Date | null;
          review_due_at: Date | null;
          stale_reason: string | null;
          updated_at: Date;
          updated_by_name: string;
          backlink_count: string;
        }>(
          `select n.id,
                  n.title,
                  n.type,
                  n.space_id as space_id,
                  sp.name as space_name,
                  vp.display_name as verified_by_name,
                  n.verified_at,
                  n.review_due_at,
                  n.stale_reason,
                  n.updated_at,
                  up.display_name as updated_by_name,
                  (
                    select count(distinct l.source_node_id)::text
                      from node_links l
                      join nodes sn on sn.id = l.source_node_id
                     where l.workspace_id = n.workspace_id
                       and l.target_node_id = n.id
                       and sn.deleted_at is null
                  ) as backlink_count
             from nodes n
             join spaces sp on sp.id = n.space_id
             join principals up on up.id = n.updated_by
             left join principals vp on vp.id = n.verified_by
            where n.workspace_id = $1
              and n.deleted_at is null
              and n.review_state = 'stale'
              and ${NODE_VIEWER_ACL_SQL}
            order by coalesce(n.review_due_at, n.updated_at) asc
            limit $3`,
          [wsId, viewerSubject, input.limit],
        );

    const staleNodes: StaleNodeInboxItem[] = staleRows.rows.map((r) => {
      const dueStr = r.review_due_at ? r.review_due_at.toLocaleDateString("zh-CN") : null;
      const reason =
        r.stale_reason?.trim() ||
        (r.review_due_at && r.review_due_at.getTime() <= Date.now()
          ? `复盘限期已于 ${dueStr} 到期`
          : "已标记为过期，等待人工复盘确认");
      return {
        nodeId: r.id,
        title: r.title || "无标题",
        type: r.type,
        spaceId: r.space_id,
        spaceName: r.space_name,
        verifiedByName: r.verified_by_name,
        verifiedAt: r.verified_at ? r.verified_at.toISOString() : null,
        reviewDueAt: r.review_due_at ? r.review_due_at.toISOString() : null,
        updatedAt: r.updated_at.toISOString(),
        updatedByName: r.updated_by_name,
        backlinkCount: Number(r.backlink_count ?? 0),
        reason,
      };
    });

    const failedRows = hasWsViewer
      ? await c.query<{
          id: string;
          title: string;
          agent_id: string;
          agent_name: string;
          agent_handle: string;
          error_message: string | null;
          failed_op: string | null;
          target_node_id: string | null;
          target_node_title: string | null;
          space_id: string | null;
          space_name: string | null;
          reversible_count: string;
          started_at: Date;
          closed_at: Date | null;
          created_at: Date;
          acknowledged_at: Date | null;
          ack_by_name: string | null;
        }>(
          `select s.id,
                  s.title,
                  s.principal_id as agent_id,
                  ap.display_name as agent_name,
                  ap.handle as agent_handle,
                  s.error_message,
                  s.failed_op,
                  s.target_node_id,
                  tn.title as target_node_title,
                  tn.space_id as space_id,
                  sp.name as space_name,
                  (
                    select count(*)::text
                      from changes c
                     where c.session_id = s.id
                       and c.status = 'applied'
                       and c.inverse is not null
                  ) as reversible_count,
                  s.started_at,
                  s.closed_at,
                  s.created_at,
                  s.acknowledged_at,
                  kp.display_name as ack_by_name
             from agent_sessions s
             join principals ap on ap.id = s.principal_id
             left join nodes tn on tn.id = s.target_node_id and tn.deleted_at is null
             left join spaces sp on sp.id = tn.space_id
             left join principals kp on kp.id = s.acknowledged_by
            where s.workspace_id = $1
              and s.status = 'failed'
              and ($2::boolean = true or s.acknowledged_at is null)
            order by (s.acknowledged_at is not null) asc, coalesce(s.closed_at, s.created_at) desc
            limit $3`,
          [wsId, input.includeAckedTasks, input.limit],
        )
      : await c.query<{
          id: string;
          title: string;
          agent_id: string;
          agent_name: string;
          agent_handle: string;
          error_message: string | null;
          failed_op: string | null;
          target_node_id: string | null;
          target_node_title: string | null;
          space_id: string | null;
          space_name: string | null;
          reversible_count: string;
          started_at: Date;
          closed_at: Date | null;
          created_at: Date;
          acknowledged_at: Date | null;
          ack_by_name: string | null;
        }>(
          `select s.id,
                  s.title,
                  s.principal_id as agent_id,
                  ap.display_name as agent_name,
                  ap.handle as agent_handle,
                  s.error_message,
                  s.failed_op,
                  s.target_node_id,
                  tn.title as target_node_title,
                  tn.space_id as space_id,
                  sp.name as space_name,
                  (
                    select count(*)::text
                      from changes c
                     where c.session_id = s.id
                       and c.status = 'applied'
                       and c.inverse is not null
                  ) as reversible_count,
                  s.started_at,
                  s.closed_at,
                  s.created_at,
                  s.acknowledged_at,
                  kp.display_name as ack_by_name
             from agent_sessions s
             join principals ap on ap.id = s.principal_id
             left join nodes tn on tn.id = s.target_node_id and tn.deleted_at is null
             left join spaces sp on sp.id = tn.space_id
             left join principals kp on kp.id = s.acknowledged_by
            where s.workspace_id = $1
              and s.status = 'failed'
              and ($4::boolean = true or s.acknowledged_at is null)
              and (
                s.principal_id = $3
                or ${WORKSPACE_VIEWER_ACL_SQL}
                or exists (
                  select 1 from nodes n
                   where n.id = s.target_node_id
                     and n.deleted_at is null
                     and ${NODE_VIEWER_ACL_SQL}
                )
              )
            order by (s.acknowledged_at is not null) asc, coalesce(s.closed_at, s.created_at) desc
            limit $5`,
          [wsId, viewerSubject, ctx.principal.id, input.includeAckedTasks, input.limit],
        );

    const failedTasks: FailedTaskInboxItem[] = failedRows.rows.map((r) => ({
      sessionId: r.id,
      title: r.title || "未命名任务",
      agentId: r.agent_id,
      agentName: r.agent_name,
      agentHandle: r.agent_handle,
      errorMessage: r.error_message || "任务执行异常中止",
      failedOp: r.failed_op,
      targetNodeId: r.target_node_id,
      targetNodeTitle: r.target_node_title ? r.target_node_title || "无标题" : null,
      spaceId: r.space_id ?? null,
      spaceName: r.space_name ?? null,
      reversibleChangeCount: Number(r.reversible_count ?? 0),
      startedAt: r.started_at.toISOString(),
      failedAt: (r.closed_at ?? r.created_at).toISOString(),
      acknowledgedAt: r.acknowledged_at ? r.acknowledged_at.toISOString() : null,
      acknowledgedByName: r.ack_by_name,
    }));

    return {
      counts,
      mentions,
      staleNodes,
      failedTasks,
    };
  },
});

export const inboxMarkMentionRead = defineOp({
  name: "inbox.markMentionRead",
  title: "标记提及已读",
  description: "将当前主体收到的单条、多条或全部提及标记为已读（或恢复未读）。",
  input: z.object({
    mentionIds: z.array(z.string()).optional(),
    all: z.boolean().optional().describe("为 true 时将当前主体全部未读提及标为已读"),
    unread: z.boolean().optional().describe("为 true 时恢复为未读"),
  }),
  output: z.object({ updated: z.number() }),
  relation: "viewer",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id, anyScope: true }),
  baseRisk: 0,
  reversible: false,
  mcp: true,
  async execute(input, ctx, c) {
    if (!input.all && (!input.mentionIds || input.mentionIds.length === 0)) {
      throw new AppError("bad_request", "请指定 mentionIds 或设置 all: true");
    }
    const wsId = ctx.principal.workspace_id;
    const viewerSubject = subjectOf(ctx.principal.id);
    const pid = ctx.principal.id;

    if (input.all) {
      const res = await c.query(
        `update node_mentions m
            set read_at = case when $4::boolean then null else now() end
           from nodes n
          where m.workspace_id = $1
            and m.target_principal_id = $3
            and n.id = m.source_node_id
            and n.deleted_at is null
            and ${NODE_VIEWER_ACL_SQL}
            and ($4::boolean = true and m.read_at is not null or $4::boolean = false and m.read_at is null)`,
        [wsId, viewerSubject, pid, Boolean(input.unread)],
      );
      return { updated: res.rowCount ?? 0 };
    }

    const res = await c.query(
      `update node_mentions m
          set read_at = case when $5::boolean then null else now() end
         from nodes n
        where m.workspace_id = $1
          and m.target_principal_id = $3
          and m.id = any($4::text[])
          and n.id = m.source_node_id
          and n.deleted_at is null
          and ${NODE_VIEWER_ACL_SQL}`,
      [wsId, viewerSubject, pid, input.mentionIds!, Boolean(input.unread)],
    );
    return { updated: res.rowCount ?? 0 };
  },
});

export const inboxAckFailedTask = defineOp({
  name: "inbox.ackFailedTask",
  title: "确认归档失败任务",
  description: "人类在收件箱确认已知悉并处理某条或全部失败的 Agent 任务会话。",
  input: z.object({
    sessionIds: z.array(z.string()).optional(),
    all: z.boolean().optional(),
  }),
  output: z.object({ updated: z.number() }),
  relation: "editor",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id }),
  baseRisk: 0,
  reversible: false,
  mcp: false,
  humanOnly: true,
  async execute(input, ctx, c) {
    if (!input.all && (!input.sessionIds || input.sessionIds.length === 0)) {
      throw new AppError("bad_request", "请指定 sessionIds 或设置 all: true");
    }
    const wsId = ctx.principal.workspace_id;
    if (input.all) {
      const res = await c.query(
        `update agent_sessions
            set acknowledged_at = now(), acknowledged_by = $2
          where workspace_id = $1
            and status = 'failed'
            and acknowledged_at is null`,
        [wsId, ctx.principal.id],
      );
      return { updated: res.rowCount ?? 0 };
    }
    const res = await c.query(
      `update agent_sessions
          set acknowledged_at = coalesce(acknowledged_at, now()),
              acknowledged_by = coalesce(acknowledged_by, $2)
        where workspace_id = $1
          and status = 'failed'
          and id = any($3::text[])`,
      [wsId, ctx.principal.id, input.sessionIds!],
    );
    return { updated: res.rowCount ?? 0 };
  },
});

export const inboxReverifyStale = defineOp({
  name: "inbox.reverifyStale",
  title: "复盘确认过期知识",
  description:
    "人类审阅人在收件箱对单篇或多篇已过期的知识页面完成复盘，重新签署为「已验证（verified）」并顺延下次复盘限期。",
  input: z.object({
    nodeIds: z.array(z.string().min(1)).min(1).max(50),
    extendDays: z.number().int().min(1).max(3650).default(90),
  }),
  output: z.object({ updated: z.number(), reviewDueAt: z.string() }),
  relation: "approver",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id, anyScope: true }),
  baseRisk: 1,
  reversible: true,
  mcp: false,
  humanOnly: true,
  async execute(input, ctx, c) {
    const dueDate = new Date(Date.now() + input.extendDays * 86_400_000);
    const dueIso = dueDate.toISOString();
    let updated = 0;

    for (const nodeId of input.nodeIds) {
      await assertAccess(c, ctx.principal, "approver", { type: "node", id: nodeId });
      const prev = await c.query<{ review_state: string; review_due_at: Date | null }>(
        "select review_state, review_due_at from nodes where id = $1 and workspace_id = $2 and deleted_at is null",
        [nodeId, ctx.principal.workspace_id],
      );
      const row = prev.rows[0];
      if (!row) continue;

      await c.query(
        `update nodes
            set review_state = 'verified',
                verified_by = $2,
                verified_at = now(),
                review_due_at = $3::timestamptz,
                stale_reason = null,
                tainted_by_node_id = null,
                updated_by = $2,
                updated_at = now()
          where id = $1`,
        [nodeId, ctx.principal.id, dueIso],
      );

      await recordChange(c, ctx, {
        op: "node.setReviewState",
        riskClass: 1,
        nodeId,
        payload: {
          nodeId,
          before: row.review_state,
          after: "verified",
          reviewDueAt: dueIso,
        },
        inverse: {
          kind: "node.setReviewState",
          nodeId,
          reviewState: row.review_state,
          reviewDueAt: row.review_due_at ? row.review_due_at.toISOString() : null,
        },
      });
      updated++;
    }

    if (updated === 0) {
      throw new AppError("not_found", "未找到可复盘的目标页面");
    }

    return { updated, reviewDueAt: dueIso };
  },
});
