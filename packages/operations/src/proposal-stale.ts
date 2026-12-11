/**
 * 提案乐观并发基线快照、冲突检测与块级 3-Way Merge（P0-4）。
 *
 * 设计目标：
 * 1. 创建提案时（隐式风险拦截 & 显式 proposal.create）自动抓取所有目标节点的
 *    `{ nodeId, updatedAt, title, propsHash, root, blockHashes }` 写入 `proposals.base_snapshots`。
 * 2. 审批 `node.patchBlocks` 时：仅检查选中补丁实际触碰的块（update/delete 及其子树、
 *    insert/move 的 parentId/afterId 锚点）是否相对基线漂移；人类并发修改的未触碰块无缝共存，
 *    同块漂移则抛 `AppError("conflict", "PROPOSAL_STALE_CONFLICT: ...")` 拒绝静默覆盖。
 * 3. 审批 `node.setBlocks` 时：若实时文档已漂移，执行块级 3-way merge——
 *    提案未动的块保留人类最新版本，仅提案改动的块应用提案版本，双方同改/改删冲突的块报错。
 * 4. 供 `proposal.list` 与 `describeProposal` 复用，在审阅前提前暴露 `stale` 与 `staleConflicts`。
 */

import type { PoolClient } from "pg";
import { canonicalJson, sha256Hex } from "@syno/shared";
import type { ChangeRow, ProposalBaseSnapshot } from "@syno/db";
import {
  EMPTY_TREE,
  isBlockTree,
  normalizeTree,
  treeToInput,
  preserveUnchangedBlockMetadata,
  type BlockPatch,
  type BlockTree,
  type InputBlock,
} from "@syno/blocks";

export interface ProposalStaleConflict {
  nodeId: string;
  blockIds: string[];
}

export interface SetBlocksThreeWayResult {
  drifted: boolean;
  conflicts: string[];
  mergedBlocks: InputBlock[];
}

export interface EvaluatedProposalExecution {
  change: ChangeRow;
  payload: Record<string, unknown>;
  stale: boolean;
  staleBlockIds: string[];
}

export interface ProposalStalenessEvaluation {
  executions: EvaluatedProposalExecution[];
  stale: boolean;
  staleConflicts: ProposalStaleConflict[];
}

function str(v: unknown): string | null {
  return typeof v === "string" && v.length > 0 ? v : null;
}

export function resolveSnapshotNodeId(
  nodeId: string | null | undefined,
  payload: Record<string, unknown> | null | undefined,
): string | null {
  if (typeof nodeId === "string" && nodeId.length > 0) return nodeId;
  if (!payload) return null;
  return str(payload.nodeId) ?? str(payload.recordId) ?? str(payload.collectionId) ?? null;
}

export { computeBlockHashes, hashCanonicalBlock } from "./tree-merge.js";
import { computeBlockHashes, mergeBlockTrees } from "./tree-merge.js";

type TreeSnapshot = ProposalBaseSnapshot & { tree: BlockTree };

export function normalizeBaseSnapshots(raw: unknown): Record<string, TreeSnapshot> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const snapshots: Record<string, TreeSnapshot> = {};
  for (const [id, item] of Object.entries(raw)) {
    const snapshot = item as TreeSnapshot | null;
    if (snapshot?.nodeId === id && typeof snapshot.updatedAt === "string" &&
        Array.isArray(snapshot.root) && isBlockTree(snapshot.tree) && snapshot.blockHashes) {
      snapshots[id] = snapshot;
    }
  }
  return snapshots;
}

/** 在提案入库时抓取所有目标节点的基线快照（updatedAt + title + propsHash + root + blockHashes） */
export async function captureProposalBaseSnapshots(
  c: PoolClient,
  workspaceId: string,
  changes: Array<{ op: string; nodeId: string | null; payload: Record<string, unknown> }>,
): Promise<Record<string, TreeSnapshot> | null> {
  const nodeIds = new Set<string>();
  for (const ch of changes) {
    const nid = resolveSnapshotNodeId(ch.nodeId, ch.payload);
    if (nid) nodeIds.add(nid);
  }
  if (nodeIds.size === 0) return null;

  const res = await c.query<{
    id: string;
    title: string;
    doc: unknown;
    props: Record<string, unknown> | null;
    updated_at: Date;
  }>(
    `select id, title, doc, props, updated_at
       from nodes
      where workspace_id = $1
        and id = any($2::text[])
        and deleted_at is null`,
    [workspaceId, [...nodeIds]],
  );
  if (res.rows.length === 0) return null;

  const snapshots: Record<string, TreeSnapshot> = {};
  for (const row of res.rows) {
    const tree: BlockTree = isBlockTree(row.doc) ? row.doc : EMPTY_TREE;
    snapshots[row.id] = {
      nodeId: row.id,
      updatedAt: row.updated_at.toISOString(),
      title: row.title,
      propsHash: sha256Hex(canonicalJson(row.props ?? {})),
      root: [...tree.root],
      blockHashes: computeBlockHashes(tree),
      tree,
    };
  }
  return Object.keys(snapshots).length > 0 ? snapshots : null;
}

function collectInputBlockIds(block: InputBlock, out: Set<string>): void {
  if (block.id) out.add(block.id);
  for (const child of block.children ?? []) {
    collectInputBlockIds(child, out);
  }
}

function collectSubtreeIds(tree: BlockTree, rootId: string): string[] {
  const visited = new Set<string>();
  const stack = [rootId];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (visited.has(cur)) continue;
    visited.add(cur);
    const blk = tree.blocks[cur];
    if (blk) {
      for (const cid of blk.children) stack.push(cid);
    }
  }
  return [...visited];
}

/**
 * 纯函数：检测 `node.patchBlocks` 选中的补丁是否与提案创建后的并发修改发生块级冲突。
 *
 * - `update` / `delete` / `move` 触碰的目标块（以及 `delete` 连带子树内被并发修改/新增的后代块）
 * - `insert` / `move` 依赖的非空锚点（`parentId` / `afterId`）
 * 未触碰的其它块即便被人类并发修改，也不会报告冲突。
 */
export function detectPatchBlocksConflicts(
  baseSnapshot: ProposalBaseSnapshot,
  liveTree: BlockTree,
  patches: BlockPatch[],
): string[] {
  const baseHashes = baseSnapshot.blockHashes ?? {};
  const liveHashes = computeBlockHashes(liveTree);
  const insertedInBatch = new Set<string>();
  const conflicts = new Set<string>();

  const checkBlock = (blockId: string) => {
    if (!blockId || insertedInBatch.has(blockId)) return;
    const baseHash = baseHashes[blockId];
    const liveHash = liveHashes[blockId];
    if (baseHash === undefined || liveHash !== baseHash) conflicts.add(blockId);
  };

  for (const p of patches) {
    switch (p.op) {
      case "insert": {
        if (typeof p.parentId === "string" && p.parentId) checkBlock(p.parentId);
        if (typeof p.afterId === "string" && p.afterId) checkBlock(p.afterId);
        collectInputBlockIds(p.block, insertedInBatch);
        break;
      }
      case "update": {
        checkBlock(p.blockId);
        break;
      }
      case "delete": {
        checkBlock(p.blockId);
        if (!insertedInBatch.has(p.blockId) && liveTree.blocks[p.blockId]) {
          for (const cid of collectSubtreeIds(liveTree, p.blockId)) {
            if (cid === p.blockId) continue;
            const baseH = baseHashes[cid];
            const liveH = liveHashes[cid];
            if (baseH === undefined || liveH !== baseH) {
              conflicts.add(cid);
            }
          }
        }
        break;
      }
      case "move": {
        checkBlock(p.blockId);
        if (typeof p.parentId === "string" && p.parentId) checkBlock(p.parentId);
        if (typeof p.afterId === "string" && p.afterId) checkBlock(p.afterId);
        break;
      }
    }
  }

  return [...conflicts];
}

export function mergeSetBlocksThreeWay(
  base: TreeSnapshot,
  live: BlockTree,
  inputs: InputBlock[],
  authorId: string,
): SetBlocksThreeWayResult {
  const liveHashes = computeBlockHashes(live);
  if (canonicalJson(liveHashes) === canonicalJson(base.blockHashes) &&
      canonicalJson(live.root) === canonicalJson(base.root)) {
    return { drifted: false, conflicts: [], mergedBlocks: inputs };
  }
  const proposed = preserveUnchangedBlockMetadata(base.tree, inputs, normalizeTree(inputs, authorId));
  const { doc, conflicts } = mergeBlockTrees({ root: base.root ?? [], blockHashes: base.blockHashes }, live, proposed);
  return { drifted: true, conflicts, mergedBlocks: conflicts.length ? [] : treeToInput(doc) };
}

/**
 * 结合实时数据库状态与提案 `base_snapshots`，一次性评估一组待执行变更的冲突情况，
 * 并为可无冲突合并的 `node.setBlocks` 生成 3-way merge 后的新载荷。
 */
export async function evaluateProposalChangesStaleness(
  c: PoolClient,
  workspaceId: string,
  rawBaseSnapshots: unknown,
  items: Array<{ change: ChangeRow; payload: Record<string, unknown> }>,
  authorId: string,
): Promise<ProposalStalenessEvaluation> {
  const baseSnapshots = normalizeBaseSnapshots(rawBaseSnapshots);
  const snapshotNodeIds = new Set<string>();
  for (const item of items) {
    const nid = resolveSnapshotNodeId(item.change.node_id, item.payload);
    if (nid && baseSnapshots[nid]) snapshotNodeIds.add(nid);
  }

  if (snapshotNodeIds.size === 0) {
    return {
      executions: items.map((it) => ({ ...it, stale: false, staleBlockIds: [] })),
      stale: false,
      staleConflicts: [],
    };
  }

  const liveRes = await c.query<{
    id: string;
    title: string;
    doc: unknown;
    props: Record<string, unknown> | null;
    updated_at: Date;
    deleted_at: Date | null;
  }>(
    `select id, title, doc, props, updated_at, deleted_at
       from nodes
      where workspace_id = $1 and id = any($2::text[])`,
    [workspaceId, [...snapshotNodeIds]],
  );
  const liveById = new Map(liveRes.rows.map((r) => [r.id, r]));

  const conflictsByNode = new Map<string, Set<string>>();
  const ensureNodeConflict = (nodeId: string): Set<string> => {
    let s = conflictsByNode.get(nodeId);
    if (!s) {
      s = new Set<string>();
      conflictsByNode.set(nodeId, s);
    }
    return s;
  };

  const evaluated: EvaluatedProposalExecution[] = [];
  for (const item of items) {
    const nodeId = resolveSnapshotNodeId(item.change.node_id, item.payload);
    if (!nodeId || !baseSnapshots[nodeId]) {
      evaluated.push({ ...item, stale: false, staleBlockIds: [] });
      continue;
    }

    const snap = baseSnapshots[nodeId]!;
    const liveRow = liveById.get(nodeId);
    if (!liveRow || liveRow.deleted_at) {
      ensureNodeConflict(nodeId);
      evaluated.push({ ...item, stale: true, staleBlockIds: [] });
      continue;
    }

    const liveTree: BlockTree = isBlockTree(liveRow.doc) ? liveRow.doc : EMPTY_TREE;

    if (item.change.op === "node.patchBlocks" && Array.isArray(item.payload.patches)) {
      const conflicted = detectPatchBlocksConflicts(snap, liveTree, item.payload.patches as BlockPatch[]);
      if (conflicted.length > 0) {
        const set = ensureNodeConflict(nodeId);
        for (const bid of conflicted) set.add(bid);
        evaluated.push({ ...item, stale: true, staleBlockIds: conflicted });
      } else {
        const nextPayload = { ...item.payload, expectedUpdatedAt: liveRow.updated_at.toISOString() };
        evaluated.push({ change: item.change, payload: nextPayload, stale: false, staleBlockIds: [] });
      }
      continue;
    }

    if (item.change.op === "node.setBlocks" && Array.isArray(item.payload.blocks)) {
      let merged: SetBlocksThreeWayResult;
      try {
        merged = mergeSetBlocksThreeWay(snap, liveTree, item.payload.blocks as InputBlock[], authorId);
      } catch {
        // 非法块结构交由后续 op.execute 校验报精确 bad_request
        evaluated.push({ ...item, stale: false, staleBlockIds: [] });
        continue;
      }
      if (merged.conflicts.length > 0) {
        const set = ensureNodeConflict(nodeId);
        for (const bid of merged.conflicts) set.add(bid);
        evaluated.push({ ...item, stale: true, staleBlockIds: merged.conflicts });
      } else if (merged.drifted) {
        const nextPayload: Record<string, unknown> = {
          ...item.payload,
          blocks: merged.mergedBlocks,
          expectedUpdatedAt: liveRow.updated_at.toISOString(),
        };
        evaluated.push({ change: item.change, payload: nextPayload, stale: false, staleBlockIds: [] });
      } else {
        evaluated.push({ ...item, payload: { ...item.payload, expectedUpdatedAt: liveRow.updated_at.toISOString() }, stale: false, staleBlockIds: [] });
      }
      continue;
    }

    if (item.change.op === "node.updateTitle" && typeof item.payload.title === "string") {
      if (snap.title !== undefined && liveRow.title !== snap.title && liveRow.title !== item.payload.title) {
        ensureNodeConflict(nodeId);
        evaluated.push({ ...item, stale: true, staleBlockIds: [] });
      } else {
        evaluated.push({ ...item, stale: false, staleBlockIds: [] });
      }
      continue;
    }

    evaluated.push({ ...item, stale: false, staleBlockIds: [] });
  }

  const staleConflicts: ProposalStaleConflict[] = [...conflictsByNode.entries()].map(
    ([nodeId, blockSet]) => ({
      nodeId,
      blockIds: [...blockSet],
    }),
  );

  return {
    executions: evaluated,
    stale: staleConflicts.length > 0,
    staleConflicts,
  };
}
