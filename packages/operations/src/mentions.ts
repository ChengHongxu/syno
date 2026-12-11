/**
 * 块级主体提及索引（node_mentions）的写入与增量同步。
 *
 * 与 node_links 一样在 node.create / node.setBlocks / node.patchBlocks 落库时同步：
 * - 从新块树抽出所有 /u/<principalId> 链接与正文 @handle；
 * - 已从块树中删除的提及行从 node_mentions 移除（保留 agent.dispatchTask 写入的 `task:*` 任务提及）；
 * - 仍存在的提及行原地更新摘要（保留已有的 read_at 已读状态，不因改错别字而重复打扰）；
 * - 新增的提及行以 read_at = null 插入，进入目标主体的收件箱「提及」分栏；
 * - 若新增提及的目标是已启用的 Agent（且非自提及），返回列表供调用方关联 parent changeId 写入 outbox_events(`agent.mention`)。
 */
import type { PoolClient } from "pg";
import { extractPrincipalMentions, isBlockTree } from "@syno/blocks";
import { ulid } from "@syno/shared";

export interface NewlyMentionedAgent {
  agentId: string;
  agentHandle: string;
  agentName: string;
  blockId: string;
  authorPrincipalId: string;
  snippet: string;
}

export interface SyncNodeMentionsResult {
  count: number;
  newlyMentionedAgents: NewlyMentionedAgent[];
}

export async function syncNodeMentions(
  c: PoolClient,
  workspaceId: string,
  sourceNodeId: string,
  tree: unknown,
  fallbackAuthorId: string,
): Promise<SyncNodeMentionsResult> {
  if (!isBlockTree(tree)) {
    await c.query(
      "delete from node_mentions where source_node_id = $1 and source = 'body'",
      [sourceNodeId],
    );
    return { count: 0, newlyMentionedAgents: [] };
  }

  const raw = extractPrincipalMentions(tree);
  if (raw.length === 0) {
    await c.query(
      "delete from node_mentions where source_node_id = $1 and source = 'body'",
      [sourceNodeId],
    );
    return { count: 0, newlyMentionedAgents: [] };
  }

  const principals = await c.query<{
    id: string;
    handle: string;
    display_name: string;
    kind: string;
    status: string;
  }>(
    "select id, lower(handle) as handle, display_name, kind, status from principals where workspace_id = $1 and status <> 'revoked'",
    [workspaceId],
  );
  const byId = new Map<
    string,
    { id: string; handle: string; displayName: string; kind: string; status: string }
  >();
  const byHandle = new Map<string, string>();
  for (const p of principals.rows) {
    byId.set(p.id, {
      id: p.id,
      handle: p.handle,
      displayName: p.display_name,
      kind: p.kind,
      status: p.status,
    });
    byHandle.set(p.handle, p.id);
  }

  // (blockId, targetPrincipalId) 去重：同一块既写了链接又写了 @handle 时只留一条
  const resolved = new Map<
    string,
    { blockId: string; targetPrincipalId: string; authorPrincipalId: string; snippet: string }
  >();

  for (const r of raw) {
    const targetId = r.targetPrincipalId
      ? byId.has(r.targetPrincipalId)
        ? r.targetPrincipalId
        : null
      : r.targetHandle
        ? (byHandle.get(r.targetHandle) ?? null)
        : null;
    if (!targetId) continue;

    const authorId = byId.has(r.authorId) ? r.authorId : fallbackAuthorId;
    const key = `${r.blockId}::${targetId}`;
    if (!resolved.has(key)) {
      resolved.set(key, {
        blockId: r.blockId,
        targetPrincipalId: targetId,
        authorPrincipalId: authorId,
        snippet: r.snippet,
      });
    }
  }

  if (resolved.size === 0) {
    await c.query(
      "delete from node_mentions where source_node_id = $1 and source = 'body'",
      [sourceNodeId],
    );
    return { count: 0, newlyMentionedAgents: [] };
  }

  // 先删掉已不在新块树中的旧正文提及（保留 task:* 显式任务与仍存在的行 read_at）
  const existing = await c.query<{ id: string; block_id: string; target_principal_id: string }>(
    `select id, block_id, target_principal_id
       from node_mentions
      where source_node_id = $1
        and source = 'body'`,
    [sourceNodeId],
  );
  const obsoleteIds = existing.rows
    .filter((row) => !resolved.has(`${row.block_id}::${row.target_principal_id}`))
    .map((row) => row.id);
  if (obsoleteIds.length > 0) {
    await c.query("delete from node_mentions where id = any($1::text[])", [obsoleteIds]);
  }

  const newlyMentionedAgents: NewlyMentionedAgent[] = [];
  for (const item of resolved.values()) {
    const upsertRes = await c.query<{ inserted: boolean }>(
      `insert into node_mentions
         (id, workspace_id, source_node_id, block_id, target_principal_id, author_principal_id, snippet, source)
       values ($1, $2, $3, $4, $5, $6, $7, 'body')
       on conflict (source_node_id, block_id, target_principal_id) do update
         set author_principal_id = excluded.author_principal_id,
             snippet = excluded.snippet,
             updated_at = now()
       where node_mentions.source = 'body'
       returning (xmax = 0) as inserted`,
      [
        ulid(),
        workspaceId,
        sourceNodeId,
        item.blockId,
        item.targetPrincipalId,
        item.authorPrincipalId,
        item.snippet,
      ],
    );
    if (upsertRes.rows[0]?.inserted === true) {
      const target = byId.get(item.targetPrincipalId);
      if (
        target &&
        target.kind === "agent" &&
        target.status === "active" &&
        item.authorPrincipalId !== item.targetPrincipalId
      ) {
        newlyMentionedAgents.push({
          agentId: target.id,
          agentHandle: target.handle,
          agentName: target.displayName,
          blockId: item.blockId,
          authorPrincipalId: item.authorPrincipalId,
          snippet: item.snippet,
        });
      }
    }
  }

  return { count: resolved.size, newlyMentionedAgents };
}

/**
 * 为本次变更中新出现的 @agent 提及写入事务性 Outbox 事件（op = 'agent.mention'），
 * 关联父级 change_id 满足外键约束，供 Webhook Runtime 实时唤醒外部 Agent。
 */
export async function emitAgentMentionOutboxEvents(
  c: PoolClient,
  opts: {
    workspaceId: string;
    changeId: string;
    nodeId: string;
    actorId: string;
    actorKind: string;
    mentions: NewlyMentionedAgent[];
  },
): Promise<number> {
  if (opts.mentions.length === 0) return 0;
  const nodeRes = await c.query<{ space_id: string; type: string; title: string }>(
    "select space_id, type, title from nodes where id = $1",
    [opts.nodeId],
  );
  const node = nodeRes.rows[0];
  const spaceId = node?.space_id ?? null;
  const nodeType = node?.type ?? null;
  const nodeTitle = node?.title ?? null;

  for (const m of opts.mentions) {
    await c.query(
      `insert into outbox_events
        (id, workspace_id, change_id, op, change_status, risk_class, actor_id, actor_kind,
         space_id, node_id, node_type, node_title, payload, status)
       values ($1,$2,$3,'agent.mention','applied',1,$4,$5,$6,$7,$8,$9,$10::jsonb,'pending')`,
      [
        ulid(),
        opts.workspaceId,
        opts.changeId,
        opts.actorId,
        opts.actorKind,
        spaceId,
        opts.nodeId,
        nodeType,
        nodeTitle,
        JSON.stringify({
          agentId: m.agentId,
          agentHandle: m.agentHandle,
          agentName: m.agentName,
          nodeId: opts.nodeId,
          blockId: m.blockId,
          snippet: m.snippet,
          mentionedBy: m.authorPrincipalId,
        }),
      ],
    );
  }
  return opts.mentions.length;
}
