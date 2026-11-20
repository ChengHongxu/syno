/**
 * 嵌套块与多栏布局的 ProseMirror 事务原语（N6-B）：
 * - 任意层级块的删除与空列自动拆包（`deleteBlockAnyDepth`）
 * - 任意层级块的上下拖拽重排（`moveBlockVerticalAnyDepth`）
 * - 拖拽块至另一块右侧生成/追加分栏（`dropBlockToRightColumn`）
 * - 同容器内上下微调（`moveBlockInParentBy`）
 */
import type { EditorState, Transaction } from "@tiptap/pm/state";
import type { Node as PMNode, ResolvedPos } from "@tiptap/pm/model";
import { BLOCK_ID, deleteBlocks, findBlockById, moveBlock, rootBlockIds } from "@syno/editor";

export const MAX_DRAG_COLUMNS = 4;

function findAncestorDepth($pos: ResolvedPos, nodeName: string): number {
  for (let d = $pos.depth; d >= 0; d--) {
    if ($pos.node(d).type.name === nodeName) return d;
  }
  return -1;
}

/**
 * 在已有事务中安全移除 `pos` 处的块节点，并维护容器 schema 约束：
 * - `column` 仅剩该块时：移除该列；若 `columnList` 仅剩 1 列则拆包还原为普通块；
 * - `toggle` 仅剩该正文块、`callout`/`blockquote` 仅剩该子块时：用空段落原地兜底；
 * - 根文档全删光时：补一个空段落。
 */
function removeBlockAndCleanup(tr: Transaction, pos: number, node: PMNode): void {
  const doc = tr.doc;
  if (pos < 0 || pos + node.nodeSize > doc.content.size) return;
  const $pos = doc.resolve(pos);
  const parentDepth = $pos.depth;
  const parent = $pos.parent;
  const paragraphType = doc.type.schema.nodes["paragraph"];

  if (parentDepth === 0) {
    tr.delete(pos, pos + node.nodeSize);
    if (tr.doc.childCount === 0 && paragraphType) {
      tr.insert(0, paragraphType.create());
    }
    return;
  }

  if (parent.type.name === "column") {
    if (parent.childCount > 1) {
      tr.delete(pos, pos + node.nodeSize);
      return;
    }
    // 唯一子块被移走/删掉：同步移除空列，若仅剩 1 列则拆包 columnList
    const colDepth = parentDepth;
    const listDepth = colDepth - 1;
    if (listDepth >= 0 && $pos.node(listDepth).type.name === "columnList") {
      const listNode = $pos.node(listDepth);
      const listPos = $pos.before(listDepth);
      const listEnd = listPos + listNode.nodeSize;
      const colIndex = $pos.index(listDepth);

      if (listNode.childCount <= 1) {
        tr.delete(listPos, listEnd);
        if (tr.doc.childCount === 0 && paragraphType) {
          tr.insert(0, paragraphType.create());
        }
        return;
      }

      if (listNode.childCount === 2) {
        const keepCol = listNode.child(colIndex === 0 ? 1 : 0);
        const lifted: PMNode[] = [];
        for (let i = 0; i < keepCol.childCount; i++) {
          lifted.push(keepCol.child(i));
        }
        tr.replaceWith(listPos, listEnd, lifted);
        return;
      }

      const colPos = $pos.before(colDepth);
      const colNode = $pos.node(colDepth);
      tr.delete(colPos, colPos + colNode.nodeSize);
      return;
    }
  }

  if (parent.type.name === "toggle") {
    // toggle 内容模型为 toggleTitle block+，childCount === 2 说明当前是唯一正文块
    if (parent.childCount <= 2 && paragraphType) {
      tr.replaceWith(pos, pos + node.nodeSize, paragraphType.create());
      return;
    }
    tr.delete(pos, pos + node.nodeSize);
    return;
  }

  if ((parent.type.name === "callout" || parent.type.name === "blockquote") && parent.childCount <= 1) {
    if (paragraphType) {
      tr.replaceWith(pos, pos + node.nodeSize, paragraphType.create());
      return;
    }
  }

  tr.delete(pos, pos + node.nodeSize);
}

/** 删除任意层级的单个块（根层走 deleteBlocks，嵌套块自动清理容器约束） */
export function deleteBlockAnyDepth(state: EditorState, blockId: string): Transaction | null {
  const found = findBlockById(state.doc, blockId);
  if (!found) return null;
  const $pos = state.doc.resolve(found.pos);
  if ($pos.depth === 0) {
    return deleteBlocks(state, [blockId]);
  }
  const tr = state.tr;
  removeBlockAndCleanup(tr, found.pos, found.node);
  return tr.docChanged ? tr : null;
}

/** 判断某块在其父容器中能否上移/下移 */
export function getBlockSiblingMoveCaps(
  doc: PMNode,
  blockId: string,
): { canMoveUp: boolean; canMoveDown: boolean; isRoot: boolean } {
  const found = findBlockById(doc, blockId);
  if (!found) return { canMoveUp: false, canMoveDown: false, isRoot: false };
  const $pos = doc.resolve(found.pos);
  if ($pos.depth === 0) {
    const roots = rootBlockIds(doc);
    const idx = roots.indexOf(blockId);
    return {
      canMoveUp: idx > 0,
      canMoveDown: idx >= 0 && idx < roots.length - 1,
      isRoot: true,
    };
  }
  const parent = $pos.parent;
  const idx = $pos.index($pos.depth);
  const minIdx = parent.type.name === "toggle" ? 1 : 0;
  return {
    canMoveUp: idx > minIdx,
    canMoveDown: idx < parent.childCount - 1,
    isRoot: false,
  };
}

/** 在父容器内上移或下移一格 */
export function moveBlockInParentBy(
  state: EditorState,
  blockId: string,
  delta: -1 | 1,
): Transaction | null {
  const found = findBlockById(state.doc, blockId);
  if (!found) return null;
  const $pos = state.doc.resolve(found.pos);
  const parent = $pos.parent;
  const idx = $pos.index($pos.depth);
  const minIdx = parent.type.name === "toggle" ? 1 : 0;
  const targetIdx = idx + delta;
  if (targetIdx < minIdx || targetIdx >= parent.childCount) return null;

  const sibling = parent.child(targetIdx);
  const siblingId = sibling.attrs[BLOCK_ID] as string | null;
  if (!siblingId) return null;
  return moveBlockVerticalAnyDepth(
    state,
    blockId,
    siblingId,
    delta === -1 ? "before" : "after",
  );
}

/** 将任意层级的源块移动到目标块上方或下方 */
export function moveBlockVerticalAnyDepth(
  state: EditorState,
  sourceId: string,
  targetId: string,
  position: "before" | "after",
): Transaction | null {
  if (sourceId === targetId) return null;
  const source = findBlockById(state.doc, sourceId);
  const target = findBlockById(state.doc, targetId);
  if (!source || !target) return null;

  // 不能把祖先块拖进自己的后代
  const sourceEnd = source.pos + source.node.nodeSize;
  if (target.pos >= source.pos && target.pos < sourceEnd) return null;

  const $source = state.doc.resolve(source.pos);
  const $target = state.doc.resolve(target.pos);

  // 避免 columnList 嵌套进 column 内部
  if (source.node.type.name === "columnList" && findAncestorDepth($target, "column") >= 0) {
    return null;
  }

  // 两者均为根层块时复用原有 moveBlock
  if ($source.depth === 0 && $target.depth === 0) {
    if (position === "after") {
      return moveBlock(state, sourceId, { afterId: targetId })?.tr ?? null;
    }
    const roots = rootBlockIds(state.doc);
    const idx = roots.indexOf(targetId);
    const afterId = idx <= 0 ? null : (roots[idx - 1] ?? null);
    return moveBlock(state, sourceId, { afterId })?.tr ?? null;
  }

  const insertPos = position === "before" ? target.pos : target.pos + target.node.nodeSize;
  if (insertPos === source.pos || insertPos === sourceEnd) return null;

  const tr = state.tr;
  tr.insert(insertPos, source.node);

  const mappedSourcePos = source.pos < insertPos ? source.pos : tr.mapping.map(source.pos, 1);
  const origNode = tr.doc.nodeAt(mappedSourcePos);
  if (!origNode || origNode.attrs[BLOCK_ID] !== sourceId) return null;

  removeBlockAndCleanup(tr, mappedSourcePos, origNode);
  return tr.docChanged ? tr : null;
}

/**
 * 拖拽源块落到目标块右侧蓝线时，生成或追加分栏：
 * - 目标块不在分栏中：包裹为 2 列 `columnList(column(target), column(source))`；
 * - 目标块已在某 `column` 内且列数 < 4：在该列右侧插入新 `column(source)`；
 * - 同步移除原位置的源块，若源块原本是某 `column` 唯一子块则移除该空列（仅剩 1 列时拆包）。
 */
export function dropBlockToRightColumn(
  state: EditorState,
  sourceId: string,
  targetId: string,
): Transaction | null {
  if (sourceId === targetId) return null;
  const source = findBlockById(state.doc, sourceId);
  const target = findBlockById(state.doc, targetId);
  if (!source || !target) return null;

  if (source.node.type.name === "columnList" || target.node.type.name === "columnList") {
    return null;
  }

  const sourceEnd = source.pos + source.node.nodeSize;
  const targetEnd = target.pos + target.node.nodeSize;
  // 互为祖先时不允许并列成栏
  if (
    (target.pos >= source.pos && target.pos < sourceEnd) ||
    (source.pos >= target.pos && source.pos < targetEnd)
  ) {
    return null;
  }

  const columnType = state.schema.nodes["column"];
  const columnListType = state.schema.nodes["columnList"];
  if (!columnType || !columnListType) return null;

  const $target = state.doc.resolve(target.pos);
  const $source = state.doc.resolve(source.pos);
  const targetColDepth = findAncestorDepth($target, "column");
  const targetListDepth = findAncestorDepth($target, "columnList");

  const tr = state.tr;
  let editPos: number;

  if (targetColDepth >= 0 && targetListDepth >= 0 && targetColDepth > targetListDepth) {
    const listNode = $target.node(targetListDepth);
    const sourceColDepth = findAncestorDepth($source, "column");
    const sourceListDepth = findAncestorDepth($source, "columnList");

    // 同一栏里只有自己一块时拖到自己右侧无意义
    if (
      sourceColDepth >= 0 &&
      $source.before(sourceColDepth) === $target.before(targetColDepth) &&
      $source.node(sourceColDepth).childCount <= 1
    ) {
      return null;
    }

    const movingWholeColInSameList =
      sourceListDepth >= 0 &&
      sourceColDepth >= 0 &&
      $source.before(sourceListDepth) === $target.before(targetListDepth) &&
      $source.node(sourceColDepth).childCount === 1;

    if (!movingWholeColInSameList && listNode.childCount >= MAX_DRAG_COLUMNS) {
      return null;
    }

    const insertPos = $target.after(targetColDepth);
    editPos = insertPos;
    tr.insert(insertPos, columnType.create(null, [source.node]));
  } else {
    editPos = target.pos;
    const wrapped = columnListType.create(null, [
      columnType.create(null, [target.node]),
      columnType.create(null, [source.node]),
    ]);
    tr.replaceWith(target.pos, targetEnd, wrapped);
  }

  const mappedSourcePos = source.pos < editPos ? source.pos : tr.mapping.map(source.pos, 1);
  const origNode = tr.doc.nodeAt(mappedSourcePos);
  if (!origNode || origNode.attrs[BLOCK_ID] !== sourceId) return null;

  removeBlockAndCleanup(tr, mappedSourcePos, origNode);
  return tr.docChanged ? tr : null;
}
