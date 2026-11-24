import { DatabaseToolbar, ToolButton } from "./DatabaseToolbar.tsx";
import { Button } from "@syno/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { callOp } from "../../lib/api.ts";
import styles from "./CollectionPane.module.css";
import TableView, { FieldSettingsModal, type CollectionPrincipal } from "./TableView.tsx";
import KanbanView from "./KanbanView.tsx";
import CalendarView from "./CalendarView.tsx";
import ListView from "./ListView.tsx";
import type { Field, RecordRow } from "./RecordPeek.tsx";
import { TypeIcon } from "./PropertyCells.tsx";
import { TemplateSplitButton, type RecordTemplateItem } from "./TemplateManagerModal.tsx";
import {
  readCollectionViewsProps,
  type CalcType,
  type CollectionViewsProps,
} from "./optionUtils.ts";
import {
  ConditionBar,
  FilterIcon,
  PropertyPicker,
  SortIcon,
  newRule,
  usableFields,
  type BarPop,
  type FilterOp,
  type FilterRule,
  type SortRule,
} from "./FilterPanel.tsx";

export type CollectionView = "table" | "kanban" | "calendar" | "list";

function viewKey(collectionId: string): string {
  return `syno:colview:${collectionId}`;
}

function hideEmptyKey(collectionId: string): string {
  return `syno:kanban-hide-empty:${collectionId}`;
}

function loadView(collectionId: string): CollectionView {
  try {
    const v = localStorage.getItem(viewKey(collectionId));
    return v === "kanban" || v === "calendar" || v === "list" ? v : "table";
  } catch {
    return "table";
  }
}

function loadHideEmpty(collectionId: string): boolean {
  try {
    return localStorage.getItem(hideEmptyKey(collectionId)) === "1";
  } catch {
    return false;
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
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* ignore */
  }
}

const VALID_OPS = new Set<string>(["eq", "neq", "contains", "notContains", "empty", "notEmpty", "gt", "lt"]);
const isRule = (x: unknown): boolean =>
  !!x &&
  typeof x === "object" &&
  typeof (x as FilterRule).id === "string" &&
  typeof (x as FilterRule).field === "string" &&
  typeof (x as FilterRule).op === "string" &&
  VALID_OPS.has((x as FilterRule).op) &&
  typeof (x as FilterRule).value === "string";

const isSort = (x: unknown): boolean =>
  !!x &&
  typeof x === "object" &&
  typeof (x as SortRule).field === "string" &&
  ((x as SortRule).dir === "asc" || (x as SortRule).dir === "desc");


type Pop = BarPop | { kind: "pickFilter" } | { kind: "pickSort" } | { kind: "group" };

export interface CreatedRecordEvent {
  seq: number;
  record: RecordRow;
  fromTemplate: boolean;
  relationTitles?: Record<string, string>;
}

/** 四个视图共用的统一工具栏查询与联动接口 */
export interface ViewQueryProps {
  filters: FilterRule[];
  sorts: SortRule[];
  onFilters: (next: FilterRule[]) => void;
  onSorts: (next: SortRule[]) => void;
  onFields: (
    fields: Field[],
    meta?: { templates?: RecordTemplateItem[]; relationTitles?: Record<string, string> },
  ) => void;
  searchQuery: string;
  createdEvent: CreatedRecordEvent | null;
  schemaVersion: number;
  onOpenSettings: (focusFieldId?: string) => void;
  onOpenRecordFullPage?: (recordId: string) => void;
}

const TABLE_GROUPABLE_TYPES = new Set(["status", "select", "checkbox", "person"]);
const KANBAN_GROUPABLE_TYPES = new Set(["status", "select"]);

export default function CollectionPane({
  collectionId,
  title = "",
  onTitleChange,
  nodeProps,
  onUpdateProps,
  token,
  onRecordsChanged,
  peekCloseSignal,
  onPeekChange,
  inline = false,
  linked = false,
  initialView,
  onViewChange,
  onOpenFullCollection,
  onOpenRecordFullPage,
}: {
  collectionId: string;
  title?: string;
  onTitleChange?: (nextTitle: string) => void;
  nodeProps?: Record<string, unknown>;
  onUpdateProps?: (patch: Record<string, unknown>) => Promise<void> | void;
  token: string;
  onRecordsChanged: () => void;
  peekCloseSignal?: number;
  onPeekChange?: (open: boolean) => void;
  inline?: boolean;
  linked?: boolean;
  initialView?: CollectionView;
  onViewChange?: (next: CollectionView) => void;
  onOpenFullCollection?: (collectionId: string) => void;
  onOpenRecordFullPage?: (recordId: string) => void;
}) {
  const initialViews = useMemo(() => readCollectionViewsProps(nodeProps), []); // eslint-disable-line react-hooks/exhaustive-deps

  // 内联可编辑数据库标题
  const [titleDraft, setTitleDraft] = useState(title);
  const titleFocusedRef = useRef(false);
  const committedTitleRef = useRef(title);
  useEffect(() => {
    committedTitleRef.current = title;
    if (!titleFocusedRef.current) {
      setTitleDraft(title);
    }
  }, [title]);

  const commitTitle = useCallback(async () => {
    const trimmed = titleDraft.trim() || "未命名数据库";
    setTitleDraft(trimmed);
    if (trimmed === committedTitleRef.current) return;
    const prev = committedTitleRef.current;
    committedTitleRef.current = trimmed;
    onTitleChange?.(trimmed);
    try {
      await callOp("node.updateTitle", { nodeId: collectionId, title: trimmed }, token);
      onRecordsChanged();
    } catch (e) {
      committedTitleRef.current = prev;
      setTitleDraft(prev);
      onTitleChange?.(prev);
      setToolbarError(e instanceof Error ? e.message : "重命名数据库失败");
    }
  }, [titleDraft, collectionId, token, onTitleChange, onRecordsChanged]);

  const [view, setView] = useState<CollectionView>(() => initialView ?? loadView(collectionId));
  useEffect(() => {
    if (initialView) setView(initialView);
  }, [initialView]);
  const filtersKey = `syno-col-filters-${collectionId}`;
  const sortsKey = `syno-col-sorts-${collectionId}`;
  const barKey = `syno:colbar:${collectionId}`;

  const [filters, setFiltersState] = useState<FilterRule[]>(() => {
    if (initialViews.filter && initialViews.filter.every(isRule)) {
      return initialViews.filter as FilterRule[];
    }
    return loadJson(filtersKey, [], (v) => Array.isArray(v) && v.every(isRule));
  });

  const [sorts, setSortsState] = useState<SortRule[]>(() => {
    if (initialViews.sort && initialViews.sort.every(isSort)) {
      return initialViews.sort;
    }
    return loadJson(sortsKey, [], (v) => Array.isArray(v) && v.every(isSort));
  });

  const [groupBy, setGroupByState] = useState<string | null>(() => initialViews.groupBy ?? null);
  const [kanbanGroupBy, setKanbanGroupByState] = useState<string | null>(() => initialViews.kanbanGroupBy ?? null);
  const [calculations, setCalculationsState] = useState<Record<string, CalcType>>(
    () => initialViews.calculations ?? {},
  );
  const [persistedWidths, setPersistedWidths] = useState<Record<string, number> | undefined>(
    () => initialViews.columnWidths,
  );
  const [hideEmpty, setHideEmpty] = useState<boolean>(() => loadHideEmpty(collectionId));

  const [barOpen, setBarOpen] = useState<boolean>(() => loadJson(barKey, true, (v) => typeof v === "boolean"));
  const [fields, setFields] = useState<Field[]>([]);
  const [principals, setPrincipals] = useState<CollectionPrincipal[]>([]);
  const [templates, setTemplates] = useState<RecordTemplateItem[]>([]);
  const [relationTitles, setRelationTitles] = useState<Record<string, string>>({});
  const [pop, setPop] = useState<Pop>(null);
  const [moreOpen, setMoreOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [settingsState, setSettingsState] = useState<{ open: boolean; focusFieldId?: string }>({ open: false });
  const [schemaVersion, setSchemaVersion] = useState(0);
  const [createdEvent, setCreatedEvent] = useState<CreatedRecordEvent | null>(null);
  const [toolbarError, setToolbarError] = useState<string | null>(null);

  const searchInputRef = useRef<HTMLInputElement>(null);
  const groupPopRef = useRef<HTMLDivElement>(null);
  const createdSeqRef = useRef(0);

  // 维护持久化视图配置的最新快照与防抖落盘
  const viewsRef = useRef<CollectionViewsProps>({ ...initialViews });
  const dirtyKeysRef = useRef<Set<string>>(new Set());
  const saveTimerRef = useRef<number | undefined>(undefined);

  // 如果 nodeProps 在首帧之后才由 Shell 拉回（如刷新直达 URL），同步未脏改的持久化配置
  useEffect(() => {
    const incoming = readCollectionViewsProps(nodeProps);
    if (Object.keys(incoming).length === 0) return;
    if (!dirtyKeysRef.current.has("groupBy") && incoming.groupBy !== undefined) {
      viewsRef.current.groupBy = incoming.groupBy;
      setGroupByState(incoming.groupBy);
    }
    if (!dirtyKeysRef.current.has("kanbanGroupBy") && incoming.kanbanGroupBy !== undefined) {
      viewsRef.current.kanbanGroupBy = incoming.kanbanGroupBy;
      setKanbanGroupByState(incoming.kanbanGroupBy);
    }
    if (!dirtyKeysRef.current.has("calculations") && incoming.calculations !== undefined) {
      viewsRef.current.calculations = incoming.calculations;
      setCalculationsState(incoming.calculations);
    }
    if (!dirtyKeysRef.current.has("columnWidths") && incoming.columnWidths !== undefined) {
      viewsRef.current.columnWidths = incoming.columnWidths;
      setPersistedWidths(incoming.columnWidths);
    }
    if (!dirtyKeysRef.current.has("filter") && incoming.filter !== undefined && incoming.filter.every(isRule)) {
      viewsRef.current.filter = incoming.filter;
      setFiltersState(incoming.filter as FilterRule[]);
    }
    if (!dirtyKeysRef.current.has("sort") && incoming.sort !== undefined && incoming.sort.every(isSort)) {
      viewsRef.current.sort = incoming.sort;
      setSortsState(incoming.sort);
    }
  }, [nodeProps]);

  const flushViewsPersist = useCallback(() => {
    window.clearTimeout(saveTimerRef.current);
    const payload: CollectionViewsProps = { ...viewsRef.current };
    if (onUpdateProps) {
      void onUpdateProps({ views: payload });
    } else {
      void callOp("node.updateProps", { nodeId: collectionId, props: { views: payload } }, token).catch(() => {});
    }
  }, [collectionId, onUpdateProps, token]);

  const persistViews = useCallback(
    (patch: Partial<CollectionViewsProps>, immediate = false) => {
      for (const k of Object.keys(patch)) {
        dirtyKeysRef.current.add(k);
      }
      viewsRef.current = { ...viewsRef.current, ...patch };
      if (immediate) {
        flushViewsPersist();
      } else {
        window.clearTimeout(saveTimerRef.current);
        saveTimerRef.current = window.setTimeout(flushViewsPersist, 260);
      }
    },
    [flushViewsPersist],
  );

  useEffect(() => () => window.clearTimeout(saveTimerRef.current), []);

  // 拉取工作区成员列表（用于人员列头像与成员选择器，失败静默忽略）
  useEffect(() => {
    let cancelled = false;
    void callOp<{ principals: CollectionPrincipal[] }>("principal.list", {}, token)
      .then((res) => {
        if (!cancelled && Array.isArray(res.principals)) {
          setPrincipals(res.principals);
        }
      })
      .catch(() => {
        /* ignore */
      });
    return () => {
      cancelled = true;
    };
  }, [token]);

  // 点击外部或 Esc 关闭分组菜单
  useEffect(() => {
    if (pop?.kind !== "group") return;
    const onDown = (e: PointerEvent) => {
      const t = e.target as HTMLElement;
      if (groupPopRef.current?.contains(t)) return;
      if (t.closest('[data-pop-anchor="tool-group"]')) return;
      setPop(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setPop(null);
      }
    };
    document.addEventListener("pointerdown", onDown, true);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("pointerdown", onDown, true);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [pop]);

  const setFilters = useCallback(
    (next: FilterRule[] | ((prev: FilterRule[]) => FilterRule[])) => {
      setFiltersState((prev) => {
        const resolved = typeof next === "function" ? next(prev) : next;
        saveJson(filtersKey, resolved);
        persistViews({ filter: resolved.map((r) => ({ id: r.id, field: r.field, op: r.op as FilterOp, value: r.value })) });
        return resolved;
      });
    },
    [filtersKey, persistViews],
  );

  const setSorts = useCallback(
    (next: SortRule[] | ((prev: SortRule[]) => SortRule[])) => {
      setSortsState((prev) => {
        const resolved = typeof next === "function" ? next(prev) : next;
        saveJson(sortsKey, resolved);
        persistViews({ sort: resolved });
        return resolved;
      });
    },
    [sortsKey, persistViews],
  );

  const handleGroupBy = useCallback(
    (fieldId: string | null) => {
      setGroupByState(fieldId);
      persistViews({ groupBy: fieldId }, true);
    },
    [persistViews],
  );

  const handleKanbanGroupBy = useCallback(
    (fieldId: string | null) => {
      setKanbanGroupByState(fieldId);
      persistViews({ kanbanGroupBy: fieldId }, true);
    },
    [persistViews],
  );

  const handleCalculationsChange = useCallback(
    (next: Record<string, CalcType>) => {
      setCalculationsState(next);
      persistViews({ calculations: next }, true);
    },
    [persistViews],
  );

  const handlePersistWidths = useCallback(
    (next: Record<string, number>) => {
      setPersistedWidths(next);
      persistViews({ columnWidths: next }, false);
    },
    [persistViews],
  );

  function toggleHideEmpty(next: boolean) {
    setHideEmpty(next);
    try {
      if (next) localStorage.setItem(hideEmptyKey(collectionId), "1");
      else localStorage.removeItem(hideEmptyKey(collectionId));
    } catch {
      /* ignore */
    }
  }

  function choose(next: CollectionView) {
    setView(next);
    setPop(null);
    onViewChange?.(next);
    if (!inline) {
      try {
        localStorage.setItem(viewKey(collectionId), next);
      } catch {
        /* ignore */
      }
    }
  }

  function showBar(next: boolean) {
    setBarOpen(next);
    saveJson(barKey, next);
  }

  const onFields = useCallback(
    (
      nextFields: Field[],
      meta?: { templates?: RecordTemplateItem[]; relationTitles?: Record<string, string> },
    ) => {
      setFields(nextFields);
      if (meta?.templates) setTemplates(meta.templates);
      if (meta?.relationTitles) {
        setRelationTitles((prev) => ({ ...prev, ...meta.relationTitles }));
      }
    },
    [],
  );

  const closePop = useCallback(() => setPop(null), []);
  const openSettings = useCallback((focusFieldId?: string) => {
    setPop(null);
    setSettingsState({ open: true, focusFieldId });
  }, []);

  const hasConditions = filters.length + sorts.length > 0;
  const barVisible =
    fields.length > 0 &&
    ((hasConditions && barOpen) || pop?.kind === "pickFilter" || pop?.kind === "pickSort");
  const usable = usableFields(fields);

  const tableGroupFields = useMemo(
    () => fields.filter((f) => !f.hidden && TABLE_GROUPABLE_TYPES.has(f.type)),
    [fields],
  );
  const kanbanGroupFields = useMemo(() => {
    const statusList = fields.filter((f) => !f.hidden && f.type === "status");
    const selectList = fields.filter((f) => !f.hidden && f.type === "select");
    return [...statusList, ...selectList];
  }, [fields]);

  const effectiveKanbanGroupBy = useMemo(() => {
    if (kanbanGroupBy && kanbanGroupFields.some((f) => f.id === kanbanGroupBy)) {
      return kanbanGroupBy;
    }
    return kanbanGroupFields[0]?.id ?? null;
  }, [kanbanGroupBy, kanbanGroupFields]);

  const activeGroupFieldName = useMemo(() => {
    if (view === "table" && groupBy) {
      return fields.find((f) => f.id === groupBy)?.name ?? null;
    }
    if (view === "kanban" && effectiveKanbanGroupBy) {
      return fields.find((f) => f.id === effectiveKanbanGroupBy)?.name ?? null;
    }
    return null;
  }, [view, groupBy, effectiveKanbanGroupBy, fields]);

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

  function clickGroup() {
    setPop(pop?.kind === "group" ? null : { kind: "group" });
  }

  const groupSupported = view === "table" || view === "kanban";
  const groupActive = (view === "table" && Boolean(groupBy)) || (view === "kanban" && Boolean(effectiveKanbanGroupBy));

  const query: ViewQueryProps = {
    filters,
    sorts,
    onFilters: setFilters,
    onSorts: setSorts,
    onFields,
    searchQuery,
    createdEvent,
    schemaVersion,
    onOpenSettings: openSettings,
    onOpenRecordFullPage,
  };
  const barPop: BarPop =
    pop?.kind === "pickFilter" || pop?.kind === "pickSort" || pop?.kind === "group" ? null : pop;

  return (
    <div
      className={styles.pane}
      data-testid="collection-root"
      data-inline={inline ? "true" : undefined}
      data-linked={linked ? "true" : undefined}
    >
      {/* 内联可编辑数据库标题（内联/链接视图为紧凑头 + 打开完整数据库入口） */}
      <div className={styles.titleWrap}>
        {linked && (
          <span
            className={styles.linkedBadge}
            data-testid="inline-db-linked-badge"
            title="链接数据库视图：实时同步源数据库数据"
          >
            ↗ 链接视图
          </span>
        )}
        <input
          id={`collection-title-${collectionId}`}
          name="collectionTitle"
          type="text"
          className={styles.titleInput}
          value={titleDraft}
          placeholder="未命名数据库"
          aria-label="数据库标题"
          data-testid="collection-title-input"
          readOnly={linked}
          onFocus={() => {
            if (!linked) titleFocusedRef.current = true;
          }}
          onChange={(e) => {
            if (!linked) setTitleDraft(e.target.value);
          }}
          onBlur={() => {
            if (linked) return;
            titleFocusedRef.current = false;
            void commitTitle();
          }}
          onKeyDown={(e) => {
            if (linked) return;
            if (e.key === "Enter") {
              e.preventDefault();
              e.currentTarget.blur();
            } else if (e.key === "Escape") {
              e.preventDefault();
              setTitleDraft(committedTitleRef.current);
              e.currentTarget.blur();
            }
          }}
        />
        {inline && onOpenFullCollection && (
          <button
            type="button"
            className={styles.openFullBtn}
            data-testid="inline-db-open-full"
            onClick={() => onOpenFullCollection(collectionId)}
            title="打开完整数据库页面"
          >
            ↗ 打开
          </button>
        )}
      </div>

      {/* 唯一单行工具栏（4 视图共享） */}
      <div className={styles.head}>
        <DatabaseToolbar key={collectionId} collectionId={collectionId} view={view} choose={choose}>
            {/* 筛选 */}
            <span className={styles.anchor}>
              <ToolButton
                type="button"
                className={styles.toolBtn}
                data-active={filters.length > 0 ? "true" : undefined}
                data-pop-anchor="tool-filter"
                aria-haspopup="dialog"
                aria-expanded={filters.length > 0 ? barVisible : pop?.kind === "pickFilter"}
                aria-label={filters.length > 0 ? `筛选（${filters.length} 条）` : "筛选"}
                title="筛选"
                onClick={clickFilter}
                disabled={usable.length === 0}
              >
                <FilterIcon />
              </ToolButton>
              {filters.length > 0 && <button type="button" className={styles.conditionPill} aria-label="清除筛选" onClick={() => setFilters([])}>筛选 {filters.length} ×</button>}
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

            {/* 排序 */}
            <span className={styles.anchor}>
              <ToolButton
                type="button"
                className={styles.toolBtn}
                data-active={sorts.length > 0 ? "true" : undefined}
                data-pop-anchor="tool-sort"
                aria-haspopup="dialog"
                aria-expanded={pop?.kind === "pickSort" || pop?.kind === "sort"}
                aria-label={sorts.length > 0 ? `排序（${sorts.length} 条）` : "排序"}
                title="排序"
                onClick={clickSort}
                disabled={usable.length === 0}
              >
                <SortIcon />
              </ToolButton>
              {sorts.length > 0 && <button type="button" className={styles.conditionPill} aria-label="清除排序" onClick={() => setSorts([])}>排序 {sorts.length} ×</button>}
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

            {/* 分组（表格按字段分组 & 看板分组字段统一入口） */}
            <span className={styles.anchor}>
              <ToolButton
                type="button"
                className={styles.toolBtn}
                data-active={groupSupported && groupActive ? "true" : undefined}
                data-pop-anchor="tool-group"
                data-testid="toolbar-group-btn"
                aria-haspopup="menu"
                aria-expanded={pop?.kind === "group"}
                aria-label={activeGroupFieldName ? `分组：${activeGroupFieldName}` : "分组"}
                title={
                  groupSupported
                    ? activeGroupFieldName
                      ? `当前分组：${activeGroupFieldName}`
                      : "按字段分组"
                    : "表格与看板视图支持按字段分组"
                }
                disabled={!groupSupported || fields.length === 0}
                onClick={clickGroup}
              >
                <GroupIcon />
              </ToolButton>
              {groupSupported && activeGroupFieldName && <button type="button" className={styles.conditionPill} onClick={() => view === "table" ? handleGroupBy(null) : clickGroup()}>分组: {activeGroupFieldName}{view === "table" ? " ×" : " ⌄"}</button>}
              {pop?.kind === "group" && (
                <div
                  ref={groupPopRef}
                  className={styles.groupPop}
                  role="menu"
                  aria-label="选择分组字段"
                  data-testid="group-popover"
                >
                  <div className={styles.popTitle}>
                    {view === "kanban" ? "看板分组字段" : "表格按字段分组"}
                  </div>
                  {view === "table" && (
                    <button
                      type="button"
                      role="menuitemradio"
                      aria-checked={!groupBy}
                      className={styles.popItem}
                      data-active={!groupBy ? "true" : undefined}
                      onClick={() => {
                        handleGroupBy(null);
                        setPop(null);
                      }}
                    >
                      <span className={styles.popItemMain}>不分组</span>
                      {!groupBy && <span className={styles.popCheck}>✓</span>}
                    </button>
                  )}
                  {(view === "kanban" ? kanbanGroupFields : tableGroupFields).length === 0 ? (
                    <div className={styles.popEmpty}>
                      {view === "kanban"
                        ? "请先添加「状态」或「单选」字段"
                        : "暂无可分组字段（支持状态 / 单选 / 复选框 / 人员）"}
                    </div>
                  ) : (
                    (view === "kanban" ? kanbanGroupFields : tableGroupFields).map((f) => {
                      const active =
                        view === "kanban" ? effectiveKanbanGroupBy === f.id : groupBy === f.id;
                      return (
                        <button
                          key={f.id}
                          type="button"
                          role="menuitemradio"
                          aria-checked={active}
                          className={styles.popItem}
                          data-active={active ? "true" : undefined}
                          data-group-field={f.id}
                          onClick={() => {
                            if (view === "kanban") {
                              handleKanbanGroupBy(f.id);
                            } else {
                              handleGroupBy(f.id);
                            }
                            setPop(null);
                          }}
                        >
                          <span className={styles.popItemMain}>
                            <TypeIcon type={f.type} />
                            <span>{f.name}</span>
                          </span>
                          {active && <span className={styles.popCheck}>✓</span>}
                        </button>
                      );
                    })
                  )}
                  {view === "kanban" && (
                    <>
                      <div className={styles.popDivider} />
                      <label className={styles.popToggleRow}>
                        <span>隐藏空列</span>
                        <input
                          id={`collection-hide-empty-${collectionId}`}
                          name="hideEmptyColumns"
                          type="checkbox"
                          checked={hideEmpty}
                          onChange={(e) => toggleHideEmpty(e.target.checked)}
                        />
                      </label>
                    </>
                  )}
                </div>
              )}
            </span>

            {/* 搜索 */}
            {searchOpen ? (
              <div className={styles.searchBox}>
                <span className={styles.searchIconIn}>
                  <SearchIcon />
                </span>
                <input
                  id={`collection-search-${collectionId}`}
                  name="collectionSearch"
                  ref={searchInputRef}
                  type="text"
                  className={styles.searchInput}
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Escape") {
                      setSearchQuery("");
                      setSearchOpen(false);
                    }
                  }}
                  onBlur={() => {
                    if (!searchQuery.trim()) setSearchOpen(false);
                  }}
                  placeholder="搜索记录…"
                  aria-label="搜索记录"
                  autoFocus
                />
                <button
                  type="button"
                  className={styles.searchClear}
                  aria-label="清空搜索"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => {
                    setSearchQuery("");
                    setSearchOpen(false);
                  }}
                >
                  <XSmallIcon />
                </button>
              </div>
            ) : (
              <ToolButton
                type="button"
                className={styles.toolBtn}
                data-active={searchQuery.trim() ? "true" : undefined}
                aria-label="搜索"
                title="表内搜索"
                onClick={() => {
                  setSearchOpen(true);
                  window.setTimeout(() => searchInputRef.current?.focus(), 0);
                }}
              >
                <SearchIcon />
              </ToolButton>
            )}

            {/* 唯一属性设置按钮 */}
            <ToolButton
              type="button"
              className={styles.toolBtn}
              aria-haspopup="dialog"
              aria-label="属性设置"
              title="属性与列显示设置"
              data-testid="toolbar-properties-btn"
              disabled={fields.length === 0}
              onClick={() => openSettings()}
            >
              <SlidersIcon />
            </ToolButton>

            <ToolButton
              title="全屏"
              onClick={(event) => {
                const pane = event.currentTarget.closest<HTMLElement>('[data-testid="collection-root"]');
                const action = document.fullscreenElement ? document.exitFullscreen() : pane?.requestFullscreen();
                void action?.catch(() => setToolbarError("无法切换全屏"));
              }}
            >
              <FullscreenIcon />
            </ToolButton>
            <div
              className={styles.anchor}
              onBlur={(event) => {
                if (!event.currentTarget.contains(event.relatedTarget)) setMoreOpen(false);
              }}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  setMoreOpen(false);
                  event.currentTarget.querySelector("button")?.focus();
                }
              }}
            >
              <ToolButton title="更多" aria-expanded={moreOpen} onClick={() => setMoreOpen(!moreOpen)}>
                <MoreDotsIcon />
              </ToolButton>
              {moreOpen && (
                <div className={styles.groupPop}>
                  <Button
                    type="button"
                    variant="ghost"
                    onClick={() => {
                      setMoreOpen(false);
                      openSettings();
                    }}
                  >
                    属性与列显示设置
                  </Button>
                </div>
              )}
            </div>
            {/* 蓝色主按钮：新建 ▾（含模板管理） */}
            <TemplateSplitButton
              inline={inline}
              collectionId={collectionId}
              token={token}
              fields={fields}
              templates={templates}
              relationTitles={relationTitles}
              onTemplatesChange={setTemplates}
              onError={setToolbarError}
              onRecordCreated={(rec, opts) => {
                if (opts.relationTitles) {
                  setRelationTitles((prev) => ({ ...prev, ...opts.relationTitles }));
                }
                createdSeqRef.current += 1;
                setCreatedEvent({
                  seq: createdSeqRef.current,
                  record: rec,
                  fromTemplate: opts.fromTemplate,
                  relationTitles: opts.relationTitles,
                });
                onRecordsChanged();
              }}
            />
        </DatabaseToolbar>

        {toolbarError && (
          <div className={styles.bannerError} role="alert">
            {toolbarError}
          </div>
        )}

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
        <TableView
          collectionId={collectionId}
          token={token}
          principals={principals}
          onRecordsChanged={onRecordsChanged}
          peekCloseSignal={peekCloseSignal}
          onPeekChange={onPeekChange}
          groupBy={groupBy}
          onGroupBy={handleGroupBy}
          calculations={calculations}
          onCalculationsChange={handleCalculationsChange}
          persistedWidths={persistedWidths}
          onPersistWidths={handlePersistWidths}
          {...query}
        />
      ) : view === "kanban" ? (
        <KanbanView
          collectionId={collectionId}
          token={token}
          onRecordsChanged={onRecordsChanged}
          peekCloseSignal={peekCloseSignal}
          onPeekChange={onPeekChange}
          groupField={effectiveKanbanGroupBy}
          onGroupFieldChange={handleKanbanGroupBy}
          hideEmpty={hideEmpty}
          {...query}
        />
      ) : view === "calendar" ? (
        <CalendarView
          collectionId={collectionId}
          token={token}
          onRecordsChanged={onRecordsChanged}
          peekCloseSignal={peekCloseSignal}
          onPeekChange={onPeekChange}
          {...query}
        />
      ) : (
        <ListView
          collectionId={collectionId}
          token={token}
          onRecordsChanged={onRecordsChanged}
          peekCloseSignal={peekCloseSignal}
          onPeekChange={onPeekChange}
          {...query}
        />
      )}

      {settingsState.open && (
        <FieldSettingsModal
          fields={fields}
          focusFieldId={settingsState.focusFieldId}
          token={token}
          collectionId={collectionId}
          onClose={() => setSettingsState({ open: false })}
          onSaved={(nextFields) => {
            setFields(nextFields);
            persistViews({ visibleFields: nextFields.filter((f) => !f.hidden).map((f) => f.id) }, false);
            setSchemaVersion((v) => v + 1);
            onRecordsChanged();
          }}
        />
      )}
    </div>
  );
}

/* ------------------------------ 单色线性图标 ------------------------------ */

const ICON16 = {
  width: 15,
  height: 15,
  viewBox: "0 0 24 24",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 1.9,
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const,
  "aria-hidden": true,
};

function FullscreenIcon() {
  return (
    <svg {...ICON16}>
      <path d="M8 3H5a2 2 0 0 0-2 2v3M21 8V5a2 2 0 0 0-2-2h-3M3 16v3a2 2 0 0 0 2 2h3M16 21h3a2 2 0 0 0 2-2v-3" />
    </svg>
  );
}

function MoreDotsIcon() {
  return (
    <svg {...ICON16}>
      <circle cx="5" cy="12" r="1.4" fill="currentColor" stroke="none" />
      <circle cx="12" cy="12" r="1.4" fill="currentColor" stroke="none" />
      <circle cx="19" cy="12" r="1.4" fill="currentColor" stroke="none" />
    </svg>
  );
}

function GroupIcon() {
  return (
    <svg {...ICON16}>
      <rect x="3" y="4" width="18" height="6" rx="1.5" />
      <rect x="3" y="14" width="18" height="6" rx="1.5" />
    </svg>
  );
}

function SearchIcon() {
  return (
    <svg {...ICON16}>
      <circle cx="11" cy="11" r="7" />
      <path d="m20 20-3.5-3.5" />
    </svg>
  );
}

function SlidersIcon() {
  return (
    <svg {...ICON16}>
      <path d="M4 7h10M18 7h2M4 17h4M12 17h8" />
      <circle cx="16" cy="7" r="2" />
      <circle cx="10" cy="17" r="2" />
    </svg>
  );
}

function XSmallIcon() {
  return (
    <svg {...ICON16} width={13} height={13}>
      <path d="M18 6 6 18M6 6l12 12" />
    </svg>
  );
}
