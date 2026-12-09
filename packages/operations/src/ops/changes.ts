import type { PoolClient } from "pg";
import { z } from "zod";
import { AppError, canonicalJson, ulid } from "@syno/shared";
import type { AuditAnchorRow, NodeRow } from "@syno/db";
import {
  EMPTY_TREE,
  diffTrees,
  isBlockTree,
  patchTree,
  treeText,
  type Block,
  type BlockPatch,
  type BlockTree,
} from "@syno/blocks";
import { defineOp } from "../types.js";
import { recordChange, verifyAuditChain } from "../audit.js";
import { assertAccess, nodeViewerAclExistsSql, subjectOf } from "../policy.js";
import { assertSetBlocksAllowed, expandWithDescendants, loadBulkDenyReadByNode } from "../block-acl.js";
import { computeBlockHashes } from "../proposal-stale.js";
import { syncNodeLinks } from "../links.js";
import { syncNodeMentions } from "../mentions.js";
import { captureNodeRevision } from "./revisions.js";
import { hasNodesPlainTextColumn } from "../plain-text.js";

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

function cloneBlock(b: Block): Block {
  return {
    ...b,
    content: b.content.map((n) => ({ ...n })),
    props: structuredClone(b.props),
    ...(b.provenance ? { provenance: { ...b.provenance } } : {}),
    children: [...b.children],
  };
}

function spliceRestoredRootBlocks(
  targetOrder: string[],
  sourceOrder: string[],
  mergedBlocks: Record<string, Block>,
  childIds: ReadonlySet<string>,
): void {
  const existing = new Set(targetOrder);
  for (let i = 0; i < sourceOrder.length; i++) {
    const id = sourceOrder[i]!;
    if (existing.has(id) || !mergedBlocks[id] || childIds.has(id)) continue;

    let insertAt = -1;
    for (let j = i - 1; j >= 0; j--) {
      const prevIdx = targetOrder.indexOf(sourceOrder[j]!);
      if (prevIdx >= 0) {
        insertAt = prevIdx + 1;
        break;
      }
    }
    if (insertAt < 0) {
      if (i === 0) {
        insertAt = 0;
      } else {
        for (let j = i + 1; j < sourceOrder.length; j++) {
          const nextIdx = targetOrder.indexOf(sourceOrder[j]!);
          if (nextIdx >= 0) {
            insertAt = nextIdx;
            break;
          }
        }
        if (insertAt < 0) insertAt = targetOrder.length;
      }
    }
    targetOrder.splice(insertAt, 0, id);
    existing.add(id);
  }
}

/**
 * 纯函数：块级 3-Way Merge Undo。
 * 对比目标变更产生的 afterDoc、变更前的 beforeDoc 与文档当前 liveDoc：
 * - 目标变更未动过的块（含后续人类并发修改或新增的块）→ 完整保留 liveDoc 最新版本；
 * - 目标变更改动/新增/删除的块，若 liveDoc 仍与 afterDoc 一致 → 精准回滚到 beforeDoc；
 * - 目标变更改动/新增/删除的块，若之后又被他人并发编辑 → 保留 liveDoc 并记入 skippedBlocks（除非 force）。
 */
export function mergeUndoThreeWay(
  beforeDoc: BlockTree,
  afterDoc: BlockTree,
  liveDoc: BlockTree,
): { doc: BlockTree; skippedBlocks: string[]; merged: boolean } {
  if (canonicalJson(liveDoc) === canonicalJson(afterDoc)) {
    return { doc: beforeDoc, skippedBlocks: [], merged: false };
  }

  const beforeHashes = computeBlockHashes(beforeDoc);
  const afterHashes = computeBlockHashes(afterDoc);
  const liveHashes = computeBlockHashes(liveDoc);

  const allIds = new Set<string>([
    ...Object.keys(beforeDoc.blocks),
    ...Object.keys(afterDoc.blocks),
    ...Object.keys(liveDoc.blocks),
  ]);

  const mergedBlocks: Record<string, Block> = {};
  const skippedBlocks: string[] = [];

  for (const id of allIds) {
    const bBlock = beforeDoc.blocks[id];
    const aBlock = afterDoc.blocks[id];
    const lBlock = liveDoc.blocks[id];
    const bH = beforeHashes[id];
    const aH = afterHashes[id];
    const lH = liveHashes[id];

    if (bH === aH) {
      // 目标变更未触及此块：原样保留当前 live 状态（包含后续人类并发修改与新增）
      if (lBlock) mergedBlocks[id] = cloneBlock(lBlock);
      continue;
    }

    if (bH !== undefined && aH !== undefined) {
      // 目标变更修改了此块
      if (lH === aH || lH === bH) {
        mergedBlocks[id] = cloneBlock(bBlock!);
      } else {
        skippedBlocks.push(id);
        if (lBlock) mergedBlocks[id] = cloneBlock(lBlock);
      }
      continue;
    }

    if (bH === undefined && aH !== undefined) {
      // 目标变更新增了此块
      if (lH === aH || lH === undefined) {
        // 无后续并发编辑：撤销该新增块
      } else {
        skippedBlocks.push(id);
        if (lBlock) mergedBlocks[id] = cloneBlock(lBlock);
      }
      continue;
    }

    if (bH !== undefined && aH === undefined) {
      // 目标变更删除了此块
      if (lH === undefined || lH === bH) {
        mergedBlocks[id] = cloneBlock(bBlock!);
      } else {
        skippedBlocks.push(id);
        if (lBlock) mergedBlocks[id] = cloneBlock(lBlock);
      }
    }
  }

  const childIds = new Set<string>();
  for (const blk of Object.values(mergedBlocks)) {
    blk.children = blk.children.filter((cid) => Boolean(mergedBlocks[cid]));
    for (const cid of blk.children) childIds.add(cid);
  }

  let mergedRoot: string[];
  if (
    canonicalJson(liveDoc.root) === canonicalJson(afterDoc.root) &&
    canonicalJson(beforeDoc.root) !== canonicalJson(afterDoc.root)
  ) {
    mergedRoot = beforeDoc.root.filter((id) => Boolean(mergedBlocks[id]) && !childIds.has(id));
    spliceRestoredRootBlocks(mergedRoot, liveDoc.root, mergedBlocks, childIds);
  } else {
    mergedRoot = liveDoc.root.filter((id) => Boolean(mergedBlocks[id]) && !childIds.has(id));
    spliceRestoredRootBlocks(mergedRoot, beforeDoc.root, mergedBlocks, childIds);
  }

  const rootSet = new Set(mergedRoot);
  for (const id of Object.keys(mergedBlocks)) {
    if (!childIds.has(id) && !rootSet.has(id)) {
      mergedRoot.push(id);
      rootSet.add(id);
    }
  }

  const reachable: Record<string, Block> = {};
  const visit = (id: string) => {
    if (reachable[id]) return;
    const b = mergedBlocks[id];
    if (!b) return;
    reachable[id] = b;
    for (const cid of b.children) visit(cid);
  };
  for (const rid of mergedRoot) visit(rid);

  return {
    doc: { version: 1, root: mergedRoot, blocks: reachable },
    skippedBlocks,
    merged: true,
  };
}

/**
 * 推导目标变更产生的 afterDoc 并执行块级 3-Way Merge Undo（供 change.undo 与 session.undo 共用）。
 */
export async function computeThreeWayUndoDoc(
  c: PoolClient,
  workspaceId: string,
  changeMeta: {
    seq: string;
    op: string;
    nodeId: string;
    principalId: string;
    payload: Record<string, unknown>;
    createdAt?: Date;
  },
  beforeDoc: BlockTree,
  liveDoc: BlockTree,
  force: boolean,
): Promise<{ doc: BlockTree; skippedBlocks: string[]; merged: boolean }> {
  if (force) {
    return { doc: beforeDoc, skippedBlocks: [], merged: false };
  }

  // 1. 最精确来源：同一节点紧随其后的下一条 applied node.restoreDoc 变更，其 inverse.doc 即本变更的精确 afterDoc
  let afterDoc: BlockTree | null = null;
  const nextRes = await c.query<{ doc: unknown }>(
    `select inverse->'doc' as doc
       from changes
      where workspace_id = $1
        and node_id = $2
        and status = 'applied'
        and seq > $3::bigint
        and inverse->>'kind' = 'node.restoreDoc'
      order by seq asc
      limit 1`,
    [workspaceId, changeMeta.nodeId, changeMeta.seq],
  );
  if (nextRes.rows[0] && isBlockTree(nextRes.rows[0].doc)) {
    afterDoc = nextRes.rows[0].doc;
  }

  // 2. 次优来源：若后续并发修改绕过 changes，则从同事务落库的 node_revisions 中匹配 diff 吻合的版本
  if (!afterDoc && changeMeta.createdAt) {
    const revRes = await c.query<{ doc: unknown }>(
      `select doc
         from node_revisions
        where workspace_id = $1
          and node_id = $2
          and author_id = $3
        order by abs(extract(epoch from (created_at - $4::timestamptz))) asc
        limit 5`,
      [workspaceId, changeMeta.nodeId, changeMeta.principalId, changeMeta.createdAt],
    );
    const expectedDiff = changeMeta.payload?.diff as
      | { added?: string[]; removed?: string[]; changed?: string[] }
      | undefined;
    for (const r of revRes.rows) {
      if (!isBlockTree(r.doc)) continue;
      if (expectedDiff && Array.isArray(expectedDiff.added) && Array.isArray(expectedDiff.removed) && Array.isArray(expectedDiff.changed)) {
        const d = diffTrees(beforeDoc, r.doc);
        if (
          canonicalJson([...d.added].sort()) === canonicalJson([...expectedDiff.added].sort()) &&
          canonicalJson([...d.removed].sort()) === canonicalJson([...expectedDiff.removed].sort()) &&
          canonicalJson([...d.changed].sort()) === canonicalJson([...expectedDiff.changed].sort())
        ) {
          afterDoc = r.doc;
          break;
        }
      }
    }
  }

  // 3. 兜底：node.patchBlocks 可用 patches 在 beforeDoc 上重放推算
  if (
    !afterDoc &&
    changeMeta.op === "node.patchBlocks" &&
    Array.isArray(changeMeta.payload?.patches)
  ) {
    try {
      afterDoc = patchTree(
        beforeDoc,
        changeMeta.payload.patches as BlockPatch[],
        changeMeta.principalId,
      );
    } catch {
      afterDoc = null;
    }
  }

  if (!afterDoc) {
    afterDoc = liveDoc;
  }

  return mergeUndoThreeWay(beforeDoc, afterDoc, liveDoc);
}

/**
 * 查看变更。把 payload 里的块树（doc）剥掉——审计视图给人看的是「改了什么」，
 * 不是「改完之后整篇长什么样」；要全文去 node.get。
 */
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
  }),
  output: z.object({ changes: z.array(z.custom<ChangeView>()) }),
  relation: "viewer",
  target: (input, ctx) =>
    input.nodeId ? { type: "node", id: input.nodeId } : { type: "workspace", id: ctx.principal.workspace_id },
  baseRisk: 0,
  reversible: false,
  mcp: true,
  async execute(input, ctx, c) {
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
      node_doc: unknown;
      payload: Record<string, unknown>;
      hash: string;
      prev_hash: string | null;
      created_at: Date;
    }>(
      `select ch.seq, ch.id, ch.op, ch.status, ch.risk_class, ch.principal_id,
              ch.act_by, ch.delegation_chain, ch.session_id, ch.node_id,
              n.doc as node_doc, ch.payload, ch.hash, ch.prev_hash, ch.created_at
         from changes ch
         left join nodes n on n.id = ch.node_id
        where ch.workspace_id = $1
          and ($2::text is null or ch.node_id = $2)
          and ($3::text is null or ch.session_id = $3)
          and ($4::text is null or ch.principal_id = $4)
          and ($5::text is null or ch.proposal_id = $5)
          and (ch.node_id is null or n.id is null or ${nodeViewerAclExistsSql("$7", "n")})
        order by ch.seq desc
        limit $6`,
      [
        ctx.principal.workspace_id,
        input.nodeId ?? null,
        input.sessionId ?? null,
        input.principalId ?? null,
        input.proposalId ?? null,
        input.limit,
        subjectOf(ctx.principal.id),
      ],
    );

    const nodeIds = [...new Set(res.rows.map((r) => r.node_id).filter((x): x is string => Boolean(x)))];
    const denyMap = await loadBulkDenyReadByNode(c, ctx.principal, nodeIds);
    const hiddenByNode = new Map<string, Set<string>>();
    if (denyMap.size > 0) {
      const docByNode = new Map<string, unknown>();
      for (const r of res.rows) {
        if (r.node_id && !docByNode.has(r.node_id)) docByNode.set(r.node_id, r.node_doc);
      }
      for (const [nid, denySet] of denyMap) {
        const hidden = new Set(denySet);
        const doc = docByNode.get(nid);
        if (isBlockTree(doc)) {
          for (const id of expandWithDescendants(doc, denySet)) hidden.add(id);
        }
        hiddenByNode.set(nid, hidden);
      }
    }

    return {
      changes: res.rows.map((r) => {
        const hidden = r.node_id ? hiddenByNode.get(r.node_id) : undefined;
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
          payload: hidden ? sanitizeChangePayload(r.op, r.payload, hidden) : r.payload,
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
  title: "撤销单条正文变更",
  description:
    "以块级 3-Way Merge 撤销指定变更记录对文档正文造成的修改，自动保留其他块上的人类并发编辑，" +
    "遇同块冲突时保留现行版本并在 skippedBlocks 报告（传 force: true 可整篇强退）。" +
    "只能由人类编辑者以上权限调用，并校验块级写权限例外（block_acl）。",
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
        where id = $1 and workspace_id = $2`,
      [input.changeId, ctx.principal.workspace_id],
    );
    const row = rowRes.rows[0];
    if (!row) {
      throw new AppError("not_found", "目标变更记录不存在");
    }
    if (row.status !== "applied") {
      throw new AppError("bad_request", `仅已生效的变更可撤销（当前状态: ${row.status}）`);
    }

    const inv = row.inverse as { kind?: unknown; nodeId?: unknown; doc?: unknown } | null;
    if (!inv || inv.kind !== "node.restoreDoc" || typeof inv.nodeId !== "string" || !isBlockTree(inv.doc)) {
      throw new AppError("bad_request", "该变更不支持单条正文一键撤销");
    }

    const alreadyRes = await c.query<{ id: string }>(
      `select id from changes
        where workspace_id = $1
          and op = 'change.undo'
          and status = 'applied'
          and (payload->>'undoOf' = $2 or payload->>'revertedChangeId' = $2)
        limit 1`,
      [ctx.principal.workspace_id, row.id],
    );
    if (alreadyRes.rows[0]) {
      throw new AppError("bad_request", "该变更已被撤销");
    }

    const targetNodeId = inv.nodeId;
    await assertAccess(c, ctx.principal, "editor", { type: "node", id: targetNodeId });

    const nodeRes = await c.query<NodeRow>(
      "select * from nodes where id = $1 and workspace_id = $2 and deleted_at is null for update",
      [targetNodeId, ctx.principal.workspace_id],
    );
    const nodeRow = nodeRes.rows[0];
    if (!nodeRow) {
      throw new AppError("not_found", "目标文档不存在或已被删除");
    }

    const liveDoc: BlockTree = isBlockTree(nodeRow.doc) ? nodeRow.doc : EMPTY_TREE;
    const { doc: restoredDoc, skippedBlocks, merged } = await computeThreeWayUndoDoc(
      c,
      ctx.principal.workspace_id,
      {
        seq: row.seq,
        op: row.op,
        nodeId: targetNodeId,
        principalId: row.principal_id,
        payload: row.payload ?? {},
        createdAt: row.created_at,
      },
      inv.doc,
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
