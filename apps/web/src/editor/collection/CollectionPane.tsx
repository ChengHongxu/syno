import { useCallback, useEffect, useState } from "react";
import styles from "./CollectionPane.module.css";
import TableView from "./TableView.tsx";
import KanbanView from "./KanbanView.tsx";
import CalendarView from "./CalendarView.tsx";
import ListView from "./ListView.tsx";
import {
  ConditionBar,
  FilterIcon,
  PropertyPicker,
  SortIcon,
  newRule,
  usableFields,
  type BarPop,
  type FieldLike,
  type FilterRule,
  type SortRule,
} from "./FilterPanel.tsx";

export type CollectionView = "table" | "kanban" | "calendar" | "list";

/**
 * 当前视图、筛选、排序、条件条开关都按集合记在 localStorage（拍板#5：本轮持久化用本地存储，
 * 视图级共享配置是 C 类 X-03，不做）。筛选 / 排序沿用 C4a 之前表格用的键，老数据不丢。
 */
function viewKey(collectionId: string): string {
  return `syno:colview:${collectionId}`;
}

function loadView(collectionId: string): CollectionView {
  try {
    const v = localStorage.getItem(viewKey(collectionId));
    return v === "kanban" || v === "calendar" || v === "list" ? v : "table";
  } catch {
    return "table"; // 隐私模式 / 存储被禁：只是刷新后回到表格
  }
}

function loadJson<T>(key: string, fallback: T, ok: (v: unknown) => boolean): T {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    const v: unknown = JSON.parse(raw);
    return ok(v) ? (v as T) : fallback;
  } catch {
    return fallback;
  }
}

function saveJson(key: string, value: unknown) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* 存不进去只是刷新后丢条件 */ }
}

const isRule = (x: unknown): boolean =>
  !!x && typeof x === "object" && typeof (x as FilterRule).id === "string" && typeof (x as FilterRule).field === "string"
  && typeof (x as FilterRule).op === "string" && typeof (x as FilterRule).value === "string";
const isSort = (x: unknown): boolean =>
  !!x && typeof x === "object" && typeof (x as SortRule).field === "string" && ((x as SortRule).dir === "asc" || (x as SortRule).dir === "desc");

const VIEWS: { id: CollectionView; label: string }[] = [
  { id: "table", label: "表格" },
  { id: "kanban", label: "看板" },
  { id: "calendar", label: "日历" },
  { id: "list", label: "列表" },
];

/** 条件条 + 工具栏上的弹层：工具栏两个按钮在没有条件时各弹一个属性选择器 */
type Pop = BarPop | { kind: "pickFilter" } | { kind: "pickSort" };

/** 视图共用的筛选 / 排序接口 */
export interface ViewQueryProps {
  filters: FilterRule[];
  sorts: SortRule[];
  onFilters: (next: FilterRule[]) => void;
  onSorts: (next: SortRule[]) => void;
  /** 视图加载到字段后告诉外层，条件条要用字段名、类型和选项 */
  onFields: (fields: FieldLike[]) => void;
}

/**
 * 集合内容区：视图 tab（D-13）+ 右侧筛选 / 排序按钮 + 条件条（D-39），下面是当前视图。
 * 筛选、排序放在这一层而不是各视图里，是为了切换视图时条件不丢、条件条位置不跳。
 */
export default function CollectionPane({
  collectionId,
  token,
  onRecordsChanged,
  peekCloseSignal,
  onPeekChange,
}: {
  collectionId: string;
  token: string;
  onRecordsChanged: () => void;
  /** 自增信号：审计面板打开到 1 时各视图清掉自己的 Side Peek（D-25） */
  peekCloseSignal?: number;
  /** 视图里点开 / 关闭 Side Peek 时通知外层（D-25 反向互斥） */
  onPeekChange?: (open: boolean) => void;
}) {
  const [view, setView] = useState<CollectionView>(() => loadView(collectionId));
  const filtersKey = `syno-col-filters-${collectionId}`;
  const sortsKey = `syno-col-sorts-${collectionId}`;
  const barKey = `syno:colbar:${collectionId}`;
  const [filters, setFilters] = useState<FilterRule[]>(() =>
    loadJson(filtersKey, [], (v) => Array.isArray(v) && v.every(isRule)));
  const [sorts, setSorts] = useState<SortRule[]>(() =>
    loadJson(sortsKey, [], (v) => Array.isArray(v) && v.every(isSort)));
  // 11：有条件时点「筛选」只切换条件条显示；这个开关也记住，刷新后保持
  const [barOpen, setBarOpen] = useState<boolean>(() => loadJson(barKey, true, (v) => typeof v === "boolean"));
  const [fields, setFields] = useState<FieldLike[]>([]);
  const [pop, setPop] = useState<Pop>(null);
  // 视图自己的工具（看板的搜索、视图设置）挂到 tab 行右侧这个槽里
  const [slot, setSlot] = useState<HTMLDivElement | null>(null);

  useEffect(() => { saveJson(filtersKey, filters); }, [filters, filtersKey]);
  useEffect(() => { saveJson(sortsKey, sorts); }, [sorts, sortsKey]);

  function choose(next: CollectionView) {
    setView(next);
    setPop(null);
    try { localStorage.setItem(viewKey(collectionId), next); } catch { /* 存不进去就只是下次打开回到表格 */ }
  }

  function showBar(next: boolean) {
    setBarOpen(next);
    saveJson(barKey, next);
  }

  const onFields = useCallback((f: FieldLike[]) => setFields(f), []);
  const closePop = useCallback(() => setPop(null), []);

  const hasConditions = filters.length + sorts.length > 0;
  const barVisible = fields.length > 0 && ((hasConditions && barOpen) || pop?.kind === "pickFilter" || pop?.kind === "pickSort");
  const usable = usableFields(fields);

  function clickFilter() {
    if (filters.length === 0) {
      setPop(pop?.kind === "pickFilter" ? null : { kind: "pickFilter" });
      return;
    }
    setPop(null);
    showBar(!barOpen);
  }

  function clickSort() {
    if (sorts.length === 0) {
      setPop(pop?.kind === "pickSort" ? null : { kind: "pickSort" });
      return;
    }
    showBar(true);
    setPop(pop?.kind === "sort" ? null : { kind: "sort" });
  }

  const query: ViewQueryProps = { filters, sorts, onFilters: setFilters, onSorts: setSorts, onFields };
  const barPop: BarPop = pop?.kind === "pickFilter" || pop?.kind === "pickSort" ? null : pop;

  return (
    <div className={styles.pane}>
      <div className={styles.head}>
        <div className={styles.topRow}>
          <div className={styles.viewTabs} role="tablist" aria-label="视图">
            {VIEWS.map((v) => (
              <button
                key={v.id}
                type="button"
                role="tab"
                className={styles.viewTab}
                aria-selected={view === v.id}
                onClick={() => choose(v.id)}
              >
                <ViewIcon id={v.id} />
                <span>{v.label}</span>
              </button>
            ))}
          </div>
          <span className={styles.spacer} />
          <div className={styles.tools}>
            <span className={styles.anchor}>
              <button
                type="button"
                className={styles.toolBtn}
                data-active={filters.length > 0 || undefined}
                data-pop-anchor="tool-filter"
                aria-haspopup="dialog"
                aria-expanded={filters.length > 0 ? barVisible : pop?.kind === "pickFilter"}
                aria-label={filters.length > 0 ? `筛选（${filters.length} 条）` : "筛选"}
                title="筛选"
                onClick={clickFilter}
                disabled={usable.length === 0}
              >
                <FilterIcon />
              </button>
              {pop?.kind === "pickFilter" && (
                <PropertyPicker
                  anchorKey="tool-filter"
                  align="right"
                  fields={usable}
                  placeholder="筛选方式…"
                  label="选择筛选属性"
                  onClose={closePop}
                  onPick={(id) => {
                    const r = newRule(fields, id);
                    if (!r) return;
                    setFilters((prev) => [...prev, r]);
                    showBar(true);
                    setPop({ kind: "filter", id: r.id });
                  }}
                />
              )}
            </span>
            <span className={styles.anchor}>
              <button
                type="button"
                className={styles.toolBtn}
                data-active={sorts.length > 0 || undefined}
                data-pop-anchor="tool-sort"
                aria-haspopup="dialog"
                aria-expanded={pop?.kind === "pickSort" || pop?.kind === "sort"}
                aria-label={sorts.length > 0 ? `排序（${sorts.length} 条）` : "排序"}
                title="排序"
                onClick={clickSort}
                disabled={usable.length === 0}
              >
                <SortIcon />
              </button>
              {pop?.kind === "pickSort" && (
                <PropertyPicker
                  anchorKey="tool-sort"
                  align="right"
                  fields={usable}
                  placeholder="排序方式…"
                  label="选择排序属性"
                  onClose={closePop}
                  onPick={(id) => {
                    setSorts([{ field: id, dir: "asc" }]);
                    showBar(true);
                    setPop({ kind: "sort" });
                  }}
                />
              )}
            </span>
            <div ref={setSlot} className={styles.slot} />
          </div>
        </div>
        {barVisible && (
          <ConditionBar
            fields={fields}
            filters={filters}
            sorts={sorts}
            onFilters={setFilters}
            onSorts={setSorts}
            pop={barPop}
            setPop={setPop}
          />
        )}
      </div>
      {view === "table" ? (
        <TableView collectionId={collectionId} token={token} onRecordsChanged={onRecordsChanged} peekCloseSignal={peekCloseSignal} onPeekChange={onPeekChange} {...query} />
      ) : view === "kanban" ? (
        <KanbanView collectionId={collectionId} token={token} onRecordsChanged={onRecordsChanged} toolbarSlot={slot} peekCloseSignal={peekCloseSignal} onPeekChange={onPeekChange} {...query} />
      ) : view === "calendar" ? (
        <CalendarView collectionId={collectionId} token={token} onRecordsChanged={onRecordsChanged} peekCloseSignal={peekCloseSignal} onPeekChange={onPeekChange} {...query} />
      ) : (
        <ListView collectionId={collectionId} token={token} onRecordsChanged={onRecordsChanged} peekCloseSignal={peekCloseSignal} onPeekChange={onPeekChange} {...query} />
      )}
    </div>
  );
}

/** 20×20 类型图标（07 视图 tab 图标 20×20） */
function ViewIcon({ id }: { id: CollectionView }) {
  const common = { width: 20, height: 20, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 2, strokeLinecap: "round" as const, strokeLinejoin: "round" as const, "aria-hidden": true };
  if (id === "table") {
    return (
      <svg {...common}>
        <rect x="3" y="4" width="18" height="16" rx="2" />
        <line x1="3" y1="10" x2="21" y2="10" />
        <line x1="9" y1="10" x2="9" y2="20" />
      </svg>
    );
  }
  if (id === "kanban") {
    return (
      <svg {...common}>
        <rect x="3" y="3" width="7" height="18" rx="1" />
        <rect x="14" y="3" width="7" height="10" rx="1" />
      </svg>
    );
  }
  if (id === "calendar") {
    return (
      <svg {...common}>
        <rect x="3" y="4" width="18" height="17" rx="2" />
        <line x1="16" y1="2" x2="16" y2="6" />
        <line x1="8" y1="2" x2="8" y2="6" />
        <line x1="3" y1="10" x2="21" y2="10" />
      </svg>
    );
  }
  return (
    <svg {...common}>
      <line x1="8" y1="6" x2="21" y2="6" />
      <line x1="8" y1="12" x2="21" y2="12" />
      <line x1="8" y1="18" x2="21" y2="18" />
      <line x1="3" y1="6" x2="3.01" y2="6" />
      <line x1="3" y1="12" x2="3.01" y2="12" />
      <line x1="3" y1="18" x2="3.01" y2="18" />
    </svg>
  );
}
