import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { callOp } from "../../lib/api.ts";
import { UNTITLED_PAGE_LABEL } from "../../lib/domain-labels.ts";
import { EmptyState } from '@syno/ui';
import styles from "./KanbanView.module.css";
import collectionStyles from "./CollectionPane.module.css";
import { RecordTagBadges } from "./RecordTags.tsx";
import type { Field, RecordRow } from "./RecordPeek.tsx";
import { LazyRecordPeek } from "./LazyRecordPeek.tsx";
import { StatusPill, Tag, formatDate, tagColor, type TagColor } from "./PropertyCells.tsx";
import { matchPrincipal, type CollectionPrincipal } from "./TableCell.tsx";
import { usePeekExclusion } from "./usePeekExclusion.ts";
import { useCollectionQuery } from "./useCollectionQuery.ts";
import type { ViewQueryProps } from "./CollectionPane.tsx";
import { PaginationFooter } from "./PaginationFooter.tsx";
import {
  STATUS_GROUPS,
  appendOption,
  formatDateValue,
  getOptionLabels,
  getPrimaryFieldId,
  isDateObject,
  normalizeOptions,
  type NormalizedOption,
  NEW_RECORD_LABEL,
  recordDisplayTitle,
} from "./optionUtils.ts";

interface Props extends ViewQueryProps {
  collectionId: string;
  token: string;
  principals: CollectionPrincipal[];
  /** 新建或删除记录后通知外层 */
  onRecordsChanged?: () => void;
  /** 自增信号：审计面板打开到 1 时清掉 Side Peek */
  peekCloseSignal?: number;
  /** Side Peek 开关时通知外层 */
  onPeekChange?: (open: boolean) => void;
  /** 由 CollectionPane 单行工具栏「分组」统一控制的分组字段（优先 status，其次 select） */
  groupField: string | null;
  onGroupFieldChange?: (fieldId: string | null) => void;
  hideEmpty?: boolean;
}

interface KanbanColumnData {
  id: string;
  label: string;
  value: string | null;
  tone: TagColor | "none";
  records: RecordRow[];
  isCollapsed: boolean;
}

const EDGE = 64; // 离边缘多近开始自动滚动
const MAX_SPEED = 16; // 每 16ms 的像素数
const LONG_PRESS_MS = 400;
const LONG_PRESS_SLOP = 8;

function edgeSpeed(pos: number, start: number, end: number): number {
  if (pos < start + EDGE) return -Math.ceil(Math.min(1, (start + EDGE - pos) / EDGE) * MAX_SPEED);
  if (pos > end - EDGE) return Math.ceil(Math.min(1, (pos - (end - EDGE)) / EDGE) * MAX_SPEED);
  return 0;
}

function scrollParent(el: HTMLElement): HTMLElement {
  for (let p = el.parentElement; p; p = p.parentElement) {
    const o = getComputedStyle(p).overflowY;
    if ((o === "auto" || o === "scroll") && p.scrollHeight > p.clientHeight) return p;
  }
  return (document.scrollingElement as HTMLElement | null) ?? document.documentElement;
}

function colOrderKey(collectionId: string, groupField: string): string {
  return `syno:kanban-col-order:${collectionId}:${groupField}`;
}

function loadColOrder(collectionId: string, groupField: string | null): string[] {
  if (!groupField) return [];
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(colOrderKey(collectionId, groupField)) ?? "[]");
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function applyOrder<T extends { id: string }>(cols: T[], order: string[]): T[] {
  if (order.length === 0) return cols;
  const rank = new Map(order.map((id, i) => [id, i]));
  return cols
    .map((c, i) => ({ c, i }))
    .sort((a, b) => (rank.get(a.c.id) ?? order.length + a.i) - (rank.get(b.c.id) ?? order.length + b.i))
    .map(({ c }) => c);
}

/** 弹层点外部或按 Esc 关闭；点自己的触发按钮交给按钮切换，避免关了又开 */
function useDismiss(open: boolean, ref: React.RefObject<HTMLElement | null>, anchorId: string, onClose: () => void) {
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      const t = e.target as HTMLElement;
      if (ref.current?.contains(t)) return;
      if (t.closest(`[data-kb-anchor="${anchorId}"]`)) return;
      onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    document.addEventListener("pointerdown", onDown, true);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("pointerdown", onDown, true);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [open, ref, anchorId, onClose]);
}

/**
 * 看板视图（09 / 12 实测校准）：
 * 按单选字段分组显示 196 宽列与 180 宽卡片，接入外层筛选与排序条件条。
 */
export default function KanbanView({
  collectionId,
  token,
  principals,
  onRecordsChanged,
  peekCloseSignal,
  onPeekChange,
  filters,
  fixedFilters,
  initialFields,
  filterCombinator = "and",
  sorts,
  visibleFields,
  onFilters,
  onFields,
  searchQuery,
  createdEvent,
  schemaVersion,
  onOpenRecordFullPage,
  onDispatchAgent,
  groupField: groupFieldProp,
  hideEmpty = false,
}: Props) {
  const {
    fields: allFields, setFields: setAllFields, rows: records, setRows: setRecords, total, setTotal, nextCursor,
    loading, loadingMore, error, setError, relationTitles, mergeRelationTitles, refreshAfterCreate, queryFilters, loadMore,
  } = useCollectionQuery({ collectionId, token, filters, filterCombinator, sorts, schemaVersion, onFields, fixedFilters, initialFields });
  const fields = useMemo(() => {
    if (visibleFields && visibleFields.length > 0) {
      const set = new Set(visibleFields);
      const picked = allFields.filter((f) => set.has(f.id));
      if (picked.length > 0) return picked;
    }
    return allFields.filter((f) => !f.hidden);
  }, [allFields, visibleFields]);
  const [draggedCard, setDraggedCard] = useState<string | null>(null);
  const [collapsedColumns, setCollapsedColumns] = useState<Set<string>>(new Set());
  const [notice, setNotice] = useState<string | null>(null);
  const [peekId, setPeekId] = useState<string | null>(null);
  const closePeek = useCallback(() => setPeekId(null), []);
  usePeekExclusion({
    peekOpen: peekId !== null,
    onPeekChange,
    peekCloseSignal,
    closePeek,
  });
  const [editingCardId, setEditingCardId] = useState<string | null>(null);
  const [creatingCol, setCreatingCol] = useState<string | null>(null);

  const [addingGroup, setAddingGroup] = useState(false);
  const [justAddedGroups, setJustAddedGroups] = useState<Set<string>>(new Set());

  const addGroupRef = useRef<HTMLDivElement>(null);
  const lastCreatedSeqRef = useRef(0);
  const closeAddGroup = useCallback(() => setAddingGroup(false), []);
  useDismiss(addingGroup, addGroupRef, "kb-add-group", closeAddGroup);

  // 优先按 status 字段分组，其次 select，与 CollectionPane 工具栏「分组」联动
  const groupableFields = useMemo(() => {
    const statusList = allFields.filter((f) => !f.hidden && f.type === "status");
    const selectList = allFields.filter((f) => !f.hidden && f.type === "select");
    return [...statusList, ...selectList];
  }, [allFields]);

  const groupField = useMemo(() => {
    if (groupFieldProp && groupableFields.some((f) => f.id === groupFieldProp)) {
      return groupFieldProp;
    }
    return groupableFields[0]?.id ?? allFields.find((f) => f.type === "status" || f.type === "select")?.id ?? null;
  }, [groupFieldProp, groupableFields, allFields]);

  const [colOrder, setColOrder] = useState<string[]>([]);
  useEffect(() => {
    setColOrder(loadColOrder(collectionId, groupField));
  }, [collectionId, groupField]);

  function saveColOrder(next: string[]) {
    setColOrder(next);
    if (!groupField) return;
    try {
      if (next.length > 0) localStorage.setItem(colOrderKey(collectionId, groupField), JSON.stringify(next));
      else localStorage.removeItem(colOrderKey(collectionId, groupField));
    } catch { /* 存储不可用不影响当次排序 */ }
  }

  // 响应工具栏「新建 ▾」创建的记录
  useEffect(() => {
    if (!createdEvent || createdEvent.seq === lastCreatedSeqRef.current) return;
    lastCreatedSeqRef.current = createdEvent.seq;
    void refreshAfterCreate();
    if (createdEvent.fromTemplate) {
      setPeekId(createdEvent.record.id);
    }
  }, [createdEvent, refreshAfterCreate]);

  const updateFieldOptions = useCallback(
    async (fieldId: string, nextOptions: NormalizedOption[]) => {
      try {
        const data = await callOp<{ fields: Field[] }>(
          "collection.updateSchema",
          {
            collectionId,
            fields: allFields.map((f) => (f.id === fieldId ? { ...f, options: nextOptions } : f)),
          },
          token,
        );
        setAllFields(data.fields);
        onFields(data.fields);
      } catch (err) {
        setNotice(err instanceof Error ? err.message : "更新选项失败");
      }
    },
    [allFields, collectionId, onFields, token],
  );

  // 本地搜索过滤：由 CollectionPane 单行工具栏搜索框驱动
  const visibleRecords = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return records;
    return records.filter((r) => {
      if (recordDisplayTitle(r).toLowerCase().includes(q)) return true;
      return fields.some((f) => {
        const v = r.props[f.id];
        if (v === undefined || v === null) return false;
        if (isDateObject(v)) return formatDateValue(v).toLowerCase().includes(q);
        if (Array.isArray(v)) return v.some((x) => String(x).toLowerCase().includes(q));
        return String(v).toLowerCase().includes(q);
      });
    });
  }, [records, fields, searchQuery]);

  const groupFieldObj = useMemo(
    () =>
      allFields.find((f) => f.id === groupField && (f.type === "status" || f.type === "select")) ??
      null,
    [allFields, groupField],
  );

  const titleFieldId = useMemo(() => getPrimaryFieldId(allFields), [allFields]);

  // 构建看板列：支持 status（按三阶段分组顺序）与 select（按选项顺序），兼容 OptionItem 对象与字符串
  const rawColumns = useMemo((): KanbanColumnData[] => {
    if (!groupFieldObj || !groupField) return [];
    const isStatus = groupFieldObj.type === "status";
    const normalized = normalizeOptions(groupFieldObj.options, isStatus);
    const ordered = isStatus
      ? [...normalized].sort(
          (a, b) =>
            STATUS_GROUPS.indexOf(a.group ?? "in_progress") -
            STATUS_GROUPS.indexOf(b.group ?? "in_progress"),
        )
      : normalized;
    const labelSet = new Set(ordered.map((o) => o.label));
    const out: KanbanColumnData[] = [];

    const ungrouped = visibleRecords.filter((r) => {
      const val = r.props[groupField];
      return typeof val !== "string" || !labelSet.has(val);
    });

    const ungroupedCol: KanbanColumnData = {
      id: "__ungrouped__",
      label: `无${groupFieldObj.name}`,
      value: null,
      tone: "none",
      records: ungrouped,
      isCollapsed: collapsedColumns.has("__ungrouped__"),
    };

    if (ungrouped.length > 0) {
      out.push(ungroupedCol);
    }

    for (const opt of ordered) {
      out.push({
        id: opt.label,
        label: opt.label,
        value: opt.label,
        tone: opt.color,
        records: visibleRecords.filter((r) => r.props[groupField] === opt.label),
        isCollapsed: collapsedColumns.has(opt.label),
      });
    }

    if (ungrouped.length === 0 && draggedCard !== null) {
      out.push(ungroupedCol);
    }

    return out;
  }, [groupFieldObj, groupField, visibleRecords, draggedCard, collapsedColumns]);

  const toggleColumn = useCallback((columnId: string) => {
    setCollapsedColumns((prev) => {
      const next = new Set(prev);
      if (next.has(columnId)) next.delete(columnId);
      else next.add(columnId);
      return next;
    });
  }, []);

  const handleDragStart = useCallback((recordId: string) => {
    setDraggedCard(recordId);
  }, []);

  const handleDragEnd = useCallback(() => {
    setDraggedCard(null);
  }, []);

  const boardRef = useRef<HTMLDivElement>(null);
  const scrollSpeed = useRef({ x: 0, y: 0 });
  const scrollFrame = useRef<number | null>(null);

  const stopAutoScroll = useCallback(() => {
    scrollSpeed.current = { x: 0, y: 0 };
    if (scrollFrame.current !== null) cancelAnimationFrame(scrollFrame.current);
    scrollFrame.current = null;
  }, []);

  const updateAutoScroll = useCallback((clientX: number, clientY: number) => {
    const board = boardRef.current;
    if (!board) return;
    const x = board.scrollWidth > board.clientWidth
      ? edgeSpeed(clientX, board.getBoundingClientRect().left, board.getBoundingClientRect().right)
      : 0;
    const outer = scrollParent(board);
    const outerRect = outer === document.scrollingElement
      ? { top: 0, bottom: window.innerHeight }
      : outer.getBoundingClientRect();
    const y = outer.scrollHeight > outer.clientHeight ? edgeSpeed(clientY, outerRect.top, outerRect.bottom) : 0;
    scrollSpeed.current = { x, y };
    if ((x === 0 && y === 0) || scrollFrame.current !== null) return;
    let last = performance.now();
    const step = (now: number) => {
      const speed = scrollSpeed.current;
      if (speed.x === 0 && speed.y === 0) {
        scrollFrame.current = null;
        return;
      }
      const elapsed = Math.min(now - last, 100);
      last = now;
      board.scrollLeft += (speed.x * elapsed) / 16;
      outer.scrollTop += (speed.y * elapsed) / 16;
      scrollFrame.current = requestAnimationFrame(step);
    };
    scrollFrame.current = requestAnimationFrame(step);
  }, []);

  const handleBoardDragOver = useCallback((e: React.DragEvent) => {
    updateAutoScroll(e.clientX, e.clientY);
  }, [updateAutoScroll]);

  useEffect(() => {
    if (!draggedCard) stopAutoScroll();
  }, [draggedCard, stopAutoScroll]);

  useEffect(() => stopAutoScroll, [stopAutoScroll]);

  const [touchPointer, setTouchPointer] = useState<number | null>(null);
  const [touchOverCol, setTouchOverCol] = useState<string | null>(null);

  const handleLongPress = useCallback((recordId: string, pointerId: number) => {
    setDraggedCard(recordId);
    setTouchPointer(pointerId);
    navigator.vibrate?.(10);
  }, []);

  const handleDrop = useCallback(async (columnValue: string | null, transferId?: string) => {
    const activeId = draggedCard || transferId || null;
    if (!activeId || !groupField) return;
    const record = records.find((r) => r.id === activeId);
    if (!record) return;

    const current = record.props[groupField];
    const inOption = typeof current === "string" && getOptionLabels(groupFieldObj?.options).includes(current);
    if ((columnValue === null && !inOption) || current === columnValue) {
      setDraggedCard(null);
      return;
    }

    const recordId = activeId;
    setDraggedCard(null);
    try {
      const data = await callOp<{ record: RecordRow }>(
        "record.update",
        { recordId, values: { [groupField]: columnValue } },
        token,
      );
      setRecords((prev) => prev.map((r) => (r.id === recordId ? data.record : r)));
      setNotice(null);
    } catch (err) {
      setNotice(err instanceof Error ? err.message : "移动卡片失败");
    }
  }, [draggedCard, groupField, groupFieldObj, records, token]);

  const allColsRef = useRef<KanbanColumnData[]>([]);

  useEffect(() => {
    if (touchPointer === null) return;
    const columnAt = (x: number, y: number) =>
      (document.elementFromPoint(x, y) as HTMLElement | null)?.closest<HTMLElement>("[data-col-id]")?.dataset.colId ?? null;
    const end = () => {
      stopAutoScroll();
      setTouchPointer(null);
      setTouchOverCol(null);
    };
    const onMove = (e: PointerEvent) => {
      if (e.pointerId !== touchPointer) return;
      setTouchOverCol(columnAt(e.clientX, e.clientY));
      updateAutoScroll(e.clientX, e.clientY);
    };
    const onUp = (e: PointerEvent) => {
      if (e.pointerId !== touchPointer) return;
      const colId = columnAt(e.clientX, e.clientY);
      const col = allColsRef.current.find((c) => c.id === colId);
      end();
      if (col) void handleDrop(col.value);
      else setDraggedCard(null);
    };
    const onCancel = (e: PointerEvent) => {
      if (e.pointerId !== touchPointer) return;
      end();
      setDraggedCard(null);
    };
    const noMenu = (e: Event) => e.preventDefault();
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    window.addEventListener("contextmenu", noMenu);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      window.removeEventListener("contextmenu", noMenu);
    };
  }, [touchPointer, handleDrop, stopAutoScroll, updateAutoScroll]);

  /** 在当前分组下新建记录并进入卡片标题编辑 */
  const handleCreate = useCallback(async (colId: string, columnValue: string | null) => {
    if (creatingCol) return;
    setCreatingCol(colId);
    const values: Record<string, unknown> = {};
    if (groupField && columnValue !== null) values[groupField] = columnValue;

    try {
      const data = await callOp<{ record: RecordRow }>(
        "record.create",
        { collectionId, values },
        token,
      );
      void refreshAfterCreate();
      setCollapsedColumns((prev) => {
        if (!prev.has(colId)) return prev;
        const next = new Set(prev);
        next.delete(colId);
        return next;
      });
      setEditingCardId(data.record.id);
      setNotice(null);
      onRecordsChanged?.();
    } catch (err) {
      setNotice(err instanceof Error ? err.message : "新建记录失败");
    } finally {
      setCreatingCol(null);
    }
  }, [creatingCol, collectionId, groupField, token, onRecordsChanged]);

  /** 卡片行内改标题 */
  const handleRenameCard = useCallback(async (record: RecordRow, nextTitle: string) => {
    const trimmed = nextTitle.trim();
    setEditingCardId(null);
    if (!titleFieldId) return;
    const prevVal = typeof record.props[titleFieldId] === "string" ? String(record.props[titleFieldId]).trim() : "";
    if (trimmed === prevVal) return;
    try {
      const data = await callOp<{ record: RecordRow }>(
        "record.update",
        { recordId: record.id, values: { [titleFieldId]: trimmed } },
        token,
      );
      setRecords((prev) => prev.map((r) => (r.id === record.id ? data.record : r)));
      setNotice(null);
      onRecordsChanged?.();
    } catch (err) {
      setNotice(err instanceof Error ? err.message : "修改标题失败");
    }
  }, [titleFieldId, token, onRecordsChanged]);

  /** 删除单张卡片 */
  const handleDeleteCard = useCallback(async (recordId: string) => {
    try {
      await callOp("node.delete", { nodeId: recordId }, token);
      setRecords((prev) => prev.filter((r) => r.id !== recordId));
      setTotal((t) => Math.max(0, t - 1));
      setPeekId((cur) => (cur === recordId ? null : cur));
      setNotice(null);
      onRecordsChanged?.();
    } catch (err) {
      setNotice(err instanceof Error ? err.message : "删除记录失败");
    }
  }, [token, onRecordsChanged]);

  /** D-36：末尾「新建群组」给分组状态/单选字段追加新选项 */
  const handleAddGroup = useCallback(async (rawName: string) => {
    const name = rawName.trim();
    if (!name || !groupFieldObj || !groupField) return;
    const isStatus = groupFieldObj.type === "status";
    const normalized = normalizeOptions(groupFieldObj.options, isStatus);
    if (normalized.some((o) => o.label === name)) {
      setNotice(`群组「${name}」已存在`);
      return;
    }
    const nextOptions = appendOption(groupFieldObj.options, name, { isStatus });
    const nextFields = allFields.map((f) =>
      f.id === groupField ? { ...f, options: nextOptions } : f,
    );
    const data = await callOp<{ fields: Field[] }>(
      "collection.updateSchema",
      { collectionId, fields: nextFields },
      token,
    );
    setAllFields(data.fields);
    onFields(data.fields);
    setJustAddedGroups((prev) => new Set(prev).add(name));
    setAddingGroup(false);
    setNotice(null);
  }, [allFields, collectionId, groupField, groupFieldObj, onFields, token]);

  const allCols = applyOrder(rawColumns, colOrder);
  allColsRef.current = allCols;

  const hasSearch = searchQuery.trim() !== "";
  const hasFilter = queryFilters.length > 0;
  const shouldHideEmpty = (hideEmpty || hasSearch || hasFilter) && !draggedCard;
  const cols = shouldHideEmpty
    ? allCols.filter((c) => c.records.length > 0 || justAddedGroups.has(c.id))
    : allCols;

  function moveColumn(id: string, dir: -1 | 1) {
    const ids = allCols.map((c) => c.id);
    const visibleIds = cols.map((c) => c.id);
    const neighbor = visibleIds[visibleIds.indexOf(id) + dir];
    if (!neighbor) return;
    const a = ids.indexOf(id);
    const b = ids.indexOf(neighbor);
    if (a < 0 || b < 0) return;
    ids[a] = neighbor;
    ids[b] = id;
    saveColOrder(ids);
  }

  const flatVisibleRecords = useMemo(() => cols.flatMap((c) => c.records), [cols]);
  const peekIndex = peekId ? flatVisibleRecords.findIndex((r) => r.id === peekId) : -1;

  if (loading && allFields.length === 0) {
    return <div className={collectionStyles.skeleton} role="status" aria-label="正在加载看板" aria-busy="true" />;
  }

  if (error && allFields.length === 0) {
    return <div className={styles.error}>{error}</div>;
  }

  if (!groupField || !groupFieldObj) {
    return (
      <div className={styles.empty}>
        <p>看板视图需要至少一个「状态」或「单选」字段</p>
        <p className={styles.hint}>请先在表格视图中添加状态或单选字段</p>
      </div>
    );
  }

  return (
    <div className={styles.container} data-testid="kanban-view" data-group-field={groupField}>
      {notice && <p className={styles.notice} role="alert">{notice}</p>}

      {cols.length === 0 ? (
        <div className={styles.empty}>
          <EmptyState>{hasSearch || hasFilter ? '没有符合条件的记录' : '还没有记录'}</EmptyState>
          <div className={styles.emptyActions}>
            {hasFilter && onFilters && (
              <button type="button" className={styles.outlineBtn} onClick={() => onFilters([])}>
                清除筛选
              </button>
            )}
            <button
              type="button"
              className={styles.outlineBtn}
              onClick={() => void handleCreate(allCols[0]?.id ?? "__ungrouped__", allCols[0]?.value ?? null)}
            >
              {NEW_RECORD_LABEL}
            </button>
          </div>
        </div>
      ) : (
        <div
          ref={boardRef}
          className={styles.board}
          data-scroll-x="true"
          onDragOver={draggedCard ? handleBoardDragOver : undefined}
          onDragLeave={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) stopAutoScroll();
          }}
          onDrop={stopAutoScroll}
        >
          {cols.map((col, i) => (
            <KanbanColumn
              key={col.id}
              token={token}
              column={col}
              canMoveLeft={i > 0}
              canMoveRight={i < cols.length - 1}
              onMove={(dir) => moveColumn(col.id, dir)}
              fields={fields}
              principals={principals}
              groupField={groupField}
              titleFieldId={titleFieldId}
              draggedCard={draggedCard}
              editingCardId={editingCardId}
              creating={creatingCol === col.id}
              onDragStart={handleDragStart}
              onDragEnd={handleDragEnd}
              onDrop={handleDrop}
              touchOver={touchOverCol === col.id}
              onLongPress={handleLongPress}
              onToggle={() => toggleColumn(col.id)}
              onCreate={() => handleCreate(col.id, col.value)}
              onOpen={setPeekId}
              onStartEdit={setEditingCardId}
              onRename={handleRenameCard}
              onDeleteCard={handleDeleteCard}
            />
          ))}

          {/* D-36：末尾「新建群组」按钮（09：94×30，radius 6，14px texTer） */}
          <div className={styles.addGroupWrap}>
            <button
              type="button"
              className={styles.addGroupBtn}
              data-kb-anchor="kb-add-group"
              aria-haspopup="dialog"
              aria-expanded={addingGroup}
              onClick={() => setAddingGroup((v) => !v)}
            >
              <PlusSvg />
              <span>新建群组</span>
            </button>
            {addingGroup && (
              <AddGroupPopover
                boxRef={addGroupRef}
                onSubmit={handleAddGroup}
                onClose={closeAddGroup}
              />
            )}
          </div>
        </div>
      )}

      <PaginationFooter
        loaded={records.length}
        total={total}
        hasMore={nextCursor !== null}
        loadingMore={loadingMore}
        onLoadMore={() => void loadMore()}
      />

      {peekId && (
        <LazyRecordPeek
          record={records.find((r) => r.id === peekId) ?? null}
          fields={allFields}
          relationTitles={relationTitles}
          onRelationTitles={mergeRelationTitles}
          onUpdateFieldOptions={updateFieldOptions}
          onSchemaChanged={(nextFields) => {
            setAllFields(nextFields);
            onFields(nextFields);
            onRecordsChanged?.();
          }}
          onOpenFullPage={onOpenRecordFullPage}
          onDispatchAgent={onDispatchAgent}
          onDeleted={(deletedId) => {
            setRecords((prev) => prev.filter((r) => r.id !== deletedId));
            setPeekId(null);
            onRecordsChanged?.();
          }}
          onNodesChanged={onRecordsChanged}
          token={token}
          onSaved={(updated) => {
            setRecords((prev) => prev.map((r) => (r.id === updated.id ? updated : r)));
            setNotice(null);
            onRecordsChanged?.();
          }}
          onError={(msg) => setNotice(msg)}
          onClose={() => setPeekId(null)}
          onPrev={peekIndex > 0 ? () => setPeekId(flatVisibleRecords[peekIndex - 1]?.id ?? null) : undefined}
          onNext={peekIndex >= 0 && peekIndex < flatVisibleRecords.length - 1 ? () => setPeekId(flatVisibleRecords[peekIndex + 1]?.id ?? null) : undefined}
        />
      )}
    </div>
  );
}

/* ============================== 新建群组弹层 ============================== */

function AddGroupPopover({
  boxRef,
  onSubmit,
  onClose,
}: {
  boxRef: React.RefObject<HTMLDivElement | null>;
  onSubmit: (name: string) => Promise<void>;
  onClose: () => void;
}) {
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);

  async function submit() {
    if (busy || !name.trim()) return;
    setBusy(true);
    try {
      await onSubmit(name);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div ref={boxRef} className={styles.popover} role="dialog" aria-label="新建群组">
      <div className={styles.groupForm}>
        <input
          className={styles.groupInput}
          value={name}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              void submit();
            } else if (e.key === "Escape") {
              e.preventDefault();
              onClose();
            }
          }}
          placeholder="新群组名称…"
          aria-label="新群组名称"
          autoFocus
        />
        <button
          type="button"
          className={styles.groupSubmit}
          disabled={busy || !name.trim()}
          onClick={() => void submit()}
        >
          {busy ? "…" : "完成"}
        </button>
      </div>
    </div>
  );
}

/* ============================== 看板单列 ============================== */

interface KanbanColumnProps {
  token: string;
  column: KanbanColumnData;
  fields: Field[];
  principals: CollectionPrincipal[];
  groupField: string;
  titleFieldId: string | null;
  draggedCard: string | null;
  editingCardId: string | null;
  creating: boolean;
  onDragStart: (id: string) => void;
  onDragEnd: () => void;
  onDrop: (value: string | null, transferId?: string) => void;
  touchOver: boolean;
  onLongPress: (recordId: string, pointerId: number) => void;
  onToggle: () => void;
  canMoveLeft: boolean;
  canMoveRight: boolean;
  onMove: (dir: -1 | 1) => void;
  onCreate: () => Promise<void>;
  onOpen: (id: string) => void;
  onStartEdit: (id: string | null) => void;
  onRename: (record: RecordRow, nextTitle: string) => Promise<void>;
  onDeleteCard: (recordId: string) => Promise<void>;
}

function KanbanColumn({
  token,
  column,
  fields,
  principals,
  groupField,
  titleFieldId,
  draggedCard,
  editingCardId,
  creating,
  onDragStart,
  onDragEnd,
  onDrop,
  touchOver,
  onLongPress,
  onToggle,
  canMoveLeft,
  canMoveRight,
  onMove,
  onCreate,
  onOpen,
  onStartEdit,
  onRename,
  onDeleteCard,
}: KanbanColumnProps) {
  const [isDragOver, setIsDragOver] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const anchorId = `kb-col-${column.id}`;
  const closeMenu = useCallback(() => setMenuOpen(false), []);
  useDismiss(menuOpen, menuRef, anchorId, closeMenu);

  const handleDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    setIsDragOver(true);
  }, []);

  const handleDragLeave = useCallback((e: React.DragEvent) => {
    if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
    setIsDragOver(false);
  }, []);

  const handleDrop = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    setIsDragOver(false);
    const transferId = e.dataTransfer?.getData("text/plain") || undefined;
    onDrop(column.value, transferId);
  }, [column.value, onDrop]);

  const tone = column.tone === "none" ? "default" : column.tone;
  return (
    <div
      data-col-id={column.id}
      data-tone={column.tone}
      data-menu-open={menuOpen || undefined}
      style={{ "--col-tag-bg": `var(--tag-${tone}-bg)`, "--col-tag-ink": `var(--tag-${tone}-ink)` } as CSSProperties}
      className={`${styles.column} ${isDragOver || touchOver ? styles.columnDragOver : ""}`}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      <div className={styles.columnHeader}>
        <div className={styles.headerMain}>
          <span className={styles.columnLabel} title={column.label}>{column.label}</span>
          <span className={styles.columnCount} data-testid="kanban-col-count" aria-label={`${column.records.length} 条记录`}>
            {column.records.length}
          </span>
          {column.isCollapsed && (
            <button
              type="button"
              className={styles.collapsedBtn}
              onClick={onToggle}
              title="点击展开此列"
            >
              已折叠
            </button>
          )}
        </div>
        <div className={styles.headerActions}>
          <span className={styles.anchor}>
            <button
              type="button"
              className={styles.headBtn}
              data-kb-anchor={anchorId}
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              aria-label={`「${column.label}」列操作`}
              title="列操作"
              onClick={() => setMenuOpen((v) => !v)}
            >
              <DotsSvg />
            </button>
            {menuOpen && (
              <div ref={menuRef} className={styles.menu} role="menu" aria-label={`「${column.label}」列菜单`}>
                <button
                  type="button"
                  role="menuitem"
                  className={styles.menuItem}
                  onClick={() => {
                    onToggle();
                    setMenuOpen(false);
                  }}
                >
                  {column.isCollapsed ? "展开此列" : "折叠此列"}
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className={styles.menuItem}
                  disabled={!canMoveLeft}
                  onClick={() => {
                    onMove(-1);
                    setMenuOpen(false);
                  }}
                >
                  向左移动
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className={styles.menuItem}
                  disabled={!canMoveRight}
                  onClick={() => {
                    onMove(1);
                    setMenuOpen(false);
                  }}
                >
                  向右移动
                </button>
              </div>
            )}
          </span>
          <button
            type="button"
            className={styles.headBtn}
            disabled={creating}
            aria-label={`${NEW_RECORD_LABEL}（${column.label}）`}
            title={NEW_RECORD_LABEL}
            onClick={() => void onCreate()}
          >
            <PlusSvg />
          </button>
        </div>
      </div>

      {!column.isCollapsed && (
        <div className={styles.columnBody}>
          {column.records.length > 0 && (
            <div className={styles.cards}>
              {column.records.map((record) => (
                <KanbanCard
              token={token}
                  key={record.id}
                  record={record}
                  fields={fields}
                  principals={principals}
                  groupField={groupField}
                  titleFieldId={titleFieldId}
                  isDragging={draggedCard === record.id}
                  isEditing={editingCardId === record.id}
                  onDragStart={() => onDragStart(record.id)}
                  onDragEnd={onDragEnd}
                  onLongPress={(pointerId) => onLongPress(record.id, pointerId)}
                  onOpen={() => onOpen(record.id)}
                  onStartEdit={() => onStartEdit(record.id)}
                  onCancelEdit={() => onStartEdit(null)}
                  onRename={(next) => onRename(record, next)}
                  onDelete={() => onDeleteCard(record.id)}
                />
              ))}
            </div>
          )}
          <button
            type="button"
            className={styles.newPageBtn}
            disabled={creating}
            onClick={() => void onCreate()}
          >
            {creating ? "创建中…" : NEW_RECORD_LABEL}
          </button>
        </div>
      )}
    </div>
  );
}

/* ============================== 看板卡片 ============================== */

interface KanbanCardProps {
  token: string;
  record: RecordRow;
  fields: Field[];
  principals: CollectionPrincipal[];
  groupField: string;
  titleFieldId: string | null;
  isDragging: boolean;
  isEditing: boolean;
  onDragStart: () => void;
  onDragEnd: () => void;
  onLongPress: (pointerId: number) => void;
  onOpen: () => void;
  onStartEdit: () => void;
  onCancelEdit: () => void;
  onRename: (nextTitle: string) => Promise<void>;
  onDelete: () => Promise<void>;
}

/** 渲染卡片上的单个属性值 */
function renderCardProp({ id, name, type, options }: Field, value: unknown, principals: CollectionPrincipal[]) {
  if (value === undefined || value === null || value === "" || type === "relation") return null;
  if (type === "checkbox") {
    const checked = value === true;
    const label = checked ? "已勾选" : "未勾选";
    return (
      <span key={id} className={styles.propValue} title={`${name}: ${label}`}>
        <span className={styles.cardCheck} data-checked={checked} role="img" aria-label={label}>
          {checked && <CheckSvg />}
        </span>
        <span className={styles.propLabel}>{name}</span>
      </span>
    );
  }
  if (type === "status") {
    const label = String(value);
    return (
      <span key={id} className={styles.propValue} title={`${name}: ${label}`}>
        <StatusPill color={tagColor(options, label, true)} size="sm">{label}</StatusPill>
      </span>
    );
  }
  if (type === "select" || type === "multiSelect") {
    const items = (Array.isArray(value) ? value.map(String) : [String(value)]).filter(Boolean);
    if (items.length === 0) return null;
    return (
      <span key={id} className={styles.propValue} title={`${name}: ${items.join("、")}`}>
        {items.map((item) => (
          <Tag key={item} color={tagColor(options, item)} variant={type === "multiSelect" ? "multi" : "select"}>{item}</Tag>
        ))}
      </span>
    );
  }
  let text = Array.isArray(value) ? value.map(String).join("、") : String(value);
  if (type === "date") {
    text = formatDate(value);
  } else if (type === "person") {
    const person = matchPrincipal(text, principals);
    text = person?.displayName || person?.handle || text;
  } else if (type === "file") {
    if (!Array.isArray(value)) return null;
    text = value
      .map((x) => (x && typeof x === "object" && "name" in x ? String((x as { name: unknown }).name) : ""))
      .filter(Boolean)
      .join("、");
  }
  return text ? (
    <span key={id} className={styles.propValue} title={`${name}: ${text}`}>
      {(type === "number" || typeof value === "number") && <span className={styles.propLabel}>{name}</span>}
      <span className={styles.propText}>{text}</span>
    </span>
  ) : null;
}

function KanbanCard({
  token,
  record,
  fields,
  principals,
  groupField,
  titleFieldId,
  isDragging,
  isEditing,
  onDragStart,
  onDragEnd,
  onLongPress,
  onOpen,
  onStartEdit,
  onCancelEdit,
  onRename,
  onDelete,
}: KanbanCardProps) {
  const cardRef = useRef<HTMLDivElement>(null);
  const titleRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const press = useRef<{ x: number; y: number; timer: number } | null>(null);
  const longPressed = useRef(false);
  const pointerType = useRef("mouse");

  const [menuOpen, setMenuOpen] = useState(false);
  const rawTitleVal = titleFieldId && typeof record.props[titleFieldId] === "string"
    ? String(record.props[titleFieldId])
    : "";
  const [draft, setDraft] = useState(rawTitleVal);

  useEffect(() => {
    if (isEditing) {
      setDraft(titleFieldId && typeof record.props[titleFieldId] === "string" ? String(record.props[titleFieldId]) : "");
    }
  }, [isEditing, record.props, titleFieldId]);

  const anchorId = `kb-card-${record.id}`;
  const closeMenu = useCallback(() => setMenuOpen(false), []);
  useDismiss(menuOpen, menuRef, anchorId, closeMenu);

  const cancelPress = () => {
    if (press.current) window.clearTimeout(press.current.timer);
    press.current = null;
  };

  useEffect(() => cancelPress, []);

  useEffect(() => {
    const el = cardRef.current;
    if (!el) return;
    const onTouchMove = (e: TouchEvent) => {
      if (longPressed.current) e.preventDefault();
    };
    el.addEventListener("touchmove", onTouchMove, { passive: false });
    return () => el.removeEventListener("touchmove", onTouchMove);
  }, []);

  const handlePointerDown = (e: React.PointerEvent) => {
    pointerType.current = e.pointerType;
    longPressed.current = false;
    if (e.pointerType !== "touch" || isEditing) return;
    const pointerId = e.pointerId;
    cancelPress();
    press.current = {
      x: e.clientX,
      y: e.clientY,
      timer: window.setTimeout(() => {
        press.current = null;
        longPressed.current = true;
        onLongPress(pointerId);
      }, LONG_PRESS_MS),
    };
  };

  const handlePointerMove = (e: React.PointerEvent) => {
    const p = press.current;
    if (p && Math.hypot(e.clientX - p.x, e.clientY - p.y) > LONG_PRESS_SLOP) cancelPress();
  };

  const propValues = fields
    .filter((f) => f.id !== groupField && f.id !== titleFieldId)
    .map((f) => renderCardProp(f, record.props[f.id], principals))
    .filter(Boolean);
  const title = recordDisplayTitle(record);
  const openCard = () => {
    titleRef.current?.focus({ preventScroll: true });
    onOpen();
  };

  return (
    <div
      ref={cardRef}
      className={`${styles.card} ${isDragging ? styles.cardDragging : ""}`}
      data-card-id={record.id}
      data-menu-open={menuOpen || undefined}
      draggable={!isEditing}
      onDragStart={(e) => {
        if (pointerType.current === "touch" || isEditing) {
          e.preventDefault();
          return;
        }
        e.dataTransfer.setData("text/plain", record.id);
        e.dataTransfer.effectAllowed = "move";
        onDragStart();
      }}
      onDragEnd={onDragEnd}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={cancelPress}
      onPointerCancel={cancelPress}
      onClick={() => {
        if (isEditing || menuOpen) return;
        if (longPressed.current) {
          longPressed.current = false;
          return;
        }
        openCard();
      }}
    >
      {/* D-34：卡片右上角 hover 工具条（编辑标题 + …） */}
      {!isEditing && (
        <div className={styles.cardTools} onClick={(e) => e.stopPropagation()}>
          {titleFieldId && (
            <button
              type="button"
              className={styles.cardToolBtn}
              aria-label="编辑标题"
              title="编辑标题"
              onClick={() => onStartEdit()}
            >
              <EditSvg />
            </button>
          )}
          <span className={styles.anchor}>
            <button
              type="button"
              className={styles.cardToolBtn}
              data-kb-anchor={anchorId}
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              aria-label="卡片操作"
              title="更多操作"
              onClick={() => setMenuOpen((v) => !v)}
            >
              <DotsSvg />
            </button>
            {menuOpen && (
              <div ref={menuRef} className={styles.menu} role="menu" aria-label="卡片操作菜单">
                <button
                  type="button"
                  role="menuitem"
                  className={styles.menuItem}
                  onClick={() => {
                    setMenuOpen(false);
                    openCard();
                  }}
                >
                  打开详情
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className={styles.menuItem}
                  data-danger
                  onClick={() => {
                    setMenuOpen(false);
                    void onDelete();
                  }}
                >
                  删除记录
                </button>
              </div>
            )}
          </span>
        </div>
      )}

      {isEditing ? (
        <input
          className={styles.cardTitleInput}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onClick={(e) => e.stopPropagation()}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === "Enter") {
              e.preventDefault();
              void onRename(draft);
            } else if (e.key === "Escape") {
              e.preventDefault();
              onCancelEdit();
            }
          }}
          onBlur={() => void onRename(draft)}
          placeholder={UNTITLED_PAGE_LABEL}
          aria-label="卡片标题"
          autoFocus
        />
      ) : (
        <button ref={titleRef} type="button" className={styles.cardTitle} aria-label={`打开 ${title}`}>{title}</button>
      )}

      <div className={styles.cardProps}>
        <RecordTagBadges record={record} token={token} />
        {propValues}
      </div>
    </div>
  );
}

/* ============================== 16×16 线性图标 ============================== */

const ICON = {
  width: 16,
  height: 16,
  viewBox: "0 0 24 24",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 2,
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const,
  "aria-hidden": true,
};

function PlusSvg() {
  return <svg {...ICON}><path d="M12 5v14M5 12h14" /></svg>;
}

function DotsSvg() {
  return (
    <svg {...ICON}>
      <circle cx="5" cy="12" r="1" />
      <circle cx="12" cy="12" r="1" />
      <circle cx="19" cy="12" r="1" />
    </svg>
  );
}

function EditSvg() {
  return (
    <svg {...ICON} width={14} height={14}>
      <path d="M12 20h9" />
      <path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" />
    </svg>
  );
}

function CheckSvg() {
  return <svg {...ICON} width={10} height={10} strokeWidth={3}><path d="m5 12 5 5 9-10" /></svg>;
}
