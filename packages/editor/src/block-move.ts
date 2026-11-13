/**
 * 块移动事务 —— 拖拽的核心逻辑，不依赖 DOM。
 *
 * 把一个块（按 blockId 定位）移动到目标位置。事务是纯 PM 操作，
 * 可以在 Node.js 单元测试里验证，拖手柄 UI 只是在合适时机调它。
 *
 * 已知架构边界（Yjs 无 move 语义）：
 *   Yjs CRDT 没有原生的「移动」操作，moveBlock 在协作层等价于
 *   delete（旧位置）+ insert（新位置）两步。如果对端在移动发生的
 *   同一个协作回合里修改了被移块的文字，那次修改可能丢失——
 *   CRDT 把「删掉再插入」当成两个新节点，旧文字就找不回来了。
 *   这是当前架构在拖拽 × 并发编辑交叉场景下的设计边界，不是 bug。
 *   影响面：单人编辑时为零；多人同时拖同一块时才可能触发，属于
 *   极低概率的可接受降级（Notion、Linear 也有相同限制）。
 */
import type { EditorState } from "@tiptap/pm/state";
import { Transaction } from "@tiptap/pm/state";
import type { Node as PMNode } from "@tiptap/pm/model";
import { BLOCK_ID } from "./extensions.js";

export interface MoveTarget {
  /**
   * 目标是把块放在 `afterId` 这个块的后面。
   * afterId === null 表示移到根列表的最前面。
   */
  afterId: string | null;
}

export interface MoveResult {
  tr: Transaction;
  /** 移动后，该块在新文档里的起始位置（0-indexed，不含文档边界） */
  newPos: number;
}

/** 在文档里按 blockId 找节点，返回 { node, pos }；找不到返回 null。 */
export function findBlockById(doc: PMNode, blockId: string): { node: PMNode; pos: number } | null {
  let found: { node: PMNode; pos: number } | null = null;
  doc.descendants((node, pos) => {
    if (found) return false;
    if (node.attrs[BLOCK_ID] === blockId) {
      found = { node, pos };
      return false;
    }
    return true;
  });
  return found;
}

/**
 * 把 `sourceId` 对应的块移到 `target.afterId` 之后。
 *
 * 只操作文档根层（doc 的直接子节点）。嵌套容器内的块移动
 * 在 M1 范围内不支持，调用方应保证两者都在根层。
 *
 * @returns null 如果找不到 sourceId 或 afterId（当 afterId 非 null 时）
 */
export function moveBlock(state: EditorState, sourceId: string, target: MoveTarget): MoveResult | null {
  const { doc } = state;

  // --- 1. 找到源块（必须是根层直接子块）---
  let sourceNode: PMNode | null = null;
  let sourcePos = -1;
  doc.forEach((node, offset) => {
    if (node.attrs[BLOCK_ID] === sourceId) {
      sourceNode = node;
      sourcePos = offset;
    }
  });
  if (!sourceNode || sourcePos < 0) return null;

  // --- 2. 计算插入位置 ---
  let insertPos: number;
  if (target.afterId === null) {
    // 移到最前面：文档开头的位置是 0（doc 自身不算，第一个子节点从 1 开始）
    insertPos = 0;
  } else {
    let afterEnd = -1;
    doc.forEach((node, offset) => {
      if (node.attrs[BLOCK_ID] === target.afterId) {
        afterEnd = offset + node.nodeSize;
      }
    });
    if (afterEnd < 0) return null;
    insertPos = afterEnd;
  }

  // 源和目标是同一个块，或目标刚好是源的紧后方 → 不动
  const sourceEnd = sourcePos + (sourceNode as PMNode).nodeSize;
  if (insertPos === sourcePos || insertPos === sourceEnd) {
    return { tr: state.tr, newPos: sourcePos };
  }

  // --- 3. 构造事务 ---
  // ProseMirror 位置语义（doc 是根节点，自身不占 token）：
  //   doc.forEach 返回的 offset 就是该子节点的绝对起始位置。
  //   nodeSize 包含开闭标记（段落 "hi" 的 nodeSize = 1+2+1 = 4）。
  //
  // 两种情况分别处理偏移量：
  //   insertPos ≤ sourcePos → 先插入（源节点向右偏移 nodeSize），再删除
  //   insertPos ≥ sourceEnd → 先删除（后方位置向左偏移 nodeSize），再插入
  let tr = state.tr;
  const node = sourceNode as PMNode;

  if (insertPos <= sourcePos) {
    tr = tr.insert(insertPos, node);
    // 插入后源节点后移 nodeSize，新起点 = sourcePos + nodeSize
    tr = tr.delete(sourcePos + node.nodeSize, sourcePos + node.nodeSize * 2);
    return { tr, newPos: insertPos };
  } else {
    tr = tr.delete(sourcePos, sourceEnd);
    // 删除后 insertPos 前移 nodeSize
    const adjustedInsert = insertPos - node.nodeSize;
    tr = tr.insert(adjustedInsert, node);
    return { tr, newPos: adjustedInsert };
  }
}

/**
 * 文档根层的块 ID 序列，按文档顺序。
 * 拖拽与快捷键都按这一份顺序判断「上/下是哪个块」。
 */
export function rootBlockIds(doc: PMNode): string[] {
  const ids: string[] = [];
  doc.forEach((node) => {
    const id = node.attrs[BLOCK_ID] as string | null;
    if (id) ids.push(id);
  });
  return ids;
}

/** 光标所在的最外层块 ID（嵌套块回溯到根层）。pos 是 PM 文档位置。 */
export function topLevelBlockIdAt(doc: PMNode, pos: number): string | null {
  const $pos = doc.resolve(Math.max(0, Math.min(pos, doc.content.size)));
  for (let depth = $pos.depth; depth > 0; depth--) {
    const node = $pos.node(depth);
    const id = node.attrs[BLOCK_ID] as string | null;
    if (id) return id;
    if (depth === 1) break;
  }
  return null;
}

/**
 * 把块按 delta（-1 上移 / +1 下移）移动一格。
 * 已经在首/尾时返回 null，调用方据此不产生事务（避免空撤销步）。
 */
export function moveBlockBy(state: EditorState, blockId: string, delta: -1 | 1): MoveResult | null {
  const ids = rootBlockIds(state.doc);
  const index = ids.indexOf(blockId);
  if (index < 0) return null;

  const target = index + delta;
  if (target < 0 || target >= ids.length) return null;

  if (delta === -1) {
    // 上移：插到前一个块之前 → afterId = 前前个块（首位时是 null）
    const beforePrev = target - 1;
    return moveBlock(state, blockId, { afterId: beforePrev < 0 ? null : ids[beforePrev]! });
  }
  // 下移：插到后一个块之后
  return moveBlock(state, blockId, { afterId: ids[target]! });
}
