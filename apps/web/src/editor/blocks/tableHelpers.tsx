import { isTextSelection } from "@tiptap/core";
import type { Editor } from "@tiptap/react";
import type { Node as PMNode, ResolvedPos } from "@tiptap/pm/model";
import { TableMap, isInTable, selectedRect } from "@tiptap/pm/tables";
import { isCellSelection as isCellSelectionRaw } from "@syno/editor";

export type CellAlign = "left" | "center" | "right";

export interface CellSelectionLike {
  $anchorCell: ResolvedPos;
  $headCell: ResolvedPos;
  forEachCell?: (f: (node: PMNode, pos: number) => void) => void;
}

export interface ActiveTableInfo {
  node: PMNode;
  pos: number;
  start: number;
  depth: number;
}

export function isCellSelection(sel: unknown): sel is CellSelectionLike {
  return isCellSelectionRaw(sel);
}

/**
 * 统一判断当前选区是否应弹出 BubbleToolbar。
 * BubbleToolbar 与 TableControls 共用该判断，严格保证同一时刻最多只显示一个浮动编辑工具条。
 */
export function shouldShowBubbleForSelection(
  editor: Editor,
  state: Editor["state"] = editor.state,
  from: number = state.selection.from,
  to: number = state.selection.to,
): boolean {
  const sel = state.selection;
  if (isCellSelection(sel)) return true;
  return (
    isTextSelection(sel) &&
    !sel.empty &&
    state.doc.textBetween(from, to).length > 0 &&
    !editor.isActive("codeBlock")
  );
}

export function findActiveTableNode(state: Editor["state"]): ActiveTableInfo | null {
  const sel = state.selection;
  const $pos = isCellSelection(sel) ? sel.$anchorCell : sel.$from;
  for (let d = $pos.depth; d >= 1; d--) {
    const node = $pos.node(d);
    if (node.type.name === "table") {
      return {
        node,
        pos: $pos.before(d),
        start: $pos.start(d),
        depth: d,
      };
    }
  }
  return null;
}

export function getTableHeaderState(state: Editor["state"]): {
  isHeaderRow: boolean;
  isHeaderCol: boolean;
} {
  const tableInfo = findActiveTableNode(state);
  if (!tableInfo) return { isHeaderRow: false, isHeaderCol: false };
  try {
    const map = TableMap.get(tableInfo.node);
    if (map.width <= 0 || map.height <= 0) {
      return { isHeaderRow: false, isHeaderCol: false };
    }
    const firstRowCells = map.cellsInRect({ left: 0, top: 0, right: map.width, bottom: 1 });
    const isHeaderRow =
      firstRowCells.length > 0 &&
      firstRowCells.every((relPos) => tableInfo.node.nodeAt(relPos)?.type.name === "tableHeader");

    const firstColCells = map.cellsInRect({ left: 0, top: 0, right: 1, bottom: map.height });
    const isHeaderCol =
      firstColCells.length > 0 &&
      firstColCells.every((relPos) => tableInfo.node.nodeAt(relPos)?.type.name === "tableHeader");

    return { isHeaderRow, isHeaderCol };
  } catch {
    return { isHeaderRow: false, isHeaderCol: false };
  }
}

export function applyCellAttribute(editor: Editor, name: string, value: string | null): void {
  if (editor.chain().focus().setCellAttribute(name, value).run()) return;
  // prosemirror-tables 的 setCellAttr 在锚点单元格已是目标值时会直接返回 false；
  // 混合多格选区时遍历补齐其余单元格，确保批量对齐与填充色可靠生效。
  const sel = editor.state.selection;
  if (isCellSelection(sel) && typeof sel.forEachCell === "function") {
    const tr = editor.state.tr;
    let changed = false;
    sel.forEachCell((node, pos) => {
      if (name in node.attrs && node.attrs[name] !== value) {
        tr.setNodeMarkup(pos, null, { ...node.attrs, [name]: value });
        changed = true;
      }
    });
    if (changed) {
      editor.view.dispatch(tr);
      editor.view.focus();
    }
  }
}

export function getActiveCellAlign(editor: Editor): CellAlign {
  const raw =
    (editor.getAttributes("tableCell")["align"] as string | undefined) ||
    (editor.getAttributes("tableHeader")["align"] as string | undefined) ||
    null;
  return raw === "center" || raw === "right" ? raw : "left";
}

export function getActiveCellBgColor(editor: Editor): string | null {
  return (
    (editor.getAttributes("tableCell")["backgroundColor"] as string | undefined) ||
    (editor.getAttributes("tableHeader")["backgroundColor"] as string | undefined) ||
    null
  );
}

/**
 * prosemirror-tables 的 deleteRow / deleteColumn 在 dry-run（editor.can()）时不检查
 * 是否选中了整表所有行/列，这里直接用 selectedRect 校验真实可执行性，避免按钮可点却静默无效。
 */
export function canDeleteSelectedRow(editor: Editor): boolean {
  if (!editor.isEditable || !isInTable(editor.state)) return false;
  try {
    const rect = selectedRect(editor.state);
    return !(rect.top === 0 && rect.bottom === rect.map.height);
  } catch {
    return false;
  }
}

export function canDeleteSelectedColumn(editor: Editor): boolean {
  if (!editor.isEditable || !isInTable(editor.state)) return false;
  try {
    const rect = selectedRect(editor.state);
    return !(rect.left === 0 && rect.right === rect.map.width);
  } catch {
    return false;
  }
}

/* ── 共享表格操作图标（BubbleToolbar 与 TableControls 复用） ── */

export function AlignLeftIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <line x1="3" y1="6" x2="21" y2="6" />
      <line x1="3" y1="12" x2="15" y2="12" />
      <line x1="3" y1="18" x2="18" y2="18" />
    </svg>
  );
}

export function AlignCenterIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <line x1="3" y1="6" x2="21" y2="6" />
      <line x1="6" y1="12" x2="18" y2="12" />
      <line x1="4" y1="18" x2="20" y2="18" />
    </svg>
  );
}

export function AlignRightIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <line x1="3" y1="6" x2="21" y2="6" />
      <line x1="9" y1="12" x2="21" y2="12" />
      <line x1="6" y1="18" x2="21" y2="18" />
    </svg>
  );
}

export function MergeCellsIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d="M8 12h8" />
      <path d="m11 9-3 3 3 3" />
      <path d="m13 9 3 3-3 3" />
    </svg>
  );
}

export function SplitCellIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <line x1="12" y1="4" x2="12" y2="20" />
      <path d="m9 9-3 3 3 3" />
      <path d="m15 9 3 3-3 3" />
    </svg>
  );
}

export function TrashIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M3 6h18" />
      <path d="M8 6V4h8v2" />
      <path d="M6 6l1 14h10l1-14" />
    </svg>
  );
}

export function RowInsertBeforeIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <rect x="3" y="13" width="18" height="7" rx="1.5" />
      <line x1="12" y1="4" x2="12" y2="10" />
      <line x1="9" y1="7" x2="15" y2="7" />
    </svg>
  );
}

export function RowInsertAfterIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <rect x="3" y="4" width="18" height="7" rx="1.5" />
      <line x1="12" y1="14" x2="12" y2="20" />
      <line x1="9" y1="17" x2="15" y2="17" />
    </svg>
  );
}

export function HeaderRowIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <line x1="3" y1="10" x2="21" y2="10" />
      <line x1="9" y1="10" x2="9" y2="20" />
      <line x1="15" y1="10" x2="15" y2="20" />
    </svg>
  );
}

export function ColInsertBeforeIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <rect x="13" y="3" width="7" height="18" rx="1.5" />
      <line x1="7" y1="9" x2="7" y2="15" />
      <line x1="4" y1="12" x2="10" y2="12" />
    </svg>
  );
}

export function ColInsertAfterIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <rect x="4" y="3" width="7" height="18" rx="1.5" />
      <line x1="17" y1="9" x2="17" y2="15" />
      <line x1="14" y1="12" x2="20" y2="12" />
    </svg>
  );
}

export function HeaderColIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <line x1="9" y1="4" x2="9" y2="20" />
      <line x1="9" y1="10" x2="21" y2="10" />
      <line x1="9" y1="15" x2="21" y2="15" />
    </svg>
  );
}
