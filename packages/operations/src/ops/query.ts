/**
 * Phase 3 跨空间结构化查询（node.query / Syno Bases）与 ACL 感知知识图谱（node.graph）。
 *
 * 安全基线：
 * 1. 所有查询在 SQL 层即通过 nodeViewerAclExistsSql + deleted_at is null 严格过滤；
 * 2. 摘要 excerpt 与全文 text 过滤严格执行 block_acl deny_read 脱敏，消除侧信道；
 * 3. 图谱边（node.graph）严格剔除源自或指向 deny_read 块（含其子孙块）的边。
 */
import type { PoolClient } from "pg";
import { z } from "zod";
import { isBlockTree, treeText, type BlockTree } from "@syno/blocks";
import { AppError } from "@syno/shared";
import { defineOp } from "../types.js";
import { nodeViewerAclExistsSql, subjectOf } from "../policy.js";
import {
  expandWithDescendants,
  loadBulkDenyReadByNode,
  redactBlockTree,
} from "../block-acl.js";
import { hasNodesPlainTextColumn, recordPropsToPlainText } from "../plain-text.js";
import {
  EPISTEMIC_TIERS,
  computeEpistemicTier,
  detectUnreviewedAgentBlocks,
  loadWorkspaceAgentPrincipalIds,
  type EpistemicTier,
} from "../epistemic.js";

const PropFilterSchema = z.object({
  key: z.string().trim().min(1).max(120),
  op: z.enum(["eq", "neq", "contains", "exists", "gt", "lt"]),
  value: z.unknown().optional(),
});

const QueryCursorPayloadSchema = z.object({
  sortBy: z.enum(["updatedAt", "createdAt", "title"]),
  sortDir: z.enum(["asc", "desc"]),
  v: z.string(),
  id: z.string().min(1),
});

type QueryCursorPayload = z.infer<typeof QueryCursorPayloadSchema>;

function encodeCursor(payload: QueryCursorPayload): string {
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

function decodeCursor(
  raw: string,
  expectedSortBy: "updatedAt" | "createdAt" | "title",
  expectedSortDir: "asc" | "desc",
): QueryCursorPayload {
  try {
    const parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
    const checked = QueryCursorPayloadSchema.safeParse(parsed);
    if (!checked.success) {
      throw new Error("invalid cursor shape");
    }
    if (checked.data.sortBy !== expectedSortBy || checked.data.sortDir !== expectedSortDir) {
      throw new Error("cursor sort mismatch");
    }
    return checked.data;
  } catch {
    throw new AppError("bad_request", "无效的分页游标（cursor）");
  }
}

function escapeLike(raw: string): string {
  return `%${raw.replace(/[%_\\]/g, (m) => `\\${m}`)}%`;
}

function parseIsoDateOrThrow(raw: string, fieldName: string): string {
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) {
    throw new AppError("bad_request", `${fieldName} 不是有效的 ISO 日期时间字符串`);
  }
  return d.toISOString();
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

interface NodeQueryDbRow {
  id: string;
  space_id: string;
  space_name: string;
  parent_id: string | null;
  type: string;
  title: string;
  props: Record<string, unknown> | null;
  doc: unknown;
  review_state: string;
  updated_by_kind: string | null;
  updated_at: Date;
  created_at: Date;
  updated_at_exact: string;
  created_at_exact: string;
}

export const nodeQuery = defineOp({
  name: "node.query",
  title: "跨空间结构化查询（Syno Bases）",
  description:
    "在当前主体有查看权限的全部空间内按空间、节点类型、审阅状态、标签、props 属性过滤条件、更新时间范围、双向链接节点与关键词进行结构化查询与游标分页。" +
    "结果严格按节点 ACL 与块级 deny_read 权限脱敏。",
  input: z.object({
    spaceIds: z.array(z.string().min(1)).max(100).optional(),
    types: z.array(z.string().min(1)).max(20).optional(),
    reviewStates: z.array(z.string().min(1)).max(10).optional(),
    tag: z.string().trim().min(1).max(120).optional(),
    propFilters: z.array(PropFilterSchema).max(20).optional(),
    updatedAfter: z.string().optional(),
    updatedBefore: z.string().optional(),
    linkedToNodeId: z.string().min(1).optional(),
    text: z.string().max(200).optional(),
    sortBy: z.enum(["updatedAt", "createdAt", "title"]).default("updatedAt"),
    sortDir: z.enum(["asc", "desc"]).default("desc"),
    limit: z.number().int().min(1).max(200).default(50),
    cursor: z.string().optional(),
  }),
  output: z.object({
    items: z.array(
      z.object({
        id: z.string(),
        spaceId: z.string(),
        spaceName: z.string(),
        parentId: z.string().nullable(),
        type: z.string(),
        title: z.string(),
        props: z.record(z.string(), z.unknown()),
        reviewState: z.string(),
        epistemicTier: z.enum(EPISTEMIC_TIERS),
        updatedAt: z.string(),
        createdAt: z.string(),
        excerpt: z.string(),
      }),
    ),
    total: z.number().int().nonnegative(),
    nextCursor: z.string().nullable(),
  }),
  relation: "viewer",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id, anyScope: true }),
  baseRisk: 0,
  reversible: true,
  mcp: true,
  async execute(input, ctx, c) {
    const wsId = ctx.principal.workspace_id;
    const subject = subjectOf(ctx.principal.id);
    const hasPlainText = await hasNodesPlainTextColumn(c, ctx.pool);

    const baseParams: unknown[] = [wsId, subject];
    const baseConds: string[] = [
      "n.workspace_id = $1",
      "n.deleted_at is null",
      nodeViewerAclExistsSql("$2", "n"),
    ];

    // 若指定 linkedToNodeId，先核查当前主体对该目标节点有查看权限，避免探测无权节点
    let linkedTargetDoc: unknown = null;
    if (input.linkedToNodeId) {
      const targetCheck = await c.query<{ id: string; doc: unknown }>(
        `select n.id, n.doc
           from nodes n
          where n.id = $1
            and n.workspace_id = $2
            and n.deleted_at is null
            and ${nodeViewerAclExistsSql("$3", "n")}
          limit 1`,
        [input.linkedToNodeId, wsId, subject],
      );
      if (!targetCheck.rows[0]) {
        return { items: [], total: 0, nextCursor: null };
      }
      linkedTargetDoc = targetCheck.rows[0].doc;
      baseParams.push(input.linkedToNodeId);
      const linkIdx = baseParams.length;
      baseConds.push(`n.id <> $${linkIdx}`);
      baseConds.push(
        `exists (
          select 1 from edges e
           where e.workspace_id = $1
             and (
               (e.src_node = n.id and e.dst_node = $${linkIdx})
               or (e.dst_node = n.id and e.src_node = $${linkIdx})
             )
        )`,
      );
    }

    if (input.spaceIds && input.spaceIds.length > 0) {
      baseParams.push(input.spaceIds);
      baseConds.push(`n.space_id = any($${baseParams.length}::text[])`);
    }

    if (input.types && input.types.length > 0) {
      baseParams.push(input.types);
      baseConds.push(`n.type = any($${baseParams.length}::text[])`);
    }

    if (input.reviewStates && input.reviewStates.length > 0) {
      baseParams.push(input.reviewStates);
      baseConds.push(`n.review_state = any($${baseParams.length}::text[])`);
    }

    if (input.tag) {
      const normalizedTag = input.tag.trim().replace(/^#/, "").toLowerCase();
      if (normalizedTag) {
        baseParams.push(normalizedTag);
        const tagIdx = baseParams.length;
        baseConds.push(
          `(
            (jsonb_typeof(n.props->'tags') = 'array' and exists (
              select 1 from jsonb_array_elements_text(n.props->'tags') as tg(val)
               where lower(ltrim(trim(tg.val), '#')) = $${tagIdx}
            ))
            or (jsonb_typeof(n.props->'tags') = 'string' and exists (
              select 1 from unnest(string_to_array(n.props->>'tags', ',')) as tg(val)
               where lower(ltrim(trim(tg.val), '#')) = $${tagIdx}
            ))
            or (jsonb_typeof(n.props->'tag') = 'string'
                and lower(ltrim(trim(n.props->>'tag'), '#')) = $${tagIdx})
          )`,
        );
      }
    }

    if (input.propFilters && input.propFilters.length > 0) {
      for (const f of input.propFilters) {
        baseParams.push(f.key);
        const kIdx = baseParams.length;

        switch (f.op) {
          case "exists": {
            if (f.value === false) {
              baseConds.push(
                `(not (n.props ? $${kIdx}) or jsonb_typeof(n.props->$${kIdx}) = 'null')`,
              );
            } else {
              baseConds.push(
                `(n.props ? $${kIdx} and jsonb_typeof(n.props->$${kIdx}) <> 'null')`,
              );
            }
            break;
          }
          case "eq": {
            if (f.value === null || f.value === undefined) {
              baseConds.push(
                `(not (n.props ? $${kIdx}) or jsonb_typeof(n.props->$${kIdx}) = 'null')`,
              );
            } else {
              baseParams.push(JSON.stringify(f.value));
              const jIdx = baseParams.length;
              baseParams.push(String(f.value).toLowerCase());
              const sIdx = baseParams.length;
              baseConds.push(
                `(n.props ? $${kIdx} and (n.props->$${kIdx} = $${jIdx}::jsonb or lower(coalesce(n.props->>$${kIdx}, '')) = $${sIdx}))`,
              );
            }
            break;
          }
          case "neq": {
            if (f.value === null || f.value === undefined) {
              baseConds.push(
                `(n.props ? $${kIdx} and jsonb_typeof(n.props->$${kIdx}) <> 'null')`,
              );
            } else {
              baseParams.push(JSON.stringify(f.value));
              const jIdx = baseParams.length;
              baseParams.push(String(f.value).toLowerCase());
              const sIdx = baseParams.length;
              baseConds.push(
                `(not (n.props ? $${kIdx}) or jsonb_typeof(n.props->$${kIdx}) = 'null' or (n.props->$${kIdx} <> $${jIdx}::jsonb and lower(coalesce(n.props->>$${kIdx}, '')) <> $${sIdx}))`,
              );
            }
            break;
          }
          case "contains": {
            const needle = f.value === undefined || f.value === null ? "" : String(f.value);
            baseParams.push(escapeLike(needle));
            const likeIdx = baseParams.length;
            baseConds.push(
              `(n.props ? $${kIdx} and (
                (jsonb_typeof(n.props->$${kIdx}) = 'array' and exists (
                  select 1 from jsonb_array_elements_text(n.props->$${kIdx}) as el(val)
                   where el.val ilike $${likeIdx} escape '\\'
                ))
                or coalesce(n.props->>$${kIdx}, '') ilike $${likeIdx} escape '\\'
              ))`,
            );
            break;
          }
          case "gt":
          case "lt": {
            const cmp = f.op === "gt" ? ">" : "<";
            const num = typeof f.value === "number" ? f.value : Number(f.value);
            if (
              f.value !== null &&
              f.value !== undefined &&
              f.value !== "" &&
              Number.isFinite(num) &&
              typeof f.value !== "boolean" &&
              (typeof f.value === "number" || /^-?[0-9]+(\.[0-9]+)?$/.test(String(f.value).trim()))
            ) {
              baseParams.push(num);
              const nIdx = baseParams.length;
              baseConds.push(
                `(n.props ? $${kIdx} and (n.props->>$${kIdx}) ~ '^-?[0-9]+(\\.[0-9]+)?$' and (n.props->>$${kIdx})::double precision ${cmp} $${nIdx})`,
              );
            } else {
              const sVal = f.value === undefined || f.value === null ? "" : String(f.value);
              baseParams.push(sVal);
              const sIdx = baseParams.length;
              baseConds.push(
                `(n.props ? $${kIdx} and jsonb_typeof(n.props->$${kIdx}) = 'string' and (n.props->>$${kIdx}) ${cmp} $${sIdx})`,
              );
            }
            break;
          }
        }
      }
    }

    if (input.updatedAfter) {
      baseParams.push(parseIsoDateOrThrow(input.updatedAfter, "updatedAfter"));
      baseConds.push(`n.updated_at >= $${baseParams.length}::timestamptz`);
    }

    if (input.updatedBefore) {
      baseParams.push(parseIsoDateOrThrow(input.updatedBefore, "updatedBefore"));
      baseConds.push(`n.updated_at <= $${baseParams.length}::timestamptz`);
    }

    const trimmedText = input.text?.trim() ?? "";
    if (trimmedText) {
      baseParams.push(escapeLike(trimmedText));
      const tIdx = baseParams.length;
      if (hasPlainText) {
        baseConds.push(
          `(n.title ilike $${tIdx} escape '\\' or coalesce(n.plain_text, '') ilike $${tIdx} escape '\\' or coalesce(n.props::text, '') ilike $${tIdx} escape '\\')`,
        );
      } else {
        baseConds.push(
          `(n.title ilike $${tIdx} escape '\\' or coalesce(n.doc::text, '') ilike $${tIdx} escape '\\' or coalesce(n.props::text, '') ilike $${tIdx} escape '\\')`,
        );
      }
    }

    const baseWhereSql = baseConds.join("\n  and ");
    const countRes = await c.query<{ total: number }>(
      `select count(*)::int as total
         from nodes n
        where ${baseWhereSql}`,
      baseParams,
    );
    let total = countRes.rows[0]?.total ?? 0;

    const dir = input.sortDir === "asc" ? "asc" : "desc";
    const cmpOp = input.sortDir === "asc" ? ">" : "<";
    const sortExpr =
      input.sortBy === "createdAt"
        ? "n.created_at"
        : input.sortBy === "title"
          ? "lower(n.title)"
          : "n.updated_at";
    const pageParams = [...baseParams];
    const pageConds = [...baseConds];

    if (input.cursor) {
      const cur = decodeCursor(input.cursor, input.sortBy, input.sortDir);
      pageParams.push(cur.v);
      const vIdx = pageParams.length;
      pageParams.push(cur.id);
      const idIdx = pageParams.length;
      if (input.sortBy === "title") {
        pageConds.push(`(lower(n.title), n.id) ${cmpOp} ($${vIdx}::text, $${idIdx}::text)`);
      } else {
        pageConds.push(`(${sortExpr}, n.id) ${cmpOp} ($${vIdx}::timestamptz, $${idIdx}::text)`);
      }
    }

    const fetchLimit = trimmedText || input.linkedToNodeId ? Math.min(input.limit + 25, 250) : input.limit + 1;
    pageParams.push(fetchLimit);
    const limitIdx = pageParams.length;

    const rowsRes = await c.query<NodeQueryDbRow>(
      `select n.id,
              n.space_id,
              sp.name as space_name,
              n.parent_id,
              n.type,
              n.title,
              n.props,
              n.doc,
              n.review_state,
              up.kind as updated_by_kind,
              n.updated_at,
              n.created_at,
              to_char(n.updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as updated_at_exact,
              to_char(n.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as created_at_exact
         from nodes n
         join spaces sp on sp.id = n.space_id
         left join principals up on up.id = n.updated_by
        where ${pageConds.join("\n  and ")}
        order by ${sortExpr} ${dir}, n.id ${dir}
        limit $${limitIdx}`,
      pageParams,
    );

    const candidateRows = rowsRes.rows;
    const nodeIdsForAcl = candidateRows.map((r) => r.id);
    if (input.linkedToNodeId) {
      nodeIdsForAcl.push(input.linkedToNodeId);
    }
    const denyReadMap = await loadBulkDenyReadByNode(c, ctx.principal, [...new Set(nodeIdsForAcl)]);
    const agentPrincipalIds =
      candidateRows.length > 0
        ? await loadWorkspaceAgentPrincipalIds(c, wsId)
        : new Set<string>();

    // 若指定 linkedToNodeId 且存在 block_acl 限制，剔除仅由 deny_read 块连接的候选节点
    let visibleLinkedIds: Set<string> | null = null;
    if (input.linkedToNodeId && candidateRows.length > 0 && denyReadMap.size > 0) {
      const candidateIdList = candidateRows.map((r) => r.id);
      const edgeRes = await c.query<{
        src_node: string;
        src_block: string | null;
        dst_node: string | null;
        dst_block: string | null;
      }>(
        `select src_node, src_block, dst_node, dst_block
           from edges
          where workspace_id = $1
            and (
              (src_node = any($2::text[]) and dst_node = $3)
              or (src_node = $3 and dst_node = any($2::text[]))
            )`,
        [wsId, candidateIdList, input.linkedToNodeId],
      );
      const docById = new Map<string, unknown>([[input.linkedToNodeId, linkedTargetDoc]]);
      for (const r of candidateRows) docById.set(r.id, r.doc);
      const hiddenByNode = new Map<string, Set<string>>();
      for (const [nid, denySet] of denyReadMap) {
        hiddenByNode.set(nid, expandedHiddenSet(docById.get(nid), denySet));
      }
      visibleLinkedIds = new Set<string>();
      for (const e of edgeRes.rows) {
        if (!e.dst_node) continue;
        if (e.src_block && hiddenByNode.get(e.src_node)?.has(e.src_block)) continue;
        if (e.dst_block && hiddenByNode.get(e.dst_node)?.has(e.dst_block)) continue;
        const other = e.src_node === input.linkedToNodeId ? e.dst_node : e.src_node;
        visibleLinkedIds.add(other);
      }
    }

    const lowerNeedle = trimmedText.toLowerCase();
    const kept: Array<{
      row: NodeQueryDbRow;
      excerpt: string;
      epistemicTier: EpistemicTier;
    }> = [];
    let droppedByRedaction = 0;

    for (const row of candidateRows) {
      if (visibleLinkedIds && !visibleLinkedIds.has(row.id)) {
        droppedByRedaction++;
        continue;
      }

      const rawTree = isBlockTree(row.doc) ? row.doc : null;
      const denySet = denyReadMap.get(row.id);
      const visibleTree: BlockTree | null =
        rawTree && denySet && denySet.size > 0 ? redactBlockTree(rawTree, denySet) : rawTree;

      const propsObj =
        row.props && typeof row.props === "object" && !Array.isArray(row.props)
          ? row.props
          : {};
      const visibleBody = visibleTree ? treeText(visibleTree).replace(/\s+/g, " ").trim() : "";
      const propsPlain = recordPropsToPlainText(propsObj);

      if (lowerNeedle) {
        const searchable = `${row.title.toLowerCase()}\n${visibleBody.toLowerCase()}\n${propsPlain.toLowerCase()}`;
        if (!searchable.includes(lowerNeedle)) {
          droppedByRedaction++;
          continue;
        }
      }

      const excerpt = (visibleBody || propsPlain).slice(0, 200);
      const epistemicTier = computeEpistemicTier({
        reviewState: row.review_state,
        updatedByKind: row.updated_by_kind,
        hasUnreviewedAgentBlocks: detectUnreviewedAgentBlocks(visibleTree, agentPrincipalIds),
      });

      kept.push({ row, excerpt, epistemicTier });
    }

    if (droppedByRedaction > 0) {
      total = Math.max(kept.length, total - droppedByRedaction);
    }

    const hasMore = kept.length > input.limit;
    const pageItems = kept.slice(0, input.limit);
    let nextCursor: string | null = null;
    if (hasMore && pageItems.length > 0) {
      const last = pageItems[pageItems.length - 1]!.row;
      const sortVal =
        input.sortBy === "createdAt"
          ? last.created_at_exact
          : input.sortBy === "title"
            ? last.title.toLowerCase()
            : last.updated_at_exact;
      nextCursor = encodeCursor({
        sortBy: input.sortBy,
        sortDir: input.sortDir,
        v: sortVal,
        id: last.id,
      });
    }

    return {
      items: pageItems.map(({ row, excerpt, epistemicTier }) => ({
        id: row.id,
        spaceId: row.space_id,
        spaceName: row.space_name,
        parentId: row.parent_id,
        type: row.type,
        title: row.title,
        props:
          row.props && typeof row.props === "object" && !Array.isArray(row.props)
            ? row.props
            : {},
        reviewState: row.review_state,
        epistemicTier,
        updatedAt: row.updated_at.toISOString(),
        createdAt: row.created_at.toISOString(),
        excerpt,
      })),
      total,
      nextCursor,
    };
  },
});

interface GraphNodeRow {
  id: string;
  title: string;
  type: string;
  space_id: string;
  review_state: string;
  doc: unknown;
}

interface GraphEdgeRow {
  src_node: string;
  src_block: string | null;
  dst_node: string;
  dst_block: string | null;
  kind: string;
}

async function filterGraphEdgesByBlockAcl(
  c: PoolClient,
  principal: Parameters<typeof loadBulkDenyReadByNode>[1],
  edges: GraphEdgeRow[],
  nodeDocs: Map<string, unknown>,
): Promise<GraphEdgeRow[]> {
  if (edges.length === 0) return [];
  const involvedNodeIds = [
    ...new Set(edges.flatMap((e) => [e.src_node, e.dst_node])),
  ];
  const denyMap = await loadBulkDenyReadByNode(c, principal, involvedNodeIds);
  if (denyMap.size === 0) return edges;

  const hiddenByNode = new Map<string, Set<string>>();
  for (const [nid, denySet] of denyMap) {
    hiddenByNode.set(nid, expandedHiddenSet(nodeDocs.get(nid), denySet));
  }

  return edges.filter((e) => {
    if (e.src_block && hiddenByNode.get(e.src_node)?.has(e.src_block)) {
      return false;
    }
    if (e.dst_block && hiddenByNode.get(e.dst_node)?.has(e.dst_block)) {
      return false;
    }
    return true;
  });
}

export const nodeGraph = defineOp({
  name: "node.graph",
  title: "查询知识关系图谱",
  description:
    "返回当前主体有查看权限的节点与物化关系边（支持全工作区、单空间或指定中心节点 1-3 跳局部图谱）。" +
    "自动过滤无权节点及源自/指向 block_acl deny_read 受保护块的边。",
  input: z.object({
    spaceId: z.string().min(1).optional(),
    centerNodeId: z.string().min(1).optional(),
    depth: z.number().int().min(1).max(3).default(2),
    limit: z.number().int().min(1).max(300).default(120),
  }),
  output: z.object({
    nodes: z.array(
      z.object({
        id: z.string(),
        title: z.string(),
        type: z.string(),
        spaceId: z.string(),
        reviewState: z.string(),
        degree: z.number().int().nonnegative(),
      }),
    ),
    edges: z.array(
      z.object({
        srcNode: z.string(),
        dstNode: z.string(),
        kind: z.string(),
      }),
    ),
  }),
  relation: "viewer",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id, anyScope: true }),
  baseRisk: 0,
  reversible: true,
  mcp: true,
  async execute(input, ctx, c) {
    const wsId = ctx.principal.workspace_id;
    const subject = subjectOf(ctx.principal.id);

    const nodesById = new Map<string, GraphNodeRow>();
    const nodeDocs = new Map<string, unknown>();
    let rawEdges: GraphEdgeRow[] = [];

    if (input.centerNodeId) {
      const centerRes = await c.query<GraphNodeRow>(
        `select n.id, n.title, n.type, n.space_id, n.review_state, n.doc
           from nodes n
          where n.id = $1
            and n.workspace_id = $2
            and n.deleted_at is null
            and ($3::text is null or n.space_id = $3)
            and ${nodeViewerAclExistsSql("$4", "n")}
          limit 1`,
        [input.centerNodeId, wsId, input.spaceId ?? null, subject],
      );
      const center = centerRes.rows[0];
      if (!center) {
        return { nodes: [], edges: [] };
      }

      nodesById.set(center.id, center);
      nodeDocs.set(center.id, center.doc);
      let frontier: string[] = [center.id];

      for (let hop = 0; hop < input.depth && frontier.length > 0 && nodesById.size < input.limit; hop++) {
        const hopEdgeRes = await c.query<GraphEdgeRow>(
          `select e.src_node, e.src_block, e.dst_node, e.dst_block, e.kind
             from edges e
             join nodes s on s.id = e.src_node
             join nodes d on d.id = e.dst_node
            where e.workspace_id = $1
              and e.dst_node is not null
              and e.src_node <> e.dst_node
              and (e.src_node = any($2::text[]) or e.dst_node = any($2::text[]))
              and s.deleted_at is null
              and d.deleted_at is null
              and ($3::text is null or (s.space_id = $3 and d.space_id = $3))
              and ${nodeViewerAclExistsSql("$4", "s")}
              and ${nodeViewerAclExistsSql("$4", "d")}
            limit 600`,
          [wsId, frontier, input.spaceId ?? null, subject],
        );

        if (hopEdgeRes.rows.length === 0) break;

        // 预加载本跳涉及的新节点 doc 以执行 block_acl deny_read 边过滤
        const missingIds = [
          ...new Set(
            hopEdgeRes.rows
              .flatMap((e) => [e.src_node, e.dst_node])
              .filter((id) => !nodesById.has(id)),
          ),
        ];
        const fetchedNeighbors = new Map<string, GraphNodeRow>();
        if (missingIds.length > 0) {
          const nRes = await c.query<GraphNodeRow>(
            `select n.id, n.title, n.type, n.space_id, n.review_state, n.doc
               from nodes n
              where n.workspace_id = $1
                and n.id = any($2::text[])
                and n.deleted_at is null
                and ($3::text is null or n.space_id = $3)
                and ${nodeViewerAclExistsSql("$4", "n")}`,
            [wsId, missingIds, input.spaceId ?? null, subject],
          );
          for (const row of nRes.rows) {
            fetchedNeighbors.set(row.id, row);
            nodeDocs.set(row.id, row.doc);
          }
        }

        const safeHopEdges = await filterGraphEdgesByBlockAcl(
          c,
          ctx.principal,
          hopEdgeRes.rows,
          nodeDocs,
        );

        const nextFrontier: string[] = [];
        for (const e of safeHopEdges) {
          for (const candidateId of [e.src_node, e.dst_node]) {
            if (!nodesById.has(candidateId) && nodesById.size < input.limit) {
              const row = fetchedNeighbors.get(candidateId);
              if (row) {
                nodesById.set(row.id, row);
                nextFrontier.push(row.id);
              }
            }
          }
        }
        frontier = nextFrontier;
      }

      const finalIds = [...nodesById.keys()];
      if (finalIds.length > 1) {
        const subEdgeRes = await c.query<GraphEdgeRow>(
          `select e.src_node, e.src_block, e.dst_node, e.dst_block, e.kind
             from edges e
            where e.workspace_id = $1
              and e.src_node = any($2::text[])
              and e.dst_node = any($2::text[])
              and e.src_node <> e.dst_node`,
          [wsId, finalIds],
        );
        rawEdges = await filterGraphEdgesByBlockAcl(c, ctx.principal, subEdgeRes.rows, nodeDocs);
      }
    } else {
      const nodesRes = await c.query<GraphNodeRow>(
        `select n.id, n.title, n.type, n.space_id, n.review_state, n.doc
           from nodes n
          where n.workspace_id = $1
            and n.deleted_at is null
            and ($2::text is null or n.space_id = $2)
            and ${nodeViewerAclExistsSql("$3", "n")}
          order by n.updated_at desc, n.id desc
          limit $4`,
        [wsId, input.spaceId ?? null, subject, input.limit],
      );

      for (const row of nodesRes.rows) {
        nodesById.set(row.id, row);
        nodeDocs.set(row.id, row.doc);
      }

      const ids = [...nodesById.keys()];
      if (ids.length > 1) {
        const edgeRes = await c.query<GraphEdgeRow>(
          `select e.src_node, e.src_block, e.dst_node, e.dst_block, e.kind
             from edges e
            where e.workspace_id = $1
              and e.src_node = any($2::text[])
              and e.dst_node = any($2::text[])
              and e.src_node <> e.dst_node`,
          [wsId, ids],
        );
        rawEdges = await filterGraphEdgesByBlockAcl(c, ctx.principal, edgeRes.rows, nodeDocs);
      }
    }

    // 去重边并统计每个节点的度数
    const seenEdge = new Set<string>();
    const dedupEdges: Array<{ srcNode: string; dstNode: string; kind: string }> = [];
    const degreeMap = new Map<string, number>();

    for (const e of rawEdges) {
      if (!nodesById.has(e.src_node) || !nodesById.has(e.dst_node)) continue;
      const key = `${e.src_node}\0${e.dst_node}\0${e.kind}`;
      if (seenEdge.has(key)) continue;
      seenEdge.add(key);
      dedupEdges.push({ srcNode: e.src_node, dstNode: e.dst_node, kind: e.kind });
      degreeMap.set(e.src_node, (degreeMap.get(e.src_node) ?? 0) + 1);
      degreeMap.set(e.dst_node, (degreeMap.get(e.dst_node) ?? 0) + 1);
    }

    const nodes = [...nodesById.values()].map((n) => ({
      id: n.id,
      title: n.title,
      type: n.type,
      spaceId: n.space_id,
      reviewState: n.review_state,
      degree: degreeMap.get(n.id) ?? 0,
    }));

    return {
      nodes,
      edges: dedupEdges,
    };
  },
});
