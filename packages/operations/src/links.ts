/**
 * 内部链接索引的写入与查询。
 *
 * 索引在 node.setBlocks 之后整体重建：先删 source 的全部行，再按新块树插入。
 * 这样做的好处是「删掉链接就消失」天然成立，不需要逐块对比；
 * 代价是一次 delete + insert，量级是「一篇文档的引用数」，很小。
 *
 * 为什么不在 read 时现算：
 * 反链要按 target 反查，现算就得把整个 workspace 的 doc 全部扫一遍。
 */
import type { PoolClient } from "pg";
import { extractNodeRefs, isBlockTree, type BlockTree } from "@syno/blocks";

/** 重建某篇文档的出链。返回本次写入的引用条数。 */
export async function syncNodeLinks(
  c: PoolClient,
  workspaceId: string,
  sourceNodeId: string,
  tree: unknown,
): Promise<number> {
  await c.query("delete from node_links where source_node_id = $1", [sourceNodeId]);
  if (!isBlockTree(tree)) return 0;

  const refs = extractNodeRefs(tree).filter((r) => r.targetNodeId !== sourceNodeId);
  if (refs.length === 0) return 0;

  // 目标必须存在且未删除，否则链接指向空气，反链面板会列出空标题。
  // 一次查询批量校验，不逐条打库。
  const targets = [...new Set(refs.map((r) => r.targetNodeId))];
  const alive = await c.query<{ id: string }>(
    "select id from nodes where workspace_id = $1 and deleted_at is null and id = any($2::text[])",
    [workspaceId, targets],
  );
  const ok = new Set(alive.rows.map((r) => r.id));
  const rows = refs.filter((r) => ok.has(r.targetNodeId));

  for (const r of rows) {
    // on conflict do nothing：同一块对同一目标重复引用只留一行
    await c.query(
      `insert into node_links (workspace_id, source_node_id, target_node_id, block_id)
       values ($1,$2,$3,$4)
       on conflict (source_node_id, block_id, target_node_id) do nothing`,
      [workspaceId, sourceNodeId, r.targetNodeId, r.blockId],
    );
  }
  return rows.length;
}

/** 删除节点时清掉它作为 source 的出链（目标侧的入链保留，便于恢复） */
export async function clearOutgoingLinks(c: PoolClient, nodeIds: string[]): Promise<void> {
  if (nodeIds.length === 0) return;
  await c.query("delete from node_links where source_node_id = any($1::text[])", [nodeIds]);
}

export interface BacklinkRow {
  sourceNodeId: string;
  title: string;
  blockId: string;
  /** 引用所在块的纯文本，用于在面板里做上下文 */
  snippet: string;
  updatedAt: Date;
  spaceId: string;
}

/**
 * 反链查询：谁引用了这篇文档。
 * 过滤在 SQL 里做（deleted_at、workspace），权限在 op 层做。
 */
export async function queryBacklinks(
  c: PoolClient,
  workspaceId: string,
  targetNodeId: string,
  subject: string,
  limit: number,
): Promise<BacklinkRow[]> {
  const res = await c.query<{
    source_node_id: string;
    title: string;
    block_id: string;
    doc: unknown;
    updated_at: Date;
    space_id: string;
  }>(
    `select distinct on (l.source_node_id, l.block_id)
            l.source_node_id, l.block_id, n.title, n.doc, n.updated_at, n.space_id
       from node_links l
       join nodes n on n.id = l.source_node_id
      where l.workspace_id = $1
        and l.target_node_id = $2
        and n.deleted_at is null
        -- 引用了你不代表你有权看：来源文档单独过一遍 ACL
        and exists (
          select 1 from grants g
           where g.workspace_id = n.workspace_id
             and g.subject = $3
             and g.object = any(array[
                   'node:' || n.id,
                   'space:' || n.space_id,
                   'workspace:' || n.workspace_id
                 ])
             and g.relation = any(array['viewer','commenter','approver','editor','publisher','owner'])
             and (g.expires_at is null or g.expires_at > now())
        )
      order by l.source_node_id, l.block_id, n.updated_at desc
      limit $4`,
    [workspaceId, targetNodeId, subject, limit],
  );

  return res.rows.map((r) => ({
    sourceNodeId: r.source_node_id,
    title: r.title,
    blockId: r.block_id,
    snippet: snippetOf(r.doc, r.block_id),
    updatedAt: r.updated_at,
    spaceId: r.space_id,
  }));
}

/** 取某块的纯文本作片段；块已被删时退化为空串，不报错 */
function snippetOf(doc: unknown, blockId: string): string {
  if (!isBlockTree(doc)) return "";
  const b = (doc as BlockTree).blocks[blockId];
  if (!b) return "";
  return b.content.map((n) => n.text ?? "").join("").trim().slice(0, 120);
}
