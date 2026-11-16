import { useCallback, useEffect, useRef, useState } from "react";
import { callOp } from "../../lib/api.ts";
import styles from "./KanbanView.module.css";
import { CardBadge, RecordPeek, type Field, type RecordRow } from "./RecordPeek.tsx";

interface Props {
  collectionId: string;
  token: string;
  /** 新建记录后通知外层（侧栏树里记录也是节点，需要刷新） */
  onRecordsChanged?: () => void;
}

interface KanbanColumn {
  id: string;
  label: string;
  value: string | null;
  records: RecordRow[];
  isCollapsed: boolean;
}

const EDGE = 64; // 离边缘多近开始自动滚动
const MAX_SPEED = 16; // 每 16ms 的像素数，约等于 60fps 下每帧 16px
const LONG_PRESS_MS = 400;
const LONG_PRESS_SLOP = 8; // 长按触发前手指移动超过这个距离就当作滚动页面

/** 越靠近 [start, end] 的两端越快，负数表示往 start 方向滚 */
function edgeSpeed(pos: number, start: number, end: number): number {
  if (pos < start + EDGE) return -Math.ceil(Math.min(1, (start + EDGE - pos) / EDGE) * MAX_SPEED);
  if (pos > end - EDGE) return Math.ceil(Math.min(1, (pos - (end - EDGE)) / EDGE) * MAX_SPEED);
  return 0;
}

/** 最近的可纵向滚动的祖先，找不到就用页面本身 */
function scrollParent(el: HTMLElement): HTMLElement {
  for (let p = el.parentElement; p; p = p.parentElement) {
    const o = getComputedStyle(p).overflowY;
    if ((o === "auto" || o === "scroll") && p.scrollHeight > p.clientHeight) return p;
  }
  return (document.scrollingElement as HTMLElement | null) ?? document.documentElement;
}

/** 「隐藏空列」是个人显示偏好，按集合存在本地，不写进集合的视图配置 */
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

/**
 * 列顺序同样只存在本地：后端没有修改字段选项顺序的操作，
 * 改选项顺序会影响所有人和 Agent，不该由一次拖动顺手完成。
 */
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

/** 按保存的顺序排列；没记录过的列（新加的选项）保持原位置排在后面 */
function applyOrder<T extends { id: string }>(cols: T[], order: string[]): T[] {
  if (order.length === 0) return cols;
  const rank = new Map(order.map((id, i) => [id, i]));
  return cols
    .map((c, i) => ({ c, i }))
    .sort((a, b) => (rank.get(a.c.id) ?? order.length + a.i) - (rank.get(b.c.id) ?? order.length + b.i))
    .map(({ c }) => c);
}

/**
 * 看板视图 - 按单选字段分组显示卡片
 */
export default function KanbanView({ collectionId, token, onRecordsChanged }: Props) {
  const [fields, setFields] = useState<Field[]>([]);
  const [records, setRecords] = useState<RecordRow[]>([]);
  const [groupField, setGroupField] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [draggedCard, setDraggedCard] = useState<string | null>(null);
  const [collapsedColumns, setCollapsedColumns] = useState<Set<string>>(new Set());
  /** 最近一次操作失败的提示，显示在顶栏而不是只打到 console */
  const [notice, setNotice] = useState<string | null>(null);
  /** 正在 peek 的卡片；点击卡片打开，Esc / 遮罩 / 关闭按钮收起 */
  const [peekId, setPeekId] = useState<string | null>(null);
  const [hideEmpty, setHideEmpty] = useState(() => loadHideEmpty(collectionId));

  useEffect(() => {
    setHideEmpty(loadHideEmpty(collectionId));
  }, [collectionId]);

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
    } catch {
      // 存不下也不影响本次显示
    }
  }

  function toggleHideEmpty(next: boolean) {
    setHideEmpty(next);
    try {
      if (next) localStorage.setItem(hideEmptyKey(collectionId), "1");
      else localStorage.removeItem(hideEmptyKey(collectionId));
    } catch {
      // 存不下也不影响本次显示
    }
  }

  // 加载集合数据
  useEffect(() => {
    let mounted = true;

    async function load() {
      setLoading(true);
      setError(null);

      try {
        const data = await callOp<{ fields: Field[]; rows: RecordRow[] }>(
          "collection.query",
          { collectionId, limit: 200 },
          token
        );

        if (!mounted) return;

        setFields(data.fields.filter((f) => !f.hidden)); // 隐藏的字段不进入视图
        setRecords(data.rows);

        // 默认按第一个 select 字段分组
        const selectField = data.fields.find((f) => f.type === "select");
        if (selectField) {
          setGroupField(selectField.id);
        }

        setLoading(false);
      } catch (err) {
        if (!mounted) return;
        setError(err instanceof Error ? err.message : "加载失败");
        setLoading(false);
      }
    }

    void load();

    return () => { mounted = false; };
  }, [collectionId, token]);

  // 构建看板列
  const columns = useCallback((): KanbanColumn[] => {
    if (!groupField) return [];

    const field = fields.find(f => f.id === groupField);
    if (!field || field.type !== "select") return [];

    const options = field.options || [];
    const columns: KanbanColumn[] = [];

    // 为每个选项创建一列
    options.forEach(option => {
      const columnRecords = records.filter(r => r.props[groupField] === option);
      columns.push({
        id: option,
        label: option,
        value: option,
        records: columnRecords,
        isCollapsed: collapsedColumns.has(option)
      });
    });

    // 未分组列（值为空或不在选项中）
    const ungrouped = records.filter(r => {
      const val = r.props[groupField];
      return !val || !options.includes(String(val));
    });

    if (ungrouped.length > 0) {
      columns.push({
        id: "__ungrouped__",
        label: "未分组",
        value: null,
        records: ungrouped,
        isCollapsed: collapsedColumns.has("__ungrouped__")
      });
    }

    return columns;
  }, [groupField, fields, records, collapsedColumns]);

  const toggleColumn = useCallback((columnId: string) => {
    setCollapsedColumns(prev => {
      const next = new Set(prev);
      if (next.has(columnId)) {
        next.delete(columnId);
      } else {
        next.add(columnId);
      }
      return next;
    });
  }, []);

  // 拖拽开始
  const handleDragStart = useCallback((recordId: string) => {
    setDraggedCard(recordId);
  }, []);

  // 拖拽结束
  const handleDragEnd = useCallback(() => {
    setDraggedCard(null);
  }, []);

  // 拖到看板左右边缘时横向滚动，越靠边越快
  const boardRef = useRef<HTMLDivElement>(null);
  const scrollSpeed = useRef({ x: 0, y: 0 });
  const scrollFrame = useRef<number | null>(null);

  const stopAutoScroll = useCallback(() => {
    scrollSpeed.current = { x: 0, y: 0 };
    if (scrollFrame.current !== null) cancelAnimationFrame(scrollFrame.current);
    scrollFrame.current = null;
  }, []);

  /**
   * 按指针位置更新自动滚动：靠近看板左右边缘时横向滚看板，
   * 靠近外层滚动容器上下边缘时纵向滚（窄屏列纵向排列时用得上）。
   */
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
    // 按经过的时间算位移：帧率被节流（后台、省电模式）时滚动速度不变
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

  // 触摸屏上 HTML5 拖放不可用：长按卡片开始拖，手指移动由这里跟踪
  const [touchPointer, setTouchPointer] = useState<number | null>(null);
  const [touchOverCol, setTouchOverCol] = useState<string | null>(null);

  const handleLongPress = useCallback((recordId: string, pointerId: number) => {
    setDraggedCard(recordId);
    setTouchPointer(pointerId);
    navigator.vibrate?.(10);
  }, []);

  // 放置到列
  const handleDrop = useCallback(async (columnValue: string | null) => {
    if (!draggedCard || !groupField) return;

    const record = records.find(r => r.id === draggedCard);
    if (!record) return;

    // 放回原列不算修改：不发请求，也不产生一条审计记录
    const current = record.props[groupField];
    const field = fields.find(f => f.id === groupField);
    const inOption = typeof current === "string" && (field?.options ?? []).includes(current);
    if ((columnValue === null && !inOption) || current === columnValue) {
      setDraggedCard(null);
      return;
    }

    // 先在本地挪过去，失败再挪回来：卡片放下立即到位，不等网络
    const recordId = draggedCard;
    setRecords(prev => prev.map(r => r.id === recordId ? { ...r, props: { ...r.props, [groupField]: columnValue } } : r));
    setDraggedCard(null);
    try {
      const data = await callOp<{ record: RecordRow }>(
        "record.update",
        { recordId, values: { [groupField]: columnValue } },
        token
      );

      setRecords(prev => prev.map(r => r.id === recordId ? data.record : r));
      setNotice(null);
    } catch (err) {
      setRecords(prev => prev.map(r => r.id === recordId ? record : r));
      setNotice(err instanceof Error ? err.message : "移动卡片失败");
    }
  }, [draggedCard, fields, groupField, records, token]);

  const allColsRef = useRef<KanbanColumn[]>([]);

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

  /**
   * 在某一列里新建卡片。
   * 标题写进第一个文本字段：后端的 record.create 不收 title，
   * 记录标题是从第一个非空文本字段推导的（deriveTitle）。
   * 分组字段直接设为该列的值，这样新卡片出现在点「新建」的那一列里，
   * 而不是一律掉进「未分组」。未分组列（columnValue 为 null）则不设该字段。
   */
  const handleCreate = useCallback(async (title: string, columnValue: string | null) => {
    const values: Record<string, unknown> = {};
    const titleField = fields.find((f) => f.type === "text");
    if (titleField && title) values[titleField.id] = title;
    if (groupField && columnValue !== null) values[groupField] = columnValue;

    try {
      const data = await callOp<{ record: RecordRow }>(
        "record.create",
        { collectionId, values },
        token,
      );
      setRecords((prev) => [...prev, data.record]);
      setNotice(null);
      onRecordsChanged?.();
    } catch (err) {
      setNotice(err instanceof Error ? err.message : "新建卡片失败");
      throw err; // 让表单保留输入，用户可以重试
    }
  }, [collectionId, fields, groupField, token, onRecordsChanged]);

  if (loading) {
    return (
      <div className={styles.loading}>
        加载中...
      </div>
    );
  }

  if (error) {
    return (
      <div className={styles.error}>
        {error}
      </div>
    );
  }

  if (!groupField) {
    return (
      <div className={styles.empty}>
        <p>看板视图需要至少一个单选字段</p>
        <p className={styles.hint}>请先添加单选字段，然后刷新页面</p>
      </div>
    );
  }

  const allCols = applyOrder(columns(), colOrder);
  allColsRef.current = allCols;

  /** 和相邻的可见列交换位置；隐藏的空列跟着原位置走 */
  function moveColumn(id: string, dir: -1 | 1) {
    const ids = allCols.map((c) => c.id);
    const visibleIds = cols.map((c) => c.id);
    const neighbor = visibleIds[visibleIds.indexOf(id) + dir];
    if (!neighbor) return;
    const a = ids.indexOf(id);
    const b = ids.indexOf(neighbor);
    ids[a] = neighbor;
    ids[b] = id;
    saveColOrder(ids);
  }
  // 拖拽中把空列临时放出来，不然卡片拖不进空列
  const cols = hideEmpty && !draggedCard ? allCols.filter((c) => c.records.length > 0) : allCols;
  const hiddenCount = allCols.length - cols.length;

  return (
    <div className={styles.container}>
      <div className={styles.header}>
        {notice && (
          <span className={styles.notice} role="alert">{notice}</span>
        )}
        <div className={styles.groupSelector}>
          <label>分组依据：</label>
          <select
            value={groupField || ""}
            onChange={(e) => setGroupField(e.target.value || null)}
            className={styles.select}
          >
            {fields.filter(f => f.type === "select").map(f => (
              <option key={f.id} value={f.id}>{f.name}</option>
            ))}
          </select>
        </div>
        {colOrder.length > 0 && (
          <button className={styles.resetBtn} type="button" onClick={() => saveColOrder([])}>
            恢复默认列顺序
          </button>
        )}
        <label className={styles.toggle}>
          <input
            type="checkbox"
            checked={hideEmpty}
            onChange={(e) => toggleHideEmpty(e.target.checked)}
          />
          隐藏空列
          {hideEmpty && hiddenCount > 0 && (
            <span className={styles.hiddenCount}>（已隐藏 {hiddenCount} 列）</span>
          )}
        </label>
      </div>

      {cols.length === 0 ? (
        <div className={styles.empty}>
          <p>所有列都是空的</p>
          <button className={styles.showAllBtn} type="button" onClick={() => toggleHideEmpty(false)}>
            显示空列
          </button>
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
            draggedCard={draggedCard}
            onDragStart={handleDragStart}
            onDragEnd={handleDragEnd}
            onDrop={handleDrop}
            touchOver={touchOverCol === col.id}
            onLongPress={handleLongPress}
            onToggle={() => toggleColumn(col.id)}
            onCreate={(title) => handleCreate(title, col.value)}
            onOpen={setPeekId}
          />
        ))}
      </div>
      )}

      {peekId && (
        <RecordPeek
          record={records.find((r) => r.id === peekId) ?? null}
          fields={fields}
          token={token}
          onSaved={(updated) => {
            setRecords((prev) => prev.map((r) => r.id === updated.id ? updated : r));
            setNotice(null);
          }}
          onError={(msg) => setNotice(msg)}
          onClose={() => setPeekId(null)}
        />
      )}
    </div>
  );
}

interface KanbanColumnProps {
  column: KanbanColumn;
  fields: Field[];
  groupField: string;
  draggedCard: string | null;
  onDragStart: (id: string) => void;
  onDragEnd: () => void;
  onDrop: (value: string | null) => void;
  /** 触摸拖拽时手指在这一列上 */
  touchOver: boolean;
  onLongPress: (recordId: string, pointerId: number) => void;
  onToggle: () => void;
  canMoveLeft: boolean;
  canMoveRight: boolean;
  onMove: (dir: -1 | 1) => void;
  onCreate: (title: string) => Promise<void>;
  onOpen: (id: string) => void;
}

function KanbanColumn({
  column,
  fields,
  groupField,
  draggedCard,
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
}: KanbanColumnProps) {
  const [isDragOver, setIsDragOver] = useState(false);
  const [adding, setAdding] = useState(false);

  const handleDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    setIsDragOver(true); // 已是 true 时 React 不会重新渲染
  }, []);

  // 指针移到列内的卡片上也会触发 dragleave，只在真正离开列时取消高亮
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
      className={`${styles.column} ${isDragOver || touchOver ? styles.columnDragOver : ""}`}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      <div className={styles.columnHeader}>
        <button
          className={styles.collapseBtn}
          onClick={onToggle}
          aria-label={column.isCollapsed ? "展开" : "折叠"}
        >
          {column.isCollapsed ? "▸" : "▾"}
        </button>
        <h3 className={styles.columnTitle}>{column.label}</h3>
        <span className={styles.columnCount}>{column.records.length}</span>
        <div className={styles.moveBtns}>
          <button
            className={styles.moveBtn}
            type="button"
            disabled={!canMoveLeft}
            onClick={() => onMove(-1)}
            aria-label={`把「${column.label}」往前移`}
          >
            ‹
          </button>
          <button
            className={styles.moveBtn}
            type="button"
            disabled={!canMoveRight}
            onClick={() => onMove(1)}
            aria-label={`把「${column.label}」往后移`}
          >
            ›
          </button>
        </div>
      </div>

      {!column.isCollapsed && (
        <div className={styles.cards}>
          {column.records.map(record => (
            <KanbanCard
              key={record.id}
              record={record}
              fields={fields}
              groupField={groupField}
              isDragging={draggedCard === record.id}
              onDragStart={() => onDragStart(record.id)}
              onDragEnd={onDragEnd}
              onLongPress={(pointerId) => onLongPress(record.id, pointerId)}
              onOpen={() => onOpen(record.id)}
            />
          ))}
        </div>
      )}

      {!column.isCollapsed && (
        <div className={styles.columnFooter}>
          {adding ? (
            <AddCardForm
              onSubmit={async (title) => {
                await onCreate(title);
                setAdding(false);
              }}
              onCancel={() => setAdding(false)}
            />
          ) : (
            <button className={styles.addBtn} onClick={() => setAdding(true)}>
              ＋ 新建
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/** 列内快速新建：提交失败时保留输入内容，成功才收起 */
function AddCardForm({
  onSubmit,
  onCancel,
}: {
  onSubmit: (title: string) => Promise<void>;
  onCancel: () => void;
}) {
  const [title, setTitle] = useState("");
  const [submitting, setSubmitting] = useState(false);

  async function submit() {
    if (submitting) return;
    setSubmitting(true);
    try {
      await onSubmit(title.trim());
    } catch {
      setSubmitting(false);
    }
  }

  return (
    <div className={styles.addForm}>
      <input
        className={styles.addInput}
        value={title}
        onChange={(e) => setTitle(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            void submit();
          }
          if (e.key === "Escape") onCancel();
        }}
        placeholder="卡片标题"
        aria-label="新卡片标题"
        autoFocus
      />
      <div className={styles.addActions}>
        <button className={styles.addSubmit} onClick={() => void submit()} disabled={submitting}>
          {submitting ? "创建中…" : "创建"}
        </button>
        <button className={styles.addCancel} onClick={onCancel}>
          取消
        </button>
      </div>
    </div>
  );
}

interface KanbanCardProps {
  record: RecordRow;
  fields: Field[];
  groupField: string;
  isDragging: boolean;
  onDragStart: () => void;
  onDragEnd: () => void;
  onLongPress: (pointerId: number) => void;
  onOpen: () => void;
}

function KanbanCard({ record, fields, groupField, isDragging, onDragStart, onDragEnd, onLongPress, onOpen }: KanbanCardProps) {
  const cardRef = useRef<HTMLDivElement>(null);
  const press = useRef<{ x: number; y: number; timer: number } | null>(null);
  const longPressed = useRef(false);
  const pointerType = useRef("mouse");

  const cancelPress = () => {
    if (press.current) window.clearTimeout(press.current.timer);
    press.current = null;
  };

  useEffect(() => cancelPress, []);

  // 长按触发后阻止页面跟着手指滚动；React 的 onTouchMove 是 passive 的，不能 preventDefault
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
    if (e.pointerType !== "touch") return;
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

  // 卡片上只放分组字段以外的选择/日期字段，分组信息已经体现在列上
  const badges = fields.filter((f) => f.id !== groupField && (f.type === "select" || f.type === "multiSelect" || f.type === "date"));

  return (
    <div
      className={`${styles.card} ${isDragging ? styles.cardDragging : ""}`}
      ref={cardRef}
      draggable
      onDragStart={(e) => {
        // 触摸屏走长按拖拽，不让浏览器再启动一次原生拖放
        if (pointerType.current === "touch") {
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
        // 长按拖拽松手后浏览器可能补发一次 click，不当作打开
        if (longPressed.current) {
          longPressed.current = false;
          return;
        }
        onOpen();
      }}
      role="button"
      tabIndex={0}
      aria-label={`打开 ${record.title || "无标题"}`}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onOpen();
        }
      }}
    >
      <div className={styles.cardTitle}>{record.title || "无标题"}</div>
      {badges.length > 0 && (
        <div className={styles.cardBadges}>
          {badges.map((f) => <CardBadge key={f.id} field={f} value={record.props[f.id]} />)}
        </div>
      )}
      <div className={styles.cardMeta}>
        <span className={styles.cardTime}>
          {new Date(record.updatedAt).toLocaleDateString()}
        </span>
      </div>
    </div>
  );
}
