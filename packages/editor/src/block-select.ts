/**
 * 多块选择 —— 选区与批量操作，不依赖 DOM。
 *
 * 选区模型：根层块的**连续一段**，用「锚点 + 头」两个块 ID 表示。
 * 不引入任意的块集合，是因为不连续的选择在删除/移动时没有可解释的语义：
 * 移走中间的三块之后，剩下的块怎么排？连续区间只有一个答案。
 *
 * 和 block-move 一样的边界：只认根层的块。嵌套容器里的块要批量操作，
 * 得先有一个「容器内选区」的概念，M1 不做。
 *
 * 批量操作必须落在一个事务里：撤销一步回到原样，块级 diff 也只记一次
 * 移动而不是 N 次删除 + N 次插入。
 */
import type { EditorState } from "@tiptap/pm/state";
import type { Transaction } from "@tiptap/pm/state";
import { Fragment, type Node as PMNode } from "@tiptap/pm/model";
import { BLOCK_AUTHOR, BLOCK_ID, BLOCK_LAST_EDIT, BLOCK_NODE_TYPES, BLOCK_PROVENANCE } from "./extensions.js";
import { generateBlockUlid } from "./block-id-plugin.js";
import { rootBlockIds, type MoveResult, type MoveTarget } from "./block-move.js";

/** 选区：anchor 是不动的起点，head 随扩展移动。两者都在根层。 */
export interface BlockRange {
  anchor: string;
  head: string;
}

/** 选区覆盖的块 ID，按文档顺序。锚点或头已不在文档里时返回空数组。 */
export function rangeIds(doc: PMNode, range: BlockRange): string[] {
  const ids = rootBlockIds(doc);
  const a = ids.indexOf(range.anchor);
  const b = ids.indexOf(range.head);
  if (a < 0 || b < 0) return [];
  const lo = Math.min(a, b);
  const hi = Math.max(a, b);
  return ids.slice(lo, hi + 1);
}

/** 某个块是否在选区内。拖拽把手据此判断「拖的是单块还是整段」。 */
export function isSelected(doc: PMNode, range: BlockRange | null, blockId: string): boolean {
  if (!range) return false;
  return rangeIds(doc, range).includes(blockId);
}

interface RootEntry {
  id: string;
  node: PMNode;
  pos: number;
}

function rootEntries(doc: PMNode): RootEntry[] {
  const out: RootEntry[] = [];
  doc.forEach((node, offset) => {
    const id = node.attrs[BLOCK_ID] as string | null;
    if (id) out.push({ id, node, pos: offset });
  });
  return out;
}

/**
 * 删除一批根层块。
 *
 * 从后往前删，前面的位置才不会失效。全删光时补一个空段落：
 * PM 文档的内容模型要求至少一个块，否则事务直接抛错，
 * 表现为「删到最后一块时编辑器崩了」。
 */
export function deleteBlocks(state: EditorState, ids: string[]): Transaction | null {
  if (ids.length === 0) return null;
  const set = new Set(ids);
  const spans = rootEntries(state.doc).filter((e) => set.has(e.id));
  if (spans.length === 0) return null;

  let tr = state.tr;
  for (let i = spans.length - 1; i >= 0; i--) {
    const s = spans[i]!;
    tr = tr.delete(s.pos, s.pos + s.node.nodeSize);
  }

  if (tr.doc.content.childCount === 0) {
    const paragraph = state.schema.nodes["paragraph"];
    if (!paragraph) return null;
    tr = tr.insert(0, paragraph.create());
  }
  return tr;
}

/**
 * 把一批根层块整体移到 `target` 之后。
 *
 * 处理方式和单块 moveBlock 一致，只是整段的 nodeSize 求和：
 *   insertPos < 起点 → 先插后删；insertPos > 终点 → 先删后插。
 * 落点在选区内（含紧贴前后）时不产生事务 —— 拖回原处不该算一次修改。
 *
 * @returns null 如果这批块不是连续的根层区间，或目标块不存在
 */
export function moveBlocks(
  state: EditorState,
  ids: string[],
  target: MoveTarget,
): MoveResult | null {
  if (ids.length === 0) return null;
  const set = new Set(ids);
  const entries = rootEntries(state.doc);

  const firstIdx = entries.findIndex((e) => set.has(e.id));
  if (firstIdx < 0) return null;
  let lastIdx = -1;
  for (let i = entries.length - 1; i >= 0; i--) {
    if (set.has(entries[i]!.id)) { lastIdx = i; break; }
  }

  const run = entries.slice(firstIdx, lastIdx + 1);
  // 区间里还有不属于这批的块 → 不是连续选区，拒绝而不是猜
  if (run.length !== set.size) return null;

  const start = run[0]!.pos;
  const size = run.reduce((n, e) => n + e.node.nodeSize, 0);
  const end = start + size;

  let insertPos: number;
  if (target.afterId === null) {
    insertPos = 0;
  } else {
    const after = entries.find((e) => e.id === target.afterId);
    if (!after) return null;
    insertPos = after.pos + after.node.nodeSize;
  }

  // 落点落在选区内或紧贴两端：原地不动
  if (insertPos > start && insertPos < end) return null;
  if (insertPos === start || insertPos === end) {
    return { tr: state.tr, newPos: start };
  }

  const nodes = run.map((e) => e.node);
  let tr = state.tr;

  if (insertPos < start) {
    tr = tr.insert(insertPos, nodes);
    // 插入后整段后移 size，原位置变成 [start+size, start+2*size)
    tr = tr.delete(start + size, start + size * 2);
    return { tr, newPos: insertPos };
  }

  tr = tr.delete(start, end);
  const adjusted = insertPos - size;
  tr = tr.insert(adjusted, nodes);
  return { tr, newPos: adjusted };
}

/** 整段上移/下移一格；已在首/尾返回 null。 */
export function moveBlocksBy(
  state: EditorState,
  ids: string[],
  delta: -1 | 1,
): MoveResult | null {
  const roots = rootBlockIds(state.doc);
  const set = new Set(ids);
  const picked = roots.map((id, i) => (set.has(id) ? i : -1)).filter((i) => i >= 0);
  if (picked.length === 0) return null;

  const lo = picked[0]!;
  const hi = picked[picked.length - 1]!;

  if (delta === -1) {
    if (lo === 0) return null;
    // 插到前一个块之前 → afterId 是前前个块（首位时为 null）
    return moveBlocks(state, ids, { afterId: lo - 2 < 0 ? null : roots[lo - 2]! });
  }
  if (hi === roots.length - 1) return null;
  return moveBlocks(state, ids, { afterId: roots[hi + 1]! });
}

function cloneNodeWithFreshIds(node: PMNode): PMNode {
  if (node.isText) return node;

  const hasBlockIdAttr =
    BLOCK_NODE_TYPES.has(node.type.name) ||
    Object.prototype.hasOwnProperty.call(node.attrs, BLOCK_ID);
  const nextAttrs: Record<string, unknown> = { ...node.attrs };
  if (hasBlockIdAttr) {
    nextAttrs[BLOCK_ID] = generateBlockUlid();
  }
  if (Object.prototype.hasOwnProperty.call(node.attrs, BLOCK_AUTHOR)) nextAttrs[BLOCK_AUTHOR] = null;
  if (Object.prototype.hasOwnProperty.call(node.attrs, BLOCK_LAST_EDIT)) nextAttrs[BLOCK_LAST_EDIT] = null;
  if (Object.prototype.hasOwnProperty.call(node.attrs, BLOCK_PROVENANCE)) nextAttrs[BLOCK_PROVENANCE] = null;

  if (node.isLeaf) {
    return node.type.create(nextAttrs, undefined, node.marks);
  }

  const children: PMNode[] = [];
  node.forEach((child) => {
    children.push(cloneNodeWithFreshIds(child));
  });
  return node.type.create(nextAttrs, Fragment.fromArray(children), node.marks);
}

/**
 * 复制一段连续的根层块并插在选区末尾之后，为新副本及嵌套子块重新签发唯一 blockId
 * 并清空旧作者/复核/溯源印记。单事务完成，可一步撤销。
 */
export function duplicateBlocks(
  state: EditorState,
  ids: string[],
): { tr: Transaction; newRange: BlockRange | null } | null {
  if (ids.length === 0) return null;
  const set = new Set(ids);
  const entries = rootEntries(state.doc);

  const firstIdx = entries.findIndex((e) => set.has(e.id));
  if (firstIdx < 0) return null;
  let lastIdx = -1;
  for (let i = entries.length - 1; i >= 0; i--) {
    if (set.has(entries[i]!.id)) {
      lastIdx = i;
      break;
    }
  }

  const run = entries.slice(firstIdx, lastIdx + 1);
  if (run.length !== set.size) return null;

  const cloned = run.map((e) => cloneNodeWithFreshIds(e.node));
  const lastEntry = run[run.length - 1]!;
  const insertPos = lastEntry.pos + lastEntry.node.nodeSize;
  const tr = state.tr.insert(insertPos, Fragment.fromArray(cloned));

  const firstNewId = (cloned[0]?.attrs[BLOCK_ID] as string | null) ?? null;
  const lastNewId = (cloned[cloned.length - 1]?.attrs[BLOCK_ID] as string | null) ?? null;
  const newRange =
    firstNewId && lastNewId ? { anchor: firstNewId, head: lastNewId } : null;

  return { tr, newRange };
}
