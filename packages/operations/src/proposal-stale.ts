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
  type Block,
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

/** 计算单个块的规范化内容与结构哈希（跨 jsonb 键序稳定） */
export function hashCanonicalBlock(
  block: Pick<Block, "id" | "type" | "content" | "props" | "children">,
): string {
  return sha256Hex(
    canonicalJson({
      id: block.id,
      type: block.type,
      content: block.content,
      props: block.props,
      children: block.children,
    }),
  );
}

/** 计算整棵块树的逐块哈希映射 */
export function computeBlockHashes(tree: BlockTree): Record<string, string> {
  const hashes: Record<string, string> = {};
  for (const [id, block] of Object.entries(tree.blocks)) {
    hashes[id] = hashCanonicalBlock(block);
  }
  return hashes;
}

/** 兼容对象映射或数组形态的 base_snapshots 归一化读取 */
export function normalizeBaseSnapshots(raw: unknown): Record<string, ProposalBaseSnapshot> {
  if (!raw || typeof raw !== "object") return {};
  if (Array.isArray(raw)) {
    const out: Record<string, ProposalBaseSnapshot> = {};
    for (const item of raw) {
      if (item && typeof item === "object" && typeof (item as ProposalBaseSnapshot).nodeId === "string") {
        const snap = item as ProposalBaseSnapshot;
        out[snap.nodeId] = snap;
      }
    }
    return out;
  }
  const out: Record<string, ProposalBaseSnapshot> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (v && typeof v === "object" && typeof (v as ProposalBaseSnapshot).updatedAt === "string") {
      const snap = v as ProposalBaseSnapshot;
      out[snap.nodeId || k] = {
        ...snap,
        nodeId: snap.nodeId || k,
        blockHashes: snap.blockHashes ?? {},
      };
    }
  }
  return out;
}

/** 在提案入库时抓取所有目标节点的基线快照（updatedAt + title + propsHash + root + blockHashes） */
export async function captureProposalBaseSnapshots(
  c: PoolClient,
  workspaceId: string,
  changes: Array<{ op: string; nodeId: string | null; payload: Record<string, unknown> }>,
): Promise<Record<string, ProposalBaseSnapshot> | null> {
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

  const snapshots: Record<string, ProposalBaseSnapshot> = {};
  for (const row of res.rows) {
    const tree: BlockTree = isBlockTree(row.doc) ? row.doc : EMPTY_TREE;
    snapshots[row.id] = {
      nodeId: row.id,
      updatedAt: row.updated_at.toISOString(),
      title: row.title,
      propsHash: sha256Hex(canonicalJson(row.props ?? {})),
      root: [...tree.root],
      blockHashes: computeBlockHashes(tree),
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
    if (baseHash !== undefined) {
      if (liveHash !== baseHash) {
        conflicts.add(blockId);
      }
    } else if (liveHash === undefined) {
      conflicts.add(blockId);
    }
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

function cloneBlock(b: Block): Block {
  return {
    ...b,
    content: b.content.map((n) => ({ ...n })),
    props: structuredClone(b.props),
    ...(b.provenance ? { provenance: { ...b.provenance } } : {}),
    children: [...b.children],
  };
}

function spliceAddedRootBlocks(
  targetOrder: string[],
  sourceOrder: string[],
  mergedBlockMap: Record<string, Block>,
  childIds: ReadonlySet<string>,
): void {
  const existing = new Set(targetOrder);
  for (let i = 0; i < sourceOrder.length; i++) {
    const id = sourceOrder[i]!;
    if (existing.has(id) || !mergedBlockMap[id] || childIds.has(id)) continue;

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
 * 纯函数：`node.setBlocks` 块级 3-Way Merge。
 *
 * - 若实时文档与基线快照完全一致，直接返回 `drifted: false`；
 * - 若实时文档已发生并发编辑：
 *   - 提案未改动、仅人类改动的块 → 保留人类 live 版本；
 *   - 人类未改动、仅提案改动的块 → 应用提案版本（保留原 author，lastEdit 归属提案作者）；
 *   - 双方并发新增的块 → 均保留并按相对锚点合入；
 *   - 同一块被双方不同修改，或一方修改另一方删除 → 记入 `conflicts` 拒绝静默覆盖。
 */
export function mergeSetBlocksThreeWay(
  baseSnapshot: ProposalBaseSnapshot,
  liveTree: BlockTree,
  proposedInputBlocks: InputBlock[],
  proposalAuthorId: string,
): SetBlocksThreeWayResult {
  const baseHashes = baseSnapshot.blockHashes ?? {};
  const liveHashes = computeBlockHashes(liveTree);
  const baseRoot = baseSnapshot.root ?? [];

  const baseKeys = Object.keys(baseHashes);
  const liveKeys = Object.keys(liveHashes);
  const sameBlocks =
    baseKeys.length === liveKeys.length &&
    baseKeys.every((k) => liveHashes[k] === baseHashes[k]);
  const sameRoot = canonicalJson(baseRoot) === canonicalJson(liveTree.root);

  if (sameBlocks && sameRoot) {
    return { drifted: false, conflicts: [], mergedBlocks: proposedInputBlocks };
  }

  const proposedTree = normalizeTree(proposedInputBlocks, proposalAuthorId);
  const propHashes = computeBlockHashes(proposedTree);

  const explicitAuthor = new Set<string>();
  const explicitLastEdit = new Set<string>();
  const explicitProvenance = new Set<string>();
  const collectExplicit = (list: InputBlock[]) => {
    for (const b of list) {
      if (b.id) {
        if (b.author !== undefined) explicitAuthor.add(b.id);
        if (b.lastEdit !== undefined) explicitLastEdit.add(b.id);
        if (b.provenance !== undefined) explicitProvenance.add(b.id);
      }
      if (b.children) collectExplicit(b.children);
    }
  };
  collectExplicit(proposedInputBlocks);

  const allIds = new Set<string>([
    ...baseKeys,
    ...liveKeys,
    ...Object.keys(proposedTree.blocks),
  ]);

  const conflicts: string[] = [];
  const mergedBlockMap: Record<string, Block> = {};

  for (const id of allIds) {
    const baseH = baseHashes[id];
    const liveB = liveTree.blocks[id];
    const propB = proposedTree.blocks[id];
    const liveH = liveB ? liveHashes[id] : undefined;
    const propH = propB ? propHashes[id] : undefined;

    if (baseH !== undefined) {
      if (liveB && propB) {
        const liveChanged = liveH !== baseH;
        const propChanged = propH !== baseH;
        if (!liveChanged && !propChanged) {
          const chosen = cloneBlock(liveB);
          if (explicitProvenance.has(id) && propB.provenance) {
            chosen.provenance = { ...propB.provenance };
          }
          if (explicitLastEdit.has(id) && propB.lastEdit) {
            chosen.lastEdit = propB.lastEdit;
          }
          mergedBlockMap[id] = chosen;
        } else if (liveChanged && !propChanged) {
          // 仅人类并发修改了该块 → 保留人类最新内容
          mergedBlockMap[id] = cloneBlock(liveB);
        } else if (!liveChanged && propChanged) {
          // 仅提案修改了该块 → 应用提案版本，保留首次作者
          const chosen = cloneBlock(propB);
          if (!explicitAuthor.has(id) && liveB.author) {
            chosen.author = liveB.author;
          }
          mergedBlockMap[id] = chosen;
        } else if (liveH === propH) {
          // 双方改成了完全一致的内容 → 无冲突收敛
          mergedBlockMap[id] = cloneBlock(liveB);
        } else {
          // 同一块被人类和提案同时做出不同修改 → 冲突
          conflicts.push(id);
        }
      } else if (liveB && !propB) {
        // 提案删除了该块：仅当人类未并发改动该块时允许删除
        if (liveH !== baseH) {
          conflicts.push(id);
        }
      } else if (!liveB && propB) {
        // 人类并发删除了该块：仅当提案未改动该块时沿用删除
        if (propH !== baseH) {
          conflicts.push(id);
        }
      }
    } else {
      // 基线之后新增的块
      if (liveB && !propB) {
        mergedBlockMap[id] = cloneBlock(liveB);
      } else if (!liveB && propB) {
        mergedBlockMap[id] = cloneBlock(propB);
      } else if (liveB && propB) {
        if (liveH === propH) {
          mergedBlockMap[id] = cloneBlock(liveB);
        } else {
          conflicts.push(id);
        }
      }
    }
  }

  if (conflicts.length > 0) {
    return { drifted: true, conflicts, mergedBlocks: [] };
  }

  // 清理子块引用，汇总所有非顶层块 ID
  const childIds = new Set<string>();
  for (const blk of Object.values(mergedBlockMap)) {
    blk.children = blk.children.filter((cid) => Boolean(mergedBlockMap[cid]));
    for (const cid of blk.children) childIds.add(cid);
  }

  const survivingBaseRoot = baseRoot.filter((id) => Boolean(mergedBlockMap[id]) && !childIds.has(id));
  const survivingBaseSet = new Set(survivingBaseRoot);
  const liveCommon = liveTree.root.filter((id) => survivingBaseSet.has(id));
  const propCommon = proposedTree.root.filter((id) => survivingBaseSet.has(id));
  const liveReordered = canonicalJson(liveCommon) !== canonicalJson(survivingBaseRoot);
  const propReordered = canonicalJson(propCommon) !== canonicalJson(survivingBaseRoot);

  let mergedRoot: string[];
  if (!liveReordered && propReordered) {
    mergedRoot = proposedTree.root.filter((id) => Boolean(mergedBlockMap[id]) && !childIds.has(id));
    spliceAddedRootBlocks(mergedRoot, liveTree.root, mergedBlockMap, childIds);
  } else {
    mergedRoot = liveTree.root.filter((id) => Boolean(mergedBlockMap[id]) && !childIds.has(id));
    spliceAddedRootBlocks(mergedRoot, proposedTree.root, mergedBlockMap, childIds);
  }

  // 兜底把任何未归属到子树的孤立新增顶层块补到 root 末尾
  const rootSet = new Set(mergedRoot);
  for (const id of Object.keys(mergedBlockMap)) {
    if (!childIds.has(id) && !rootSet.has(id)) {
      mergedRoot.push(id);
      rootSet.add(id);
    }
  }

  // 仅保留从 mergedRoot 可达的块，确保 treeToInput 无孤儿块且结构合法
  const reachable: Record<string, Block> = {};
  const visit = (id: string) => {
    if (reachable[id]) return;
    const b = mergedBlockMap[id];
    if (!b) return;
    reachable[id] = b;
    for (const cid of b.children) visit(cid);
  };
  for (const rid of mergedRoot) visit(rid);

  const mergedTree: BlockTree = { version: 1, root: mergedRoot, blocks: reachable };
  return {
    drifted: true,
    conflicts: [],
    mergedBlocks: treeToInput(mergedTree),
  };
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
        const nextPayload = { ...item.payload };
        if (liveRow.updated_at.toISOString() !== snap.updatedAt && "expectedUpdatedAt" in nextPayload) {
          delete nextPayload.expectedUpdatedAt;
        }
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
        };
        delete nextPayload.expectedUpdatedAt;
        evaluated.push({ change: item.change, payload: nextPayload, stale: false, staleBlockIds: [] });
      } else {
        evaluated.push({ ...item, stale: false, staleBlockIds: [] });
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
