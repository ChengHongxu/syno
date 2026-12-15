import { visibleStaleReasonSql } from "../epistemic.js";
import type { PoolClient } from "pg";
import { z } from "zod";
import { AppError } from "@syno/shared";
import { defineOp, type OpContext } from "../types.js";
import { accessSubjects, allSubjectsViewNodeSql, assertDelegatedAccess, hasWorkspaceRelation, subjectOf, subjectParams, visibleChangeTargetSql, visibleNodeRefSql, visibleProposalTargetsSql } from "../policy.js";
import { recordChange } from "../audit.js";
import { agentDispatchTask, type DispatchTaskResult } from "./tasks.js";
import { countMemoryCandidatesBySpace } from "./memories.js";
import { expandedHiddenSet, loadBulkDenyReadByNode, subjectsForPrincipal } from "../block-acl.js";

/**
 * 自动时效巡检（docs/user-guide.md & docs/developer/architecture.md）：
 * 凡声明了 review_due_at 且已到期的未删除节点，自动降级为 review_state = 'stale' 进入收件箱。
 */
export async function sweepExpiredNodes(c: PoolClient, workspaceId: string): Promise<number> {
  const mode = await c.query<{ transaction_read_only: string }>("show transaction_read_only");
  if (mode.rows[0]?.transaction_read_only === "on") return 0;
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
  memoryCandidates: number;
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

const STALE_NODE_SQL = "(n.review_state = 'stale' or n.review_due_at <= now())";

async function inboxScope(c: PoolClient, ctx: OpContext) {
  const actors = ctx.actByPrincipal && ctx.actByPrincipal.id !== ctx.principal.id
    ? [ctx.principal, ctx.actByPrincipal] : [ctx.principal];
  const scoped: string[] = [];
  for (const actor of actors) {
    if (!(await hasWorkspaceRelation(c, actor, "viewer"))) scoped.push(subjectOf(actor.id));
  }
  return { scoped, subjects: accessSubjects(ctx.principal, ctx.actByPrincipal), blockSubjects: [...new Set(actors.flatMap(subjectsForPrincipal))] };
}

function inboxVisibility(scoped: string[], start: number) {
  const subjects = subjectParams(scoped, start);
  return {
    node: (alias: string) => allSubjectsViewNodeSql(subjects, alias),
  };
}

function failedSessionVisibility(scoped: string[], subjects: string[], start: number) {
  const viewers = subjectParams(subjects, start);
  const own = viewers.filter((_, i) => scoped.includes(subjects[i]!))
    .map((subject) => `s.principal_id = substring(${subject}::text from 11)`).join(" and ") || "true";
  return `(case when s.target_node_id is not null
     then ${visibleNodeRefSql(viewers, "s.workspace_id", "s.target_node_id")}
     else (${own}) and not exists (select 1 from changes ch where ch.session_id = s.id
       and not ${visibleChangeTargetSql(viewers, "ch")}) end)`;
}

async function filterVisibleBlockRows<T extends { source_node_id: string; block_id: string }>(
  c: PoolClient,
  ctx: OpContext,
  rows: T[],
): Promise<T[]> {
  if (rows.length === 0) return rows;
  const nodeIds = [...new Set(rows.map((r) => r.source_node_id))];
  const denyMap = await loadBulkDenyReadByNode(c, ctx.principal, nodeIds, ctx.actByPrincipal);
  if (denyMap.size === 0) return rows;

  const docRes = await c.query<{ id: string; doc: unknown }>(
    "select id, doc from nodes where workspace_id = $1 and id = any($2::text[])",
    [ctx.principal.workspace_id, [...denyMap.keys()]],
  );
  const docByNode = new Map(docRes.rows.map((r) => [r.id, r.doc]));

  const hiddenByNode = new Map<string, Set<string>>();
  for (const [nid, denySet] of denyMap) {
    hiddenByNode.set(nid, expandedHiddenSet(docByNode.get(nid), denySet));
  }
  return rows.filter((r) => !hiddenByNode.get(r.source_node_id)?.has(r.block_id));
}

async function computeInboxCounts(
  c: PoolClient,
  ctx: OpContext,
  scope: Awaited<ReturnType<typeof inboxScope>>,
) {
  const workspaceId = ctx.principal.workspace_id;
  const access = inboxVisibility(scope.scoped, 3);
  const params = [workspaceId, ctx.principal.id, ...scope.scoped];
  const viewers = subjectParams(scope.subjects, params.length + 1);
  const failedAccess = failedSessionVisibility(scope.scoped, scope.subjects, params.length + 1);
  const unreadMentionsSql = `from node_mentions m join nodes n on n.id = m.source_node_id
    where m.workspace_id = $1 and m.target_principal_id = $2 and m.read_at is null
      and n.deleted_at is null and ${access.node("n")}`;
  const res = await c.query<{ proposals: number; mentions: number; stale: number; failed_tasks: number }>(
    `select
       (select count(*)::int from proposals p
         where p.workspace_id = $1 and p.status = 'open' and ${visibleProposalTargetsSql(viewers, "p.id")}) as proposals,
       (select count(*)::int ${unreadMentionsSql}) as mentions,
       (select count(*)::int from nodes n where n.workspace_id = $1
         and n.deleted_at is null and ${STALE_NODE_SQL} and ${access.node("n")}) as stale,
       (select count(*)::int from agent_sessions s
         where s.workspace_id = $1 and s.status = 'failed' and s.acknowledged_at is null
           and ${failedAccess}) as failed_tasks`,
    [...params, ...scope.subjects],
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
      [workspaceId, scope.blockSubjects],
    );
    if (denyProbe.rows[0]?.ok === true) {
      const unreadMentions = await c.query<{ source_node_id: string; block_id: string }>(
        `select m.source_node_id, m.block_id ${unreadMentionsSql}`, params,
      );
      const visibleUnread = await filterVisibleBlockRows(c, ctx, unreadMentions.rows);
      mentions = visibleUnread.length;
    }
  }
  const stale = Number(row?.stale ?? 0);
  const failedTasks = Number(row?.failed_tasks ?? 0);
  const memoryCandidateCountsBySpace = await countMemoryCandidatesBySpace(c, ctx);
  const memoryCandidates = memoryCandidateCountsBySpace.reduce((total, item) => total + item.count, 0);

  const counts: InboxCounts = {
    proposals,
    mentions,
    stale,
    failedTasks,
    memoryCandidates,
    total: proposals + mentions + stale + failedTasks + memoryCandidates,
  };
  return { counts, memoryCandidateCountsBySpace };
}

const InboxCountsSchema = z.object({
  proposals: z.number(),
  mentions: z.number(),
  stale: z.number(),
  failedTasks: z.number(),
  memoryCandidates: z.number(),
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
    "返回当前主体在收件箱各分栏中的待处理计数。",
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
    const { counts } = await computeInboxCounts(c, ctx, await inboxScope(c, ctx));
    return { counts };
  },
});

export const inboxList = defineOp({
  name: "inbox.list",
  title: "查询收件箱明细",
  description:
    "返回收件箱计数及「提及」「过期知识」「失败任务」的列表。只读操作。",
  input: z.object({
    includeReadMentions: z.boolean().default(true).describe("是否同时返回已读提及"),
    includeAckedTasks: z.boolean().default(true).describe("是否同时返回已归档的失败任务"),
    limit: z.number().int().min(1).max(100).default(50),
  }),
  output: z.object({
    counts: InboxCountsSchema,
    memoryCandidateCountsBySpace: z.array(z.object({ spaceId: z.string().nullable(), count: z.number() })),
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
    const scope = await inboxScope(c, ctx);
    const { counts, memoryCandidateCountsBySpace } = await computeInboxCounts(c, ctx, scope);
    const mentionAccess = inboxVisibility(scope.scoped, 5);
    const staleAccess = inboxVisibility(scope.scoped, 3);
    const failedAccess = failedSessionVisibility(scope.scoped, scope.subjects, 4);

    type MentionRow = {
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
      updated_at_cursor: string;
    };
    const visibleMentionRows: MentionRow[] = [];
    let cursor: MentionRow | undefined;
    while (visibleMentionRows.length < input.limit) {
      const params: unknown[] = [wsId, ctx.principal.id, input.includeReadMentions, input.limit, ...scope.scoped];
      let seek = "";
      if (cursor) {
        const unreadParam = params.push(cursor.read_at === null);
        const updatedAtParam = params.push(cursor.updated_at_cursor);
        const idParam = params.push(cursor.id);
        seek = `and ((m.read_at is null), m.updated_at, m.id) < ($${unreadParam}::boolean, $${updatedAtParam}::timestamptz, $${idParam}::text)`;
      }
      const batch = await c.query<MentionRow>(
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
                m.updated_at, m.updated_at::text as updated_at_cursor
           from node_mentions m
           join nodes n on n.id = m.source_node_id
           join spaces sp on sp.id = n.space_id
           join principals ap on ap.id = m.author_principal_id
          where m.workspace_id = $1
            and m.target_principal_id = $2
            and ($3::boolean = true or m.read_at is null)
            and n.deleted_at is null
            and ${mentionAccess.node("n")}
            ${seek}
          order by (m.read_at is null) desc, m.updated_at desc, m.id desc
          limit $4`,
        params,
      );
      if (batch.rows.length === 0) break;
      visibleMentionRows.push(...await filterVisibleBlockRows(c, ctx, batch.rows));
      if (batch.rows.length < input.limit) break;
      cursor = batch.rows[batch.rows.length - 1];
    }

    const mentions: MentionInboxItem[] = visibleMentionRows.slice(0, input.limit).map((r) => ({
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

    const staleRows = await c.query<{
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
    }>(
      `select n.id,
              n.title,
              n.type,
              n.space_id as space_id,
              sp.name as space_name,
              vp.display_name as verified_by_name,
              n.verified_at,
              n.review_due_at,
              ${visibleStaleReasonSql("n", subjectParams(scope.subjects, 3 + scope.scoped.length))} as stale_reason,
              n.updated_at,
              up.display_name as updated_by_name
         from nodes n
         join spaces sp on sp.id = n.space_id
         join principals up on up.id = n.updated_by
         left join principals vp on vp.id = n.verified_by
        where n.workspace_id = $1
          and n.deleted_at is null
          and ${STALE_NODE_SQL}
          and ${staleAccess.node("n")}
        order by coalesce(n.review_due_at, n.updated_at) asc
        limit $2`,
      [wsId, input.limit, ...scope.scoped, ...scope.subjects],
    );

    const backlinks = new Map<string, Set<string>>();
    if (staleRows.rows.length) {
      const links = await c.query<{ source_node_id: string; target_node_id: string; block_id: string }>(
        `select l.source_node_id, l.target_node_id, l.block_id from node_links l
           join nodes n on n.id = l.source_node_id and n.deleted_at is null
          where l.workspace_id = $1 and l.target_node_id = any($2::text[]) and ${staleAccess.node("n")}`,
        [wsId, staleRows.rows.map((row) => row.id), ...scope.scoped],
      );
      for (const link of await filterVisibleBlockRows(c, ctx, links.rows)) {
        const sources = backlinks.get(link.target_node_id) ?? new Set<string>();
        sources.add(link.source_node_id);
        backlinks.set(link.target_node_id, sources);
      }
    }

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
        backlinkCount: backlinks.get(r.id)?.size ?? 0,
        reason,
      };
    });

    const failedRows = await c.query<{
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
          and ${failedAccess}
        order by (s.acknowledged_at is not null) asc, coalesce(s.closed_at, s.created_at) desc
        limit $3`,
      [wsId, input.includeAckedTasks, input.limit, ...scope.subjects],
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
      memoryCandidateCountsBySpace,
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
    const { scoped } = await inboxScope(c, ctx);
    const access = inboxVisibility(scoped, 5);
    const unread = Boolean(input.unread);
    const candidates = await c.query<{ id: string; source_node_id: string; block_id: string }>(
      `select m.id, m.source_node_id, m.block_id
         from node_mentions m join nodes n on n.id = m.source_node_id
        where m.workspace_id = $1 and m.target_principal_id = $2
          and n.deleted_at is null and ${access.node("n")}
          and (m.id = any($3::text[]) or ($3::text[] is null and (m.read_at is not null) = $4))
        order by m.id for update of m`,
      [wsId, ctx.principal.id, input.all ? null : input.mentionIds, unread, ...scoped],
    );
    const visible = await filterVisibleBlockRows(c, ctx, candidates.rows);
    if (visible.length === 0) return { updated: 0 };
    const res = await c.query(
      `update node_mentions set read_at = case when $3::boolean then null else now() end
        where workspace_id = $1 and id = any($2::text[])`,
      [wsId, visible.map((mention) => mention.id), unread],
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

export const inboxRetryFailedSession = defineOp({
  name: "inbox.retryFailedSession",
  title: "重试失败任务",
  description: "从可见的失败会话向原 Agent 派发复查任务，并确认该会话。",
  input: z.object({ sessionId: z.string().min(1), instruction: agentDispatchTask.input.shape.instruction.optional() }),
  output: z.object({ taskId: z.string(), sessionId: z.string() }),
  relation: "viewer",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id, anyScope: true }),
  baseRisk: 1,
  reversible: false,
  mcp: false,
  humanOnly: true,
  async execute({ sessionId, instruction }, ctx, c) {
    if (!ctx.runOp) throw new AppError("internal", "请通过 OperationRegistry 重试失败任务");
    const workspaceId = ctx.principal.workspace_id;
    const noVisibleFailure = () => new AppError("not_found", "失败会话不可见或原任务作用域已失效");
    // Take the row lock before reading its acknowledgement and related scope.
    const locked = await c.query(
      "select 1 from agent_sessions where workspace_id = $1 and id = $2 and status = 'failed' for update",
      [workspaceId, sessionId],
    );
    if (!locked.rowCount) throw noVisibleFailure();
    const scope = await inboxScope(c, ctx);
    const found = await c.query<{
      principal_id: string;
      title: string;
      error_message: string | null;
      acknowledged_at: Date | null;
      target_node_id: string | null;
      failure_id: string | null;
      original_node_id: string | null;
      task_id: string | null;
      task_node_id: string | null;
      space_id: string | null;
      scope_relation: string | null;
    }>(
      `select s.principal_id, s.title, s.error_message, s.acknowledged_at, s.target_node_id,
              failure.id as failure_id, failure.node_id as original_node_id,
              task.id as task_id, task.node_id as task_node_id, task.space_id, task.scope_relation
         from agent_sessions s
         left join lateral (
           select ch.id, ch.node_id from changes ch
            where ch.workspace_id = s.workspace_id and ch.session_id = s.id and ch.op = 'session.fail'
            order by ch.seq desc limit 1
         ) failure on true
         left join lateral (
           select t.id, coalesce(t.scope_grant->>'nodeId', t.node_id) as node_id,
                  coalesce(t.scope_grant->>'spaceId', t.space_id) as space_id,
                  t.scope_grant->>'relation' as scope_relation
             from agent_tasks t
            where t.workspace_id = s.workspace_id and t.session_id = s.id and t.assignee_agent_id = s.principal_id
            order by (t.status = 'failed') desc, t.updated_at desc, t.id desc limit 1
         ) task on true
        where s.workspace_id = $1 and s.id = $2 and s.status = 'failed'
          and ${failedSessionVisibility(scope.scoped, scope.subjects, 3)}`,
      [workspaceId, sessionId, ...scope.subjects],
    );
    const session = found.rows[0];
    if (!session) throw noVisibleFailure();
    if (session.acknowledged_at) throw new AppError("conflict", "失败会话已确认，无法再次重试");

    const originalNodeId = session.original_node_id ?? session.target_node_id;
    const nodeId = originalNodeId ?? session.task_node_id;
    const spaceId = session.space_id;
    const invalidScope = () => new AppError("bad_request", "原任务作用域已失效，无法重试");
    // Without a failure record, a null session FK could be the result of a hard delete.
    if ((!originalNodeId && !session.failure_id) ||
        (originalNodeId && session.task_node_id && originalNodeId !== session.task_node_id) ||
        (session.task_id && !session.task_node_id && !spaceId && !session.scope_relation)) {
      throw invalidScope();
    }
    if (nodeId) {
      const live = await c.query(
        `select 1 from nodes n join spaces s on s.workspace_id = n.workspace_id and s.id = n.space_id
          where n.workspace_id = $1 and n.id = $2 and n.deleted_at is null and s.deleted_at is null
            and ($3::text is null or s.id = $3) for share of n, s`,
        [workspaceId, nodeId, spaceId],
      );
      if (!live.rowCount) throw invalidScope();
    } else if (spaceId) {
      const live = await c.query(
        "select 1 from spaces where workspace_id = $1 and id = $2 and deleted_at is null for share",
        [workspaceId, spaceId],
      );
      if (!live.rowCount) throw invalidScope();
    }

    const title = session.title.trim() || "未命名任务";
    const reason = session.error_message?.trim() || "任务执行异常中止";
    // Dispatch stores 'viewer' even when the caller leaves the relation unspecified.
    const scopeRelation = session.scope_relation === "viewer" ? undefined : session.scope_relation ?? undefined;
    const dispatched = await ctx.runOp(agentDispatchTask.name, {
      agentId: session.principal_id,
      nodeId: nodeId ?? undefined,
      spaceId: spaceId ?? undefined,
      scopeRelation,
      title: originalNodeId ? `复查：${title}`.slice(0, 200) : "复查失败任务",
      instruction: instruction ?? (originalNodeId
        ? `请复查任务「${title}」。上次失败原因：${reason}。请检查原因并重新执行适用的步骤。`.slice(0, 4000)
        : "请复查上次失败的任务，检查失败原因并重新执行适用的步骤。"),
    }, { ...ctx, audit: { audited: false } }, c) as DispatchTaskResult;

    await c.query(
      `update agent_sessions set acknowledged_at = now(), acknowledged_by = $3
        where workspace_id = $1 and id = $2`,
      [workspaceId, sessionId, ctx.principal.id],
    );
    await recordChange(c, ctx, {
      op: "inbox.retryFailedSession", riskClass: 1, nodeId: dispatched.nodeId,
      payload: { sessionId, taskId: dispatched.taskId, agentId: dispatched.agentId, spaceId: dispatched.spaceId },
      inverse: null,
    });
    return { taskId: dispatched.taskId, sessionId };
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
      await assertDelegatedAccess(c, ctx.principal, ctx.actByPrincipal, "approver", { type: "node", id: nodeId });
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
