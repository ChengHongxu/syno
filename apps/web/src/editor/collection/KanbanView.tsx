import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { callOp } from "../../lib/api.ts";
import styles from "./KanbanView.module.css";
import { RecordPeek, type Field, type RecordRow } from "./RecordPeek.tsx";
import { Tag, formatDate, tagColor, type TagColor } from "./PropertyCells.tsx";
import { useQueryFilters } from "./FilterPanel.tsx";
import { usePeekExclusion } from "./usePeekExclusion.ts";
import { withDefaultSchema } from "./defaultSchema.ts";
import type { ViewQueryProps } from "./CollectionPane.tsx";

interface Props extends ViewQueryProps {
  collectionId: string;
  token: string;
  /** 新建或删除记录后通知外层（侧栏树里记录也是节点，需要刷新） */
  onRecordsChanged?: () => void;
  /** CollectionPane 顶栏右侧挂槽：放置看板的搜索与视图设置按钮 */
  toolbarSlot?: HTMLDivElement | null;
  /** 自增信号：审计面板打开到 1 时清掉 Side Peek（D-25） */
  peekCloseSignal?: number;
  /** Side Peek 开关时通知外层（D-25 反向互斥） */
  onPeekChange?: (open: boolean) => void;
}

interface KanbanColumnData {
  id: string;
  label: string;
  value: string | null;
  tone: TagColor | "none";
  colored: boolean;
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

function hideEmptyKey(collectionId: string): string {
  return `syno:kanban-hide-empty:${collectionId}`;
}

function loadHideEmpty(collectionId: string): boolean {
  try {
    return localStorage.getItem(hideEmptyKey(collectionId)) === "1";
  } catch {
    return false;
  }
}

function groupFieldKey(collectionId: string): string {
  return `syno:kanban-group:${collectionId}`;
}

function loadGroupField(collectionId: string): string | null {
  try {
    return localStorage.getItem(groupFieldKey(collectionId));
  } catch {
    return null;
  }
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
  onRecordsChanged,
  toolbarSlot,
  peekCloseSignal,
  onPeekChange,
  filters,
  sorts,
  onFilters,
  onFields,
}: Props) {
  const [allFields, setAllFields] = useState<Field[]>([]);
  const fields = useMemo(() => allFields.filter((f) => !f.hidden), [allFields]);
  const [records, setRecords] = useState<RecordRow[]>([]);
  const [groupField, setGroupField] = useState<string | null>(() => loadGroupField(collectionId));
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [draggedCard, setDraggedCard] = useState<string | null>(null);
  const [collapsedColumns, setCollapsedColumns] = useState<Set<string>>(new Set());
  const [notice, setNotice] = useState<string | null>(null);
  const [peekId, setPeekId] = useState<string | null>(null);
  const closePeek = useCallback(() => setPeekId(null), []);
  // Side Peek 与右侧审计面板互斥（D-25）
  usePeekExclusion({
    peekOpen: peekId !== null,
    onPeekChange,
    peekCloseSignal,
    closePeek,
  });
  const [editingCardId, setEditingCardId] = useState<string | null>(null);
  const [creatingCol, setCreatingCol] = useState<string | null>(null);
  const [relationTitles, setRelationTitles] = useState<Record<string, string>>({});

  const [search, setSearch] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [addingGroup, setAddingGroup] = useState(false);
  const [justAddedGroups, setJustAddedGroups] = useState<Set<string>>(new Set());

  const settingsRef = useRef<HTMLDivElement>(null);
  const addGroupRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const closeSettings = useCallback(() => setSettingsOpen(false), []);
  const closeAddGroup = useCallback(() => setAddingGroup(false), []);
  useDismiss(settingsOpen, settingsRef, "kb-settings", closeSettings);
  useDismiss(addingGroup, addGroupRef, "kb-add-group", closeAddGroup);

  const [hideEmpty, setHideEmpty] = useState(() => loadHideEmpty(collectionId));
  useEffect(() => {
    setHideEmpty(loadHideEmpty(collectionId));
  }, [collectionId]);

  const [colOrder, setColOrder] = useState<string[]>([]);
  useEffect(() => {
    setColOrder(loadColOrder(collectionId, groupField));
  }, [collectionId, groupField]);

  function chooseGroupField(next: string | null) {
    setGroupField(next);
    try {
      if (next) localStorage.setItem(groupFieldKey(collectionId), next);
      else localStorage.removeItem(groupFieldKey(collectionId));
    } catch { /* 存储不可用不影响当次切换 */ }
  }

  function saveColOrder(next: string[]) {
    setColOrder(next);
    if (!groupField) return;
    try {
      if (next.length > 0) localStorage.setItem(colOrderKey(collectionId, groupField), JSON.stringify(next));
      else localStorage.removeItem(colOrderKey(collectionId, groupField));
    } catch { /* 存储不可用不影响当次排序 */ }
  }

  function toggleHideEmpty(next: boolean) {
    setHideEmpty(next);
    try {
      if (next) localStorage.setItem(hideEmptyKey(collectionId), "1");
      else localStorage.removeItem(hideEmptyKey(collectionId));
    } catch { /* 存储不可用不影响当次显示 */ }
  }

  const queryFilters = useQueryFilters(filters, allFields);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const data = await withDefaultSchema(collectionId, token, () =>
        callOp<{ fields: Field[]; rows: RecordRow[]; relationTitles?: Record<string, string> }>(
          "collection.query",
          {
            collectionId,
            limit: 200,
            ...(queryFilters.length ? { filters: queryFilters } : {}),
            ...(sorts.length ? { sorts } : {}),
          },
          token,
        ),
      );
      setAllFields(data.fields);
      onFields(data.fields);
      setRecords(data.rows);
      setRelationTitles(data.relationTitles ?? {});
      setError(null);

      const selectFields = data.fields.filter((f) => !f.hidden && f.type === "select");
      setGroupField((prev) => {
        if (prev && selectFields.some((f) => f.id === prev)) return prev;
        return selectFields[0]?.id ?? data.fields.find((f) => f.type === "select")?.id ?? null;
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : "加载失败");
    } finally {
      setLoading(false);
    }
  }, [collectionId, token, queryFilters, sorts, onFields]);

  useEffect(() => {
    void load();
  }, [load]);

  // 本地搜索过滤：匹配标题或文本/选择/人员/链接字段
  const visibleRecords = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return records;
    return records.filter((r) => {
      if ((r.title || "").toLowerCase().includes(q)) return true;
      return fields.some((f) => {
        const v = r.props[f.id];
        if (v === undefined || v === null) return false;
        if (Array.isArray(v)) return v.some((x) => String(x).toLowerCase().includes(q));
        return String(v).toLowerCase().includes(q);
      });
    });
  }, [records, fields, search]);

  const groupFieldObj = useMemo(
    () => allFields.find((f) => f.id === groupField && f.type === "select") ?? null,
    [allFields, groupField],
  );

  // 后端 deriveTitle 从第一个 text 或 url 字段取标题
  const titleFieldId = useMemo(
    () => allFields.find((f) => f.type === "text" || f.type === "url")?.id ?? null,
    [allFields],
  );

  // 构建看板列：09 中「无单选」列排第一，各选项列按 options 序号取 10 色
  const rawColumns = useMemo((): KanbanColumnData[] => {
    if (!groupFieldObj || !groupField) return [];
    const options = groupFieldObj.options ?? [];
    const out: KanbanColumnData[] = [];

    const ungrouped = visibleRecords.filter((r) => {
      const val = r.props[groupField];
      return !val || !options.includes(String(val));
    });

    if (ungrouped.length > 0 || draggedCard !== null) {
      out.push({
        id: "__ungrouped__",
        label: `无${groupFieldObj.name}`,
        value: null,
        tone: "none",
        colored: false,
        records: ungrouped,
        isCollapsed: collapsedColumns.has("__ungrouped__"),
      });
    }

    for (const option of options) {
      const tone = tagColor(options, option);
      const colored = tone !== "default" && tone !== "gray";
      out.push({
        id: option,
        label: option,
        value: option,
        tone,
        colored,
        records: visibleRecords.filter((r) => r.props[groupField] === option),
        isCollapsed: collapsedColumns.has(option),
      });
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

  const handleDrop = useCallback(async (columnValue: string | null) => {
    if (!draggedCard || !groupField) return;
    const record = records.find((r) => r.id === draggedCard);
    if (!record) return;

    const current = record.props[groupField];
    const inOption = typeof current === "string" && (groupFieldObj?.options ?? []).includes(current);
    if ((columnValue === null && !inOption) || current === columnValue) {
      setDraggedCard(null);
      return;
    }

    const recordId = draggedCard;
    setRecords((prev) => prev.map((r) => (r.id === recordId ? { ...r, props: { ...r.props, [groupField]: columnValue } } : r)));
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
      setRecords((prev) => prev.map((r) => (r.id === recordId ? record : r)));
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

  /** D-36：点击「+ 新页面」或列头「+」立即在该分组下新建一条记录，并自动进入卡片标题编辑 */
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
      setRecords((prev) => [...prev, data.record]);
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
      setNotice(err instanceof Error ? err.message : "新建页面失败");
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
      setPeekId((cur) => (cur === recordId ? null : cur));
      setNotice(null);
      onRecordsChanged?.();
    } catch (err) {
      setNotice(err instanceof Error ? err.message : "删除记录失败");
    }
  }, [token, onRecordsChanged]);

  /** D-36：末尾「新建群组」给分组单选字段追加新选项 */
  const handleAddGroup = useCallback(async (rawName: string) => {
    const name = rawName.trim();
    if (!name || !groupFieldObj || !groupField) return;
    const existing = groupFieldObj.options ?? [];
    if (existing.includes(name)) {
      setNotice(`群组「${name}」已存在`);
      return;
    }
    const nextFields = allFields.map((f) =>
      f.id === groupField ? { ...f, options: [...existing, name] } : f,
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

  // D-38：有搜索词或筛选条件时按 12 规范自动隐藏空列；刚新建的群组保留显示
  const hasSearch = search.trim() !== "";
  const hasFilter = queryFilters.length > 0;
  const shouldHideEmpty = (hideEmpty || hasSearch || hasFilter) && !draggedCard;
  const cols = shouldHideEmpty
    ? allCols.filter((c) => c.records.length > 0 || justAddedGroups.has(c.id))
    : allCols;
  const hiddenCount = allCols.length - cols.length;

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

  const selectFields = useMemo(() => fields.filter((f) => f.type === "select"), [fields]);
  const flatVisibleRecords = useMemo(() => cols.flatMap((c) => c.records), [cols]);
  const peekIndex = peekId ? flatVisibleRecords.findIndex((r) => r.id === peekId) : -1;

  const toolbarNodes = (
    <>
      {searchOpen || hasSearch ? (
        <div className={styles.searchBox}>
          <input
            ref={searchInputRef}
            className={styles.searchInput}
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                if (search) setSearch("");
                else setSearchOpen(false);
              }
            }}
            onBlur={() => {
              if (!search.trim()) setSearchOpen(false);
            }}
            placeholder="输入并搜索…"
            aria-label="输入并搜索"
          />
          {search && (
            <button
              type="button"
              className={styles.searchClear}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                setSearch("");
                searchInputRef.current?.focus();
              }}
              aria-label="清除搜索"
              title="清除搜索"
            >
              <XSvg />
            </button>
          )}
        </div>
      ) : (
        <button
          type="button"
          className={styles.toolBtn}
          onClick={() => {
            setSearchOpen(true);
            window.requestAnimationFrame(() => searchInputRef.current?.focus());
          }}
          aria-label="搜索"
          title="搜索"
        >
          <SearchSvg />
        </button>
      )}
      <span className={styles.anchor}>
        <button
          type="button"
          className={styles.toolBtn}
          data-kb-anchor="kb-settings"
          data-active={hideEmpty || colOrder.length > 0 || undefined}
          aria-haspopup="dialog"
          aria-expanded={settingsOpen}
          aria-label="视图设置"
          title="视图设置"
          onClick={() => setSettingsOpen((v) => !v)}
        >
          <SlidersSvg />
        </button>
        {settingsOpen && (
          <div ref={settingsRef} className={`${styles.popover} ${styles.settingsPop}`} role="dialog" aria-label="看板视图设置">
            {selectFields.length > 0 && (
              <label className={styles.settingRow}>
                <span className={styles.settingLabel}>分组依据</span>
                <select
                  className={styles.select}
                  value={groupField ?? ""}
                  onChange={(e) => chooseGroupField(e.target.value || null)}
                >
                  {selectFields.map((f) => (
                    <option key={f.id} value={f.id}>{f.name}</option>
                  ))}
                </select>
              </label>
            )}
            <label className={styles.settingRow}>
              <span className={styles.settingLabel}>
                隐藏空列{hideEmpty && hiddenCount > 0 ? `（${hiddenCount}）` : ""}
              </span>
              <input
                type="checkbox"
                className={styles.checkInput}
                checked={hideEmpty}
                onChange={(e) => toggleHideEmpty(e.target.checked)}
              />
            </label>
            {colOrder.length > 0 && (
              <>
                <div className={styles.menuSep} />
                <button
                  type="button"
                  className={styles.menuItem}
                  onClick={() => {
                    saveColOrder([]);
                    setSettingsOpen(false);
                  }}
                >
                  恢复默认列顺序
                </button>
              </>
            )}
          </div>
        )}
      </span>
    </>
  );

  if (loading && allFields.length === 0) {
    return <div className={styles.loading}>加载中…</div>;
  }

  if (error && allFields.length === 0) {
    return <div className={styles.error}>{error}</div>;
  }

  if (!groupField || !groupFieldObj) {
    return (
      <div className={styles.empty}>
        <p>看板视图需要至少一个单选字段</p>
        <p className={styles.hint}>请先在表格视图中添加单选字段</p>
      </div>
    );
  }

  return (
    <div className={styles.container}>
      {toolbarSlot ? createPortal(toolbarNodes, toolbarSlot) : <div className={styles.inlineTools}>{toolbarNodes}</div>}

      {notice && <p className={styles.notice} role="alert">{notice}</p>}

      {cols.length === 0 ? (
        <div className={styles.empty}>
          <div className={styles.emptyActions}>
            {hasSearch && (
              <button type="button" className={styles.outlineBtn} onClick={() => setSearch("")}>
                清除搜索
              </button>
            )}
            {hasFilter && (
              <button type="button" className={styles.outlineBtn} onClick={() => onFilters([])}>
                清除筛选
              </button>
            )}
            {!hasSearch && !hasFilter && hideEmpty && (
              <button type="button" className={styles.outlineBtn} onClick={() => toggleHideEmpty(false)}>
                显示空列
              </button>
            )}
            <button
              type="button"
              className={styles.outlineBtn}
              onClick={() => void handleCreate(allCols[0]?.id ?? "__ungrouped__", allCols[0]?.value ?? null)}
            >
              <PlusSvg />
              <span>新建页面</span>
            </button>
          </div>
        </div>
      ) : (
        <div
          ref={boardRef}
          className={styles.board}
          onDragOver={draggedCard ? handleBoardDragOver : undefined}
          onDragLeave={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) stopAutoScroll();
          }}
          onDrop={stopAutoScroll}
        >
          {cols.map((col, i) => (
            <KanbanColumn
              key={col.id}
              column={col}
              canMoveLeft={i > 0}
              canMoveRight={i < cols.length - 1}
              onMove={(dir) => moveColumn(col.id, dir)}
              fields={fields}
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

      {peekId && (
        <RecordPeek
          record={records.find((r) => r.id === peekId) ?? null}
          fields={allFields}
          relationTitles={relationTitles}
          onRelationTitles={(extra) => setRelationTitles((prev) => ({ ...prev, ...extra }))}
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
  column: KanbanColumnData;
  fields: Field[];
  groupField: string;
  titleFieldId: string | null;
  draggedCard: string | null;
  editingCardId: string | null;
  creating: boolean;
  onDragStart: (id: string) => void;
  onDragEnd: () => void;
  onDrop: (value: string | null) => void;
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
  column,
  fields,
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
    onDrop(column.value);
  }, [column.value, onDrop]);

  return (
    <div
      data-col-id={column.id}
      data-tone={column.tone}
      data-colored={column.colored || undefined}
      data-menu-open={menuOpen || undefined}
      className={`${styles.column} ${isDragOver || touchOver ? styles.columnDragOver : ""}`}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      <div className={styles.columnHeader}>
        <div className={styles.headerMain}>
          {column.value === null ? (
            <span className={styles.ungroupedTitle}>{column.label}</span>
          ) : (
            <span className={styles.headerTag}>
              <Tag color={column.tone === "none" ? "default" : column.tone}>{column.label}</Tag>
            </span>
          )}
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
            aria-label={`在「${column.label}」中新建页面`}
            title="新建页面"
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
                  key={record.id}
                  record={record}
                  fields={fields}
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
            <PlusSvg />
            <span>{creating ? "创建中…" : "新页面"}</span>
          </button>
        </div>
      )}
    </div>
  );
}

/* ============================== 看板卡片 ============================== */

interface KanbanCardProps {
  record: RecordRow;
  fields: Field[];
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

/** 渲染卡片上的单个属性值（09：28 高行、不显示属性名、字号 12/18） */
function renderCardProp(field: Field, value: unknown): ReactNode {
  if (value === undefined || value === null || value === "") return null;
  if (field.type === "checkbox") {
    return value === true ? (
      <span className={styles.cardCheck} aria-label={`${field.name}：已勾选`}>
        <CheckSvg />
      </span>
    ) : null;
  }
  if (field.type === "select" || field.type === "multiSelect") {
    const items = (Array.isArray(value) ? value.map(String) : [String(value)]).filter(Boolean);
    if (items.length === 0) return null;
    return items.map((item) => (
      <span key={item} className={styles.cardTag} data-color={tagColor(field.options, item)}>
        {item}
      </span>
    ));
  }
  if (field.type === "date") {
    const text = formatDate(value);
    return text ? <span className={styles.propText}>{text}</span> : null;
  }
  if (field.type === "file") {
    if (!Array.isArray(value) || value.length === 0) return null;
    const names = value
      .map((x) => (x && typeof x === "object" && "name" in x ? String((x as { name: unknown }).name) : ""))
      .filter(Boolean)
      .join("、");
    return names ? <span className={styles.propText}>{names}</span> : null;
  }
  const text = Array.isArray(value) ? value.map(String).join("、") : String(value);
  return text ? <span className={styles.propText}>{text}</span> : null;
}

function KanbanCard({
  record,
  fields,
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

  const propRows = fields
    .filter((f) => f.id !== groupField && f.id !== titleFieldId)
    .map((f) => ({ id: f.id, node: renderCardProp(f, record.props[f.id]) }))
    .filter((x) => x.node !== null);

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
        onOpen();
      }}
      role="button"
      tabIndex={0}
      aria-label={`打开 ${record.title || "未命名记录"}`}
      onKeyDown={(e) => {
        if (isEditing) return;
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onOpen();
        }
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
                    onOpen();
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
          placeholder="未命名记录"
          aria-label="卡片标题"
          autoFocus
        />
      ) : (
        <div className={styles.cardTitle}>{record.title || "未命名记录"}</div>
      )}

      {propRows.length > 0 && (
        <div className={styles.cardProps}>
          {propRows.map((row) => (
            <div key={row.id} className={styles.propRow}>
              {row.node}
            </div>
          ))}
        </div>
      )}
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

function SearchSvg() {
  return (
    <svg {...ICON}>
      <circle cx="11" cy="11" r="7" />
      <path d="m20 20-3.5-3.5" />
    </svg>
  );
}

function SlidersSvg() {
  return (
    <svg {...ICON}>
      <path d="M4 7h10M18 7h2M4 17h4M12 17h8" />
      <circle cx="16" cy="7" r="2" />
      <circle cx="10" cy="17" r="2" />
    </svg>
  );
}

function XSvg() {
  return <svg {...ICON} width={14} height={14}><path d="M18 6 6 18M6 6l12 12" /></svg>;
}

function CheckSvg() {
  return <svg {...ICON} width={10} height={10} strokeWidth={3}><path d="m5 12 5 5 9-10" /></svg>;
}
