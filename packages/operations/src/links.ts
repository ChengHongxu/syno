/**
 * 关系物化（edges）与内部链接索引的写入和查询。
 *
 * 对应 docs/02-architecture.md §3.1 与 docs/04-roadmap.md M4：
 * - 双链（references）、块级引用（block_ref）、同步嵌入块（embeds）、
 *   未创建页目标（uncreated）随块树保存实时物化到 edges（同时同步维护 node_links 保持兼容）。
 * - 集合记录的 relation 字段值随 record.create / record.update 实时物化为 rel_field 边。
 * - 所有读取查询严格经过 nodeViewerAclExistsSql 过滤，杜绝跨空间或无权限节点的反向信息泄漏。
 */
import type { PoolClient } from "pg";
import type { PrincipalRow } from "@syno/db";
import {
  blockText,
  extractBlockEdges,
  extractNodeRefs,
  isBlockTree,
  type BlockEdgeKind,
  type BlockTree,
} from "@syno/blocks";
import { nodeViewerAclExistsSql } from "./policy.js";
import {
  expandWithDescendants,
  loadBulkDenyReadByNode,
  loadEffectiveBlockRestrictions,
} from "./block-acl.js";

export type MaterializedEdgeKind = BlockEdgeKind | "rel_field";

/** 重建某篇文档（或带正文的记录）的正文出链与物化边。返回写入的有效跨节点引用数。 */
export async function syncNodeLinks(
  c: PoolClient,
  workspaceId: string,
  sourceNodeId: string,
  tree: unknown,
  actorId = "system",
): Promise<number> {
  await c.query("delete from node_links where source_node_id = $1", [sourceNodeId]);
  await c.query("delete from edges where src_node = $1 and kind <> 'rel_field'", [sourceNodeId]);
  if (!isBlockTree(tree)) return 0;

  const blockEdges = extractBlockEdges(tree);
  const legacyRefs = extractNodeRefs(tree);
  if (blockEdges.length === 0 && legacyRefs.length === 0) return 0;

  // 若正文写了纯 ((blockId)) 或 ![[#blockId]] 而未显式指定 nodeId，在同工作空间内反查目标块所属文档
  const unresolvedBlockIds = [
    ...new Set(
      blockEdges
        .filter((e) => !e.dstNodeId && e.dstBlockId)
        .map((e) => e.dstBlockId!),
    ),
  ];
  const blockOwnerMap = new Map<string, string>();
  if (unresolvedBlockIds.length > 0) {
    const owners = await c.query<{ node_id: string; block_id: string }>(
      `select n.id as node_id, b.key as block_id
         from nodes n,
              lateral jsonb_object_keys(
                case when jsonb_typeof(n.doc->'blocks') = 'object' then n.doc->'blocks' else '{}'::jsonb end
              ) as b(key)
        where n.workspace_id = $1
          and n.deleted_at is null
          and b.key = any($2::text[])`,
      [workspaceId, unresolvedBlockIds],
    );
    for (const r of owners.rows) {
      if (!blockOwnerMap.has(r.block_id)) blockOwnerMap.set(r.block_id, r.node_id);
    }
  }

  for (const e of blockEdges) {
    if (!e.dstNodeId && e.dstBlockId) {
      const ownerId = blockOwnerMap.get(e.dstBlockId);
      if (ownerId) e.dstNodeId = ownerId;
    }
  }

  // 若未创建页链接指向的标题此时已经有人建出了同名页面，自动绑定 dst_node
  const uncreatedTitles = [
    ...new Set(
      blockEdges
        .filter((e) => e.kind === "uncreated" && e.dstText)
        .map((e) => e.dstText!.toLowerCase()),
    ),
  ];
  const titleMatchMap = new Map<string, string>();
  if (uncreatedTitles.length > 0) {
    const matched = await c.query<{ id: string; lower_title: string }>(
      `select id, lower(title) as lower_title
         from nodes
        where workspace_id = $1
          and deleted_at is null
          and type = 'doc'
          and lower(title) = any($2::text[])
        order by updated_at desc`,
      [workspaceId, uncreatedTitles],
    );
    for (const m of matched.rows) {
      if (!titleMatchMap.has(m.lower_title)) titleMatchMap.set(m.lower_title, m.id);
    }
  }

  // 批量校验所有目标节点存活状态
  const candidateTargets = [
    ...new Set([
      ...legacyRefs.map((r) => r.targetNodeId),
      ...blockEdges.map((e) => e.dstNodeId).filter((id): id is string => Boolean(id)),
    ]),
  ];
  const aliveSet = new Set<string>();
  if (candidateTargets.length > 0) {
    const alive = await c.query<{ id: string }>(
      "select id from nodes where workspace_id = $1 and deleted_at is null and id = any($2::text[])",
      [workspaceId, candidateTargets],
    );
    for (const r of alive.rows) aliveSet.add(r.id);
  }

  // 1. 维护 node_links（跨文档级双链、块引用、同步嵌入均计入出链）
  const nodeLinkPairs = new Map<string, { targetNodeId: string; blockId: string }>();
  for (const r of legacyRefs) {
    if (r.targetNodeId !== sourceNodeId && aliveSet.has(r.targetNodeId)) {
      nodeLinkPairs.set(`${r.blockId}:${r.targetNodeId}`, {
        targetNodeId: r.targetNodeId,
        blockId: r.blockId,
      });
    }
  }
  for (const e of blockEdges) {
    const resolvedDst =
      e.dstNodeId && aliveSet.has(e.dstNodeId)
        ? e.dstNodeId
        : e.kind === "uncreated" && e.dstText
          ? titleMatchMap.get(e.dstText.toLowerCase())
          : undefined;
    if (resolvedDst && resolvedDst !== sourceNodeId) {
      nodeLinkPairs.set(`${e.srcBlockId}:${resolvedDst}`, {
        targetNodeId: resolvedDst,
        blockId: e.srcBlockId,
      });
    }
  }

  for (const pair of nodeLinkPairs.values()) {
    await c.query(
      `insert into node_links (workspace_id, source_node_id, target_node_id, block_id)
       values ($1,$2,$3,$4)
       on conflict (source_node_id, block_id, target_node_id) do nothing`,
      [workspaceId, sourceNodeId, pair.targetNodeId, pair.blockId],
    );
  }

  // 2. 物化写入 edges 表
  for (const e of blockEdges) {
    if (e.kind === "uncreated") {
      const boundId = e.dstText ? (titleMatchMap.get(e.dstText.toLowerCase()) ?? null) : null;
      await c.query(
        `insert into edges (workspace_id, src_node, src_block, dst_node, dst_text, kind, props, created_by)
         values ($1,$2,$3,$4,$5,'uncreated',$6::jsonb,$7)`,
        [
          workspaceId,
          sourceNodeId,
          e.srcBlockId,
          boundId,
          e.dstText ?? null,
          JSON.stringify({ snippet: e.snippet }),
          actorId,
        ],
      );
      continue;
    }

    const validDst = e.dstNodeId && aliveSet.has(e.dstNodeId) ? e.dstNodeId : null;
    if (!validDst) continue;
    await c.query(
      `insert into edges (workspace_id, src_node, src_block, dst_node, dst_block, kind, props, created_by)
       values ($1,$2,$3,$4,$5,$6,$7::jsonb,$8)`,
      [
        workspaceId,
        sourceNodeId,
        e.srcBlockId,
        validDst,
        e.dstBlockId ?? null,
        e.kind,
        JSON.stringify(e.snippet ? { snippet: e.snippet } : {}),
        actorId,
      ],
    );
  }

  return nodeLinkPairs.size;
}

/** 物化集合记录中的 relation 字段到 edges (kind = 'rel_field') */
export async function syncRecordRelationEdges(
  c: PoolClient,
  workspaceId: string,
  recordId: string,
  fields: ReadonlyArray<{ id: string; name: string; type: string }>,
  props: Record<string, unknown>,
  actorId = "system",
): Promise<number> {
  await c.query("delete from edges where src_node = $1 and kind = 'rel_field'", [recordId]);
  const relFields = fields.filter((f) => f.type === "relation");
  if (relFields.length === 0) return 0;

  const pending: Array<{ fieldId: string; fieldName: string; targetId: string }> = [];
  for (const rf of relFields) {
    const raw = props[rf.id];
    const ids = Array.isArray(raw)
      ? raw.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
      : typeof raw === "string" && raw.trim().length > 0
        ? [raw.trim()]
        : [];
    const seen = new Set<string>();
    for (const targetId of ids) {
      if (targetId === recordId || seen.has(targetId)) continue;
      seen.add(targetId);
      pending.push({ fieldId: rf.id, fieldName: rf.name, targetId });
    }
  }
  if (pending.length === 0) return 0;

  const targetIds = [...new Set(pending.map((p) => p.targetId))];
  const alive = await c.query<{ id: string }>(
    "select id from nodes where workspace_id = $1 and deleted_at is null and id = any($2::text[])",
    [workspaceId, targetIds],
  );
  const aliveSet = new Set(alive.rows.map((r) => r.id));

  let inserted = 0;
  for (const item of pending) {
    if (!aliveSet.has(item.targetId)) continue;
    await c.query(
      `insert into edges (workspace_id, src_node, dst_node, kind, props, created_by)
       values ($1,$2,$3,'rel_field',$4::jsonb,$5)`,
      [
        workspaceId,
        recordId,
        item.targetId,
        JSON.stringify({ fieldId: item.fieldId, fieldName: item.fieldName }),
        actorId,
      ],
    );
    inserted++;
  }
  return inserted;
}

/** 新建或改名文档后，自动把指向同名标题的未创建页边（uncreated）绑定到该节点 */
export async function bindUncreatedEdges(
  c: PoolClient,
  workspaceId: string,
  nodeId: string,
  title: string,
): Promise<number> {
  const clean = title.trim();
  if (!clean) return 0;
  const res = await c.query<{ src_node: string; src_block: string | null }>(
    `update edges
        set dst_node = $2
      where workspace_id = $1
        and kind = 'uncreated'
        and dst_node is null
        and lower(dst_text) = lower($3)
        and src_node <> $2
      returning src_node, src_block`,
    [workspaceId, nodeId, clean],
  );
  for (const r of res.rows) {
    if (!r.src_block) continue;
    await c.query(
      `insert into node_links (workspace_id, source_node_id, target_node_id, block_id)
       values ($1,$2,$3,$4)
       on conflict (source_node_id, block_id, target_node_id) do nothing`,
      [workspaceId, r.src_node, nodeId, r.src_block],
    );
  }
  return res.rowCount ?? 0;
}

/** 删除节点时清掉它作为 source 的出链与物化边（目标侧的入边保留，便于恢复） */
export async function clearOutgoingLinks(c: PoolClient, nodeIds: string[]): Promise<void> {
  if (nodeIds.length === 0) return;
  await c.query("delete from node_links where source_node_id = any($1::text[])", [nodeIds]);
  await c.query("delete from edges where src_node = any($1::text[])", [nodeIds]);
}

export interface BacklinkRow {
  sourceNodeId: string;
  title: string;
  blockId: string;
  kind: MaterializedEdgeKind;
  targetBlockId: string | null;
  fieldName: string | null;
  sourceType: string;
  sourceParentId: string | null;
  /** 引用所在块的纯文本或关联字段说明，用于在面板里做上下文 */
  snippet: string;
  updatedAt: Date;
  spaceId: string;
}

function expandedHiddenSet(doc: unknown, denyRead: ReadonlySet<string> | undefined): Set<string> {
  if (!denyRead || denyRead.size === 0) return new Set();
  const hidden = new Set(denyRead);
  if (isBlockTree(doc)) {
    for (const id of expandWithDescendants(doc, denyRead)) {
      hidden.add(id);
    }
  }
  return hidden;
}

/**
 * 反链与入向关系查询：谁引用、块级引用、同步嵌入或通过集合字段关联了当前节点。
 * 严格按来源节点 ACL（nodeViewerAclExistsSql）与块级 deny_read 过滤。
 */
export async function queryBacklinks(
  c: PoolClient,
  workspaceId: string,
  targetNodeId: string,
  subject: string,
  limit: number,
  principal?: PrincipalRow,
): Promise<BacklinkRow[]> {
  const targetDocRes = await c.query<{ doc: unknown }>(
    "select doc from nodes where id = $1 and workspace_id = $2",
    [targetNodeId, workspaceId],
  );
  const targetDoc = targetDocRes.rows[0]?.doc ?? null;

  const res = await c.query<{
    src_node: string;
    src_block: string | null;
    dst_block: string | null;
    kind: MaterializedEdgeKind;
    props: Record<string, unknown> | null;
    title: string;
    type: string;
    parent_id: string | null;
    doc: unknown;
    updated_at: Date;
    space_id: string;
  }>(
    `select distinct on (e.src_node, coalesce(e.src_block, ''), e.kind, coalesce(e.dst_block, ''), coalesce(e.props->>'fieldId', ''))
            e.src_node, e.src_block, e.dst_block, e.kind, e.props,
            n.title, n.type, n.parent_id, n.doc, n.updated_at, n.space_id
       from edges e
       join nodes n on n.id = e.src_node
      where e.workspace_id = $1
        and e.dst_node = $2
        and e.src_node <> $2
        and n.deleted_at is null
        -- 引用了你不代表你有权看：来源节点单独过一遍 ACL
        and ${nodeViewerAclExistsSql("$3", "n")}
      order by e.src_node, coalesce(e.src_block, ''), e.kind, coalesce(e.dst_block, ''), coalesce(e.props->>'fieldId', ''), n.updated_at desc
      limit $4`,
    [workspaceId, targetNodeId, subject, limit],
  );

  let hiddenTarget = new Set<string>();
  const hiddenSrcByNode = new Map<string, Set<string>>();
  if (principal) {
    const targetAcl = await loadEffectiveBlockRestrictions(c, principal, targetNodeId);
    hiddenTarget = expandedHiddenSet(targetDoc, targetAcl.denyRead);
    const srcIds = [...new Set(res.rows.map((r) => r.src_node))];
    const srcDenyMap = await loadBulkDenyReadByNode(c, principal, srcIds);
    if (srcDenyMap.size > 0) {
      const docBySrc = new Map<string, unknown>();
      for (const r of res.rows) {
        if (!docBySrc.has(r.src_node)) docBySrc.set(r.src_node, r.doc);
      }
      for (const [nid, denySet] of srcDenyMap) {
        hiddenSrcByNode.set(nid, expandedHiddenSet(docBySrc.get(nid), denySet));
      }
    }
  }

  const out: BacklinkRow[] = [];
  for (const r of res.rows) {
    if (r.dst_block && hiddenTarget.has(r.dst_block)) continue;
    const srcHidden = hiddenSrcByNode.get(r.src_node);
    if (r.src_block && srcHidden?.has(r.src_block)) continue;

    const fieldName = typeof r.props?.["fieldName"] === "string" ? r.props["fieldName"] : null;
    let snippet = "";
    if (r.kind === "rel_field") {
      snippet = fieldName ? `集合关联字段 · ${fieldName}` : "集合关联记录";
    } else if (r.kind === "embeds") {
      const targetText = r.dst_block ? snippetOf(targetDoc, r.dst_block) : "";
      snippet = targetText ? `同步嵌入块：${targetText}` : "同步嵌入块";
    } else if (r.src_block) {
      snippet = snippetOf(r.doc, r.src_block);
      if (!snippet && typeof r.props?.["snippet"] === "string") {
        snippet = r.props["snippet"];
      }
    }
    out.push({
      sourceNodeId: r.src_node,
      title: r.title,
      blockId: r.src_block ?? "",
      kind: r.kind,
      targetBlockId: r.dst_block ?? null,
      fieldName,
      sourceType: r.type,
      sourceParentId: r.parent_id ?? null,
      snippet,
      updatedAt: r.updated_at,
      spaceId: r.space_id,
    });
  }
  return out;
}

export interface MaterializedEdgeItem {
  direction: "incoming" | "outgoing";
  kind: MaterializedEdgeKind;
  counterpartNodeId: string | null;
  counterpartTitle: string;
  counterpartType: string;
  counterpartParentId: string | null;
  srcBlockId: string | null;
  dstBlockId: string | null;
  fieldName: string | null;
  snippet: string;
}

/** 查询指定节点的出向与入向物化边（含未创建页目标与集合关系边），对端节点及块级 deny_read 严格过 ACL */
export async function queryNodeEdges(
  c: PoolClient,
  workspaceId: string,
  nodeId: string,
  subject: string,
  limit: number,
  principal?: PrincipalRow,
): Promise<MaterializedEdgeItem[]> {
  const incoming = await queryBacklinks(c, workspaceId, nodeId, subject, limit, principal);
  const outRes = await c.query<{
    src_block: string | null;
    dst_node: string | null;
    dst_block: string | null;
    dst_text: string | null;
    kind: MaterializedEdgeKind;
    props: Record<string, unknown> | null;
    dst_title: string | null;
    dst_type: string | null;
    dst_parent_id: string | null;
    dst_doc: unknown;
  }>(
    `select e.src_block, e.dst_node, e.dst_block, e.dst_text, e.kind, e.props,
            d.title as dst_title, d.type as dst_type, d.parent_id as dst_parent_id, d.doc as dst_doc
       from edges e
       left join nodes d on d.id = e.dst_node and d.deleted_at is null
      where e.workspace_id = $1
        and e.src_node = $2
        and (
          (e.kind = 'uncreated' and e.dst_node is null)
          or (d.id is not null and ${nodeViewerAclExistsSql("$3", "d")})
        )
      order by e.id asc
      limit $4`,
    [workspaceId, nodeId, subject, limit],
  );

  let hiddenSrc = new Set<string>();
  const hiddenDstByNode = new Map<string, Set<string>>();
  if (principal && outRes.rows.length > 0) {
    const srcAcl = await loadEffectiveBlockRestrictions(c, principal, nodeId);
    if (srcAcl.denyRead.size > 0) {
      const srcDocRes = await c.query<{ doc: unknown }>(
        "select doc from nodes where id = $1 and workspace_id = $2",
        [nodeId, workspaceId],
      );
      hiddenSrc = expandedHiddenSet(srcDocRes.rows[0]?.doc ?? null, srcAcl.denyRead);
    }
    const dstIds = [...new Set(outRes.rows.map((r) => r.dst_node).filter((x): x is string => Boolean(x)))];
    const dstDenyMap = await loadBulkDenyReadByNode(c, principal, dstIds);
    if (dstDenyMap.size > 0) {
      const docByDst = new Map<string, unknown>();
      for (const r of outRes.rows) {
        if (r.dst_node && !docByDst.has(r.dst_node)) docByDst.set(r.dst_node, r.dst_doc);
      }
      for (const [nid, denySet] of dstDenyMap) {
        hiddenDstByNode.set(nid, expandedHiddenSet(docByDst.get(nid), denySet));
      }
    }
  }

  const items: MaterializedEdgeItem[] = incoming.map((b) => ({
    direction: "incoming",
    kind: b.kind,
    counterpartNodeId: b.sourceNodeId,
    counterpartTitle: b.title || "未命名页面",
    counterpartType: b.sourceType,
    counterpartParentId: b.sourceParentId,
    srcBlockId: b.blockId || null,
    dstBlockId: b.targetBlockId,
    fieldName: b.fieldName,
    snippet: b.snippet,
  }));

  for (const r of outRes.rows) {
    if (r.src_block && hiddenSrc.has(r.src_block)) continue;
    if (r.dst_node && r.dst_block && hiddenDstByNode.get(r.dst_node)?.has(r.dst_block)) continue;
    const fieldName = typeof r.props?.["fieldName"] === "string" ? r.props["fieldName"] : null;
    const rawSnippet = typeof r.props?.["snippet"] === "string" ? r.props["snippet"] : "";
    items.push({
      direction: "outgoing",
      kind: r.kind,
      counterpartNodeId: r.dst_node ?? null,
      counterpartTitle: r.dst_title || r.dst_text || "未命名页面",
      counterpartType: r.dst_type ?? "uncreated",
      counterpartParentId: r.dst_parent_id ?? null,
      srcBlockId: r.src_block ?? null,
      dstBlockId: r.dst_block ?? null,
      fieldName,
      snippet: fieldName ? `集合关联字段 · ${fieldName}` : rawSnippet,
    });
  }

  return items;
}

/**
 * 查询指定节点的 1-hop 邻接节点 ID（入向与出向物化边并集），
 * 复用 queryNodeEdges 严格执行节点级 viewer ACL 与块级 deny_read 脱敏。
 */
export async function queryOneHopNeighborNodeIds(
  c: PoolClient,
  workspaceId: string,
  nodeId: string,
  subject: string,
  limit = 20,
  principal?: PrincipalRow,
): Promise<string[]> {
  const edges = await queryNodeEdges(c, workspaceId, nodeId, subject, limit, principal);
  const out: string[] = [];
  const seen = new Set<string>([nodeId]);
  for (const e of edges) {
    if (!e.counterpartNodeId || seen.has(e.counterpartNodeId)) continue;
    seen.add(e.counterpartNodeId);
    out.push(e.counterpartNodeId);
    if (out.length >= limit) break;
  }
  return out;
}

/** 取某块的纯文本作片段；块已被删时退化为空串，不报错 */
function snippetOf(doc: unknown, blockId: string): string {
  if (!isBlockTree(doc)) return "";
  const b = (doc as BlockTree).blocks[blockId];
  if (!b) return "";
  return blockText(b).replace(/\s+/g, " ").trim().slice(0, 120);
}
