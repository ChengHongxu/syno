import { useCallback, useEffect, useRef, useState, type MouseEvent, type RefObject } from "react";
import { isTextSelection } from "@tiptap/core";
import type { Editor } from "@tiptap/react";
import type { Node as PMNode, ResolvedPos } from "@tiptap/pm/model";
import { TextSelection } from "@tiptap/pm/state";
import { TableMap } from "@tiptap/pm/tables";
import { NOTION_BG_COLORS } from "./colorPalette.ts";
import styles from "./TableControls.module.css";

export interface TableControlsProps {
  editor: Editor;
  containerRef: RefObject<HTMLDivElement | null>;
  readOnly?: boolean;
}

type OpenMenu = "row" | "col" | "bg" | null;
type CellAlign = "left" | "center" | "right";

interface CellSelectionLike {
  $anchorCell: ResolvedPos;
  $headCell: ResolvedPos;
  forEachCell?: (f: (node: PMNode, pos: number) => void) => void;
}

interface ActiveTableInfo {
  node: PMNode;
  pos: number;
  start: number;
  depth: number;
}

interface TableGeom {
  top: number;
  bottom: number;
  left: number;
  right: number;
  width: number;
  height: number;
  toolbarTop: number;
  toolbarLeft: number;
  dockBelow: boolean;
  popoverUp: boolean;
  showRightAdd: boolean;
  tableKey: number;
  animateDock: boolean;
}

const TOOLBAR_OFFSET_TOP = 38;
const TOOLBAR_OFFSET_BOTTOM = 30;
const TOOLBAR_HEIGHT_EST = 36;
const BUBBLE_TOP_THRESHOLD = 48;
const EDGE_GAP = 4;
const EDGE_SIZE = 20;

function isCellSelection(sel: unknown): sel is CellSelectionLike {
  return Boolean(sel && typeof sel === "object" && "$anchorCell" in sel && "$headCell" in sel);
}

function applyCellAttribute(editor: Editor, name: string, value: string | null): void {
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

function scrollParent(el: HTMLElement): HTMLElement {
  let cur = el.parentElement;
  while (cur) {
    const oy = getComputedStyle(cur).overflowY;
    if (oy === "auto" || oy === "scroll") return cur;
    cur = cur.parentElement;
  }
  return (document.scrollingElement as HTMLElement | null) ?? document.documentElement;
}

function findActiveTableNode(state: Editor["state"]): ActiveTableInfo | null {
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

function findActiveTableElement(editor: Editor): HTMLTableElement | null {
  if (editor.isDestroyed) return null;
  const sel = editor.state.selection;
  let tableEl: HTMLTableElement | null = null;
  if (isCellSelection(sel)) {
    const cellDom =
      editor.view.nodeDOM(sel.$anchorCell.pos) ?? editor.view.nodeDOM(sel.$headCell.pos);
    if (cellDom instanceof HTMLElement) {
      tableEl = cellDom.closest("table");
    }
  }
  if (!tableEl) {
    try {
      const { node } = editor.view.domAtPos(sel.from);
      const el = node instanceof HTMLElement ? node : node.parentElement;
      tableEl = el?.closest("table") ?? null;
    } catch {
      tableEl = null;
    }
  }
  if (!tableEl || !editor.view.dom.contains(tableEl)) return null;
  if (tableEl.closest('[data-type="inline-database"]')) return null;
  return tableEl;
}

function getRowIndexAtPos($pos: ResolvedPos, tableDepth: number): number | null {
  if ($pos.depth < tableDepth + 1) return null;
  return $pos.index(tableDepth);
}

function sameGeom(a: TableGeom | null, b: TableGeom | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    Math.abs(a.top - b.top) < 0.5 &&
    Math.abs(a.bottom - b.bottom) < 0.5 &&
    Math.abs(a.left - b.left) < 0.5 &&
    Math.abs(a.right - b.right) < 0.5 &&
    Math.abs(a.width - b.width) < 0.5 &&
    Math.abs(a.height - b.height) < 0.5 &&
    Math.abs(a.toolbarTop - b.toolbarTop) < 0.5 &&
    Math.abs(a.toolbarLeft - b.toolbarLeft) < 0.5 &&
    a.dockBelow === b.dockBelow &&
    a.popoverUp === b.popoverUp &&
    a.showRightAdd === b.showRightAdd &&
    a.tableKey === b.tableKey
  );
}

/**
 * 表格专属浮动控制条与边缘 + 增行/增列栏：
 * - 浮动工具条：行/列操作菜单、单元格对齐、填充色、合并/拆分、删除表格
 * - 自动检测首行 BubbleToolbar 避让（首行有文字选区或单元格选区时平滑停靠到底部 + 栏下方）
 * - 边缘 + 栏：底部新增一行 / 右侧新增一列（窄屏或横向滚动时自动隐藏右侧 + 栏）
 */
export function TableControls({ editor, containerRef, readOnly = false }: TableControlsProps) {
  const [, setTick] = useState(0);
  const [geom, setGeom] = useState<TableGeom | null>(null);
  const [openMenu, setOpenMenu] = useState<OpenMenu>(null);

  const toolbarRef = useRef<HTMLDivElement>(null);
  const activeTableElRef = useRef<HTMLTableElement | null>(null);
  const activeWrapperElRef = useRef<HTMLElement | null>(null);
  const tableKeyRef = useRef(0);
  const geomRef = useRef<TableGeom | null>(null);
  geomRef.current = geom;

  const preventFocusLoss = useCallback((e: MouseEvent) => {
    e.preventDefault();
  }, []);

  const measure = useCallback((): { geom: TableGeom | null; tableEl: HTMLTableElement | null } => {
    if (readOnly || editor.isDestroyed || !editor.isEditable || !editor.isActive("table")) {
      return { geom: null, tableEl: null };
    }
    const container = containerRef.current;
    if (!container) return { geom: null, tableEl: null };

    const tableEl = findActiveTableElement(editor);
    const tableInfo = findActiveTableNode(editor.state);
    if (!tableEl || !tableInfo) return { geom: null, tableEl: null };

    const tableRect = tableEl.getBoundingClientRect();
    if (tableRect.width <= 0 || tableRect.height <= 0) {
      return { geom: null, tableEl };
    }

    const containerRect = container.getBoundingClientRect();
    const wrapperEl = tableEl.closest<HTMLElement>(".tableWrapper");
    const wrapperRect = wrapperEl?.getBoundingClientRect() ?? null;
    const scroller = scrollParent(container);
    const scrollerRect = scroller.getBoundingClientRect();

    // 可见水平边界：被 .tableWrapper 横向裁切时紧贴可见区域
    const visLeftClient = wrapperRect ? Math.max(tableRect.left, wrapperRect.left) : tableRect.left;
    const visRightClient = wrapperRect
      ? Math.min(tableRect.right, wrapperRect.right)
      : tableRect.right;
    const visWidth = Math.max(0, visRightClient - visLeftClient);
    if (visWidth <= 0) return { geom: null, tableEl };

    const top = tableRect.top - containerRect.top + container.scrollTop;
    const bottom = tableRect.bottom - containerRect.top + container.scrollTop;
    const left = visLeftClient - containerRect.left + container.scrollLeft;
    const right = visRightClient - containerRect.left + container.scrollLeft;
    const height = tableRect.height;

    // 检测 BubbleToolbar 是否会浮在表格顶部区域，避免重叠
    const sel = editor.state.selection;
    const inCellSel = isCellSelection(sel);
    const inTextBubble =
      !inCellSel &&
      isTextSelection(sel) &&
      !sel.empty &&
      editor.state.doc.textBetween(sel.from, sel.to).length > 0 &&
      !editor.isActive("codeBlock");

    let bubbleNearTop = false;
    if (inCellSel) {
      const r1 = getRowIndexAtPos(sel.$anchorCell, tableInfo.depth);
      const r2 = getRowIndexAtPos(sel.$headCell, tableInfo.depth);
      const inFirstRow = r1 === 0 || r2 === 0;
      let selTopClient: number | null = null;
      const anchorDom = editor.view.nodeDOM(sel.$anchorCell.pos);
      const headDom = editor.view.nodeDOM(sel.$headCell.pos);
      if (anchorDom instanceof HTMLElement && headDom instanceof HTMLElement) {
        selTopClient = Math.min(
          anchorDom.getBoundingClientRect().top,
          headDom.getBoundingClientRect().top,
        );
      }
      bubbleNearTop =
        inFirstRow ||
        (selTopClient !== null && selTopClient - tableRect.top <= BUBBLE_TOP_THRESHOLD);
    } else if (inTextBubble) {
      const r1 = getRowIndexAtPos(sel.$from, tableInfo.depth);
      const r2 = getRowIndexAtPos(sel.$to, tableInfo.depth);
      const inFirstRow = r1 === 0 || r2 === 0;
      let selTopClient: number | null = null;
      try {
        const c1 = editor.view.coordsAtPos(sel.from);
        const c2 = editor.view.coordsAtPos(sel.to);
        selTopClient = Math.min(c1.top, c2.top);
      } catch {
        selTopClient = null;
      }
      bubbleNearTop =
        inFirstRow ||
        (selTopClient !== null && selTopClient - tableRect.top <= BUBBLE_TOP_THRESHOLD);
    }

    const topViewportClearance = tableRect.top - Math.max(0, scrollerRect.top);
    const dockBelow = bubbleNearTop || topViewportClearance < TOOLBAR_OFFSET_TOP;

    const toolbarTop = dockBelow
      ? bottom + TOOLBAR_OFFSET_BOTTOM
      : top >= TOOLBAR_OFFSET_TOP + 4
        ? Math.max(4, top - TOOLBAR_OFFSET_TOP)
        : top - TOOLBAR_OFFSET_TOP;

    const containerOx = getComputedStyle(container).overflowX;
    const containerClipsX =
      containerOx === "hidden" ||
      containerOx === "auto" ||
      containerOx === "scroll" ||
      containerOx === "clip";
    const colEl = tableEl.closest<HTMLElement>('[data-type="column"]');
    const nextColEl =
      colEl?.nextElementSibling instanceof HTMLElement ? colEl.nextElementSibling : null;

    const viewportRight = Math.min(
      window.innerWidth,
      scrollerRect.right,
      containerClipsX ? containerRect.right : Infinity,
    );
    const rightBoundClient = nextColEl
      ? Math.min(viewportRight, nextColEl.getBoundingClientRect().left)
      : viewportRight;

    const toolbarW = toolbarRef.current?.offsetWidth || 380;
    const minLeftClient = Math.max(8, scrollerRect.left + 8);
    const maxLeftClient = Math.max(minLeftClient, viewportRight - 8 - toolbarW);
    const clampedLeftClient = Math.min(Math.max(visLeftClient, minLeftClient), maxLeftClient);
    const toolbarLeft = clampedLeftClient - containerRect.left + container.scrollLeft;

    const wrapperScrollsX = Boolean(wrapperEl && wrapperEl.scrollWidth > wrapperEl.clientWidth + 2);
    const showRightAdd =
      !wrapperScrollsX &&
      height >= 24 &&
      visRightClient + EDGE_GAP + EDGE_SIZE <= rightBoundClient - 4;

    const toolbarClientBottom =
      containerRect.top - container.scrollTop + toolbarTop + TOOLBAR_HEIGHT_EST;
    const viewportBottom = Math.min(window.innerHeight, scrollerRect.bottom);
    const popoverUp = viewportBottom - toolbarClientBottom < 220 && toolbarClientBottom > 240;

    const tableChanged = tableEl !== activeTableElRef.current;
    if (tableChanged) {
      tableKeyRef.current += 1;
    }
    const prev = geomRef.current;
    const animateDock = Boolean(prev && prev.tableKey === tableKeyRef.current);

    return {
      tableEl,
      geom: {
        top,
        bottom,
        left,
        right,
        width: visWidth,
        height,
        toolbarTop,
        toolbarLeft,
        dockBelow,
        popoverUp,
        showRightAdd,
        tableKey: tableKeyRef.current,
        animateDock,
      },
    };
  }, [editor, containerRef, readOnly]);

  // 订阅编辑器状态、表格尺寸变化、视口缩放与横向滚动
  useEffect(() => {
    if (readOnly || editor.isDestroyed) {
      activeTableElRef.current = null;
      activeWrapperElRef.current = null;
      setGeom(null);
      setOpenMenu(null);
      return;
    }

    const container = containerRef.current;
    const scroller = container ? scrollParent(container) : null;
    let rafId = 0;
    let resizeObserver: ResizeObserver | null = null;
    let detachWrapperScroll: (() => void) | null = null;

    const detachObservers = () => {
      resizeObserver?.disconnect();
      resizeObserver = null;
      detachWrapperScroll?.();
      detachWrapperScroll = null;
      activeTableElRef.current = null;
      activeWrapperElRef.current = null;
    };

    const syncNow = () => {
      const { geom: nextGeom, tableEl } = measure();
      const wrapperEl = tableEl?.closest<HTMLElement>(".tableWrapper") ?? null;

      if (tableEl !== activeTableElRef.current || wrapperEl !== activeWrapperElRef.current) {
        detachObservers();
        activeTableElRef.current = tableEl;
        activeWrapperElRef.current = wrapperEl;
        if (tableEl && typeof ResizeObserver !== "undefined") {
          resizeObserver = new ResizeObserver(scheduleSync);
          resizeObserver.observe(tableEl);
          if (wrapperEl) resizeObserver.observe(wrapperEl);
          if (containerRef.current) resizeObserver.observe(containerRef.current);
        }
        if (wrapperEl) {
          wrapperEl.addEventListener("scroll", scheduleSync, { passive: true });
          detachWrapperScroll = () => wrapperEl.removeEventListener("scroll", scheduleSync);
        }
      }

      if (!nextGeom) {
        setOpenMenu(null);
      }
      setGeom((prev) => (sameGeom(prev, nextGeom) ? prev : nextGeom));
    };

    const scheduleSync = () => {
      if (rafId) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = 0;
        syncNow();
      });
    };

    const onSelectionUpdate = () => {
      setTick((n) => n + 1);
      syncNow();
    };

    const onTransaction = ({
      transaction,
    }: {
      transaction: { docChanged: boolean; selectionSet: boolean };
    }) => {
      if (transaction.docChanged || transaction.selectionSet) {
        setTick((n) => n + 1);
        scheduleSync();
      }
    };

    syncNow();
    editor.on("selectionUpdate", onSelectionUpdate);
    editor.on("transaction", onTransaction);
    window.addEventListener("resize", scheduleSync);
    scroller?.addEventListener("scroll", scheduleSync, { passive: true });

    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      detachObservers();
      editor.off("selectionUpdate", onSelectionUpdate);
      editor.off("transaction", onTransaction);
      window.removeEventListener("resize", scheduleSync);
      scroller?.removeEventListener("scroll", scheduleSync);
    };
  }, [editor, containerRef, readOnly, measure]);

  // 首次挂出工具条后用真实宽度复测一次，避免窄屏右边界估算偏差
  const hasGeom = geom !== null;
  useEffect(() => {
    if (!hasGeom) return;
    const id = window.requestAnimationFrame(() => {
      const { geom: next } = measure();
      setGeom((prev) => (sameGeom(prev, next) ? prev : next));
    });
    return () => window.cancelAnimationFrame(id);
  }, [hasGeom, measure]);

  // 点击外部或按 Escape 收起子菜单
  useEffect(() => {
    if (!openMenu) return;
    const onPointerDown = (e: PointerEvent) => {
      if (!toolbarRef.current?.contains(e.target as Node)) {
        setOpenMenu(null);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        setOpenMenu(null);
        if (!editor.isDestroyed) editor.commands.focus();
      }
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [openMenu, editor]);

  const focusCellAt = useCallback(
    (tableInfo: ActiveTableInfo, relCellPos: number) => {
      const cellPos = tableInfo.start + relCellPos;
      const cellNode = tableInfo.node.nodeAt(relCellPos);
      const cellEnd = cellPos + (cellNode?.nodeSize ?? 2);
      const targetSel = TextSelection.near(editor.state.doc.resolve(cellPos + 1), 1);
      if (targetSel.from > cellPos && targetSel.from < cellEnd) {
        editor.commands.setTextSelection(targetSel.from);
      } else {
        editor.commands.setCellSelection({ anchorCell: cellPos, headCell: cellPos });
      }
    },
    [editor],
  );

  // 底部 + 栏：始终定位到表格最后一行末尾格再追加一行
  const appendRowAtEnd = useCallback(() => {
    if (editor.isDestroyed) return;
    const tableInfo = findActiveTableNode(editor.state);
    if (!tableInfo) return;
    const map = TableMap.get(tableInfo.node);
    if (map.height === 0 || map.width === 0) return;
    const lastRowCells = map.cellsInRect({
      left: 0,
      top: map.height - 1,
      right: map.width,
      bottom: map.height,
    });
    const relCellPos = lastRowCells[lastRowCells.length - 1];
    if (relCellPos === undefined) return;
    setOpenMenu(null);
    // 先提交选区位移，确保 prosemirror-tables 的 addRowAfter 读到最新末行位置
    focusCellAt(tableInfo, relCellPos);
    editor.chain().focus().addRowAfter().run();
  }, [editor, focusCellAt]);

  // 右侧 + 栏：始终定位到首行最后一列再追加一列
  const appendColumnAtEnd = useCallback(() => {
    if (editor.isDestroyed) return;
    const tableInfo = findActiveTableNode(editor.state);
    if (!tableInfo) return;
    const map = TableMap.get(tableInfo.node);
    if (map.height === 0 || map.width === 0) return;
    const lastColCells = map.cellsInRect({
      left: map.width - 1,
      top: 0,
      right: map.width,
      bottom: 1,
    });
    const relCellPos = lastColCells[0];
    if (relCellPos === undefined) return;
    setOpenMenu(null);
    focusCellAt(tableInfo, relCellPos);
    editor.chain().focus().addColumnAfter().run();
  }, [editor, focusCellAt]);

  if (readOnly || editor.isDestroyed || !editor.isEditable || !geom || !editor.isActive("table")) {
    return null;
  }

  const tableInfo = findActiveTableNode(editor.state);
  let isHeaderRow = false;
  let isHeaderCol = false;
  if (tableInfo) {
    try {
      const map = TableMap.get(tableInfo.node);
      if (map.width > 0 && map.height > 0) {
        const firstRowCells = map.cellsInRect({ left: 0, top: 0, right: map.width, bottom: 1 });
        isHeaderRow =
          firstRowCells.length > 0 &&
          firstRowCells.every((relPos) => tableInfo.node.nodeAt(relPos)?.type.name === "tableHeader");

        const firstColCells = map.cellsInRect({ left: 0, top: 0, right: 1, bottom: map.height });
        isHeaderCol =
          firstColCells.length > 0 &&
          firstColCells.every((relPos) => tableInfo.node.nodeAt(relPos)?.type.name === "tableHeader");
      }
    } catch {
      isHeaderRow = false;
      isHeaderCol = false;
    }
  }

  const rawAlign =
    (editor.getAttributes("tableCell")["align"] as string | undefined) ||
    (editor.getAttributes("tableHeader")["align"] as string | undefined) ||
    null;
  const activeAlign: CellAlign =
    rawAlign === "center" || rawAlign === "right" ? rawAlign : "left";

  const activeBg =
    (editor.getAttributes("tableCell")["backgroundColor"] as string | undefined) ||
    (editor.getAttributes("tableHeader")["backgroundColor"] as string | undefined) ||
    null;

  const canDeleteRow = editor.can().deleteRow();
  const canDeleteCol = editor.can().deleteColumn();
  const canMergeCells = editor.can().mergeCells();
  const canSplitCell = editor.can().splitCell();

  const runTableCmd = (fn: () => void) => {
    setOpenMenu(null);
    fn();
  };

  return (
    <>
      {/* 浮动表格操作工具条 */}
      <div
        ref={toolbarRef}
        className={styles.toolbar}
        role="toolbar"
        aria-label="表格操作工具条"
        data-testid="table-toolbar"
        data-dock={geom.dockBelow ? "bottom" : "top"}
        data-animate={geom.animateDock ? "true" : undefined}
        style={{ top: geom.toolbarTop, left: geom.toolbarLeft }}
      >
        {/* 1. 行 ▾ 下拉菜单 */}
        <div className={styles.menuAnchor}>
          <button
            type="button"
            className={styles.btn}
            data-active={openMenu === "row"}
            onMouseDown={preventFocusLoss}
            onClick={() => setOpenMenu((cur) => (cur === "row" ? null : "row"))}
            title="行操作"
            aria-label="行操作"
            aria-haspopup="menu"
            aria-expanded={openMenu === "row"}
            data-testid="table-row-menu-btn"
          >
            <span>行</span>
            <ChevronDownIcon />
          </button>

          {openMenu === "row" && (
            <div
              className={`${styles.popover} ${styles.actionPopover}`}
              role="menu"
              aria-label="行操作"
              data-testid="table-row-menu"
              data-up={geom.popoverUp ? "true" : undefined}
            >
              <button
                type="button"
                role="menuitem"
                className={styles.menuItem}
                onMouseDown={preventFocusLoss}
                onClick={() => runTableCmd(() => editor.chain().focus().addRowBefore().run())}
                data-testid="table-add-row-before"
              >
                <span className={styles.menuItemIcon}><RowInsertBeforeIcon /></span>
                <span className={styles.menuItemLabel}>在上方插入行</span>
              </button>
              <button
                type="button"
                role="menuitem"
                className={styles.menuItem}
                onMouseDown={preventFocusLoss}
                onClick={() => runTableCmd(() => editor.chain().focus().addRowAfter().run())}
                data-testid="table-add-row-after"
              >
                <span className={styles.menuItemIcon}><RowInsertAfterIcon /></span>
                <span className={styles.menuItemLabel}>在下方插入行</span>
              </button>
              <button
                type="button"
                role="menuitemcheckbox"
                aria-checked={isHeaderRow}
                className={styles.menuItem}
                data-active={isHeaderRow ? "true" : undefined}
                onMouseDown={preventFocusLoss}
                onClick={() => runTableCmd(() => editor.chain().focus().toggleHeaderRow().run())}
                data-testid="table-toggle-header-row"
              >
                <span className={styles.menuItemIcon}><HeaderRowIcon /></span>
                <span className={styles.menuItemLabel}>标题行</span>
                {isHeaderRow && <span className={styles.check} aria-hidden>✓</span>}
              </button>
              <div className={styles.menuDivider} />
              <button
                type="button"
                role="menuitem"
                className={`${styles.menuItem} ${styles.menuItemDanger}`}
                disabled={!canDeleteRow}
                onMouseDown={preventFocusLoss}
                onClick={() => {
                  if (!canDeleteRow) return;
                  runTableCmd(() => editor.chain().focus().deleteRow().run());
                }}
                data-testid="table-delete-row"
              >
                <span className={styles.menuItemIcon}><TrashIcon /></span>
                <span className={styles.menuItemLabel}>删除当前行</span>
              </button>
            </div>
          )}
        </div>

        {/* 2. 列 ▾ 下拉菜单 */}
        <div className={styles.menuAnchor}>
          <button
            type="button"
            className={styles.btn}
            data-active={openMenu === "col"}
            onMouseDown={preventFocusLoss}
            onClick={() => setOpenMenu((cur) => (cur === "col" ? null : "col"))}
            title="列操作"
            aria-label="列操作"
            aria-haspopup="menu"
            aria-expanded={openMenu === "col"}
            data-testid="table-col-menu-btn"
          >
            <span>列</span>
            <ChevronDownIcon />
          </button>

          {openMenu === "col" && (
            <div
              className={`${styles.popover} ${styles.actionPopover}`}
              role="menu"
              aria-label="列操作"
              data-testid="table-col-menu"
              data-up={geom.popoverUp ? "true" : undefined}
            >
              <button
                type="button"
                role="menuitem"
                className={styles.menuItem}
                onMouseDown={preventFocusLoss}
                onClick={() => runTableCmd(() => editor.chain().focus().addColumnBefore().run())}
                data-testid="table-add-col-before"
              >
                <span className={styles.menuItemIcon}><ColInsertBeforeIcon /></span>
                <span className={styles.menuItemLabel}>在左侧插入列</span>
              </button>
              <button
                type="button"
                role="menuitem"
                className={styles.menuItem}
                onMouseDown={preventFocusLoss}
                onClick={() => runTableCmd(() => editor.chain().focus().addColumnAfter().run())}
                data-testid="table-add-col-after"
              >
                <span className={styles.menuItemIcon}><ColInsertAfterIcon /></span>
                <span className={styles.menuItemLabel}>在右侧插入列</span>
              </button>
              <button
                type="button"
                role="menuitemcheckbox"
                aria-checked={isHeaderCol}
                className={styles.menuItem}
                data-active={isHeaderCol ? "true" : undefined}
                onMouseDown={preventFocusLoss}
                onClick={() => runTableCmd(() => editor.chain().focus().toggleHeaderColumn().run())}
                data-testid="table-toggle-header-col"
              >
                <span className={styles.menuItemIcon}><HeaderColIcon /></span>
                <span className={styles.menuItemLabel}>标题列</span>
                {isHeaderCol && <span className={styles.check} aria-hidden>✓</span>}
              </button>
              <div className={styles.menuDivider} />
              <button
                type="button"
                role="menuitem"
                className={`${styles.menuItem} ${styles.menuItemDanger}`}
                disabled={!canDeleteCol}
                onMouseDown={preventFocusLoss}
                onClick={() => {
                  if (!canDeleteCol) return;
                  runTableCmd(() => editor.chain().focus().deleteColumn().run());
                }}
                data-testid="table-delete-col"
              >
                <span className={styles.menuItemIcon}><TrashIcon /></span>
                <span className={styles.menuItemLabel}>删除当前列</span>
              </button>
            </div>
          )}
        </div>

        <span className={styles.divider} aria-hidden />

        {/* 3. 对齐方式 */}
        <button
          type="button"
          className={styles.iconBtn}
          data-active={activeAlign === "left"}
          onMouseDown={preventFocusLoss}
          onClick={() => runTableCmd(() => applyCellAttribute(editor, "align", "left"))}
          title="左对齐"
          aria-label="左对齐"
          data-testid="table-align-left"
        >
          <AlignLeftIcon />
        </button>
        <button
          type="button"
          className={styles.iconBtn}
          data-active={activeAlign === "center"}
          onMouseDown={preventFocusLoss}
          onClick={() => runTableCmd(() => applyCellAttribute(editor, "align", "center"))}
          title="居中"
          aria-label="居中"
          data-testid="table-align-center"
        >
          <AlignCenterIcon />
        </button>
        <button
          type="button"
          className={styles.iconBtn}
          data-active={activeAlign === "right"}
          onMouseDown={preventFocusLoss}
          onClick={() => runTableCmd(() => applyCellAttribute(editor, "align", "right"))}
          title="右对齐"
          aria-label="右对齐"
          data-testid="table-align-right"
        >
          <AlignRightIcon />
        </button>

        {/* 4. 单元格填充色 */}
        <div className={styles.menuAnchor}>
          <button
            type="button"
            className={styles.btn}
            data-active={openMenu === "bg" || Boolean(activeBg)}
            onMouseDown={preventFocusLoss}
            onClick={() => setOpenMenu((cur) => (cur === "bg" ? null : "bg"))}
            title="单元格背景色"
            aria-label="单元格背景色"
            aria-haspopup="menu"
            aria-expanded={openMenu === "bg"}
            data-testid="table-bg-btn"
          >
            <span
              className={styles.bgIndicator}
              style={{ background: activeBg ?? "var(--paper)" }}
              aria-hidden
            />
            <ChevronDownIcon />
          </button>

          {openMenu === "bg" && (
            <div
              className={`${styles.popover} ${styles.bgPopover}`}
              role="menu"
              aria-label="单元格背景色"
              data-testid="table-bg-menu"
              data-up={geom.popoverUp ? "true" : undefined}
            >
              <div className={styles.sectionTitle}>单元格背景</div>
              <div className={styles.swatchGrid}>
                {NOTION_BG_COLORS.map((opt) => {
                  const active = opt.value === null ? !activeBg : activeBg === opt.value;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      role="menuitemradio"
                      aria-checked={active}
                      className={styles.swatchItem}
                      data-active={active ? "true" : undefined}
                      data-bg-color={opt.id}
                      title={opt.label}
                      aria-label={opt.label}
                      onMouseDown={preventFocusLoss}
                      onClick={() =>
                        runTableCmd(() => applyCellAttribute(editor, "backgroundColor", opt.value))
                      }
                    >
                      <span
                        className={styles.swatchChip}
                        style={{
                          background: opt.preview === "transparent" ? "var(--paper)" : opt.preview,
                        }}
                        aria-hidden
                      />
                      <span className={styles.swatchLabel}>{opt.label}</span>
                      {active && <span className={styles.check} aria-hidden>✓</span>}
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </div>

        <span className={styles.divider} aria-hidden />

        {/* 5. 合并 / 拆分单元格 */}
        <button
          type="button"
          className={styles.btn}
          disabled={!canMergeCells}
          onMouseDown={preventFocusLoss}
          onClick={() => {
            if (!canMergeCells) return;
            runTableCmd(() => editor.chain().focus().mergeCells().run());
          }}
          title="合并选中的单元格"
          aria-label="合并选中的单元格"
          data-testid="table-merge-cells"
        >
          合并
        </button>
        <button
          type="button"
          className={styles.btn}
          disabled={!canSplitCell}
          onMouseDown={preventFocusLoss}
          onClick={() => {
            if (!canSplitCell) return;
            runTableCmd(() => editor.chain().focus().splitCell().run());
          }}
          title="拆分合并的单元格"
          aria-label="拆分合并的单元格"
          data-testid="table-split-cell"
        >
          拆分
        </button>

        <span className={styles.divider} aria-hidden />

        {/* 6. 删除整个表格 */}
        <button
          type="button"
          className={`${styles.iconBtn} ${styles.iconBtnDanger}`}
          onMouseDown={preventFocusLoss}
          onClick={() => runTableCmd(() => editor.chain().focus().deleteTable().run())}
          title="删除整个表格"
          aria-label="删除整个表格"
          data-testid="table-delete-btn"
        >
          <TrashIcon />
        </button>
      </div>

      {/* 底部边缘 + 增行栏 */}
      <button
        type="button"
        className={styles.edgeAdd}
        style={{
          top: geom.bottom + EDGE_GAP,
          left: geom.left,
          width: geom.width,
          height: EDGE_SIZE,
        }}
        onMouseDown={preventFocusLoss}
        onClick={appendRowAtEnd}
        title="底部新增一行"
        aria-label="在表格底部新增一行"
        data-testid="table-add-row-end"
      >
        <PlusIcon />
      </button>

      {/* 右侧边缘 + 增列栏（溢出或窄屏横向滚动时隐藏） */}
      {geom.showRightAdd && (
        <button
          type="button"
          className={styles.edgeAdd}
          style={{
            top: geom.top,
            left: geom.right + EDGE_GAP,
            width: EDGE_SIZE,
            height: geom.height,
          }}
          onMouseDown={preventFocusLoss}
          onClick={appendColumnAtEnd}
          title="右侧新增一列"
          aria-label="在表格右侧新增一列"
          data-testid="table-add-col-end"
        >
          <PlusIcon />
        </button>
      )}
    </>
  );
}

export default TableControls;

function ChevronDownIcon() {
  return (
    <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <polyline points="6 9 12 15 18 9" />
    </svg>
  );
}

function PlusIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden>
      <line x1="12" y1="5" x2="12" y2="19" />
      <line x1="5" y1="12" x2="19" y2="12" />
    </svg>
  );
}

function AlignLeftIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <line x1="3" y1="6" x2="21" y2="6" />
      <line x1="3" y1="12" x2="15" y2="12" />
      <line x1="3" y1="18" x2="18" y2="18" />
    </svg>
  );
}

function AlignCenterIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <line x1="3" y1="6" x2="21" y2="6" />
      <line x1="6" y1="12" x2="18" y2="12" />
      <line x1="4" y1="18" x2="20" y2="18" />
    </svg>
  );
}

function AlignRightIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <line x1="3" y1="6" x2="21" y2="6" />
      <line x1="9" y1="12" x2="21" y2="12" />
      <line x1="6" y1="18" x2="21" y2="18" />
    </svg>
  );
}

function TrashIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M3 6h18" />
      <path d="M8 6V4h8v2" />
      <path d="M6 6l1 14h10l1-14" />
    </svg>
  );
}

function RowInsertBeforeIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <rect x="3" y="13" width="18" height="7" rx="1.5" />
      <line x1="12" y1="4" x2="12" y2="10" />
      <line x1="9" y1="7" x2="15" y2="7" />
    </svg>
  );
}

function RowInsertAfterIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <rect x="3" y="4" width="18" height="7" rx="1.5" />
      <line x1="12" y1="14" x2="12" y2="20" />
      <line x1="9" y1="17" x2="15" y2="17" />
    </svg>
  );
}

function HeaderRowIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <line x1="3" y1="10" x2="21" y2="10" />
      <line x1="9" y1="10" x2="9" y2="20" />
      <line x1="15" y1="10" x2="15" y2="20" />
    </svg>
  );
}

function ColInsertBeforeIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <rect x="13" y="3" width="7" height="18" rx="1.5" />
      <line x1="7" y1="9" x2="7" y2="15" />
      <line x1="4" y1="12" x2="10" y2="12" />
    </svg>
  );
}

function ColInsertAfterIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <rect x="4" y="3" width="7" height="18" rx="1.5" />
      <line x1="17" y1="9" x2="17" y2="15" />
      <line x1="14" y1="12" x2="20" y2="12" />
    </svg>
  );
}

function HeaderColIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <line x1="9" y1="4" x2="9" y2="20" />
      <line x1="9" y1="10" x2="21" y2="10" />
      <line x1="9" y1="15" x2="21" y2="15" />
    </svg>
  );
}
