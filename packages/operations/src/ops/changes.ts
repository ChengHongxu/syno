import type { PoolClient } from "pg";
import { z } from "zod";
import { AppError, canonicalJson, ulid } from "@syno/shared";
import type { AuditAnchorRow, NodeRow } from "@syno/db";
import {
  EMPTY_TREE,
  diffTrees,
  isBlockTree,
  treeText,
  type BlockTree,
} from "@syno/blocks";
import { defineOp } from "../types.js";
import { recordChange, verifyAuditChain } from "../audit.js";
import { assertDelegatedAccess, resolveScopedViewerSubjects, subjectParams, visibleChangeTargetSql } from "../policy.js";
import { assertSetBlocksAllowed, expandedHiddenSet, loadBulkDenyReadByNode } from "../block-acl.js";
import { computeBlockHashes, mergeBlockTrees } from "../tree-merge.js";
import { syncNodeLinks } from "../links.js";
import { syncNodeMentions } from "../mentions.js";
import { restoreNodeProps, type NodePropsInverse } from "./nodes.js";
import { captureNodeRevision } from "./revisions.js";
import { hasNodesPlainTextColumn } from "../plain-text.js";
import { visibleMemoryChangeSql } from "./memories.js";

export interface ChangeView {
  seq: string;
  id: string;
  op: string;
  status: string;
  riskClass: number;
  principalId: string;
  actBy?: string | null;
  delegationChain?: Array<{ principalId: string; taskId?: string; depth: number }> | null;
  sessionId: string | null;
  nodeId: string | null;
  payload: Record<string, unknown>;
  hash: string;
  prevHash: string | null;
  createdAt: string;
}

export interface AuditAnchorView {
  id: string;
  workspaceId: string;
  anchorSeq: string;
  headHash: string;
  changeCount: number;
  externalRef: string | null;
  createdBy: string | null;
  createdAt: string;
}

export function mergeUndoThreeWay(
  before: BlockTree,
  after: BlockTree,
  live: BlockTree,
): { doc: BlockTree; skippedBlocks: string[]; merged: boolean } {
  if (canonicalJson(live) === canonicalJson(after)) {
    return { doc: before, skippedBlocks: [], merged: false };
  }
  const { doc, conflicts } = mergeBlockTrees({ root: after.root, blockHashes: computeBlockHashes(after) }, live, before);
  return { doc, skippedBlocks: conflicts, merged: true };
}

export async function computeThreeWayUndoDoc(
  c: PoolClient,
  workspaceId: string,
  seq: string,
  before: BlockTree,
  live: BlockTree,
  force: boolean,
): Promise<{ doc: BlockTree; skippedBlocks: string[]; merged: boolean }> {
  const result = await c.query<{ after_doc: unknown }>(
    "select after_doc from changes where workspace_id = $1 and seq = $2",
    [workspaceId, seq],
  );
  const row = result.rows[0];
  if (!isBlockTree(row?.after_doc)) {
    throw new AppError("conflict", "变更缺少可验证的后态快照，请手动检查并恢复正文");
  }
  if (force) return { doc: before, skippedBlocks: [], merged: false };
  return mergeUndoThreeWay(before, row.after_doc, live);
}

function sanitizeChangePayload(
  op: string,
  payload: Record<string, unknown>,
  hiddenBlocks: ReadonlySet<string>,
): Record<string, unknown> {
  if (hiddenBlocks.size === 0) return payload;
  const next: Record<string, unknown> = { ...payload };
  if (next.diff && typeof next.diff === "object" && !Array.isArray(next.diff)) {
    const d = { ...(next.diff as Record<string, unknown>) };
    for (const key of ["added", "removed", "changed"] as const) {
      if (Array.isArray(d[key])) {
        d[key] = (d[key] as unknown[]).filter((id) => typeof id !== "string" || !hiddenBlocks.has(id));
      }
    }
    next.diff = d;
  }
  if (Array.isArray(next.patches)) {
    next.patches = (next.patches as unknown[]).map((raw) => {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
      const p = raw as Record<string, unknown>;
      const bid = typeof p.blockId === "string" ? p.blockId : null;
      const pid = typeof p.parentId === "string" ? p.parentId : null;
      if ((bid && hiddenBlocks.has(bid)) || (pid && hiddenBlocks.has(pid))) {
        return { op: p.op ?? "redacted", redacted: true };
      }
      return raw;
    });
  }
  if (op === "comment.create" && typeof next.blockId === "string" && hiddenBlocks.has(next.blockId)) {
    next.body = "[受保护内容已隐藏]";
    if (next.quote) next.quote = "[受保护内容已隐藏]";
  }
  return next;
}

/** Only include the fields the activity panel uses for its summaries. */
function compactChangePayload(
  op: string,
  payload: Record<string, unknown>,
  hidden?: ReadonlySet<string>,
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  if (payload.diff && typeof payload.diff === "object" && !Array.isArray(payload.diff)) {
    const diff = payload.diff as Record<string, unknown>;
    result.diff = Object.fromEntries(["added", "removed", "changed"].map((key) => {
      const ids = diff[key];
      return [key, Array.isArray(ids) ? ids.length : 0];
    }));
  }
  const fields = op === "node.updateTitle" ? ["title"]
    : op === "node.createRevision" ? ["label"]
    : op === "node.setReviewState" ? ["after", "state", "reviewState"] : [];
  for (const key of fields) {
    const value = payload[key];
    if (typeof value === "string") result[key] = value;
  }
  if (op === "node.updateProps" && payload.patch && typeof payload.patch === "object") {
    result.patch = Object.fromEntries(Object.keys(payload.patch)
      .filter((key) => !hidden?.has(key)).map((key) => [key, true]));
  }
  return result;
}

export const changeList = defineOp({
  name: "change.list",
  title: "查看变更记录",
  description:
    "按时间倒序列出变更记录，可按节点或会话过滤。用于回答「这个文档最近被谁改过」" +
    "以及「某个 Agent 的这次任务具体做了什么」。只读操作。",
  input: z.object({
    nodeId: z.string().optional(),
    sessionId: z.string().optional(),
    principalId: z.string().optional(),
    proposalId: z.string().optional(),
    limit: z.number().int().min(1).max(200).default(50),
    compact: z.boolean().optional(),
  }),
  output: z.object({ changes: z.array(z.custom<ChangeView>()) }),
  relation: "viewer",
  target: (input, ctx) =>
    input.nodeId ? { type: "node", id: input.nodeId } : { type: "workspace", id: ctx.principal.workspace_id },
  baseRisk: 0,
  reversible: false,
  mcp: true,
  async execute(input, ctx, c) {
    const scoped = await resolveScopedViewerSubjects(c, ctx.principal, ctx.actByPrincipal);
    const primaryNodeChecked = Boolean(input.nodeId);
    const params: unknown[] = [ctx.principal.workspace_id, input.nodeId ?? null, input.sessionId ?? null,
      input.principalId ?? null, input.proposalId ?? null, input.limit, ...scoped];
    const visibleMemory = visibleMemoryChangeSql(ctx, params, "ch");
    const res = await c.query<{
      seq: string;
      id: string;
      op: string;
      status: string;
      risk_class: number;
      principal_id: string;
      act_by: string | null;
      delegation_chain: Array<{ principalId: string; taskId?: string; depth: number }> | null;
      session_id: string | null;
      node_id: string | null;
      payload: Record<string, unknown>;
      hash: string;
      prev_hash: string | null;
      created_at: Date;
    }>(
      `select ch.seq, ch.id, ch.op, ch.status, ch.risk_class, ch.principal_id,
              ch.act_by, ch.delegation_chain, ch.session_id, ch.node_id,
              ch.payload, ch.hash, ch.prev_hash, ch.created_at
         from changes ch
        where ch.workspace_id = $1
          and ${primaryNodeChecked ? "ch.node_id = $2" : "($2::text is null or ch.node_id = $2)"}
          and ($3::text is null or ch.session_id = $3)
          and ($4::text is null or ch.principal_id = $4)
          and ($5::text is null or ch.proposal_id = $5)
          and ${visibleChangeTargetSql(subjectParams(scoped, 7), "ch", { primaryNodeChecked })}
          and ${visibleMemory}
        order by ch.seq desc
        limit $6`,
      params,
    );

    const nodeIds = [...new Set(res.rows.map((r) => r.node_id).filter((x): x is string => Boolean(x)))];
    const denyMap = await loadBulkDenyReadByNode(c, ctx.principal, nodeIds, ctx.actByPrincipal);
    const hiddenByNode = new Map<string, Set<string>>();
    if (denyMap.size > 0) {
      const docs = await c.query<{ id: string; doc: unknown }>(
        "select id, doc from nodes where workspace_id = $1 and id = any($2::text[])",
        [ctx.principal.workspace_id, [...denyMap.keys()]],
      );
      const docByNode = new Map(docs.rows.map(({ id, doc }) => [id, doc]));
      for (const [nid, denySet] of denyMap) {
        hiddenByNode.set(nid, expandedHiddenSet(docByNode.get(nid), denySet));
      }
    }

    return {
      changes: res.rows.map((r) => {
        const hidden = r.node_id ? hiddenByNode.get(r.node_id) : undefined;
        const payload = hidden ? sanitizeChangePayload(r.op, r.payload, hidden) : r.payload;
        return {
          seq: r.seq,
          id: r.id,
          op: r.op,
          status: r.status,
          riskClass: r.risk_class,
          principalId: r.principal_id,
          actBy: r.act_by ?? null,
          delegationChain: r.delegation_chain ?? null,
          sessionId: r.session_id,
          nodeId: r.node_id,
          payload: input.compact ? compactChangePayload(r.op, payload, hidden) : payload,
          hash: r.hash,
          prevHash: r.prev_hash,
          createdAt: r.created_at.toISOString(),
        };
      }),
    };
  },
});

/**
 * 校验 hash 链。这是审计可信度的最低保证：
 * 任何人可以对任意时间点重放一遍，确认中间没有被篡改。
 */
export const changeVerify = defineOp({
  name: "change.verify",
  title: "校验审计链",
  description:
    "重新计算本工作空间的变更 hash 链，确认没有被篡改。返回首个断点的序号，" +
    "以及链头 hash（用于外部存证比对）。只读操作。",
  input: z.object({ workspaceId: z.string().optional() }),
  output: z.object({
    ok: z.boolean(),
    checked: z.number(),
    brokenAtSeq: z.string().nullable(),
    headHash: z.string().nullable(),
  }),
  relation: "viewer",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id }),
  baseRisk: 0,
  reversible: false,
  mcp: true,
  async execute(_input, ctx, c) {
    const res = await verifyAuditChain(c, ctx.principal.workspace_id);
    return {
      ok: res.ok,
      checked: res.checked,
      brokenAtSeq: res.brokenAt,
      headHash: res.headHash,
    };
  },
});

/**
 * 撤销单条正文变更（块级 3-Way Merge Undo，保留后续并发修改的未冲突块）：
 * 只追加一条新的 change.undo 审计记录，绝不修改历史变更行以维持 SHA-256 哈希链不可篡改。
 */
export const changeUndo = defineOp({
  name: "change.undo",
  title: "撤销单条文档变更",
  description:
    "以块级 3-Way Merge 撤销指定变更记录对文档正文造成的修改，自动保留其他块上的人类并发编辑，" +
    "遇同块冲突时保留现行版本并在 skippedBlocks 报告（传 force: true 可整篇强退）。" +
    "也可撤销节点属性、范围与分类。只能由人类编辑者以上权限调用，并校验块级写权限例外（block_acl）。",
  input: z.object({
    changeId: z.string().min(1),
    force: z.boolean().optional().describe("为 true 时跳过 3-way 冲突保护，整篇强退至修改前快照"),
  }),
  output: z.object({
    ok: z.boolean(),
    nodeId: z.string(),
    revertedChangeId: z.string(),
    undoChangeId: z.string(),
    skippedBlocks: z.array(z.string()),
  }),
  relation: "editor",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id, anyScope: true }),
  baseRisk: 2,
  reversible: true,
  mcp: false,
  humanOnly: true,
  async execute(input, ctx, c) {
    if (ctx.principal.kind !== "human") {
      throw new AppError("forbidden", "只有人类可以发起变更撤销");
    }

    const rowRes = await c.query<{
      seq: string;
      id: string;
      op: string;
      principal_id: string;
      node_id: string | null;
      status: string;
      payload: Record<string, unknown>;
      inverse: Record<string, unknown> | null;
      created_at: Date;
    }>(
      `select seq, id, op, principal_id, node_id, status, payload, inverse, created_at
         from changes
        where id = $1 and workspace_id = $2 for update`,
      [input.changeId, ctx.principal.workspace_id],
    );
    const row = rowRes.rows[0];
    if (!row) {
      throw new AppError("not_found", "目标变更记录不存在");
    }
    if (row.status !== "applied") {
      throw new AppError("bad_request", `仅已生效的变更可撤销（当前状态: ${row.status}）`);
    }

    const inv = row.inverse as ({ kind?: string; nodeId?: string; doc?: unknown } & Partial<NodePropsInverse>) | null;
    const restoresProps = inv?.kind === "node.updateProps" && inv.props && typeof inv.props === "object";
    if (!inv?.nodeId || (!restoresProps && (inv.kind !== "node.restoreDoc" || !isBlockTree(inv.doc)))) {
      throw new AppError("bad_request", "该变更不支持单条撤销");
    }

    const alreadyRes = await c.query<{ id: string }>(
      `select id from changes
        where workspace_id = $1
          and status = 'applied'
          and ((op = 'change.undo' and (payload->>'undoOf' = $2 or payload->>'revertedChangeId' = $2))
            or (op = 'session.undo' and (payload->'revertedChangeIds') ? $2))
        limit 1`,
      [ctx.principal.workspace_id, row.id],
    );
    if (alreadyRes.rows[0]) {
      throw new AppError("bad_request", "该变更已被撤销");
    }

    const targetNodeId = inv.nodeId;
    await assertDelegatedAccess(c, ctx.principal, ctx.actByPrincipal, "editor", { type: "node", id: targetNodeId });

    const nodeRes = await c.query<NodeRow>(
      "select * from nodes where id = $1 and workspace_id = $2 and deleted_at is null for update",
      [targetNodeId, ctx.principal.workspace_id],
    );
    const nodeRow = nodeRes.rows[0];
    if (!nodeRow) {
      throw new AppError("not_found", "目标文档不存在或已被删除");
    }

    if (restoresProps) {
      const changedSince = (key: "tags" | "sensitivity") => key in row.payload && JSON.stringify(row.payload[key]) !== JSON.stringify(nodeRow[key]);
      if (!input.force && (canonicalJson(row.payload.after) !== canonicalJson(nodeRow.props) ||
          changedSince("tags") || changedSince("sensitivity"))) {
        throw new AppError("conflict", "Node properties changed after this edit");
      }
      await restoreNodeProps(c, ctx, nodeRow, { props: inv.props!, tags: inv.tags, sensitivity: inv.sensitivity });
      const undoChange = await recordChange(c, ctx, {
        op: "change.undo", riskClass: 2, nodeId: targetNodeId,
        payload: { undoOf: row.id, revertedChangeId: row.id, targetOp: row.op, nodeId: targetNodeId,
          after: inv.props, ...(inv.tags === undefined ? {} : { tags: inv.tags }),
          ...(inv.sensitivity === undefined ? {} : { sensitivity: inv.sensitivity }) },
        inverse: { kind: "node.updateProps", nodeId: targetNodeId, props: nodeRow.props,
          tags: nodeRow.tags, sensitivity: nodeRow.sensitivity },
      });
      return { ok: true, nodeId: targetNodeId, revertedChangeId: row.id, undoChangeId: undoChange.id, skippedBlocks: [] };
    }

    const liveDoc: BlockTree = isBlockTree(nodeRow.doc) ? nodeRow.doc : EMPTY_TREE;
    const { doc: restoredDoc, skippedBlocks, merged } = await computeThreeWayUndoDoc(
      c,
      ctx.principal.workspace_id,
      row.seq,
      inv.doc as BlockTree,
      liveDoc,
      input.force === true,
    );

    // 校验块级权限例外：禁止受限编辑者通过撤销覆盖 deny_write / deny_read 受保护块
    const undoDiff = diffTrees(liveDoc, restoredDoc);
    await assertSetBlocksAllowed(c, ctx.principal, targetNodeId, liveDoc, undoDiff);

    const beforeUndoDoc = nodeRow.doc;
    const plainText = treeText(restoredDoc);

    if (await hasNodesPlainTextColumn(c, ctx.pool)) {
      await c.query(
        `update nodes set doc = $2::jsonb, plain_text = $3, updated_by = $4, updated_at = now()
          where id = $1`,
        [targetNodeId, JSON.stringify(restoredDoc), plainText, ctx.principal.id],
      );
    } else {
      await c.query(
        `update nodes set doc = $2::jsonb, updated_by = $3, updated_at = now()
          where id = $1`,
        [targetNodeId, JSON.stringify(restoredDoc), ctx.principal.id],
      );
    }

    await syncNodeLinks(c, ctx.principal.workspace_id, targetNodeId, restoredDoc, ctx.principal.id);
    await syncNodeMentions(c, ctx.principal.workspace_id, targetNodeId, restoredDoc, ctx.principal.id);

    await captureNodeRevision(c, {
      workspaceId: ctx.principal.workspace_id,
      nodeId: targetNodeId,
      title: nodeRow.title,
      doc: restoredDoc,
      props: nodeRow.props ?? {},
      authorId: ctx.principal.id,
      reason: "auto",
      minIntervalMs: 0,
    });

    const undoChange = await recordChange(c, ctx, {
      op: "change.undo",
      riskClass: 2,
      nodeId: targetNodeId,
      payload: {
        undoOf: row.id,
        revertedChangeId: row.id,
        targetOp: row.op,
        nodeId: targetNodeId,
        merged,
        skippedBlocks,
      },
      inverse: { kind: "node.restoreDoc", nodeId: targetNodeId, doc: beforeUndoDoc },
    });

    (ctx.externalDocUpdates ??= []).push({
      workspaceId: ctx.principal.workspace_id,
      nodeId: targetNodeId,
      doc: restoredDoc,
      editorId: ctx.principal.id,
      editorKind: ctx.principal.kind,
      editorName: ctx.principal.display_name,
      changeId: undoChange.id,
      sessionId: ctx.sessionId,
      rationale: null,
    });

    return {
      ok: true,
      nodeId: targetNodeId,
      revertedChangeId: row.id,
      undoChangeId: undoChange.id,
      skippedBlocks,
    };
  },
});

/** 审计链外部锚点：验证当前工作空间审计哈希链完整性并将链头固化到 audit_anchors */
export const changeCreateAnchor = defineOp({
  name: "change.createAnchor",
  title: "创建审计链锚点",
  description:
    "校验当前工作空间审计哈希链完整后，生成一条不可篡改的外部存证锚点记录（audit_anchors），" +
    "锁定当前 anchor_seq、head_hash 与 change_count，防止整链重算替换。仅人类 owner 可调用。",
  input: z.object({
    externalRef: z
      .string()
      .trim()
      .max(500)
      .optional()
      .describe("可选外部存证引用（如对象存储路径、TSA 凭证编号或链上哈希）"),
  }),
  output: z.object({
    anchor: z.custom<AuditAnchorView>(),
  }),
  relation: "owner",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id }),
  baseRisk: 1,
  reversible: true,
  mcp: false,
  humanOnly: true,
  async execute(input, ctx, c) {
    const wsId = ctx.principal.workspace_id;
    const verification = await verifyAuditChain(c, wsId);
    if (!verification.ok) {
      throw new AppError(
        "conflict",
        `审计链在 seq=${verification.brokenAt} 处校验失败，拒绝创建锚点`,
      );
    }

    const anchorId = ulid();
    const anchorChange = await recordChange(c, ctx, {
      op: "change.createAnchor",
      riskClass: 1,
      nodeId: null,
      payload: {
        anchorId,
        externalRef: input.externalRef ?? null,
      },
      inverse: null,
    });

    const changeCount = verification.checked + 1;
    const ins = await c.query<AuditAnchorRow>(
      `insert into audit_anchors
         (id, workspace_id, anchor_seq, head_hash, change_count, external_ref, created_by)
       values ($1, $2, $3::bigint, $4, $5, $6, $7)
       returning *`,
      [
        anchorId,
        wsId,
        anchorChange.seq,
        anchorChange.hash,
        changeCount,
        input.externalRef ?? null,
        ctx.principal.id,
      ],
    );
    const r = ins.rows[0]!;
    return {
      anchor: {
        id: r.id,
        workspaceId: r.workspace_id,
        anchorSeq: String(r.anchor_seq),
        headHash: r.head_hash,
        changeCount: r.change_count,
        externalRef: r.external_ref,
        createdBy: r.created_by,
        createdAt: r.created_at.toISOString(),
      },
    };
  },
});

export const changeListAnchors = defineOp({
  name: "change.listAnchors",
  title: "列出审计链锚点",
  description: "按锚点序号倒序列出工作空间的历史审计链外部锚点。只读操作。",
  input: z.object({
    limit: z.number().int().min(1).max(100).default(20),
  }),
  output: z.object({
    anchors: z.array(z.custom<AuditAnchorView>()),
  }),
  relation: "viewer",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id }),
  baseRisk: 0,
  reversible: false,
  mcp: false,
  async execute(input, ctx, c) {
    const res = await c.query<AuditAnchorRow>(
      `select * from audit_anchors
        where workspace_id = $1
        order by anchor_seq desc
        limit $2`,
      [ctx.principal.workspace_id, input.limit],
    );
    return {
      anchors: res.rows.map((r) => ({
        id: r.id,
        workspaceId: r.workspace_id,
        anchorSeq: String(r.anchor_seq),
        headHash: r.head_hash,
        changeCount: r.change_count,
        externalRef: r.external_ref,
        createdBy: r.created_by,
        createdAt: r.created_at.toISOString(),
      })),
    };
  },
});
