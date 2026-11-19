/**
 * 块级主体提及索引（node_mentions）的写入与增量同步。
 *
 * 与 node_links 一样在 node.create / node.setBlocks / node.patchBlocks 落库时同步：
 * - 从新块树抽出所有 /u/<principalId> 链接与正文 @handle；
 * - 已从块树中删除的提及行从 node_mentions 移除；
 * - 仍存在的提及行原地更新摘要（保留已有的 read_at 已读状态，不因改错别字而重复打扰）；
 * - 新增的提及行以 read_at = null 插入，进入目标主体的收件箱「提及」分栏。
 */
import type { PoolClient } from "pg";
import { extractPrincipalMentions, isBlockTree } from "@syno/blocks";
import { ulid } from "@syno/shared";

export async function syncNodeMentions(
  c: PoolClient,
  workspaceId: string,
  sourceNodeId: string,
  tree: unknown,
  fallbackAuthorId: string,
): Promise<number> {
  if (!isBlockTree(tree)) {
    await c.query("delete from node_mentions where source_node_id = $1", [sourceNodeId]);
    return 0;
  }

  const raw = extractPrincipalMentions(tree);
  if (raw.length === 0) {
    await c.query("delete from node_mentions where source_node_id = $1", [sourceNodeId]);
    return 0;
  }

  const principals = await c.query<{ id: string; handle: string }>(
    "select id, lower(handle) as handle from principals where workspace_id = $1 and status <> 'revoked'",
    [workspaceId],
  );
  const validIds = new Set<string>();
  const byHandle = new Map<string, string>();
  for (const p of principals.rows) {
    validIds.add(p.id);
    byHandle.set(p.handle, p.id);
  }

  // (blockId, targetPrincipalId) 去重：同一块既写了链接又写了 @handle 时只留一条
  const resolved = new Map<
    string,
    { blockId: string; targetPrincipalId: string; authorPrincipalId: string; snippet: string }
  >();

  for (const r of raw) {
    const targetId = r.targetPrincipalId
      ? validIds.has(r.targetPrincipalId)
        ? r.targetPrincipalId
        : null
      : r.targetHandle
        ? (byHandle.get(r.targetHandle) ?? null)
        : null;
    if (!targetId) continue;

    const authorId = validIds.has(r.authorId) ? r.authorId : fallbackAuthorId;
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
    await c.query("delete from node_mentions where source_node_id = $1", [sourceNodeId]);
    return 0;
  }

  // 先删掉已不在新块树中的旧提及，保留仍存在的行以守住 read_at
  const existing = await c.query<{ id: string; block_id: string; target_principal_id: string }>(
    "select id, block_id, target_principal_id from node_mentions where source_node_id = $1",
    [sourceNodeId],
  );
  const obsoleteIds = existing.rows
    .filter((row) => !resolved.has(`${row.block_id}::${row.target_principal_id}`))
    .map((row) => row.id);
  if (obsoleteIds.length > 0) {
    await c.query("delete from node_mentions where id = any($1::text[])", [obsoleteIds]);
  }

  for (const item of resolved.values()) {
    await c.query(
      `insert into node_mentions
         (id, workspace_id, source_node_id, block_id, target_principal_id, author_principal_id, snippet)
       values ($1, $2, $3, $4, $5, $6, $7)
       on conflict (source_node_id, block_id, target_principal_id) do update
         set author_principal_id = excluded.author_principal_id,
             snippet = excluded.snippet,
             updated_at = now()`,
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
  }

  return resolved.size;
}
