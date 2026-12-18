import type { Sensitivity } from "@syno/db";
import { lockNodesAndAncestors, resolveMoveParentId } from "../node-ancestry.js";
import { AppError, keyBetween, ulid } from "@syno/shared";
import { z } from "zod";
import type { NodeMetaRow, NodeRow } from "@syno/db";
import { defineOp, type OpContext } from "../types.js";
import { recordChange } from "../audit.js";
import { projectDocumentUpdates } from "../domain-events.js";
import { projectDocumentDeletions } from "../deletion-ledger.js";
import {
  bindUncreatedEdges,
  clearOutgoingLinks,
  queryBacklinks,
  queryNodeEdges,
  syncNodeLinks,
} from "../links.js";
import { emitAgentMentionOutboxEvents, syncNodeMentions, type NewlyMentionedAgent } from "../mentions.js";
import { clearDeletedRecordRelations, loadRecordPrimaryTextField, restoreRecordRelations } from "./collections.js";
import { sweepExpiredNodes } from "./inbox.js";
import { captureNodeRevision, ensureBaselineRevisionBeforeEdit } from "./revisions.js";
import {
  accessSubjects,
  assertDelegatedAccess,
  hasWorkspaceRelation,
  assertTags,
  resolveTagProps,
  assertNodeTags,
  assertExpectedRevision,
  effectiveNodeTagsSql,
  TagsSchema,
  SensitivitySchema,
  RevisionSchema,
  allSubjectsEditNodeSql,
  allSubjectsViewNodeSql,
  nodeAclExistsSql,
  resolveScopedViewerSubjects,
  subjectParams,
  subjectOf,
} from "../policy.js";
import {
  assertPatchBlocksAllowed,
  assertSetBlocksAllowed,
  loadBulkDenyReadByNode,
  redactBlockTree,
  subjectsForPrincipal,
} from "../block-acl.js";
import {
  EMPTY_TREE,
  InputBlockSchema,
  BlockPatchSchema,
  blockText,
  diffTrees,
  isBlockTree,
  normalizeBlockProvenance,
  normalizeTree,
  patchTree,
  preserveUnchangedBlockMetadata,
  treeText,
  type BlockTree,
} from "@syno/blocks";
import { getSchema, validateTree } from "@syno/editor";
import { buildNodePlainText, hasNodesPlainTextColumn } from "../plain-text.js";
import {
  computeEpistemicTier,
  propagateDependencyStaleness,
  REDACTED_STALE_REASON,
  visibleStaleReasonSql,
  type EpistemicTier,
} from "../epistemic.js";

type NodeRowWithEpistemic = NodeRow & {
  stale_reason?: string | null;
  tainted_by_node_id?: string | null;
};

type NodeMetaRowWithEpistemic = NodeMetaRow & {
  stale_reason?: string | null;
  visible_stale_reason?: string | null;
  tainted_by_node_id?: string | null;
};

const NodeTypeSchema = z.enum(["doc", "collection", "record", "view", "canvas", "file", "link"]);

const NODE_LIST_SWEEP_TTL_MS = 60_000;
const lastNodeListSweepByPool = new WeakMap<import("pg").Pool, Map<string, number>>();

/** 节点列表/回收站查询专用轻量列集合（显式跳过大字段 doc 与 plain_text，避免拉取 TOAST 数据） */
const nodeTags = effectiveNodeTagsSql("n");
const returnedNodeTags = effectiveNodeTagsSql("nodes");
export const RETURNING_NODE = `*, ${returnedNodeTags.tags} as effective_tags, ${returnedNodeTags.sensitivity} as effective_sensitivity`;

export const NODE_META_COLS = `
  n.id, n.workspace_id, n.space_id, n.revision, n.tags, n.sensitivity,
  ${nodeTags.tags} as effective_tags, ${nodeTags.sensitivity} as effective_sensitivity, n.parent_id, n.type, n.title, n.props,
  n.sort_key, n.created_by, n.updated_by, n.review_state, n.verified_by,
  n.verified_at, n.review_due_at, n.deleted_at, n.created_at, n.updated_at
`;

const NODE_EXCERPT_SQL = `left(regexp_replace(left(coalesce(n.plain_text, ''), 400), E'[\\r\\n\\t]+', ' ', 'g'), 160)`;

/**
 * 为 Agent 新增或改动的块自动补齐块级来源元数据（source / tool / rationale），
 * 显式传入的字段优先保留；人类写入保持干净不注入。
 */
function stampAgentProvenance(
  tree: BlockTree,
  blockIds: Iterable<string>,
  ctx: OpContext,
  tool: string,
  rationale?: string,
): void {
  if (ctx.principal.kind !== "agent") return;
  const defaultSource = ctx.sessionId
    ? `session:${ctx.sessionId}`
    : `agent:${ctx.principal.handle}`;
  const defaultRationale = rationale?.trim() ? rationale.trim().slice(0, 1000) : undefined;
  for (const id of blockIds) {
    const block = tree.blocks[id];
    if (!block) continue;
    const prov = normalizeBlockProvenance({
      source: block.provenance?.source ?? defaultSource,
      tool: block.provenance?.tool ?? tool,
      rationale: block.provenance?.rationale ?? defaultRationale,
    });
    if (prov) block.provenance = prov;
  }
}

/** 对整树替换场景（node.setBlocks），未改动且调用方未覆写的块沿用原 provenance，避免历史溯源丢失 */
function preserveUnchangedProvenance(
  before: BlockTree,
  after: BlockTree,
  changedIds: ReadonlySet<string>,
): void {
  for (const [id, block] of Object.entries(after.blocks)) {
    if (changedIds.has(id) || block.provenance) continue;
    const prev = before.blocks[id]?.provenance;
    if (prev) block.provenance = { ...prev };
  }
}

/**
 * 写入前的最后一道校验：块树必须在编辑器里打得开。
 *
 * normalizeTree 只保证结构自洽（id、父子引用），它不知道哪种块允许为空。
 * 一个空的 bulletList（比如调用方把子项写在了不认识的字段上，被 zod 静默丢弃）
 * 会顺利落库，直到有人打开这篇文档、codec 才报「容器块 bulletList 为空」——
 * 那时文档已经存坏了。写入点校验，把错误挡在产生它的那次调用里。
 */
function assertOpenable(tree: BlockTree): void {
  validateTree(tree, getSchema());
}

/** 返回给 Agent / UI 的精简节点视图 */
export interface NodeView {
  id: string;
  type: string;
  title: string;
  spaceId: string;
  parentId: string | null;
  props: Record<string, unknown>;
  reviewState: string;
  revision: number;
  ownTags: string[];
  tags: string[];
  sensitivity: Sensitivity;
  epistemicTier?: EpistemicTier;
  staleReason?: string | null;
  taintedByNodeId?: string | null;
  verifiedAt?: string | null;
  reviewDueAt?: string | null;
  excerpt?: string;
  createdBy: string;
  updatedBy: string;
  updatedAt: string;
}

export function toNodeView(
  r: NodeMetaRowWithEpistemic & {
    excerpt?: string | null;
    effective_tags?: string[];
    effective_sensitivity?: Sensitivity;
    epistemic_tier?: EpistemicTier;
  },
): NodeView {
  const staleReason = r.visible_stale_reason !== undefined
    ? r.visible_stale_reason
    : r.tainted_by_node_id ? REDACTED_STALE_REASON : r.stale_reason;
  return {
    id: r.id,
    type: r.type,
    title: r.title,
    spaceId: r.space_id,
    parentId: r.parent_id,
    props: r.props,
    reviewState: r.review_state,
    revision: Number(r.revision),
    ownTags: r.tags ?? [],
    tags: r.effective_tags ?? r.tags ?? [],
    sensitivity: r.effective_sensitivity ?? r.sensitivity ?? "normal",
    ...(r.epistemic_tier !== undefined ? { epistemicTier: r.epistemic_tier } : {}),
    ...(staleReason !== undefined ? { staleReason } : {}),
    ...(r.tainted_by_node_id !== undefined ? { taintedByNodeId: r.tainted_by_node_id } : {}),
    verifiedAt: r.verified_at ? r.verified_at.toISOString() : null,
    reviewDueAt: r.review_due_at ? r.review_due_at.toISOString() : null,
    ...(typeof r.excerpt === "string" ? { excerpt: r.excerpt } : {}),
    createdBy: r.created_by,
    updatedBy: r.updated_by,
    updatedAt: r.updated_at.toISOString(),
  };
}

/** 回收站节点视图 */
export interface TrashNodeView {
  id: string;
  type: string;
  title: string;
  spaceId: string;
  parentId: string | null;
  props: Record<string, unknown>;
  excerpt?: string;
  deletedAt: string;
  updatedAt: string;
}

export function toTrashNodeView(r: NodeMetaRow & { excerpt?: string | null }): TrashNodeView {
  return {
    id: r.id,
    type: r.type,
    title: r.title,
    spaceId: r.space_id,
    parentId: r.parent_id,
    props: r.props,
    ...(typeof r.excerpt === "string" ? { excerpt: r.excerpt } : {}),
    deletedAt: (r.deleted_at ?? r.updated_at).toISOString(),
    updatedAt: r.updated_at.toISOString(),
  };
}

async function rekeySiblings(
  c: import("pg").PoolClient,
  spaceId: string,
  parentId: string | null,
  excludeId: string,
): Promise<void> {
  const res = await c.query<{ id: string }>(
    parentId
      ? `select id from nodes
          where space_id = $1 and parent_id = $2 and deleted_at is null and id <> $3
          order by sort_key collate "C" asc, id asc`
      : `select id from nodes
          where space_id = $1 and parent_id is null and deleted_at is null and id <> $2
          order by sort_key collate "C" asc, id asc`,
    parentId ? [spaceId, parentId, excludeId] : [spaceId, excludeId],
  );
  let prev: string | null = null;
  for (const row of res.rows) {
    const next = keyBetween(prev, null);
    await c.query("update nodes set sort_key = $2 where id = $1", [row.id, next]);
    prev = next;
  }
}

async function computeMoveSortKey(
  c: import("pg").PoolClient,
  spaceId: string,
  parentId: string | null,
  nodeId: string,
  beforeId: string | null | undefined,
  afterId: string | null | undefined,
): Promise<string> {
  if (beforeId && afterId) {
    throw new AppError("bad_request", "beforeId 与 afterId 不能同时指定");
  }
  if (beforeId === nodeId || afterId === nodeId) {
    throw new AppError("bad_request", "不能相对于自身排序");
  }

  if (beforeId) {
    const readWindow = async (): Promise<{ prevKey: string | null; beforeKey: string }> => {
      const anchorRes = await c.query<{ sort_key: string; space_id: string; parent_id: string | null }>(
        "select sort_key, space_id, parent_id from nodes where id = $1 and deleted_at is null",
        [beforeId],
      );
      const anchor = anchorRes.rows[0];
      if (!anchor) throw new AppError("not_found", "beforeId 不存在");
      if (anchor.space_id !== spaceId || anchor.parent_id !== parentId) {
        throw new AppError("bad_request", "beforeId 不在目标父级下");
      }
      const prevRes = await c.query<{ sort_key: string }>(
        parentId
          ? `select sort_key from nodes
              where space_id = $1 and parent_id = $2 and deleted_at is null
                and id <> $3 and id <> $4
                and (sort_key collate "C", id) < ($5, $4)
              order by sort_key collate "C" desc, id desc
              limit 1`
          : `select sort_key from nodes
              where space_id = $1 and parent_id is null and deleted_at is null
                and id <> $2 and id <> $3
                and (sort_key collate "C", id) < ($4, $3)
              order by sort_key collate "C" desc, id desc
              limit 1`,
        parentId
          ? [spaceId, parentId, nodeId, beforeId, anchor.sort_key]
          : [spaceId, nodeId, beforeId, anchor.sort_key],
      );
      return { prevKey: prevRes.rows[0]?.sort_key ?? null, beforeKey: anchor.sort_key };
    };

    let { prevKey, beforeKey } = await readWindow();
    if (prevKey !== null && prevKey >= beforeKey) {
      await rekeySiblings(c, spaceId, parentId, nodeId);
      ({ prevKey, beforeKey } = await readWindow());
    }
    let candidate = keyBetween(prevKey, beforeKey);
    if (!((prevKey === null || candidate > prevKey) && candidate < beforeKey)) {
      await rekeySiblings(c, spaceId, parentId, nodeId);
      ({ prevKey, beforeKey } = await readWindow());
      candidate = keyBetween(prevKey, beforeKey);
    }
    return candidate;
  }

  if (afterId) {
    const readWindow = async (): Promise<{ afterKey: string; nextKey: string | null }> => {
      const anchorRes = await c.query<{ sort_key: string; space_id: string; parent_id: string | null }>(
        "select sort_key, space_id, parent_id from nodes where id = $1 and deleted_at is null",
        [afterId],
      );
      const anchor = anchorRes.rows[0];
      if (!anchor) throw new AppError("not_found", "afterId 不存在");
      if (anchor.space_id !== spaceId || anchor.parent_id !== parentId) {
        throw new AppError("bad_request", "afterId 不在目标父级下");
      }
      const nextRes = await c.query<{ sort_key: string }>(
        parentId
          ? `select sort_key from nodes
              where space_id = $1 and parent_id = $2 and deleted_at is null
                and id <> $3 and id <> $4
                and (sort_key collate "C", id) > ($5, $4)
              order by sort_key collate "C" asc, id asc
              limit 1`
          : `select sort_key from nodes
              where space_id = $1 and parent_id is null and deleted_at is null
                and id <> $2 and id <> $3
                and (sort_key collate "C", id) > ($4, $3)
              order by sort_key collate "C" asc, id asc
              limit 1`,
        parentId
          ? [spaceId, parentId, nodeId, afterId, anchor.sort_key]
          : [spaceId, nodeId, afterId, anchor.sort_key],
      );
      return { afterKey: anchor.sort_key, nextKey: nextRes.rows[0]?.sort_key ?? null };
    };

    let { afterKey, nextKey } = await readWindow();
    if (nextKey !== null && afterKey >= nextKey) {
      await rekeySiblings(c, spaceId, parentId, nodeId);
      ({ afterKey, nextKey } = await readWindow());
    }
    let candidate = keyBetween(afterKey, nextKey);
    if (!(candidate > afterKey && (nextKey === null || candidate < nextKey))) {
      await rekeySiblings(c, spaceId, parentId, nodeId);
      ({ afterKey, nextKey } = await readWindow());
      candidate = keyBetween(afterKey, nextKey);
    }
    return candidate;
  }

  const tailRes = await c.query<{ sort_key: string }>(
    parentId
      ? `select sort_key from nodes
          where space_id = $1 and parent_id = $2 and deleted_at is null and id <> $3
          order by sort_key collate "C" desc
          limit 1`
      : `select sort_key from nodes
          where space_id = $1 and parent_id is null and deleted_at is null and id <> $2
          order by sort_key collate "C" desc
          limit 1`,
    parentId ? [spaceId, parentId, nodeId] : [spaceId, nodeId],
  );
  return keyBetween(tailRes.rows[0]?.sort_key ?? null, null);
}

async function nextSortKey(
  c: import("pg").PoolClient,
  spaceId: string,
  parentId: string | null,
): Promise<string> {
  const res = await c.query<{ sort_key: string }>(
    parentId
      ? "select sort_key from nodes where space_id = $1 and parent_id = $2 order by sort_key collate \"C\" desc limit 1"
      : "select sort_key from nodes where space_id = $1 and parent_id is null order by sort_key collate \"C\" desc limit 1",
    parentId ? [spaceId, parentId] : [spaceId],
  );
  return keyBetween(res.rows[0]?.sort_key ?? null, null);
}

export async function loadNode(c: import("pg").PoolClient, nodeId: string, lock: boolean | "share" = false): Promise<NodeRowWithEpistemic> {
  const lockClause = lock === "share" ? "for share" : lock ? "for update" : "";
  const res = await c.query<NodeRowWithEpistemic>(`select * from nodes where id = $1 and deleted_at is null ${lockClause}`, [
    nodeId,
  ]);
  const row = res.rows[0];
  if (!row) throw new AppError("not_found", "节点不存在");
  return row;
}

const NodeCreateSchema = z.object({
  spaceId: z.string().optional().describe("目标空间 ID；省略时用 parentId 所在空间"),
  parentId: z.string().optional().describe("父节点 ID；省略则创建在空间根下"),
  type: NodeTypeSchema.default("doc"),
  title: z.string().max(500).default(""),
  blocks: z.array(InputBlockSchema).optional().describe("初始块（仅 doc 有效）"),
  props: z.record(z.string(), z.unknown()).optional(),
  tags: TagsSchema.nullable().optional(),
  sensitivity: SensitivitySchema.nullable().optional(),
});

export const nodeCreate = defineOp({
  name: "node.create",
  title: "创建节点",
  description:
    "在工作空间中创建一篇文档（type=doc）或一条结构化记录（type=record，需指定 parentId 指向集合）。" +
    "创建文档时可用 blocks 一次性写入初始块。若不确定应该放在哪个空间，先用 space.list 查看。" +
    "这是可逆的低风险操作，会记录审计。",
  input: NodeCreateSchema,
  output: z.object({ node: z.custom<NodeView>(), changeId: z.string() }),
  relation: "editor",
  target: (input) =>
    input.parentId ? { type: "node", id: input.parentId } : { type: "space", id: input.spaceId!, useResultingTags: true },
  baseRisk: 1,
  reversible: true,
  mcp: true,
  execute: createNode,
});

export async function createNode(
  input: z.output<typeof NodeCreateSchema>, ctx: OpContext, c: import("pg").PoolClient,
  promotedFromMemory?: { memoryId: string; revision: number },
) {
  const { node, audit } = await prepareNodeCreation(input, ctx, c, promotedFromMemory);
  return { node, changeId: await audit() };
}

export async function prepareNodeCreation(
  input: z.output<typeof NodeCreateSchema>, ctx: OpContext, c: import("pg").PoolClient,
  promotedFromMemory?: { memoryId: string; revision: number },
) {
  if (!input.spaceId && !input.parentId) {
    throw new AppError("bad_request", "spaceId 与 parentId 至少提供一个");
  }
  let spaceId = input.spaceId;
  if (input.parentId) {
    const parent = await loadNode(c, input.parentId, "share");
    spaceId = parent.space_id;
    if (input.type === "record" && parent.type !== "collection") {
      throw new AppError("bad_request", "记录（record）只能创建在集合（collection）下");
    }
  }
  if (!spaceId) throw new AppError("bad_request", "无法确定目标空间");
  const space = await c.query<{ default_tags: string[] }>(
    "select default_tags from spaces where id = $1 and workspace_id = $2 and deleted_at is null for share",
    [spaceId, ctx.principal.workspace_id],
  );
  if (!space.rows[0]) throw new AppError("not_found", "空间不存在");
  const { tags, props } = resolveTagProps(input.props ?? {}, input.tags);
  await assertTags(c, ctx.principal, ctx.actByPrincipal, [...tags, ...space.rows[0].default_tags]);

  const tree: BlockTree | null =
    input.type === "doc" ? normalizeTree(input.blocks ?? [], ctx.principal.id) : null;
  if (tree) {
    stampAgentProvenance(tree, Object.keys(tree.blocks), ctx, "node.create");
    assertOpenable(tree);
  }
  const id = ulid();
  const sortKey = await nextSortKey(c, spaceId, input.parentId ?? null);
  const plainText = buildNodePlainText(tree, props);
  const withPlainText = await hasNodesPlainTextColumn(c, ctx.pool);

  const res = withPlainText
    ? await c.query<NodeRow>(
        `insert into nodes
          (id, workspace_id, space_id, parent_id, type, title, props, doc, plain_text, sort_key, created_by, updated_by, tags, sensitivity)
         values ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9,$10,$11,$11,$12,$13)
         returning ${RETURNING_NODE}`,
        [
          id,
          ctx.principal.workspace_id,
          spaceId,
          input.parentId ?? null,
          input.type,
          input.title,
          JSON.stringify(props),
          tree ? JSON.stringify(tree) : null,
          plainText,
          sortKey,
          ctx.principal.id,
          tags,
          input.sensitivity ?? null,
        ],
      )
    : await c.query<NodeRow>(
        `insert into nodes
          (id, workspace_id, space_id, parent_id, type, title, props, doc, sort_key, created_by, updated_by, tags, sensitivity)
         values ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9,$10,$10,$11,$12)
         returning ${RETURNING_NODE}`,
        [
          id,
          ctx.principal.workspace_id,
          spaceId,
          input.parentId ?? null,
          input.type,
          input.title,
          JSON.stringify(props),
          tree ? JSON.stringify(tree) : null,
          sortKey,
          ctx.principal.id,
          tags,
          input.sensitivity ?? null,
        ],
      );

  let newlyMentionedAgents: NewlyMentionedAgent[] = [];
  if (tree) {
    await syncNodeLinks(c, ctx.principal.workspace_id, id, tree, ctx.principal.id);
    const mentionRes = await syncNodeMentions(c, ctx.principal.workspace_id, id, tree, ctx.principal.id);
    newlyMentionedAgents = mentionRes.newlyMentionedAgents;
  }
  if (input.type === "doc" && input.title.trim()) {
    await bindUncreatedEdges(c, ctx.principal.workspace_id, id, input.title);
  }

  const audit = async () => {
    const change = await recordChange(c, ctx, {
      op: "node.create",
      riskClass: 1,
      nodeId: id,
      payload: {
        nodeId: id,
        type: input.type,
        title: input.title,
        spaceId,
        parentId: input.parentId ?? null,
        tags,
        ...(promotedFromMemory && { promotedFromMemory }),
        sensitivity: input.sensitivity ?? null,
        blockCount: tree ? Object.keys(tree.blocks).length : 0,
      },
      inverse: { kind: "node.delete", nodeId: id },
    });

    if (newlyMentionedAgents.length > 0) {
      await emitAgentMentionOutboxEvents(c, {
        workspaceId: ctx.principal.workspace_id,
        changeId: change.id,
        nodeId: id,
        actorId: ctx.principal.id,
        actorKind: ctx.principal.kind,
        mentions: newlyMentionedAgents,
      });
    }
    return change.id;
  };
  return { node: toNodeView(res.rows[0]!), audit };
}

export const nodeGet = defineOp({
  name: "node.get",
  title: "读取节点",
  description:
    "读取一个节点的元信息与正文。includeDoc=true 时返回块树（blocks 为扁平 map，root 是顶层顺序），" +
    "改内容前先用它拿到准确的块 ID。只读操作。",
  input: z.object({
    nodeId: z.string(),
    includeDoc: z.boolean().default(true),
  }),
  output: z.object({
    node: z.custom<NodeView>(),
    doc: z.unknown().nullable(),
    text: z.string().describe("按渲染顺序拼接的纯文本，便于快速理解内容"),
  }),
  relation: "viewer",
  target: (input) => ({ type: "node", id: input.nodeId }),
  baseRisk: 0,
  reversible: false,
  mcp: true,
  async execute(input, ctx, c) {
    const subjects = accessSubjects(ctx.principal, ctx.actByPrincipal);
    const docSelect = input.includeDoc ? ", n.doc" : "";
    const res = await c.query<
      NodeMetaRowWithEpistemic & { doc?: unknown; updated_by_kind: string | null }
    >(
      `select ${NODE_META_COLS}, ${visibleStaleReasonSql("n", subjectParams(subjects, 2))} as visible_stale_reason, n.tainted_by_node_id${docSelect}, up.kind as updated_by_kind
         from nodes n
         join spaces s on s.id = n.space_id and s.workspace_id = n.workspace_id and s.deleted_at is null
         left join principals up on up.id = n.updated_by
        where n.id = $1 and n.deleted_at is null`,
      [input.nodeId, ...subjects],
    );
    const row = res.rows[0];
    if (!row) throw new AppError("not_found", "节点不存在");

    const updatedByKind = row.updated_by_kind ?? null;
    const needsBlockCheck = row.review_state === "draft" && updatedByKind !== "agent";
    const denyRead = input.includeDoc || needsBlockCheck
      ? (await loadBulkDenyReadByNode(c, ctx.principal, [input.nodeId], ctx.actByPrincipal)).get(input.nodeId)
      : undefined;
    const doc = input.includeDoc && isBlockTree(row.doc)
      ? (denyRead?.size ? redactBlockTree(row.doc, denyRead) : row.doc)
      : null;
    const hasUnreviewedAgentBlocks = needsBlockCheck && (await c.query<{ found: boolean }>(
      `with recursive document as (
         select doc->'blocks' as blocks from nodes where id = $1 and workspace_id = $2
       ), hidden(id) as (
         select unnest($3::text[])
         union
         select child.id from hidden h cross join document d
           cross join lateral jsonb_array_elements_text(d.blocks->h.id->'children') child(id)
       )
       select exists (
         select 1 from document d cross join lateral jsonb_each(d.blocks) as block(id, body)
           join principals p on p.id = coalesce(nullif(block.body->>'lastEdit', ''), block.body->>'author')
          where p.workspace_id = $2 and p.kind = 'agent' and not exists (select 1 from hidden h where h.id = block.id)
       ) as found`, [input.nodeId, row.workspace_id, [...(denyRead ?? [])]],
    )).rows[0]?.found === true;
    const epistemicTier = computeEpistemicTier({
      reviewState: row.review_state,
      updatedByKind,
      hasUnreviewedAgentBlocks,
    });

    return {
      node: toNodeView({
        ...row,
        epistemic_tier: epistemicTier,
        visible_stale_reason: row.visible_stale_reason ?? null,
        tainted_by_node_id: row.tainted_by_node_id ?? null,
      }),
      doc,
      text: doc ? treeText(doc) : "",
    };
  },
});

export type NodeMetaView = Omit<NodeView, "excerpt">;

export const nodeGetBatch = defineOp({
  name: "node.getBatch",
  title: "批量读取节点元数据",
  description: "批量读取可查看的节点元数据，可同时返回各节点从根到父节点的可见祖先链。",
  input: z.object({
    nodeIds: z.array(z.string().min(1)).max(50),
    includeAncestors: z.boolean().default(false),
  }),
  output: z.object({
    nodes: z.array(z.custom<NodeMetaView>()),
    ancestorsByNodeId: z.record(z.string(), z.array(z.custom<NodeMetaView>())).optional(),
  }),
  relation: "viewer",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id, anyScope: true }),
  baseRisk: 0,
  reversible: false,
  mcp: true,
  async execute({ nodeIds, includeAncestors }, ctx, c) {
    if (!nodeIds.length) return includeAncestors ? { nodes: [], ancestorsByNodeId: {} } : { nodes: [] };

    const subjects = accessSubjects(ctx.principal, ctx.actByPrincipal);
    const viewers = subjectParams(subjects, 4);
    const visible = allSubjectsViewNodeSql(viewers, "n");
    const rows = await c.query<NodeMetaRowWithEpistemic & { root_id: string; depth: number }>(
      `with recursive requested as (
         select n.id, n.space_id, n.parent_id, request.position
           from unnest($2::text[]) with ordinality as request(id, position)
           join nodes n on n.id = request.id
           join spaces s on s.id = n.space_id and s.workspace_id = n.workspace_id and s.deleted_at is null
          where n.workspace_id = $1 and n.deleted_at is null and (${visible})
       ), chain as (
         select id as root_id, space_id, id, parent_id, position, 0 as depth, array[id] as visited from requested
         union all
         select ch.root_id, ch.space_id, p.id, p.parent_id, ch.position, ch.depth + 1, ch.visited || p.id
           from chain ch join nodes p on p.id = ch.parent_id
          where $3::boolean and p.workspace_id = $1 and p.space_id = ch.space_id
            and p.deleted_at is null and not (p.id = any(ch.visited))
       )
       select ${NODE_META_COLS}, ${visibleStaleReasonSql("n", viewers)} as visible_stale_reason, ch.root_id, ch.depth
         from chain ch join nodes n on n.id = ch.id
        where ch.depth = 0 or (${visible})
        order by ch.position, ch.depth desc`,
      [ctx.principal.workspace_id, [...new Set(nodeIds)], includeAncestors, ...subjects],
    );

    const nodes: NodeMetaView[] = [];
    const ancestors = new Map<string, NodeMetaView[]>();
    for (const row of rows.rows) {
      const node = toNodeView(row);
      if (row.depth === 0) nodes.push(node);
      else {
        const existing = ancestors.get(row.root_id);
        if (existing) existing.push(node);
        else ancestors.set(row.root_id, [node]);
      }
    }
    return includeAncestors
      ? { nodes, ancestorsByNodeId: Object.fromEntries(nodes.map(({ id }) => [id, ancestors.get(id) ?? []])) }
      : { nodes };
  },
});

export const nodeList = defineOp({
  name: "node.list",
  title: "列出节点",
  description:
    "按空间或父节点列出子节点（不含正文）。用于浏览目录结构。只读操作。",
  input: z.object({
    spaceId: z.string().optional(),
    parentId: z.string().optional(),
    /** 排除指定节点类型（例如侧栏导航不需要拉取海量 database record 行） */
    excludeTypes: z.array(z.string()).max(16).optional(),
    /** 可选：从 plain_text 返回最多 160 字的纯文本摘要（受 block_acl deny_read 脱敏保护） */
    includeExcerpt: z.boolean().optional(),
    sortBy: z.enum(["sortKey", "updatedAt"]).default("sortKey").describe("按目录顺序分页，或返回最近更新的一页"),
    limit: z.number().int().min(1).max(200).default(50),
    // 上一页最后一条的 sortKey。sort_key 只在同级内唯一，所以必须成对带上 id，
    // 否则跨父节点的全空间列表会漏掉同键的节点。
    after: z.object({ sortKey: z.string(), id: z.string() }).optional(),
  }),
  output: z.object({
    nodes: z.array(z.custom<NodeView>()),
    // 本页排满时给出下一页的起点；不满则没有下一页
    nextCursor: z.object({ sortKey: z.string(), id: z.string() }).nullable(),
  }),
  relation: "viewer",
  // 三个参数都可省：省略时按工作空间列出全部节点（侧栏的默认调用）。
  // 若这里退回 space:"" ，权限判定会查不到空间直接报「空间不存在」，
  // 整个文档列表就永远加载不出来。
  target: (input, ctx) =>
    input.parentId
      ? { type: "node", id: input.parentId }
      : input.spaceId
        ? { type: "space", id: input.spaceId }
        : { type: "workspace", id: ctx.principal.workspace_id, anyScope: true },
  baseRisk: 0,
  reversible: false,
  mcp: true,
  async execute(input, ctx, c) {
    const recent = input.sortBy === "updatedAt";
    const after = recent ? undefined : input.after;
    const orderBy = recent ? "n.updated_at desc, n.id desc" : 'n.sort_key collate "C", n.id';
    if (!after) {
      let wsSweeps = lastNodeListSweepByPool.get(ctx.pool);
      if (!wsSweeps) {
        wsSweeps = new Map();
        lastNodeListSweepByPool.set(ctx.pool, wsSweeps);
      }
      const now = Date.now();
      const lastSweep = wsSweeps.get(ctx.principal.workspace_id) ?? 0;
      if (now - lastSweep >= NODE_LIST_SWEEP_TTL_MS) {
        wsSweeps.set(ctx.principal.workspace_id, now);
        await sweepExpiredNodes(c, ctx.principal.workspace_id);
      }
    }
    const excludeTypes = input.excludeTypes && input.excludeTypes.length > 0 ? input.excludeTypes : null;
    const wantExcerpt = input.includeExcerpt === true && (await hasNodesPlainTextColumn(c, ctx.pool));
    const excerptSelect = wantExcerpt ? `, ${NODE_EXCERPT_SQL} as excerpt` : "";
    const subjects = accessSubjects(ctx.principal, ctx.actByPrincipal);
    const viewers = subjectParams(subjects, 8);
    const hasWsViewer = await hasWorkspaceRelation(c, ctx.principal, "viewer", ctx.pool) &&
      (!ctx.actByPrincipal || await hasWorkspaceRelation(c, ctx.actByPrincipal, "viewer", ctx.pool));
    const res = await c.query<NodeMetaRowWithEpistemic & { excerpt?: string | null }>(
      `select ${NODE_META_COLS}${excerptSelect}, ${visibleStaleReasonSql("n", viewers)} as visible_stale_reason
         from nodes n
         join spaces s on s.id = n.space_id and s.workspace_id = n.workspace_id and s.deleted_at is null
        where n.workspace_id = $1 and n.deleted_at is null
          and ($2::text is null or n.space_id = $2)
          and ($3::text is null or n.parent_id = $3)
          and ($4::text is null or (n.sort_key collate "C", n.id) > ($4, $5))
          and ($7::text[] is null or not (n.type = any($7::text[])))
          and ${hasWsViewer ? "true" : allSubjectsViewNodeSql(viewers, "n")}
        order by ${orderBy}
        limit $6`,
      [ctx.principal.workspace_id, input.spaceId ?? null, input.parentId ?? null,
        after?.sortKey ?? null, after?.id ?? null, input.limit, excludeTypes, ...subjects],
    );
    let denyMap: Map<string, Set<string>> | null = null;
    if (wantExcerpt && res.rows.length > 0) {
      denyMap = await loadBulkDenyReadByNode(
        c,
        ctx.principal,
        res.rows.map((r) => r.id),
        ctx.actByPrincipal,
      );
    }
    const nodes = res.rows.map((r) => {
      if (!wantExcerpt) return toNodeView(r);
      const hidden = (denyMap?.get(r.id)?.size ?? 0) > 0;
      const excerpt = hidden ? "" : (r.excerpt ?? "").trim();
      return toNodeView({ ...r, excerpt });
    });
    const last = res.rows.at(-1);
    return {
      nodes,
      nextCursor: !recent && res.rows.length === input.limit && last ? { sortKey: last.sort_key, id: last.id } : null,
    };
  },
});

type CollabWriteContext = OpContext & {
  beforeCollabWrite?: (c: import("pg").PoolClient, doc: unknown) => Promise<void>;
  afterCollabWrite?: (c: import("pg").PoolClient, doc: BlockTree) => Promise<void>;
};

async function writeNodeBlocks(
  c: import("pg").PoolClient,
  ctx: CollabWriteContext,
  row: NodeRow,
  before: BlockTree,
  after: BlockTree,
  diff: ReturnType<typeof diffTrees>,
  op: "node.setBlocks" | "node.patchBlocks",
  rationale?: string,
  operationPayload: Record<string, unknown> = {},
) {
  await ensureBaselineRevisionBeforeEdit(c, row);

  const plainText = buildNodePlainText(after, row.props);
  const updated = await c.query<NodeRow>(
    `update nodes set doc = $2::jsonb, plain_text = $3, updated_by = $4,
       updated_at = greatest(clock_timestamp(), date_trunc('milliseconds', updated_at) + interval '1 millisecond')
      where id = $1 returning ${RETURNING_NODE}`,
    [row.id, JSON.stringify(after), plainText, ctx.principal.id],
  );

  await captureNodeRevision(c, {
    workspaceId: ctx.principal.workspace_id,
    nodeId: row.id,
    title: row.title,
    doc: after,
    props: row.props ?? {},
    authorId: ctx.principal.id,
    reason: "auto",
    minIntervalMs: ctx.fromCollab ? 30_000 : 0,
  });

  // 出链与提及索引跟着正文一起重建
  await syncNodeLinks(c, ctx.principal.workspace_id, row.id, after, ctx.principal.id);
  const mentionRes = await syncNodeMentions(c, ctx.principal.workspace_id, row.id, after, ctx.principal.id);

  const change = await recordChange(c, ctx, {
    op,
    riskClass: 2,
    nodeId: row.id,
    payload: {
      nodeId: row.id,
      rationale: rationale ?? null,
      ...operationPayload,
      diff,
    },
    // 逆操作存整棵树：撤销是一次新的写入，历史永不删
    inverse: { kind: "node.restoreDoc", nodeId: row.id, doc: before },
  });

  await ctx.afterCollabWrite?.(c, after);

  if (mentionRes.newlyMentionedAgents.length > 0) {
    await emitAgentMentionOutboxEvents(c, {
      workspaceId: ctx.principal.workspace_id,
      changeId: change.id,
      nodeId: row.id,
      actorId: ctx.principal.id,
      actorKind: ctx.principal.kind,
      mentions: mentionRes.newlyMentionedAgents,
    });
  }

  if (
    (row.review_state === "verified" || row.review_state === "reviewed") &&
    (diff.added.length > 0 || diff.removed.length > 0 || diff.changed.length > 0)
  ) {
    await propagateDependencyStaleness(
      c,
      ctx.principal.workspace_id,
      row.id,
      row.title,
      `引用源「${row.title || "未命名文档"}」已变更，需复核`,
      {
        changeId: change.id,
        actorId: ctx.principal.id,
        actorKind: ctx.principal.kind,
        pool: ctx.pool,
      },
    );
  }

  if (!ctx.fromCollab) {
    (ctx.externalDocUpdates ??= []).push({
      workspaceId: ctx.principal.workspace_id,
      nodeId: row.id,
      doc: after,
      editorId: ctx.principal.id,
      editorKind: ctx.principal.kind,
      editorName: ctx.principal.display_name,
      changeId: change.id,
      sessionId: ctx.sessionId,
      touchedBlocks: diff.added.length + diff.removed.length + diff.changed.length,
      rationale: rationale ?? null,
    });
  }

  return {
    node: toNodeView(updated.rows[0]!),
    diff,
    changeId: change.id,
  };
}

export const nodeSetBlocks = defineOp({
  name: "node.setBlocks",
  title: "替换文档正文",
  description:
    "用一组块原子替换整篇文档的正文。这是 Agent 写正文的唯一通道。" +
    "传入完整的新块树（嵌套结构，可省略 id 让平台生成；保留原有 id 的块会被识别为「修改」）。" +
    "服务端会计算块级 diff 并写入审计；高风险时可能转为待审批提案。" +
    "不要用它做局部追加——局部修改请先 node.get 拿到块树，改完再整体提交。",
  input: z.object({
    nodeId: z.string(),
    expectedRevision: RevisionSchema.optional(),
    blocks: z.array(InputBlockSchema),
    rationale: z.string().max(2000).optional().describe("为什么做这次修改；会进入审计与提案"),
    expectedUpdatedAt: z
      .string()
      .optional()
      .describe("乐观并发：若节点在此之后被改过则失败，避免覆盖他人修改"),
  }),
  output: z.object({
    node: z.custom<NodeView>(),
    diff: z.object({
      added: z.array(z.string()),
      removed: z.array(z.string()),
      changed: z.array(z.string()),
      before: z.number(),
      after: z.number(),
    }),
    changeId: z.string(),
  }),
  relation: "editor",
  target: (input) => ({ type: "node", id: input.nodeId }),
  baseRisk: 2,
  reversible: true,
  mcp: true,
  async execute(input, ctx, c) {
    const row = await loadNode(c, input.nodeId, true);
    assertExpectedRevision(row, input.expectedRevision);
    if (row.type !== "doc" && row.type !== "record") {
      throw new AppError("bad_request", "只有 doc 或 record 类型节点有块树");
    }

    if (input.expectedUpdatedAt && row.updated_at.toISOString() !== input.expectedUpdatedAt) {
      throw new AppError("conflict", "节点已被修改，请重新读取后再提交", {
        currentUpdatedAt: row.updated_at.toISOString(),
      });
    }

    await (ctx as CollabWriteContext).beforeCollabWrite?.(c, row.doc);
    const before: BlockTree = isBlockTree(row.doc) ? row.doc : EMPTY_TREE;
    const after = preserveUnchangedBlockMetadata(
      before,
      input.blocks,
      normalizeTree(input.blocks, ctx.principal.id),
      { preserveProvenance: !ctx.fromCollab },
    );
    assertOpenable(after);
    const diff = diffTrees(before, after);
    await assertSetBlocksAllowed(c, ctx.principal, input.nodeId, before, diff);
    if (ctx.actByPrincipal) await assertSetBlocksAllowed(c, ctx.actByPrincipal, input.nodeId, before, diff);
    const touchedIds = new Set([...diff.added, ...diff.changed]);
    if (!ctx.fromCollab) {
      preserveUnchangedProvenance(before, after, touchedIds);
    }
    stampAgentProvenance(after, touchedIds, ctx, "node.setBlocks", input.rationale);

    return writeNodeBlocks(c, ctx, row, before, after, diff, "node.setBlocks", input.rationale);
  },
});

export const nodePatchBlocks = defineOp({
  name: "node.patchBlocks",
  title: "局部修改文档",
  description:
    "用一组块级补丁局部修改文档正文，不必回传整篇。支持四种操作：" +
    "insert（在 parentId 下、afterId 之后插入一个块树）、update（改指定块的文本/内容/属性）、" +
    "delete（删除指定块及其子块）、move（把块挪到新位置）。" +
    "补丁按顺序原子应用，任一失败整批不生效。被改的块会标记最后编辑者，" +
    "人类在正文左侧看到 Agent 的痕迹。" +
    "改某块前建议用 node.get 拿到 blockId；update 可带 expectedText 防止覆盖他人刚做的编辑。",
  input: z.object({
    nodeId: z.string(),
    expectedRevision: RevisionSchema.optional(),
    patches: z.array(BlockPatchSchema).min(1).max(200).describe("按顺序应用的块级补丁"),
    captureTags: TagsSchema.optional().describe("速记本追加条目时一并合并的标签"),
    rationale: z.string().max(2000).optional().describe("为什么做这次修改；会进入审计与提案"),
    expectedUpdatedAt: z
      .string()
      .optional()
      .describe("乐观并发：若节点在此之后被改过则失败，避免覆盖他人修改"),
  }),
  output: z.object({
    node: z.custom<NodeView>(),
    diff: z.object({
      added: z.array(z.string()),
      removed: z.array(z.string()),
      changed: z.array(z.string()),
      before: z.number(),
      after: z.number(),
    }),
    changeId: z.string(),
  }),
  relation: "editor",
  target: (input) => ({ type: "node", id: input.nodeId }),
  baseRisk: 2,
  reversible: true,
  mcp: true,
  async execute(input, ctx, c) {
    if (ctx.signal?.aborted) {
      throw new AppError("cancelled", "请求已取消");
    }
    ctx.reportProgress?.(1, 3, `校验 ${input.patches.length} 条块级补丁`);

    let row = await loadNode(c, input.nodeId, true);
    assertExpectedRevision(row, input.expectedRevision);
    if (row.type !== "doc" && row.type !== "record") {
      throw new AppError("bad_request", "只有 doc 或 record 类型节点有块树");
    }

    if (input.expectedUpdatedAt && row.updated_at.toISOString() !== input.expectedUpdatedAt) {
      throw new AppError("conflict", "节点已被修改，请重新读取后再提交", {
        currentUpdatedAt: row.updated_at.toISOString(),
      });
    }

    const before: BlockTree = isBlockTree(row.doc) ? row.doc : EMPTY_TREE;
    const after = patchTree(before, input.patches, ctx.principal.id);
    assertOpenable(after);
    const diff = diffTrees(before, after);
    await assertPatchBlocksAllowed(c, ctx.principal, input.nodeId, before, input.patches, diff);
    if (ctx.actByPrincipal) await assertPatchBlocksAllowed(c, ctx.actByPrincipal, input.nodeId, before, input.patches, diff);
    if (diff.added.length === 0 && diff.removed.length === 0 && diff.changed.length === 0) {
      throw new AppError("bad_request", "补丁没有产生任何改动");
    }
    if (ctx.signal?.aborted) {
      throw new AppError("cancelled", "请求已取消");
    }
    ctx.reportProgress?.(2, 3, "写入块树并更新链接索引");
    stampAgentProvenance(after, [...diff.added, ...diff.changed], ctx, "node.patchBlocks", input.rationale);

    if (input.captureTags?.length) {
      if (row.props?.captureInbox !== true || row.type !== "doc" || ctx.principal.kind !== "human" || ctx.actByPrincipal) {
        throw new AppError("forbidden", "仅可在速记本中追加速记标签");
      }
      const tags = [...new Set([...row.tags, ...input.captureTags])];
      if (tags.length > 50) throw new AppError("bad_request", "速记本最多可保存 50 个标签");
      if (tags.length !== row.tags.length) {
        await nodeUpdateProps.execute({ nodeId: row.id, props: {}, tags }, ctx, c);
        row = await loadNode(c, row.id, true);
      }
    }

    return writeNodeBlocks(c, ctx, row, before, after, diff, "node.patchBlocks", input.rationale, { patches: input.patches });
  },
});

export const nodeMove = defineOp({
  name: "node.move",
  title: "移动节点",
  description:
    "把节点移动到另一个父节点或空间下的指定位置。支持 beforeId（插入在指定兄弟前）与 afterId（插入在指定兄弟后）；" +
    "省略两者则追加到目标父级末尾。自动校验循环引用并级联跨空间移动的子孙节点。中风险操作，会记录审计。",
  input: z.object({
    nodeId: z.string(),
    parentId: z.string().nullable().optional(),
    spaceId: z.string().optional(),
    beforeId: z.string().nullable().optional(),
    afterId: z.string().nullable().optional(),
  }),
  output: z.object({ node: z.custom<NodeView>() }),
  relation: "editor",
  target: (input) => ({ type: "node", id: input.nodeId }),
  baseRisk: 2,
  reversible: true,
  mcp: true,
  async execute(input, ctx, c) {
    const initial = await loadNode(c, input.nodeId);
    const parentId = resolveMoveParentId(input, initial);
    await lockNodesAndAncestors(c, ctx.principal.workspace_id, parentId ? [parentId] : [], [initial.id], "update");
    const row = await loadNode(c, input.nodeId);
    if (row.space_id !== initial.space_id || row.parent_id !== initial.parent_id) {
      throw new AppError("conflict", "节点位置已变更，请重试");
    }
    const spaceId = input.spaceId ?? row.space_id;
    const spaceChanged = spaceId !== row.space_id;

    let movedIds = [input.nodeId];
    if (spaceChanged) {
      const sp = await c.query<{ id: string }>(
        "select id from spaces where id = $1 and workspace_id = $2",
        [spaceId, ctx.principal.workspace_id],
      );
      if (!sp.rows[0]) throw new AppError("not_found", "目标空间不存在");
    }

    if (spaceChanged || parentId !== row.parent_id) {
      await assertDelegatedAccess(
        c,
        ctx.principal,
        ctx.actByPrincipal,
        "editor",
        parentId ? { type: "node", id: parentId } : { type: "space", id: spaceId, useResultingTags: true },
      );
    }

    if (parentId !== null) {
      if (parentId === input.nodeId) {
        throw new AppError("bad_request", "不能将页面移动到自身或其子页面下");
      }
      const parent = await loadNode(c, parentId);
      if (parent.workspace_id !== ctx.principal.workspace_id || parent.space_id !== spaceId) {
        throw new AppError("bad_request", "父节点与目标空间不一致");
      }
      const cycle = await c.query(
        `with recursive anc(id, parent_id, visited) as (
           select id, parent_id, array[id] from nodes where id = $1
           union all
           select n.id, n.parent_id, anc.visited || n.id
             from nodes n
             join anc on n.id = anc.parent_id
            where not (n.id = any(anc.visited))
         )
         select 1 from anc where id = $2 limit 1`,
        [parentId, input.nodeId],
      );
      if (cycle.rows.length > 0) {
        throw new AppError("bad_request", "不能将页面移动到自身或其子页面下");
      }
    }

    const sortKey = await computeMoveSortKey(
      c,
      spaceId,
      parentId,
      input.nodeId,
      input.beforeId,
      input.afterId,
    );

    if (spaceChanged) {
      const subtree = await c.query<{ id: string }>(
        `with recursive descendants(id) as (
           select id from nodes where id = $1
           union
           select n.id from nodes n join descendants d on n.parent_id = d.id
         ) select id from descendants`, [row.id],
      );
      const ids = subtree.rows.map((node) => node.id);
      movedIds = ids;
      await assertNodeTags(c, ctx, ids);
      await assertNodeTags(c, ctx, ids, spaceId);
    }

    const updated = await c.query<NodeRow>(
      `update nodes set space_id = $2, parent_id = $3, sort_key = $4,
              updated_by = $5, updated_at = now()
        where id = $1 returning ${RETURNING_NODE}`,
      [input.nodeId, spaceId, parentId, sortKey, ctx.principal.id],
    );

    if (spaceChanged) {
      await c.query(
        `with recursive d as (
           select id from nodes where parent_id = $1
           union all
           select n.id from nodes n join d on n.parent_id = d.id
         )
         update nodes set space_id = $2, updated_by = $3, updated_at = now()
          where id in (select id from d)`,
        [input.nodeId, spaceId, ctx.principal.id],
      );
    }

    await recordChange(c, ctx, {
      op: "node.move",
      documentIds: movedIds,
      riskClass: 2,
      nodeId: input.nodeId,
      payload: {
        nodeId: input.nodeId,
        from: { spaceId: row.space_id, parentId: row.parent_id, sortKey: row.sort_key },
        to: { spaceId, parentId, sortKey },
      },
      inverse: {
        kind: "node.restorePlacement",
        nodeId: input.nodeId,
        spaceId: row.space_id,
        parentId: row.parent_id,
        sortKey: row.sort_key,
      },
    });

    return { node: toNodeView(updated.rows[0]!) };
  },
});

export const nodeUpdateTitle = defineOp({
  name: "node.updateTitle",
  title: "更新节点标题",
  description:
    "修改节点的显示标题。这是轻量操作，不影响正文内容。可逆，会记录审计。",
  input: z.object({
    nodeId: z.string(),
    expectedRevision: RevisionSchema.optional(),
    title: z.string().max(500),
  }),
  output: z.object({ node: z.custom<NodeView>(), changeId: z.string() }),
  relation: "editor",
  target: (input) => ({ type: "node", id: input.nodeId }),
  baseRisk: 1,
  reversible: true,
  mcp: true,
  async execute(input, ctx, c) {
    const row = await loadNode(c, input.nodeId, true);
    assertExpectedRevision(row, input.expectedRevision);
    if ((row.type === "doc" || row.type === "record") && row.title !== input.title) {
      await ensureBaselineRevisionBeforeEdit(c, row);
    }
    let props = row.props;
    if (row.type === "record" && row.parent_id) {
      const primary = await loadRecordPrimaryTextField(c, row.parent_id);
      if (primary && props[primary.id] !== input.title) props = { ...props, [primary.id]: input.title };
    }
    const withPlainText = props !== row.props && await hasNodesPlainTextColumn(c, ctx.pool);
    const updated = await c.query<NodeRow>(
      `update nodes set title = $2, updated_by = $3, updated_at = now()
         ${props !== row.props ? ", props = $4::jsonb" : ""}${withPlainText ? ", plain_text = $5" : ""}
        where id = $1 returning ${RETURNING_NODE}`,
      [input.nodeId, input.title, ctx.principal.id, ...(props !== row.props ? [JSON.stringify(props)] : []),
        ...(withPlainText ? [buildNodePlainText(row.doc, props)] : [])],
    );
    if ((row.type === "doc" || row.type === "record") && row.title !== input.title) {
      await captureNodeRevision(c, {
        workspaceId: ctx.principal.workspace_id,
        nodeId: input.nodeId,
        title: input.title,
        doc: row.doc,
        props,
        authorId: ctx.principal.id,
        reason: "auto",
        minIntervalMs: ctx.fromCollab ? 30_000 : 5_000,
      });
    }
    if (row.type === "doc" && input.title.trim()) {
      await bindUncreatedEdges(c, ctx.principal.workspace_id, input.nodeId, input.title);
    }
    if (!ctx.fromCollab) {
      (ctx.externalMetaUpdates ??= []).push({
        nodeId: input.nodeId,
        editorId: ctx.principal.id,
      });
    }
    const change = await recordChange(c, ctx, {
      op: "node.updateTitle",
      riskClass: 1,
      nodeId: input.nodeId,
      payload: { nodeId: input.nodeId, before: row.title, after: input.title },
      inverse: { kind: "node.updateTitle", nodeId: input.nodeId, title: row.title },
    });
    return { node: toNodeView(updated.rows[0]!), changeId: change.id };
  },
});

const RECORD_ALLOWED_META_PROP_KEYS = new Set([
  "pageStyle",
  "favorite",
  "icon",
  "cover",
  "coverPos",
]);

/** 复制块树时为每个块重分配全新 ULID，避免与原文档共享 blockId 破坏全局 ((blockId)) 索引 */
function rekeyBlockTree(tree: BlockTree): BlockTree {
  const idMap = new Map<string, string>();
  for (const oldId of Object.keys(tree.blocks)) {
    idMap.set(oldId, ulid());
  }
  const nextBlocks: BlockTree["blocks"] = {};
  for (const [oldId, block] of Object.entries(tree.blocks)) {
    const newId = idMap.get(oldId) ?? oldId;
    nextBlocks[newId] = {
      ...block,
      id: newId,
      children: block.children.map((cid) => idMap.get(cid) ?? cid),
    };
  }
  return {
    ...tree,
    root: tree.root.map((id) => idMap.get(id) ?? id),
    blocks: nextBlocks,
  };
}

export interface NodePropsInverse {
  props: Record<string, unknown>;
  tags?: string[] | null;
  sensitivity?: Sensitivity | null;
}

export async function restoreNodeProps(c: import("pg").PoolClient, ctx: OpContext, row: NodeRow, inverse: NodePropsInverse) {
  const { tags, props } = resolveTagProps(inverse.props, inverse.tags);
  const sensitivity = inverse.sensitivity === undefined ? row.sensitivity : inverse.sensitivity;
  await c.query(
    `update nodes set props = $2::jsonb, plain_text = $3, tags = $4, sensitivity = $5,
        updated_by = $6, updated_at = now() where id = $1`,
    [row.id, JSON.stringify(props), buildNodePlainText(row.doc, props), tags, sensitivity, ctx.principal.id],
  );
  await assertNodeTags(c, ctx, [row.id]);
  (ctx.externalMetaUpdates ??= []).push({ nodeId: row.id, editorId: ctx.principal.id });
}

export const nodeUpdateProps = defineOp({
  name: "node.updateProps",
  title: "更新节点属性",
  description:
    "浅合并更新节点的 props 元信息（如 pageStyle 页面字体/字号/全宽/锁定、favorite 收藏等）。" +
    "传入键值为 null 时删除该键。可逆，会记录审计。",
  input: z.object({
    nodeId: z.string(),
    expectedRevision: RevisionSchema.optional(),
    props: z.record(z.string(), z.unknown()).default({}),
    tags: TagsSchema.nullable().optional(),
    sensitivity: SensitivitySchema.nullable().optional(),
  }),
  output: z.object({ node: z.custom<NodeView>(), changeId: z.string() }),
  relation: "editor",
  target: (input) => ({ type: "node", id: input.nodeId }),
  baseRisk: 1,
  reversible: true,
  mcp: true,
  async execute(input, ctx, c) {
    const row = await loadNode(c, input.nodeId, true);
    assertExpectedRevision(row, input.expectedRevision);
    const space = await c.query<{ default_tags: string[] }>("select default_tags from spaces where id = $1", [row.space_id]);
    const defaultTags = space.rows[0]!.default_tags;
    const sensitivity = input.sensitivity === undefined ? row.sensitivity : input.sensitivity;
    for (const key of Object.keys(input.props)) {
      if (key === "schema") {
        throw new AppError("bad_request", "请通过 collection.updateSchema 修改集合字段结构");
      }
      if (key === "templates") {
        throw new AppError("bad_request", "请通过 collection.saveTemplate / collection.deleteTemplate 管理记录模板");
      }
      if (key === "_revisionLabel") {
        throw new AppError("bad_request", "保留属性键不允许通过 node.updateProps 修改");
      }
      if (row.type === "record" && !RECORD_ALLOWED_META_PROP_KEYS.has(key)) {
        throw new AppError("bad_request", "请通过 record.update 修改记录字段值");
      }
    }
    const beforeProps: Record<string, unknown> =
      row.props && typeof row.props === "object" && !Array.isArray(row.props)
        ? { ...row.props }
        : {};
    const patched = { ...beforeProps };
    for (const [key, value] of Object.entries(input.props)) {
      if (value === null) {
        delete patched[key];
      } else {
        patched[key] = value;
      }
    }
    const { tags, props: nextProps } = resolveTagProps(patched, input.tags);
    await assertTags(c, ctx.principal, ctx.actByPrincipal, [...tags, ...defaultTags]);
    const beforeTags = [...new Set([...row.tags, ...defaultTags])];
    const plainText = buildNodePlainText(row.doc, nextProps);
    const updated = (await hasNodesPlainTextColumn(c, ctx.pool))
      ? await c.query<NodeRow>(
          `update nodes set props = $2::jsonb, plain_text = $3, updated_by = $4, updated_at = now(), tags = $5, sensitivity = $6
            where id = $1 returning ${RETURNING_NODE}`,
          [input.nodeId, JSON.stringify(nextProps), plainText, ctx.principal.id, tags, sensitivity],
        )
      : await c.query<NodeRow>(
          `update nodes set props = $2::jsonb, updated_by = $3, updated_at = now(), tags = $4, sensitivity = $5
            where id = $1 returning ${RETURNING_NODE}`,
          [input.nodeId, JSON.stringify(nextProps), ctx.principal.id, tags, sensitivity],
        );
    if (!ctx.fromCollab) {
      (ctx.externalMetaUpdates ??= []).push({
        nodeId: input.nodeId,
        editorId: ctx.principal.id,
      });
    }
    const change = await recordChange(c, ctx, {
      op: "node.updateProps",
      riskClass: 1,
      nodeId: input.nodeId,
      payload: { nodeId: input.nodeId, before: beforeProps, beforeTags, after: nextProps, patch: input.props, tags, sensitivity },
      inverse: { kind: "node.updateProps", nodeId: input.nodeId, props: beforeProps, tags: row.tags, sensitivity: row.sensitivity },
    });
    return { node: toNodeView(updated.rows[0]!), changeId: change.id };
  },
});

/** One registry decision and transaction for a logical document update. */
export const nodeUpdateDocument = defineOp({
  name: "node.updateDocument",
  title: "Update a document",
  description: "Update document metadata and content together.",
  input: z.object({
    nodeId: z.string(), expectedRevision: RevisionSchema,
    title: z.string().max(500).optional(),
    blocks: z.array(InputBlockSchema).optional(),
    patches: z.array(BlockPatchSchema).min(1).max(200).optional(),
    props: z.record(z.string(), z.unknown()).optional(),
    tags: TagsSchema.nullable().optional(),
    sensitivity: SensitivitySchema.nullable().optional(),
    rationale: z.string().max(2000).optional(),
  }).refine((i) => !(i.blocks && i.patches) &&
    (i.title !== undefined || i.blocks || i.patches || i.props || i.tags !== undefined || i.sensitivity !== undefined)),
  output: z.object({ node: z.custom<NodeView>(), changeId: z.string() }),
  relation: "editor",
  target: (input) => ({ type: "node", id: input.nodeId }),
  baseRisk: 2,
  reversible: true,
  mcp: false,
  async execute(input, ctx, c) {
    const row = await loadNode(c, input.nodeId, true);
    assertExpectedRevision(row, input.expectedRevision);
    const { nodeId, title, props, tags, sensitivity, blocks, patches, rationale } = input;
    if (row.type !== "doc" && (row.type !== "record" || title === undefined)) {
      throw new AppError("not_found", "Document does not exist");
    }
    let result;
    ctx.deferDocumentEvents = true;
    try {
      if (title !== undefined) result = await nodeUpdateTitle.execute({ nodeId, title }, ctx, c);
      if (props !== undefined || tags !== undefined || sensitivity !== undefined) {
        result = await nodeUpdateProps.execute({ nodeId, props: props ?? {}, tags, sensitivity }, ctx, c);
      }
      if (blocks) result = await nodeSetBlocks.execute({ nodeId, blocks, rationale }, ctx, c);
      if (patches) result = await nodePatchBlocks.execute({ nodeId, patches, rationale }, ctx, c);
    } finally {
      ctx.deferDocumentEvents = undefined;
    }
    await projectDocumentUpdates(c, ctx, [nodeId]);
    return result!;
  },
});

export const nodeDuplicate = defineOp({
  name: "node.duplicate",
  title: "创建节点副本",
  description:
    "复制目标节点到同空间、同父节点下，保留 props 页面样式与正文内容（锁定状态重置为未锁定），标题默认追加「（副本）」。可逆，会记录审计。",
  input: z.object({
    nodeId: z.string(),
    title: z.string().max(500).optional(),
  }),
  output: z.object({ node: z.custom<NodeView>() }),
  relation: "editor",
  target: (input) => ({ type: "node", id: input.nodeId }),
  baseRisk: 1,
  reversible: true,
  mcp: true,
  async execute(input, ctx, c) {
    const src = await loadNode(c, input.nodeId);
    if (src.parent_id) await loadNode(c, src.parent_id, "share");
    // 目标父节点或空间同样必须具备编辑权限，避免仅对单节点有 editor 却能向父容器/空间写入新节点
    await assertDelegatedAccess(
      c,
      ctx.principal,
      ctx.actByPrincipal,
      "editor",
      src.parent_id ? { type: "node", id: src.parent_id } : { type: "space", id: src.space_id, useResultingTags: true },
    );
    const nextTitle = input.title ?? `${src.title || "无标题"}（副本）`;
    const { props: baseProps, tags } = resolveTagProps(structuredClone(src.props), src.tags);
    delete baseProps.favorite;
    if (baseProps.pageStyle && typeof baseProps.pageStyle === "object" && !Array.isArray(baseProps.pageStyle)) {
      (baseProps.pageStyle as Record<string, unknown>).locked = false;
    }

    let clonedDoc: BlockTree | null = null;
    if ((src.type === "doc" || src.type === "record") && isBlockTree(src.doc)) {
      const denyRead = (await loadBulkDenyReadByNode(c, ctx.principal, [src.id], ctx.actByPrincipal)).get(src.id) ?? new Set<string>();
      const visible = denyRead.size > 0 ? redactBlockTree(src.doc, denyRead) : src.doc;
      clonedDoc = rekeyBlockTree(structuredClone(visible));
      assertOpenable(clonedDoc);
    } else if (src.type === "doc") {
      clonedDoc = normalizeTree([], ctx.principal.id);
    }

    const id = ulid();
    const sortKey = await nextSortKey(c, src.space_id, src.parent_id);
    const plainText = buildNodePlainText(clonedDoc, baseProps);
    const withPlainText = await hasNodesPlainTextColumn(c, ctx.pool);
    const res = withPlainText
      ? await c.query<NodeRow>(
          `insert into nodes
            (id, workspace_id, space_id, parent_id, type, title, props, doc, plain_text, sort_key, created_by, updated_by, tags, sensitivity)
           values ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9,$10,$11,$11,$12,$13)
           returning ${RETURNING_NODE}`,
          [
            id,
            ctx.principal.workspace_id,
            src.space_id,
            src.parent_id,
            src.type,
            nextTitle,
            JSON.stringify(baseProps),
            clonedDoc ? JSON.stringify(clonedDoc) : null,
            plainText,
            sortKey,
            ctx.principal.id,
            tags,
            src.sensitivity,
          ],
        )
      : await c.query<NodeRow>(
          `insert into nodes
            (id, workspace_id, space_id, parent_id, type, title, props, doc, sort_key, created_by, updated_by, tags, sensitivity)
           values ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9,$10,$10,$11,$12)
           returning ${RETURNING_NODE}`,
          [
            id,
            ctx.principal.workspace_id,
            src.space_id,
            src.parent_id,
            src.type,
            nextTitle,
            JSON.stringify(baseProps),
            clonedDoc ? JSON.stringify(clonedDoc) : null,
            sortKey,
            ctx.principal.id,
            tags,
            src.sensitivity,
          ],
        );

    if (clonedDoc) {
      await syncNodeLinks(c, ctx.principal.workspace_id, id, clonedDoc, ctx.principal.id);
      await syncNodeMentions(c, ctx.principal.workspace_id, id, clonedDoc, ctx.principal.id);
    }
    if (src.type === "doc" && nextTitle.trim()) {
      await bindUncreatedEdges(c, ctx.principal.workspace_id, id, nextTitle);
    }

    await recordChange(c, ctx, {
      op: "node.duplicate",
      riskClass: 1,
      nodeId: id,
      payload: {
        nodeId: id,
        sourceNodeId: src.id,
        title: nextTitle,
        spaceId: src.space_id,
        parentId: src.parent_id,
      },
      inverse: { kind: "node.delete", nodeId: id },
    });

    return { node: toNodeView(res.rows[0]!) };
  },
});

/**
 * 反向链接：谁在这篇文档里提到了我。
 *
 * 索引由 node.setBlocks 维护，这里只读。目标节点本身要过一次 ACL；
 * 来源文档各自再过一次（在 SQL 里），避免「他引用了我不代表他有权被看见」的反向泄漏。
 */
export const nodeBacklinks = defineOp({
  name: "node.backlinks",
  title: "查看反向链接",
  description:
    "列出引用了指定节点的文档及引用位置（块级）。内部链接写在正文里，形式是 href 为 /p/<nodeId> 的链接。" +
    "回答「这篇文档被谁提到过」时用它。只读操作，结果已按权限过滤。",
  input: z.object({
    nodeId: z.string(),
    limit: z.number().int().min(1).max(100).default(30),
  }),
  output: z.object({
    nodeId: z.string(),
    backlinks: z.array(
      z.object({
        sourceNodeId: z.string(),
        title: z.string(),
        blockId: z.string(),
        kind: z.enum(["references", "block_ref", "embeds", "uncreated", "rel_field"]),
        targetBlockId: z.string().nullable(),
        fieldName: z.string().nullable(),
        sourceType: z.string(),
        sourceParentId: z.string().nullable(),
        snippet: z.string(),
        spaceId: z.string(),
        updatedAt: z.string(),
      }),
    ),
  }),
  relation: "viewer",
  target: (input) => ({ type: "node", id: input.nodeId }),
  baseRisk: 0,
  reversible: false,
  mcp: true,
  async execute(input, ctx, c) {
    const rows = await queryBacklinks(
      c,
      ctx.principal.workspace_id,
      input.nodeId,
      subjectOf(ctx.principal.id),
      input.limit,
      ctx.principal,
      ctx.actByPrincipal,
    );
    return {
      nodeId: input.nodeId,
      backlinks: rows.map((r) => ({
        sourceNodeId: r.sourceNodeId,
        title: r.title,
        blockId: r.blockId,
        kind: r.kind,
        targetBlockId: r.targetBlockId,
        fieldName: r.fieldName,
        sourceType: r.sourceType,
        sourceParentId: r.sourceParentId,
        snippet: r.snippet,
        spaceId: r.spaceId,
        updatedAt: r.updatedAt.toISOString(),
      })),
    };
  },
});

export const nodeDelete = defineOp({
  name: "node.delete",
  title: "删除节点",
  description:
    "默认将节点及其全部子节点移入回收站，可恢复。设置 permanent: true 会永久删除节点及其全部子节点，不可恢复。" +
    "删除后 node.list / node.get / 搜索都不再返回这些节点。高风险操作，会记录审计。",
  input: z.object({ nodeId: z.string(), expectedRevision: RevisionSchema.optional(), permanent: z.boolean().optional() }),
  output: z.object({
    nodeId: z.string(),
    deletedIds: z.array(z.string()),
    count: z.number(),
    revision: z.number(),
    deletionRef: z.string().optional(),
  }),
  relation: "editor",
  target: (input) => ({ type: "node", id: input.nodeId, includeDeleted: input.permanent }),
  baseRisk: 3,
  reversible: true,
  mcp: true,
  async execute(input, ctx, c) {
    if (input.permanent) {
      const revision = (await c.query<{ revision: string }>("select revision from nodes where id = $1 and workspace_id = $2 for update",
        [input.nodeId, ctx.principal.workspace_id])).rows[0];
      if (!revision) throw new AppError("not_found", "Node does not exist");
      assertExpectedRevision(revision, input.expectedRevision);
      const { purgedIds, deletionRef } = await permanentlyDeleteNode(c, ctx, input.nodeId);
      return { nodeId: input.nodeId, deletedIds: purgedIds, count: purgedIds.length,
        revision: Number(revision.revision) + 1, deletionRef };
    }
    const row = await loadNode(c, input.nodeId, true);
    assertExpectedRevision(row, input.expectedRevision);
    // 软删除不会触发外键级联，子孙节点要自己沿 parent_id 找出来一并标记
    const deleted = await c.query<{ id: string; revision: string }>(
      `with recursive t as (
         select id from nodes where id = $1
         union all
         select n.id from nodes n join t on n.parent_id = t.id where n.deleted_at is null
       )
       update nodes set deleted_at = now(), updated_by = $2, updated_at = now()
        where id in (select id from t) and deleted_at is null
        returning id, revision`,
      [input.nodeId, ctx.principal.id],
    );
    const deletedIds = deleted.rows.map((r) => r.id);
    await assertNodeTags(c, ctx, deletedIds);
    // 出链索引同步清理；入链（别人指向这些节点）保留，恢复后自动生效
    await clearDeletedRecordRelations(c, ctx, deletedIds);
    await clearOutgoingLinks(c, deletedIds);
    await recordChange(c, ctx, {
      op: "node.delete",
      riskClass: 3,
      nodeId: input.nodeId,
      payload: { nodeId: input.nodeId, title: row.title, deletedIds, count: deletedIds.length },
      inverse: { kind: "node.restore", nodeIds: deletedIds },
    });
    await projectDocumentDeletions(c, ctx, deletedIds, false);
    return { nodeId: input.nodeId, deletedIds, count: deletedIds.length, revision: Number(deleted.rows.find((item) => item.id === input.nodeId)!.revision) };
  },
});

export const nodeListTrash = defineOp({
  name: "node.listTrash",
  title: "列出回收站节点",
  description:
    "列出当前工作区（或指定空间）回收站中已软删除的节点，支持按标题关键字过滤与分页，返回真实总数，按删除时间倒序返回。可附带正文摘要。只读操作。",
  input: z.object({
    spaceId: z.string().optional(),
    query: z.string().max(200).optional(),
    includeExcerpt: z.boolean().optional(),
    limit: z.number().int().min(1).max(200).default(100),
    offset: z.number().int().min(0).default(0),
  }),
  output: z.object({
    nodes: z.array(z.custom<TrashNodeView>()),
    total: z.number().int().min(0),
    offset: z.number().int().min(0),
    limit: z.number().int().min(1),
    hasMore: z.boolean(),
  }),
  relation: "viewer",
  target: (input, ctx) =>
    input.spaceId
      ? { type: "space", id: input.spaceId }
      : { type: "workspace", id: ctx.principal.workspace_id, anyScope: true },
  baseRisk: 0,
  reversible: false,
  mcp: true,
  async execute(input, ctx, c) {
    const q = input.query?.trim() ?? "";
    const pattern = q ? `%${q.replace(/[%_\\]/g, (m) => `\\${m}`)}%` : null;
    const subjects = accessSubjects(ctx.principal, ctx.actByPrincipal);
    const whereSql = `
      where n.workspace_id = $1
        and n.deleted_at is not null
        and ($2::text is null or n.space_id = $2)
        and ($3::text is null or n.title ilike $3 escape '\\')
        and ${allSubjectsViewNodeSql(subjectParams(subjects, 4), "n")}
    `;
    const filterParams = [
      ctx.principal.workspace_id,
      input.spaceId ?? null,
      pattern,
      ...subjects,
    ];
    const countRes = await c.query<{ total: number }>(
      `select count(*)::int as total from nodes n ${whereSql}`,
      filterParams,
    );
    const total = countRes.rows[0]?.total ?? 0;
    const wantExcerpt = input.includeExcerpt === true && (await hasNodesPlainTextColumn(c, ctx.pool));
    const params: unknown[] = [...filterParams, input.limit, input.offset];
    let excerptSelect = "";
    if (wantExcerpt) {
      // The live-node ACL helper resolves human owners through a chain that rejects deleted nodes.
      // Evaluate the same deny rules and owner exemption in the trash page query instead.
      const actors = ctx.actByPrincipal && ctx.actByPrincipal.id !== ctx.principal.id
        ? [ctx.principal, ctx.actByPrincipal]
        : [ctx.principal];
      const actorDenials = actors.map((actor, index) => {
        const subject = `$${params.push(subjectsForPrincipal(actor))}::text[]`;
        const ownsNode = actor.kind === "human" && actor.status === "active"
          ? nodeAclExistsSql(`$${index + 4}`, ["owner"], "n", true)
          : "false";
        return `(b.subject = any(${subject}) and not (${ownsNode}))`;
      });
      excerptSelect = `, case when exists (
        select 1 from block_acl b
         where b.workspace_id = n.workspace_id and b.node_id = n.id and b.effect = 'deny_read'
           and (${actorDenials.join(" or ")})
       ) then '' else btrim(${NODE_EXCERPT_SQL}) end as excerpt`;
    }
    const res = await c.query<NodeMetaRow & { excerpt?: string | null }>(
      `select ${NODE_META_COLS}${excerptSelect} from nodes n
       ${whereSql}
        order by n.deleted_at desc, n.id desc
        limit $${filterParams.length + 1} offset $${filterParams.length + 2}`,
      params,
    );
    const nodes = res.rows.map(toTrashNodeView);
    return {
      nodes,
      total,
      offset: input.offset,
      limit: input.limit,
      hasMore: input.offset + nodes.length < total,
    };
  },
});

export const nodeRestore = defineOp({
  name: "node.restore",
  title: "恢复节点",
  description:
    "恢复一次 node.delete 删掉的节点：根节点和同一次删除里一并标记的子孙节点。" +
    "若原父节点仍在回收站或已不存在，自动将恢复节点提升至所属空间根级。节点未被删除时返回 bad_request。",
  input: z.object({ nodeId: z.string() }),
  output: z.object({
    node: z.custom<NodeView>(),
    nodeId: z.string(),
    restoredIds: z.array(z.string()),
    count: z.number(),
  }),
  relation: "editor",
  target: (input) => ({ type: "node", id: input.nodeId, includeDeleted: true }),
  baseRisk: 1,
  reversible: true,
  mcp: true,
  async execute(input, ctx, c) {
    const root = await c.query<NodeRow & { deleted_at_exact: string | null }>(
      "select *, deleted_at::text as deleted_at_exact from nodes where id = $1 for update",
      [input.nodeId],
    );
    const row = root.rows[0];
    if (!row) throw new AppError("not_found", "节点不存在");
    if (!row.deleted_at_exact) throw new AppError("bad_request", "节点未被删除，无需恢复");

    let promoteToRoot = false;
    if (row.parent_id) {
      const parentRes = await c.query<{ deleted_at: Date | null; space_id: string }>(
        "select deleted_at, space_id from nodes where id = $1 for share",
        [row.parent_id],
      );
      const parent = parentRes.rows[0];
      if (!parent || parent.deleted_at !== null || parent.space_id !== row.space_id) {
        promoteToRoot = true;
      }
    }
    const newRootSortKey = promoteToRoot ? await nextSortKey(c, row.space_id, null) : row.sort_key;

    // 同一次删除在一个事务里完成，deleted_at 相同；早先单独删掉的子孙保持删除状态
    const restored = await c.query<NodeRow>(
      `with recursive t as (
         select id from nodes where id = $1
         union all
         select n.id from nodes n join t on n.parent_id = t.id where n.deleted_at = $2::timestamptz
       )
       update nodes
          set deleted_at = null,
              parent_id = case when id = $1 and $4::boolean then null else parent_id end,
              sort_key = case when id = $1 and $4::boolean then $5 else sort_key end,
              updated_by = $3,
              updated_at = now()
        where id in (select id from t)
        returning ${RETURNING_NODE}`,
      [input.nodeId, row.deleted_at_exact, ctx.principal.id, promoteToRoot, newRootSortKey],
    );
    const restoredIds = restored.rows.map((r) => r.id);
    await assertNodeTags(c, ctx, restoredIds);
    const restoredRoot = restored.rows.find((r) => r.id === input.nodeId);
    if (!restoredRoot) throw new AppError("internal", "恢复节点失败");

    for (const r of restored.rows) {
      if (isBlockTree(r.doc)) {
        await syncNodeLinks(c, ctx.principal.workspace_id, r.id, r.doc, ctx.principal.id);
        await syncNodeMentions(c, ctx.principal.workspace_id, r.id, r.doc, ctx.principal.id);
      }
    }
    await restoreRecordRelations(c, ctx, restoredIds);
    if (restoredRoot.type === "record") {
      const { props, revision } = await loadNode(c, restoredRoot.id);
      Object.assign(restoredRoot, { props, revision });
    }
    await recordChange(c, ctx, {
      op: "node.restore",
      documentIds: restoredIds,
      riskClass: 1,
      nodeId: input.nodeId,
      payload: {
        nodeId: input.nodeId,
        title: row.title,
        restoredIds,
        count: restoredIds.length,
        promotedToRoot: promoteToRoot,
      },
      inverse: { kind: "node.delete", nodeId: input.nodeId },
    });
    return {
      node: toNodeView(restoredRoot),
      nodeId: input.nodeId,
      restoredIds,
      count: restoredIds.length,
    };
  },
});

async function permanentlyDeleteNode(c: import("pg").PoolClient, ctx: OpContext, nodeId: string) {
  const subtree = await c.query<{ id: string }>(
    `with recursive t(id) as (
       select id from nodes where id = $1 and workspace_id = $2
       union
       select n.id from nodes n join t on n.parent_id = t.id where n.workspace_id = $2
     ) select id from t order by (id = $1) desc, id`,
    [nodeId, ctx.principal.workspace_id],
  );
  const purgedIds = subtree.rows.map((row) => row.id);
  await assertNodeTags(c, ctx, purgedIds);
  const deletionRef = await projectDocumentDeletions(c, ctx, purgedIds, true, nodeId);
  await c.query("delete from grants where workspace_id = $1 and object = any($2::text[])",
    [ctx.principal.workspace_id, purgedIds.map((id) => `node:${id}`)]);
  await c.query("delete from nodes where workspace_id = $1 and id = $2", [ctx.principal.workspace_id, nodeId]);
  return { purgedIds, deletionRef };
}

export const nodePurge = defineOp({
  name: "node.purge",
  title: "彻底删除节点",
  description:
    "从回收站永久删除指定节点及其所有子孙节点（不可恢复）。仅允许对已软删除（位于回收站中）的节点执行。",
  input: z.object({ nodeId: z.string() }),
  output: z.object({
    nodeId: z.string(),
    purgedIds: z.array(z.string()),
    count: z.number(),
  }),
  relation: "editor",
  target: (input) => ({ type: "node", id: input.nodeId, includeDeleted: true }),
  baseRisk: 3,
  reversible: false,
  mcp: true,
  async execute(input, ctx, c) {
    const root = await c.query<{ deleted_at: Date | null }>(
      "select deleted_at from nodes where id = $1 and workspace_id = $2 for update",
      [input.nodeId, ctx.principal.workspace_id],
    );
    const row = root.rows[0];
    if (!row) throw new AppError("not_found", "节点不存在");
    if (!row.deleted_at) {
      throw new AppError("bad_request", "只能彻底删除回收站中的节点，请先将其移入回收站");
    }

    const { purgedIds } = await permanentlyDeleteNode(c, ctx, input.nodeId);

    return { nodeId: input.nodeId, purgedIds, count: purgedIds.length };
  },
});

export const nodeEmptyTrash = defineOp({
  name: "node.emptyTrash",
  title: "清空回收站",
  description:
    "从回收站批量永久删除所有匹配的已软删除节点及其子孙（不可恢复）。" +
    "支持按空间或标题关键字限定清空范围，并自动跳过调用方仅具备只读权限的回收站节点。",
  input: z.object({
    spaceId: z.string().min(1).optional(),
    query: z.string().max(200).optional(),
  }),
  output: z.object({
    purgedCount: z.number().int().min(0),
    purgedIds: z.array(z.string()),
    skippedCount: z.number().int().min(0),
  }),
  relation: "editor",
  target: (input, ctx) =>
    input.spaceId
      ? { type: "space", id: input.spaceId }
      : { type: "workspace", id: ctx.principal.workspace_id, anyScope: true },
  baseRisk: 3,
  reversible: false,
  mcp: true,
  async execute(input, ctx, c) {
    const q = input.query?.trim() ?? "";
    const pattern = q ? `%${q.replace(/[%_\\]/g, (m) => `\\${m}`)}%` : null;
    const subjects = accessSubjects(ctx.principal, ctx.actByPrincipal);

    const candidates = await c.query<{ id: string; can_edit: boolean }>(
      `select n.id,
              (${allSubjectsEditNodeSql(subjectParams(subjects, 4), "n")}) as can_edit
         from nodes n
        where n.workspace_id = $1
          and n.deleted_at is not null
          and ($2::text is null or n.space_id = $2)
          and ($3::text is null or n.title ilike $3 escape '\\')
          and ${allSubjectsViewNodeSql(subjectParams(subjects, 4), "n")}
        order by n.deleted_at desc, n.id desc`,
      [ctx.principal.workspace_id, input.spaceId ?? null, pattern, ...subjects],
    );

    const editableIds: string[] = [];
    let skippedCount = 0;
    for (const row of candidates.rows) {
      if (row.can_edit) {
        editableIds.push(row.id);
      } else {
        skippedCount++;
      }
    }

    let rootIds: string[] = [];
    let purgedIds: string[] = [];

    if (editableIds.length > 0) {
      const subtree = await c.query<{ root_id: string; id: string }>(
        `with recursive t(root_id, id, visited) as (
           select n.id, n.id, array[n.id]
             from nodes n
            where n.workspace_id = $1
              and n.id = any($2::text[])
           union all
           select t.root_id, child.id, t.visited || child.id
             from nodes child
             join t on child.parent_id = t.id
            where child.workspace_id = $1
              and not (child.id = any(t.visited))
         )
         select distinct root_id, id from t`,
        [ctx.principal.workspace_id, editableIds],
      );

      const strictDescendants = new Set<string>();
      const purgedSet = new Set<string>();
      for (const r of subtree.rows) {
        purgedSet.add(r.id);
        if (r.id !== r.root_id) {
          strictDescendants.add(r.id);
        }
      }
      rootIds = editableIds.filter((id) => !strictDescendants.has(id));
      purgedIds = [...purgedSet];
      await assertNodeTags(c, ctx, purgedIds);
      await projectDocumentDeletions(c, ctx, purgedIds, true);

      if (purgedIds.length > 0) {
        await c.query(
          "delete from grants where workspace_id = $1 and object = any($2::text[])",
          [ctx.principal.workspace_id, purgedIds.map((id) => `node:${id}`)],
        );
      }
      if (rootIds.length > 0) {
        await c.query(
          "delete from nodes where workspace_id = $1 and id = any($2::text[])",
          [ctx.principal.workspace_id, rootIds],
        );
      }
    }

    await recordChange(c, ctx, {
      op: "node.emptyTrash",
      riskClass: 3,
      nodeId: null,
      payload: {
        spaceId: input.spaceId ?? null,
        purgedCount: purgedIds.length,
        purgedIds,
        rootIds,
        skippedCount,
      },
      inverse: null,
    });

    return {
      purgedCount: purgedIds.length,
      purgedIds,
      skippedCount,
    };
  },
});

export const nodeSetReviewState = defineOp({
  name: "node.setReviewState",
  title: "设置节点审阅状态",
  description:
    "将文档或集合标记为「已验证（verified）」或恢复为「草稿（draft）」。" +
    "已验证节点属于高敏感度权威知识，Agent 对其做任何修改都会被抬升为 L3 并强制走人工审批。" +
    "仅限人类审阅人或所有者操作。",
  input: z.object({
    nodeId: z.string(),
    reviewState: z.enum(["draft", "reviewed", "verified", "stale"]),
    reviewDueAt: z
      .string()
      .nullable()
      .optional()
      .describe("可选的下次复盘到期时间（ISO 字符串）；到期后自动降级为 stale 进入收件箱"),
  }),
  output: z.object({ node: z.custom<NodeView>() }),
  relation: "approver",
  target: (input) => ({ type: "node", id: input.nodeId }),
  baseRisk: 1,
  reversible: true,
  mcp: false,
  humanOnly: true,
  async execute(input, ctx, c) {
    const row = await loadNode(c, input.nodeId);
    let nextDue: Date | null = row.review_due_at ?? null;
    if (input.reviewDueAt !== undefined) {
      if (input.reviewDueAt === null || input.reviewDueAt === "") {
        nextDue = null;
      } else {
        const parsed = new Date(input.reviewDueAt);
        if (Number.isNaN(parsed.getTime())) {
          throw new AppError("bad_request", "无效的复盘到期时间");
        }
        nextDue = parsed;
      }
    } else if (input.reviewState === "draft") {
      nextDue = null;
    }

    const isVerified = input.reviewState === "verified";
    const clearStaleMeta =
      input.reviewState === "reviewed" ||
      input.reviewState === "verified" ||
      input.reviewState === "draft";
    const updated = await c.query<NodeRowWithEpistemic>(
          `update nodes
              set review_state = $2,
                  verified_by = case when $4::boolean then $3 else verified_by end,
                  verified_at = case when $4::boolean then now() else verified_at end,
                  review_due_at = $5::timestamptz,
                  stale_reason = case when $6::boolean then null else stale_reason end,
                  tainted_by_node_id = case when $6::boolean then null else tainted_by_node_id end,
                  updated_by = $3,
                  updated_at = now()
            where id = $1 returning ${RETURNING_NODE}`,
          [
            input.nodeId,
            input.reviewState,
            ctx.principal.id,
            isVerified,
            nextDue ? nextDue.toISOString() : null,
            clearStaleMeta,
          ],
        );
    const change = await recordChange(c, ctx, {
      op: "node.setReviewState",
      riskClass: 1,
      nodeId: input.nodeId,
      payload: {
        nodeId: input.nodeId,
        before: row.review_state,
        after: input.reviewState,
        reviewDueAt: nextDue ? nextDue.toISOString() : null,
      },
      inverse: {
        kind: "node.setReviewState",
        nodeId: input.nodeId,
        reviewState: row.review_state,
        reviewDueAt: row.review_due_at ? row.review_due_at.toISOString() : null,
      },
    });
    if (input.reviewState === "stale" && row.review_state !== "stale") {
      await propagateDependencyStaleness(
        c,
        ctx.principal.workspace_id,
        input.nodeId,
        row.title,
        `引用源「${row.title || "未命名文档"}」已标记为过期，需复核`,
        {
          changeId: change.id,
          actorId: ctx.principal.id,
          actorKind: ctx.principal.kind,
          pool: ctx.pool,
        },
      );
    }
    return { node: toNodeView(updated.rows[0]!) };
  },
});

/**
 * 关系图谱查询（node.edges）：查询指定节点的全部出向与入向物化边（双链、块引用、同步嵌入、未创建页、集合关联字段）。
 */
export const nodeEdges = defineOp({
  name: "node.edges",
  title: "查询节点关系边",
  description:
    "查询指定节点的入向与出向物化关系边（edges），涵盖页面双链（references）、块级引用（block_ref）、" +
    "同步嵌入块（embeds）、未创建页目标（uncreated）与集合记录关系字段（rel_field）。对端节点严格按阅读权限过滤。",
  input: z.object({
    nodeId: z.string(),
    limit: z.number().int().min(1).max(100).default(50),
  }),
  output: z.object({
    nodeId: z.string(),
    edges: z.array(
      z.object({
        direction: z.enum(["incoming", "outgoing"]),
        kind: z.enum(["references", "block_ref", "embeds", "uncreated", "rel_field"]),
        counterpartNodeId: z.string().nullable(),
        counterpartTitle: z.string(),
        counterpartType: z.string(),
        counterpartParentId: z.string().nullable(),
        srcBlockId: z.string().nullable(),
        dstBlockId: z.string().nullable(),
        fieldName: z.string().nullable(),
        snippet: z.string(),
      }),
    ),
  }),
  relation: "viewer",
  target: (input) => ({ type: "node", id: input.nodeId }),
  baseRisk: 0,
  reversible: false,
  mcp: true,
  async execute(input, ctx, c) {
    const edges = await queryNodeEdges(
      c,
      ctx.principal.workspace_id,
      input.nodeId,
      subjectOf(ctx.principal.id),
      input.limit,
      ctx.principal,
      ctx.actByPrincipal,
    );
    return { nodeId: input.nodeId, edges };
  },
});

/**
 * 块级检索（block.search）：供编辑器的 `((` 块引用/同步嵌入选择器与 Agent MCP 定点查找块 ID。
 */
export const blockSearch = defineOp({
  name: "block.search",
  title: "检索块以供引用或嵌入",
  description:
    "在当前主体有阅读权限的文档中按块内容、文档标题或块 ID 前缀检索具体内容块，返回 nodeId、nodeTitle、blockId 与块摘录。" +
    "用于插入 `((blockId))` 块级引用、同步嵌入块或定位 node.patchBlocks 的目标块 ID。",
  input: z.object({
    query: z.string().max(200).default(""),
    spaceId: z.string().optional(),
    limit: z.number().int().min(1).max(50).default(20),
  }),
  output: z.object({
    blocks: z.array(
      z.object({
        nodeId: z.string(),
        nodeTitle: z.string(),
        spaceId: z.string(),
        blockId: z.string(),
        blockType: z.string(),
        snippet: z.string(),
      }),
    ),
  }),
  relation: "viewer",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id, anyScope: true }),
  baseRisk: 0,
  reversible: false,
  mcp: true,
  async execute(input, ctx, c) {
    const q = input.query.trim();
    const wsId = ctx.principal.workspace_id;
    const scoped = await resolveScopedViewerSubjects(c, ctx.principal, ctx.actByPrincipal);
    const viewers = subjectParams(scoped, 3);
    const params: unknown[] = [wsId, input.spaceId ?? null, ...scoped];
    type Candidate = { id: string; title: string; space_id: string; space_rank: number; cursor_at: string };
    type BlockHit = { nodeId: string; nodeTitle: string; spaceId: string; blockId: string; blockType: string; snippet: string };
    const visibleNodes = `from nodes n
      where n.workspace_id = $1 and n.deleted_at is null and n.type in ('doc', 'record')
        and n.doc is not null and ${allSubjectsViewNodeSql(viewers, "n")}`;
    const spaceRank = "case when n.space_id = $2::text then 1 else 0 end";
    const order = `order by ${spaceRank} desc, n.updated_at desc, n.id desc`;
    // Retain PostgreSQL's timestamp precision in the cursor.
    const projection = `n.id, n.title, n.space_id, ${spaceRank} as space_rank, n.updated_at::text as cursor_at`;
    const bound = (row: Candidate | undefined, operator: "<" | ">", values: unknown[]) => {
      if (!row) return "";
      const start = values.push(row.space_rank, row.cursor_at, row.id) - 2;
      return `and (${spaceRank}, n.updated_at, n.id) ${operator} ($${start}::int, $${start + 1}::timestamptz, $${start + 2}::text)`;
    };
    // Short Han terms have no indexable trigrams or case variants.
    const shortHan = /^[一-鿿]{1,2}$/.test(q);
    const pattern = q ? `$${params.push(shortHan ? q : `%${q.replace(/[%_\\]/g, (char) => `\\${char}`)}%`)}` : "";
    const match = (expr: string) => shortHan ? `strpos(${expr}, ${pattern}) > 0` : `${expr} ilike ${pattern}`;
    const titleMatch = match("n.title");
    const textMatch = `${titleMatch} or (n.plain_text is not null and ${match("n.plain_text")})`;
    const lowerQ = q.toLowerCase();
    const visited = new Set<string>();
    const pageSize = 40;
    const docBatchSize = 4;

    async function collectMatches(loadPage: (cursor?: Candidate) => Promise<{ rows: Candidate[] }>, paginate = true) {
      const hitsByNode = new Map<string, BlockHit[]>();
      let cursor: Candidate | undefined;
      let lastMatch: Candidate | undefined;
      let count = 0;
      do {
        const { rows } = await loadPage(cursor);
        if (rows.length === 0) break;
        const denyReadMap = await loadBulkDenyReadByNode(c, ctx.principal, rows.map((row) => row.id), ctx.actByPrincipal);
        // The first few candidates often fill the block limit. Load documents in order as needed.
        for (let start = 0; start < rows.length && count < input.limit; start += docBatchSize) {
          const batch = rows.slice(start, start + docBatchSize);
          const docs = await c.query<{ id: string; doc: unknown }>(
            "select id, doc from nodes where workspace_id = $1 and id = any($2::text[])",
            [wsId, batch.map((row) => row.id)],
          );
          const docById = new Map(docs.rows.map(({ id, doc }) => [id, doc]));
          for (const row of batch) {
            if (count >= input.limit) break;
            visited.add(row.id);
            const doc = docById.get(row.id);
            if (!isBlockTree(doc)) continue;
            const denySet = denyReadMap.get(row.id);
            const tree = denySet ? redactBlockTree(doc, denySet) : doc;
            const titleMatched = lowerQ.length > 0 && row.title.toLowerCase().includes(lowerQ);
            const hits: BlockHit[] = [];
            const visit = (ids: string[]) => {
              for (const id of ids) {
                if (count >= input.limit) return;
                const b = tree.blocks[id];
                if (!b) continue;
                const text = blockText(b).replace(/\s+/g, " ").trim();
                const matched = !lowerQ || titleMatched || text.toLowerCase().includes(lowerQ) || id.toLowerCase().includes(lowerQ);
                if (text && matched) {
                  hits.push({
                    nodeId: row.id,
                    nodeTitle: row.title || "未命名页面",
                    spaceId: row.space_id,
                    blockId: id,
                    blockType: b.type,
                    snippet: text.slice(0, 140),
                  });
                  count++;
                }
                if (b.children.length > 0) visit(b.children);
              }
            };
            visit(tree.root);
            if (hits.length > 0) {
              hitsByNode.set(row.id, hits);
              lastMatch = row;
            }
          }
        }
        cursor = rows.length === pageSize ? rows.at(-1) : undefined;
      } while (paginate && cursor && count < input.limit);
      return { hitsByNode, cutoff: count === input.limit ? lastMatch : undefined };
    }

    const textHits = await collectMatches((cursor) => {
      const values = [...params];
      const visiblePage = `${visibleNodes} ${bound(cursor, "<", values)}`;
      if (shortHan) {
        return c.query<Candidate>(
          `select ${projection} ${visiblePage} and (${titleMatch} or
             case when n.plain_text is null then ${match("n.doc::text")} else ${match("n.plain_text")} end)
           ${order} limit ${pageSize}`,
          values,
        );
      }
      return c.query<Candidate>(q ? `select ${projection} from (
                 select n.id, n.title, n.space_id, n.updated_at ${visiblePage} and (${textMatch})
                 union all
                 select n.id, n.title, n.space_id, n.updated_at ${visiblePage}
                   and n.plain_text is null and not (${titleMatch}) and ${match("n.doc::text")}
               ) n ${order} limit ${pageSize}`
        : `select ${projection} ${visiblePage} ${order} limit 15`, values);
    }, Boolean(q));
    const textBlocks = [...textHits.hitsByNode.values()].flat();
    if (q.length === 0 || q.length > 64) return { blocks: textBlocks };

    // Only unvisited nodes strictly ahead of a full result can displace a hit.
    const remaining = [...params];
    const excluded = remaining.push([...visited]);
    const cutoff = bound(textHits.cutoff, ">", remaining);
    // Keep the blocks projection from being inlined so PostgreSQL extracts it once per node.
    const idHits = await collectMatches((cursor) => {
      const values = [...remaining];
      return c.query<Candidate>(
        `select ${projection} ${visibleNodes} ${bound(cursor, "<", values)} ${cutoff}
           and n.id <> all($${excluded}::text[])
           and exists (
             select 1 from (select n.doc->'blocks' as blocks offset 0) doc
             cross join lateral jsonb_object_keys(case when jsonb_typeof(doc.blocks) = 'object'
               then doc.blocks else '{}'::jsonb end) as b(id) where ${match("b.id")}
           )
         ${order} limit ${pageSize}`,
        values,
      );
    });
    if (idHits.hitsByNode.size === 0) return { blocks: textBlocks };
    if (textBlocks.length === 0) return { blocks: [...idHits.hitsByNode.values()].flat() };

    // Use the same database ordering for the merge, including timestamp ties.
    const allHits = new Map([...textHits.hitsByNode, ...idHits.hitsByNode]);
    const sorted = await c.query<{ id: string }>(
      `select n.id from nodes n where n.workspace_id = $1 and n.id = any($3::text[]) ${order}`,
      [wsId, input.spaceId ?? null, [...allHits.keys()]],
    );
    return { blocks: sorted.rows.flatMap(({ id }) => allHits.get(id) ?? []).slice(0, input.limit) };
  },
});

