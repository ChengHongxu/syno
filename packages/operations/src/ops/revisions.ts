/**
 * 页面历史版本快照与恢复操作（N6-A）。
 *
 * - `captureNodeRevision`: 供 `node.setBlocks` / `node.patchBlocks` / `node.updateTitle` 写入快照，
 *   具备首版基线保护（修改前旧版必落库）、内容去重（canonicalJson 相同不重复刷屏）与可选时间节流。
 * - `node.listRevisions`（viewer）
 * - `node.getRevision`（viewer）
 * - `node.createRevision`（editor）
 * - `node.restoreRevision`（editor，恢复前自动留 `pre_restore` 快照，恢复后同步出链/提及/Yjs 协作房间并留 `restore` 快照）
 */
import type { PoolClient } from "pg";
import { z } from "zod";
import { AppError, canonicalJson, ulid } from "@syno/shared";
import type { NodeRow } from "@syno/db";
import {
  EMPTY_TREE,
  diffTrees,
  isBlockTree,
  treeText,
  type BlockTree,
} from "@syno/blocks";
import { getSchema, validateTree } from "@syno/editor";
import { defineOp } from "../types.js";
import { accessSubjects, subjectAllowsTagsSql, subjectParams, normalizeTags, syncTagProps, assertNodeTags } from "../policy.js";
import { recordChange } from "../audit.js";
import { syncNodeLinks } from "../links.js";
import { syncNodeMentions } from "../mentions.js";
import {
  assertSetBlocksAllowed,
  loadBulkDenyReadByNode,
  redactBlockTree,
} from "../block-acl.js";
import { RETURNING_NODE, toNodeView, type NodeView } from "./nodes.js";

export type RevisionReason = "auto" | "manual" | "pre_restore" | "restore";

export interface RevisionSummaryView {
  id: string;
  title: string;
  authorId: string | null;
  authorName: string | null;
  reason: string;
  createdAt: string;
  blockCount: number;
  previewText: string;
}

export interface RevisionDetailView {
  id: string;
  nodeId: string;
  title: string;
  doc: BlockTree | null;
  props: Record<string, unknown>;
  authorId: string | null;
  authorName: string | null;
  reason: string;
  createdAt: string;
}

export interface CaptureRevisionParams {
  workspaceId: string;
  nodeId: string;
  title: string;
  doc: unknown;
  props: Record<string, unknown>;
  authorId: string | null;
  reason: RevisionReason;
  /** auto 模式下的最小写入间隔（毫秒），默认 30_000；显式 API 写入可传 0 关闭节流（仍按内容去重） */
  minIntervalMs?: number;
  /** 可选自定义时间戳（例如把修改前基线标记为略早于当前写入，保证倒序稳定） */
  createdAt?: Date;
}

interface RevisionQueryRow {
  id: string;
  node_id: string;
  title: string;
  doc: unknown;
  props: Record<string, unknown> | null;
  author_id: string | null;
  author_name: string | null;
  reason: string;
  created_at: Date;
}

function redactRevisionDoc(doc: unknown, denyRead: ReadonlySet<string>): unknown {
  if (denyRead.size === 0 || !isBlockTree(doc)) return doc;
  return redactBlockTree(doc, denyRead);
}

function summarizeDoc(doc: unknown): { blockCount: number; previewText: string } {
  if (!isBlockTree(doc)) return { blockCount: 0, previewText: "" };
  const blockCount = Object.keys(doc.blocks).length;
  const previewText = treeText(doc).replace(/\s+/g, " ").trim().slice(0, 140);
  return { blockCount, previewText };
}

function toSummaryView(r: RevisionQueryRow): RevisionSummaryView {
  const { blockCount, previewText } = summarizeDoc(r.doc);
  return {
    id: r.id,
    title: r.title,
    authorId: r.author_id,
    authorName: r.author_name ?? null,
    reason: r.reason,
    createdAt: r.created_at.toISOString(),
    blockCount,
    previewText,
  };
}

function toDetailView(r: RevisionQueryRow): RevisionDetailView {
  return {
    id: r.id,
    nodeId: r.node_id,
    title: r.title,
    doc: isBlockTree(r.doc) ? r.doc : null,
    props: r.props ?? {},
    authorId: r.author_id,
    authorName: r.author_name ?? null,
    reason: r.reason,
    createdAt: r.created_at.toISOString(),
  };
}

/**
 * 为节点写入一条历史版本快照。
 *
 * - 当 `reason === "auto"` 时：
 *   - 若与最新一条快照的 `title` 及 `doc`（`canonicalJson`）完全相同，跳过不写；
 *   - 若存在最新快照且距离其创建时间未满 `minIntervalMs`（默认 30_000ms），跳过不写；
 * - 其余 reason（`manual` / `pre_restore` / `restore`）始终落库。
 * 返回新建快照 ID，跳过时返回 null。
 */
export async function captureNodeRevision(
  c: PoolClient,
  params: CaptureRevisionParams,
): Promise<string | null> {
  if (params.reason === "auto") {
    const latestRes = await c.query<{ title: string; doc: unknown; created_at: Date }>(
      `select title, doc, created_at
         from node_revisions
        where workspace_id = $1 and node_id = $2
        order by created_at desc, id desc
        limit 1`,
      [params.workspaceId, params.nodeId],
    );
    const latest = latestRes.rows[0];
    if (latest) {
      const sameTitle = latest.title === params.title;
      const sameDoc = canonicalJson(latest.doc ?? null) === canonicalJson(params.doc ?? null);
      if (sameTitle && sameDoc) {
        return null;
      }
      const minIntervalMs = params.minIntervalMs ?? 30_000;
      if (minIntervalMs > 0) {
        const elapsed = Date.now() - latest.created_at.getTime();
        if (elapsed >= 0 && elapsed < minIntervalMs) {
          return null;
        }
      }
    }
  }

  const id = ulid();
  const docJson = params.doc === undefined || params.doc === null ? null : JSON.stringify(params.doc);
  const propsJson = JSON.stringify(params.props ?? {});

  if (params.createdAt) {
    await c.query(
      `insert into node_revisions (id, workspace_id, node_id, title, doc, props, author_id, reason, created_at)
       values ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7, $8, $9)`,
      [
        id,
        params.workspaceId,
        params.nodeId,
        params.title,
        docJson,
        propsJson,
        params.authorId,
        params.reason,
        params.createdAt,
      ],
    );
  } else {
    await c.query(
      `insert into node_revisions (id, workspace_id, node_id, title, doc, props, author_id, reason, created_at)
       values ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7, $8, clock_timestamp())`,
      [
        id,
        params.workspaceId,
        params.nodeId,
        params.title,
        docJson,
        propsJson,
        params.authorId,
        params.reason,
      ],
    );
  }
  return id;
}

/**
 * 覆盖节点正文前的基线保护：若该节点尚无任何历史快照且修改前旧版非空，
 * 立即将修改前的旧版本写入为第一条基线快照（时间戳略早于本次写入，确保时间倒序准确）。
 */
export async function ensureBaselineRevisionBeforeEdit(
  c: PoolClient,
  row: Pick<NodeRow, "id" | "workspace_id" | "title" | "doc" | "props" | "updated_by" | "updated_at">,
): Promise<string | null> {
  if (!isBlockTree(row.doc) || Object.keys(row.doc.blocks).length === 0) {
    return null;
  }
  const existing = await c.query<{ id: string }>(
    "select id from node_revisions where workspace_id = $1 and node_id = $2 limit 1",
    [row.workspace_id, row.id],
  );
  if (existing.rows.length > 0) return null;

  const baselineTime = new Date(Math.min(row.updated_at.getTime(), Date.now() - 10));
  return captureNodeRevision(c, {
    workspaceId: row.workspace_id,
    nodeId: row.id,
    title: row.title,
    doc: row.doc,
    props: row.props ?? {},
    authorId: row.updated_by || null,
    reason: "auto",
    minIntervalMs: 0,
    createdAt: baselineTime,
  });
}

async function loadActiveNode(c: PoolClient, workspaceId: string, nodeId: string): Promise<NodeRow> {
  const res = await c.query<NodeRow>(
    "select * from nodes where id = $1 and workspace_id = $2 and deleted_at is null",
    [nodeId, workspaceId],
  );
  const row = res.rows[0];
  if (!row) throw new AppError("not_found", "节点不存在");
  return row;
}

function revisionTagPolicySql(subjects: string[]) {
  const tags = `merge_distinct_tags(tags_from_props(r.props), (select s.default_tags from spaces s where s.id = $2))`;
  return subjects.map((subject) => subjectAllowsTagsSql(subject, "r.workspace_id", tags)).join(" and ");
}

export const nodeListRevisions = defineOp({
  name: "node.listRevisions",
  title: "查询页面历史版本列表",
  description:
    "按时间倒序返回指定页面的历史版本快照摘要（含标题、作者、原因、块数与文本预览），用于页面历史面板与版本回溯。",
  input: z.object({
    nodeId: z.string(),
    limit: z.number().int().min(1).max(100).default(50),
  }),
  output: z.object({
    revisions: z.array(z.custom<RevisionSummaryView>()),
  }),
  relation: "viewer",
  target: (input) => ({ type: "node", id: input.nodeId }),
  baseRisk: 0,
  reversible: false,
  mcp: true,
  async execute(input, ctx, c) {
    const node = await loadActiveNode(c, ctx.principal.workspace_id, input.nodeId);
    const subjects = accessSubjects(ctx.principal, ctx.actByPrincipal);
    const denyRead = (await loadBulkDenyReadByNode(c, ctx.principal, [input.nodeId], ctx.actByPrincipal)).get(input.nodeId);

    const res = await c.query<RevisionQueryRow>(
      `select r.id,
              r.node_id,
              r.title,
              r.doc,
              r.props,
              r.author_id,
              p.display_name as author_name,
              r.reason,
              r.created_at
         from node_revisions r
         left join principals p on p.id = r.author_id
        where r.workspace_id = $1 and r.node_id = $3
          and (${revisionTagPolicySql(subjectParams(subjects, 5))})
        order by r.created_at desc, r.id desc
        limit $4`,
      [ctx.principal.workspace_id, node.space_id, input.nodeId, input.limit, ...subjects],
    );

    return {
      revisions: res.rows.map((r) =>
        toSummaryView(denyRead?.size ? { ...r, doc: redactRevisionDoc(r.doc, denyRead) } : r),
      ),
    };
  },
});

export const nodeGetRevision = defineOp({
  name: "node.getRevision",
  title: "读取指定历史版本详情",
  description: "返回指定历史版本快照的完整标题、块树 doc、属性 props 与元信息，供历史预览或对比。",
  input: z.object({
    nodeId: z.string(),
    revisionId: z.string(),
  }),
  output: z.object({
    revision: z.custom<RevisionDetailView>(),
  }),
  relation: "viewer",
  target: (input) => ({ type: "node", id: input.nodeId }),
  baseRisk: 0,
  reversible: false,
  mcp: true,
  async execute(input, ctx, c) {
    const node = await loadActiveNode(c, ctx.principal.workspace_id, input.nodeId);
    const subjects = accessSubjects(ctx.principal, ctx.actByPrincipal);
    const denyRead = (await loadBulkDenyReadByNode(c, ctx.principal, [input.nodeId], ctx.actByPrincipal)).get(input.nodeId);

    const res = await c.query<RevisionQueryRow>(
      `select r.id,
              r.node_id,
              r.title,
              r.doc,
              r.props,
              r.author_id,
              p.display_name as author_name,
              r.reason,
              r.created_at
         from node_revisions r
         left join principals p on p.id = r.author_id
        where r.workspace_id = $1 and r.id = $4 and r.node_id = $3
          and (${revisionTagPolicySql(subjectParams(subjects, 5))})`,
      [ctx.principal.workspace_id, node.space_id, input.nodeId, input.revisionId, ...subjects],
    );
    const row = res.rows[0];
    if (!row) {
      throw new AppError("not_found", "历史版本不存在");
    }

    return {
      revision: toDetailView(
        denyRead?.size ? { ...row, doc: redactRevisionDoc(row.doc, denyRead) } : row,
      ),
    };
  },
});

export const nodeCreateRevision = defineOp({
  name: "node.createRevision",
  title: "手动保存页面版本快照",
  description: "为当前页面显式打一个手动版本快照（reason = manual），便于重要编辑节点留档。",
  input: z.object({
    nodeId: z.string(),
    label: z.string().trim().max(200).optional(),
  }),
  output: z.object({
    revision: z.custom<RevisionSummaryView>(),
  }),
  relation: "editor",
  target: (input) => ({ type: "node", id: input.nodeId }),
  baseRisk: 1,
  reversible: false,
  mcp: true,
  async execute(input, ctx, c) {
    const row = await loadActiveNode(c, ctx.principal.workspace_id, input.nodeId);
    if (row.type !== "doc" && row.type !== "record") {
      throw new AppError("bad_request", "只有 doc 或 record 类型节点支持版本快照");
    }

    const props: Record<string, unknown> = { ...(row.props ?? {}) };
    if (input.label) {
      props["_revisionLabel"] = input.label;
    }

    const revId = await captureNodeRevision(c, {
      workspaceId: ctx.principal.workspace_id,
      nodeId: input.nodeId,
      title: row.title,
      doc: row.doc,
      props,
      authorId: ctx.principal.id,
      reason: "manual",
    });
    if (!revId) {
      throw new AppError("internal", "创建版本快照失败");
    }

    await recordChange(c, ctx, {
      op: "node.createRevision",
      riskClass: 1,
      nodeId: input.nodeId,
      payload: {
        nodeId: input.nodeId,
        revisionId: revId,
        label: input.label ?? null,
      },
      inverse: null,
    });

    const loaded = await c.query<RevisionQueryRow>(
      `select r.id, r.node_id, r.title, r.doc, r.props, r.author_id,
              p.display_name as author_name, r.reason, r.created_at
         from node_revisions r
         left join principals p on p.id = r.author_id
        where r.id = $1`,
      [revId],
    );

    const denyRead = (await loadBulkDenyReadByNode(c, ctx.principal, [input.nodeId], ctx.actByPrincipal)).get(input.nodeId);
    const loadedRow = loaded.rows[0]!;
    return {
      revision: toSummaryView(
        denyRead?.size ? { ...loadedRow, doc: redactRevisionDoc(loadedRow.doc, denyRead) } : loadedRow,
      ),
    };
  },
});

export const nodeRestoreRevision = defineOp({
  name: "node.restoreRevision",
  title: "恢复页面到历史版本",
  description:
    "将页面标题与正文恢复到指定的历史版本快照。恢复前会自动保存当前状态为 pre_restore 快照以防误操作，" +
    "恢复后同步更新双链、提及索引与在线协作房间，并写入审计与 restore 快照。",
  input: z.object({
    nodeId: z.string(),
    revisionId: z.string(),
  }),
  output: z.object({
    node: z.custom<NodeView>(),
    restoredRevisionId: z.string(),
    preRestoreRevisionId: z.string(),
    restoreRevisionId: z.string(),
  }),
  relation: "editor",
  target: (input) => ({ type: "node", id: input.nodeId }),
  baseRisk: 2,
  reversible: true,
  mcp: true,
  async execute(input, ctx, c) {
    const row = await loadActiveNode(c, ctx.principal.workspace_id, input.nodeId);
    if (row.type !== "doc" && row.type !== "record") {
      throw new AppError("bad_request", "只有 doc 或 record 类型节点支持恢复历史版本");
    }

    const revRes = await c.query<{
      id: string;
      title: string;
      doc: unknown;
      props: Record<string, unknown> | null;
    }>(
      `select id, title, doc, props
         from node_revisions
        where id = $1 and workspace_id = $2 and node_id = $3`,
      [input.revisionId, ctx.principal.workspace_id, input.nodeId],
    );
    const targetRev = revRes.rows[0];
    if (!targetRev) {
      throw new AppError("not_found", "历史版本不存在");
    }

    const before: BlockTree = isBlockTree(row.doc) ? row.doc : EMPTY_TREE;
    const restoredTree: BlockTree = isBlockTree(targetRev.doc) ? targetRev.doc : EMPTY_TREE;
    validateTree(restoredTree, getSchema());

    const diff = diffTrees(before, restoredTree);
    await assertSetBlocksAllowed(c, ctx.principal, input.nodeId, before, diff, restoredTree);
    if (ctx.actByPrincipal && ctx.actByPrincipal.id !== ctx.principal.id) {
      await assertSetBlocksAllowed(c, ctx.actByPrincipal, input.nodeId, before, diff, restoredTree);
    }

    // 1. 恢复前先留 pre_restore 快照（与 restore 共享单调递增时间戳，确保倒序列表中 restore 恒在 pre_restore 之前）
    const restoreTs = new Date();
    const preRestoreTs = new Date(restoreTs.getTime() - 1);
    const preRestoreId = await captureNodeRevision(c, {
      workspaceId: ctx.principal.workspace_id,
      nodeId: input.nodeId,
      title: row.title,
      doc: before,
      props: row.props ?? {},
      authorId: ctx.principal.id,
      reason: "pre_restore",
      createdAt: preRestoreTs,
    });

    // 2. 写回 nodes（同步维护 plain_text 检索纯文本列）
    const snapshotTags = targetRev.props?.tags;
    const tags = normalizeTags(typeof snapshotTags === "string" ? snapshotTags.split(",") : snapshotTags);
    const props = syncTagProps(row.props ?? {}, tags);
    const plainText = treeText(restoredTree);
    const updated = await c.query<NodeRow>(
      `update nodes
          set title = $2,
              doc = $3::jsonb,
              plain_text = $4,
              updated_by = $5,
              props = $6::jsonb,
              tags = $7,
              updated_at = now()
        where id = $1
        returning ${RETURNING_NODE}`,
      [input.nodeId, targetRev.title, JSON.stringify(restoredTree), plainText, ctx.principal.id, JSON.stringify(props), tags],
    );

    await assertNodeTags(c, ctx, [input.nodeId]);

    // 3. 同步出链、提及与在线 Yjs 房间
    await syncNodeLinks(c, ctx.principal.workspace_id, input.nodeId, restoredTree, ctx.principal.id);
    await syncNodeMentions(c, ctx.principal.workspace_id, input.nodeId, restoredTree, ctx.principal.id);
    (ctx.externalDocUpdates ??= []).push({
      workspaceId: ctx.principal.workspace_id,
      nodeId: input.nodeId,
      doc: restoredTree,
      editorId: ctx.principal.id,
    });

    // 4. 记审计与 restore 快照
    await recordChange(c, ctx, {
      op: "node.restoreRevision",
      riskClass: 2,
      nodeId: input.nodeId,
      payload: {
        nodeId: input.nodeId,
        revisionId: targetRev.id,
        preRestoreRevisionId: preRestoreId,
        beforeTitle: row.title,
        afterTitle: targetRev.title,
        diff: {
          added: diff.added,
          removed: diff.removed,
          changed: diff.changed,
          before: diff.before,
          after: diff.after,
        },
      },
      inverse: { kind: "node.restoreDoc", nodeId: input.nodeId, doc: before },
    });

    const restoreRevId = await captureNodeRevision(c, {
      workspaceId: ctx.principal.workspace_id,
      nodeId: input.nodeId,
      title: targetRev.title,
      doc: restoredTree,
      props,
      authorId: ctx.principal.id,
      reason: "restore",
      createdAt: restoreTs,
    });

    return {
      node: toNodeView(updated.rows[0]!),
      restoredRevisionId: targetRev.id,
      preRestoreRevisionId: preRestoreId!,
      restoreRevisionId: restoreRevId!,
    };
  },
});
