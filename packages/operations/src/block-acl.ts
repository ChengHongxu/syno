/**
 * 块级权限例外表（block_acl）内核：
 * - 默认继承所在节点权限，仅存例外（`deny_read` 隐藏块 / `deny_write` 锁定块禁止修改）。
 * - 节点所有者（`owner`，仅限人类）不受块级限制，以免把自己锁在门外。
 * - `deny_read` 同时收口 `node.get`、`block.search` 与全文 `search`（连布尔探测侧信道一并消除）。
 * - `deny_write`（以及被隐藏块的防覆盖保护）同时收口 `node.patchBlocks` 与 `node.setBlocks`。
 */
import type { PoolClient } from "pg";
import { AppError } from "@syno/shared";
import type { PrincipalRow } from "@syno/db";
import { blockText, isBlockTree, type BlockPatch, type BlockTree } from "@syno/blocks";
import { relationImplies, resolveTargetChain, subjectOf } from "./policy.js";
import type { Relation } from "./types.js";

export type BlockAclEffect = "deny_read" | "deny_write";

export interface BlockAclRule {
  id: string;
  nodeId: string;
  blockId: string;
  subject: string;
  effect: BlockAclEffect;
  note: string | null;
  createdBy: string;
  createdAt: Date;
}

/** 计算当前主体可能命中的 block_acl subject 列表（个人或全体 Agent 通配 `agent:*`） */
export function subjectsForPrincipal(principal: Pick<PrincipalRow, "id" | "kind">): string[] {
  const list = [subjectOf(principal.id)];
  if (principal.kind === "agent") {
    list.push("agent:*");
  }
  return list;
}

/** 判断主体在目标节点上是否持有人类 owner 最高治理权（owner 不被块例外拦截） */
export async function isNodeHumanOwner(
  c: PoolClient,
  principal: PrincipalRow,
  nodeId: string,
): Promise<boolean> {
  if (principal.kind !== "human" || principal.status !== "active") return false;
  const chain = await resolveTargetChain(c, principal.workspace_id, { type: "node", id: nodeId });
  const objects = chain.map((m) => m.object);
  const res = await c.query<{ relation: Relation }>(
    `select relation from grants
      where workspace_id = $1 and subject = $2 and object = any($3::text[])
        and (expires_at is null or expires_at > now())`,
    [principal.workspace_id, subjectOf(principal.id), objects],
  );
  return res.rows.some((r) => relationImplies(r.relation, "owner"));
}

/** 查询对当前主体生效的某节点块例外集合（若主体是该节点的人类 owner，返回空限制） */
export async function loadEffectiveBlockRestrictions(
  c: PoolClient,
  principal: PrincipalRow,
  nodeId: string,
  opts?: { knownHumanOwner?: boolean },
): Promise<{ denyRead: Set<string>; denyWrite: Set<string> }> {
  if (opts?.knownHumanOwner === true && principal.kind === "human" && principal.status === "active") {
    return { denyRead: new Set(), denyWrite: new Set() };
  }
  const subjects = subjectsForPrincipal(principal);
  const res = await c.query<{ block_id: string; effect: BlockAclEffect }>(
    `select block_id, effect
       from block_acl
      where workspace_id = $1
        and node_id = $2
        and subject = any($3::text[])`,
    [principal.workspace_id, nodeId, subjects],
  );
  if (res.rows.length === 0) {
    return { denyRead: new Set(), denyWrite: new Set() };
  }
  if (opts?.knownHumanOwner !== false && (await isNodeHumanOwner(c, principal, nodeId))) {
    return { denyRead: new Set(), denyWrite: new Set() };
  }
  const denyRead = new Set<string>();
  const denyWrite = new Set<string>();
  for (const r of res.rows) {
    if (r.effect === "deny_read") {
      denyRead.add(r.block_id);
      denyWrite.add(r.block_id);
    } else if (r.effect === "deny_write") {
      denyWrite.add(r.block_id);
    }
  }
  return { denyRead, denyWrite };
}

/** 批量查询多个节点对当前主体生效的 deny_read 块集合（用于 search / block.search 列表脱敏） */
export async function loadBulkDenyReadByNode(
  c: PoolClient,
  principal: PrincipalRow,
  nodeIds: string[],
  actByPrincipal?: PrincipalRow | null,
): Promise<Map<string, Set<string>>> {
  const map = new Map<string, Set<string>>();
  if (nodeIds.length === 0) return map;
  const subjects = subjectsForPrincipal(principal);
  const res = await c.query<{ node_id: string; block_id: string }>(
    `select node_id, block_id
       from block_acl
      where workspace_id = $1
        and node_id = any($2::text[])
        and subject = any($3::text[])
        and effect = 'deny_read'`,
    [principal.workspace_id, nodeIds, subjects],
  );
  for (const r of res.rows) {
    let set = map.get(r.node_id);
    if (!set) {
      set = new Set();
      map.set(r.node_id, set);
    }
    set.add(r.block_id);
  }

  // 若调用者是人类，剔除其作为 owner 的节点（owner 始终可读全量）
  if (principal.kind === "human") {
    for (const nid of Array.from(map.keys())) {
      if (await isNodeHumanOwner(c, principal, nid)) {
        map.delete(nid);
      }
    }
  }
  if (actByPrincipal && actByPrincipal.id !== principal.id) {
    const delegated = await loadBulkDenyReadByNode(c, actByPrincipal, nodeIds);
    for (const [nodeId, denied] of delegated) {
      const existing = map.get(nodeId);
      if (existing) {
        for (const id of denied) existing.add(id);
      } else {
        map.set(nodeId, denied);
      }
    }
  }
  return map;
}

/** 收集树中被某个块集（及其所有后代子块）覆盖的完整块 ID 集合 */
export function expandWithDescendants(tree: BlockTree, rootBlockIds: ReadonlySet<string>): Set<string> {
  const expanded = new Set<string>();
  const walk = (id: string, inherited: boolean) => {
    const b = tree.blocks[id];
    if (!b) return;
    const hit = inherited || rootBlockIds.has(id);
    if (hit) expanded.add(id);
    for (const childId of b.children) {
      walk(childId, hit);
    }
  };
  for (const topId of tree.root) {
    walk(topId, false);
  }
  for (const rawId of rootBlockIds) {
    if (tree.blocks[rawId]) expanded.add(rawId);
  }
  return expanded;
}

/** Include denied references even when the referenced block is absent from the document. */
export function expandedHiddenSet(doc: unknown, denied?: ReadonlySet<string>): Set<string> {
  const hidden = new Set(denied);
  if (denied?.size && isBlockTree(doc)) {
    for (const id of expandWithDescendants(doc, denied)) hidden.add(id);
  }
  return hidden;
}

/** 从块树中剥离所有命中 deny_read 的块及其子树，返回干净的新块树（不修改原对象） */
export function redactBlockTree(tree: BlockTree, denyReadIds: ReadonlySet<string>): BlockTree {
  if (denyReadIds.size === 0) return tree;
  const hidden = expandWithDescendants(tree, denyReadIds);
  if (hidden.size === 0) return tree;

  const nextBlocks: BlockTree["blocks"] = {};
  for (const [id, b] of Object.entries(tree.blocks)) {
    if (hidden.has(id)) continue;
    nextBlocks[id] = {
      ...b,
      children: b.children.filter((cid) => !hidden.has(cid)),
    };
  }
  return {
    ...tree,
    root: tree.root.filter((id) => !hidden.has(id)),
    blocks: nextBlocks,
  };
}

/** 校验整篇覆盖写入（node.setBlocks）是否触碰了受保护块 */
export async function assertSetBlocksAllowed(
  c: PoolClient,
  principal: PrincipalRow,
  nodeId: string,
  before: BlockTree,
  diff: { removed: string[]; changed: string[] },
  restored?: BlockTree,
): Promise<void> {
  const { denyRead, denyWrite } = await loadEffectiveBlockRestrictions(c, principal, nodeId);
  if (denyRead.size === 0 && denyWrite.size === 0) return;

  // 若文档内存在对该主体隐藏且实际存在于当前文档中的块，禁止整篇覆盖（否则隐藏块会被静默抹除）
  const activeDenyRead = expandWithDescendants(before, denyRead);
  if (activeDenyRead.size > 0 || (restored && expandWithDescendants(restored, denyRead).size > 0)) {
    throw new AppError(
      "forbidden",
      "当前文档包含对您隐藏的受保护块，禁止使用 node.setBlocks 整篇覆盖；请改用 node.patchBlocks 修改允许访问的块",
    );
  }

  const locked = expandWithDescendants(before, denyWrite);
  if (restored) {
    for (const id of expandWithDescendants(restored, denyWrite)) {
      if (!before.blocks[id]) {
        throw new AppError("forbidden", `块级权限例外限制：块 #${id.slice(-6)} 已被锁定，禁止恢复`);
      }
    }
  }
  if (locked.size === 0) return;
  for (const id of [...diff.removed, ...diff.changed]) {
    if (locked.has(id)) {
      throw new AppError("forbidden", `块级权限例外限制：块 #${id.slice(-6)} 已被锁定，禁止当前主体修改或删除`);
    }
  }
}

/** 校验局部补丁写入（node.patchBlocks）是否触碰了受保护块 */
export async function assertPatchBlocksAllowed(
  c: PoolClient,
  principal: PrincipalRow,
  nodeId: string,
  before: BlockTree,
  patches: readonly BlockPatch[],
  diff: { removed: string[]; changed: string[] },
): Promise<void> {
  const { denyRead, denyWrite } = await loadEffectiveBlockRestrictions(c, principal, nodeId);
  if (denyRead.size === 0 && denyWrite.size === 0) return;

  const protectedIds = expandWithDescendants(before, new Set([...denyRead, ...denyWrite]));
  if (protectedIds.size === 0) return;

  for (const p of patches) {
    if (p.op === "update" || p.op === "delete" || p.op === "move") {
      if (protectedIds.has(p.blockId)) {
        throw new AppError(
          "forbidden",
          `块级权限例外限制：块 #${p.blockId.slice(-6)} 受保护，禁止当前主体修改、移动或删除`,
        );
      }
    }
    if ((p.op === "insert" || p.op === "move") && p.parentId && protectedIds.has(p.parentId)) {
      throw new AppError(
        "forbidden",
        `块级权限例外限制：容器块 #${p.parentId.slice(-6)} 受保护，禁止在其内部插入或移入子块`,
      );
    }
  }

  for (const id of [...diff.removed, ...diff.changed]) {
    if (protectedIds.has(id)) {
      throw new AppError("forbidden", `块级权限例外限制：块 #${id.slice(-6)} 受保护，禁止当前主体修改或删除`);
    }
  }
}

/** 提取文档内按阅读顺序排列的块摘要清单（供节点权限面板下拉选择要加例外的具体块） */
export function summarizeTreeBlocks(
  tree: BlockTree | null,
): Array<{ id: string; type: string; depth: number; preview: string }> {
  if (!tree) return [];
  const out: Array<{ id: string; type: string; depth: number; preview: string }> = [];
  const typeLabel: Record<string, string> = {
    paragraph: "段落",
    heading: "标题",
    bulletList: "无序列表",
    orderedList: "有序列表",
    taskList: "待办列表",
    listItem: "列表项",
    taskItem: "待办项",
    blockquote: "引用",
    codeBlock: "代码块",
    callout: "强调块",
    toggle: "折叠块",
    columnList: "多栏布局",
    column: "分栏",
    mathBlock: "数学公式",
    bookmark: "网页书签",
    fileBlock: "文件附件",
    subpage: "子页面",
    table: "表格",
    image: "图片",
    embedBlock: "同步嵌入",
    horizontalRule: "分隔线",
    toc: "目录",
    inlineDatabase: "内联数据库",
  };
  const walk = (ids: string[], depth: number) => {
    for (const id of ids) {
      const b = tree.blocks[id];
      if (!b) continue;
      if (b.type !== "tableRow" && b.type !== "tableCell" && b.type !== "tableHeader") {
        const raw = blockText(b).replace(/\s+/g, " ").trim();
        const label = typeLabel[b.type] ?? b.type;
        const preview = raw ? `${label} · ${raw.slice(0, 48)}` : `${label}（#${id.slice(-6)}）`;
        out.push({ id, type: b.type, depth, preview });
      }
      if (b.children.length > 0) {
        walk(b.children, depth + 1);
      }
    }
  };
  walk(tree.root, 0);
  return out;
}
