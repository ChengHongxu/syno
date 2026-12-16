import { DatabaseToolbar, ToolButton } from "./DatabaseToolbar.tsx";
import { Suspense, lazy, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { stableStringify } from "../../lib/idb-cache.ts";
import { callOp } from "../../lib/api.ts";
import { navigate, useRoute } from "../../router/router.ts";
import styles from "./CollectionPane.module.css";
import TableView, { FieldSettingsModal, type CollectionPrincipal } from "./TableView.tsx";
import KanbanView from "./KanbanView.tsx";
import CalendarView from "./CalendarView.tsx";
import ListView from "./ListView.tsx";
import type { Field, RecordRow } from "./RecordPeek.tsx";
import { TypeIcon } from "./PropertyCells.tsx";
import { TemplateSplitButton, type RecordTemplateItem } from "./TemplateManagerModal.tsx";
import {
  collectionPageRoute,
  createDefaultSavedViews,
  readCollectionViewsProps,
  readSavedViews,
  resolveCollectionView,
  type CalcType,
  type CollectionViewsProps,
  type SavedViewFilterRule,
  type SavedViewLayout,
  type SavedViewSpec,
} from "./optionUtils.ts";
import {
  ConditionBar,
  FilterIcon,
  PropertyPicker,
  SortIcon,
  VALID_FILTER_OPS,
  newRule,
  usableFields,
  type BarPop,
  type FilterCombinator,
  type FilterOp,
  type FilterRule,
  type SortRule,
} from "./FilterPanel.tsx";

const LazyGalleryView = lazy(() => import("./GalleryView.tsx"));
const LazyTimelineView = lazy(() => import("./TimelineView.tsx"));

export type InlineCollectionView = "table" | "kanban" | "calendar" | "list";
export type CollectionView = SavedViewLayout;

function isInlineView(v: CollectionView): v is InlineCollectionView {
  return v === "table" || v === "kanban" || v === "calendar" || v === "list";
}

function activeViewStorageKey(collectionId: string): string {
  return `syno:colview-id:${collectionId}`;
}

function loadStoredViewId(collectionId: string): string | null {
  try {
    return localStorage.getItem(activeViewStorageKey(collectionId));
  } catch {
    return null;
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

function toUiFilterRule(raw: SavedViewFilterRule, fallbackId: string): FilterRule | null {
  if (!raw || typeof raw.field !== "string" || typeof raw.op !== "string") return null;
  const op = VALID_FILTER_OPS.has(raw.op) ? (raw.op as FilterOp) : null;
  if (!op) return null;
  let value = "";
  if (Array.isArray(raw.value)) {
    value = raw.value.map(String).join(",");
  } else if (raw.value !== undefined && raw.value !== null) {
    value = String(raw.value);
  }
  return {
    id: typeof raw.id === "string" && raw.id ? raw.id : fallbackId,
    field: raw.field,
    op,
    value,
  };
}

function extractFiltersFromView(v: SavedViewSpec): {
  filters: FilterRule[];
  combinator: FilterCombinator;
} {
  if (v.filterGroup && Array.isArray(v.filterGroup.rules) && v.filterGroup.rules.length > 0) {
    const out: FilterRule[] = [];
    v.filterGroup.rules.forEach((item, idx) => {
      if ("field" in item) {
        const parsed = toUiFilterRule(item, `vf_${v.id}_${idx}`);
        if (parsed) out.push(parsed);
      }
    });
    return { filters: out, combinator: v.filterGroup.combinator };
  }
  if (Array.isArray(v.filters) && v.filters.length > 0) {
    const out: FilterRule[] = [];
    v.filters.forEach((item, idx) => {
      const parsed = toUiFilterRule(item, `vf_${v.id}_${idx}`);
      if (parsed) out.push(parsed);
    });
    return { filters: out, combinator: "and" };
  }
  return { filters: [], combinator: "and" };
}

function serializeViewFilters(
  viewSpec: SavedViewSpec,
  rules: FilterRule[],
  combinator: FilterCombinator,
): SavedViewSpec {
  const serialized: SavedViewFilterRule[] = rules.map((r) => ({
    id: r.id,
    field: r.field,
    op: r.op,
    value: r.value,
  }));
  const next: SavedViewSpec = { ...viewSpec };
  if (combinator === "or" && serialized.length > 0) {
    next.filterGroup = { combinator: "or", rules: serialized };
    delete next.filters;
  } else {
    delete next.filterGroup;
    if (serialized.length > 0) next.filters = serialized;
    else delete next.filters;
  }
  return next;
}

type Pop = BarPop | { kind: "pickFilter" } | { kind: "pickSort" } | { kind: "group" };

export interface CreatedRecordEvent {
  seq: number;
  record: RecordRow;
  fromTemplate: boolean;
  relationTitles?: Record<string, string>;
}

/** 全部集合视图共用的统一工具栏查询与联动接口 */
export interface ViewQueryProps {
  filters: FilterRule[];
  filterCombinator?: FilterCombinator;
  sorts: SortRule[];
  visibleFields?: string[];
  onFilters: (next: FilterRule[]) => void;
  onFilterCombinator?: (next: FilterCombinator) => void;
  onSorts: (next: SortRule[]) => void;
  onVisibleFieldsChange?: (next: string[]) => void;
  onFields: (
    fields: Field[],
    meta?: {
      templates?: RecordTemplateItem[];
      savedViews?: SavedViewSpec[];
      relationTitles?: Record<string, string>;
      requestedAt?: number;
    },
  ) => void;
  searchQuery: string;
  createdEvent: CreatedRecordEvent | null;
  schemaVersion: number;
  onOpenSettings: (focusFieldId?: string) => void;
  onOpenRecordFullPage?: (recordId: string) => void;
}

const TABLE_GROUPABLE_TYPES = new Set(["status", "select", "checkbox", "person"]);

export default function CollectionPane({
  collectionId,
  title = "",
  onTitleChange,
  nodeProps,
  token,
  onRecordsChanged,
  peekCloseSignal,
  onPeekChange,
  inline = false,
  linked = false,
  initialView,
  onViewChange,
  viewConfigOverride,
  onViewConfigChange,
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
  onViewChange?: (next: InlineCollectionView) => void;
  viewConfigOverride?: CollectionViewsProps | null;
  onViewConfigChange?: (next: CollectionViewsProps) => void;
  onOpenFullCollection?: (collectionId: string) => void;
  onOpenRecordFullPage?: (recordId: string) => void;
}) {
  const route = useRoute();
  const pageRoute = collectionPageRoute(route, collectionId, inline);
  const selectionRequest = useRef(0);
  useLayoutEffect(() => () => { selectionRequest.current++; }, [route]);
  const useLocalViewConfig = Boolean(onViewConfigChange);
  const legacyViews = useMemo(
    () =>
      useLocalViewConfig && viewConfigOverride
        ? readCollectionViewsProps({ views: viewConfigOverride })
        : readCollectionViewsProps(nodeProps),
    [], // eslint-disable-line react-hooks/exhaustive-deps
  );

  // 持久化多视图列表（数据库 collection.props.savedViews，缺省时无缝回退至默认 4 视图）
  const [savedViews, setSavedViews] = useState<SavedViewSpec[]>(
    () => readSavedViews(nodeProps) ?? createDefaultSavedViews(legacyViews),
  );
  const savedViewsRef = useRef<SavedViewSpec[]>(savedViews);
  const viewsDirtyRef = useRef(false);
  const confirmedViewsRef = useRef(savedViews);
  const lastSavedAt = useRef(0);
  const saveQueue = useRef<Promise<SavedViewSpec[] | undefined>>(Promise.resolve(undefined));
  const saveTimerRef = useRef<number | undefined>(undefined);
  const [pendingViewIds, setPendingViewIds] = useState<string[]>([]);

  const [localViewId, setLocalViewId] = useState<string>(() => {
    if (initialView) {
      const matched = savedViews.find((v) => v.layout === initialView);
      if (matched) return matched.id;
    }
    if (!inline) {
      const stored = loadStoredViewId(collectionId);
      if (stored) return stored;
    }
    return savedViews[0]!.id;
  });

  useEffect(() => {
    if (!initialView) return;
    const list = savedViewsRef.current;
    const cur = list.find((v) => v.id === localViewId);
    if (cur?.layout === initialView) return;
    const matched = list.find((v) => v.layout === initialView);
    if (matched) setLocalViewId(matched.id);
  }, [initialView, localViewId]);

  const syncSavedViews = useCallback((incoming: SavedViewSpec[]) => {
    if (!incoming.length) return;
    confirmedViewsRef.current = incoming;
    setPendingViewIds((pending) => pending.length ? [] : pending);
    const current = savedViewsRef.current;
    if (stableStringify(incoming) === stableStringify(current)) return;
    savedViewsRef.current = incoming;
    setSavedViews(incoming);
  }, []);

  const incomingViews = stableStringify(readSavedViews(nodeProps));
  useEffect(() => {
    if (viewsDirtyRef.current) return;
    const incoming: SavedViewSpec[] | null = JSON.parse(incomingViews);
    if (incoming) syncSavedViews(incoming);
  }, [incomingViews, syncSavedViews]);

  // 保存队列仍包含待确认的视图，工具栏与路由只使用已确认的视图。
  const selectableViews = pendingViewIds.length
    ? savedViews.filter((view) => !pendingViewIds.includes(view.id))
    : savedViews;
  const activeView = resolveCollectionView(selectableViews, localViewId, pageRoute?.viewId);
  const activeViewId = activeView.id;
  useEffect(() => {
    if (nodeProps && pageRoute && !pageRoute.viewId) {
      navigate({ ...pageRoute, viewId: activeViewId }, { replace: true });
    }
  }, [nodeProps, pageRoute, activeViewId]);
  const view: CollectionView = activeView.layout;
  const filterKey = stableStringify(extractFiltersFromView(activeView));
  const { filters, combinator: filterCombinator } = useMemo<ReturnType<typeof extractFiltersFromView>>(
    () => JSON.parse(filterKey), [filterKey],
  );
  const sortKey = stableStringify(activeView.sorts ?? []);
  const sorts = useMemo<SortRule[]>(() => JSON.parse(sortKey), [sortKey]);
  const groupBy = activeView.groupBy ?? null;
  const visibleFields = activeView.visibleFields;
  const calculations = useMemo(() => activeView.calculations ?? {}, [activeView.calculations]);
  const persistedWidths = activeView.columnWidths;
  const hideEmpty = Boolean(activeView.hideEmpty);

  // 内联可编辑数据库标题
  const [titleDraft, setTitleDraft] = useState(title);
  const titleFocusedRef = useRef(false);
  const committedTitleRef = useRef(title);
  useEffect(() => {
    committedTitleRef.current = title;
    if (!titleFocusedRef.current) setTitleDraft(title);
  }, [title]);

  const barKey = `syno:colbar:${collectionId}`;
  const [barOpen, setBarOpen] = useState<boolean>(() => loadJson(barKey, true, (v) => typeof v === "boolean"));
  const [fields, setFields] = useState<Field[]>([]);
  const [principals, setPrincipals] = useState<CollectionPrincipal[]>([]);
  const [templates, setTemplates] = useState<RecordTemplateItem[]>([]);
  const [relationTitles, setRelationTitles] = useState<Record<string, string>>({});
  const [pop, setPop] = useState<Pop>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [settingsState, setSettingsState] = useState<{ open: boolean; focusFieldId?: string }>({ open: false });
  const [schemaVersion, setSchemaVersion] = useState(0);
  const [createdEvent, setCreatedEvent] = useState<CreatedRecordEvent | null>(null);
  const [toolbarError, setToolbarError] = useState<string | null>(null);

  const searchInputRef = useRef<HTMLInputElement>(null);
  const groupPopRef = useRef<HTMLDivElement>(null);
  const createdSeqRef = useRef(0);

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

  const flushSavedViews = useCallback(
    (viewsToSave: SavedViewSpec[]) => {
      window.clearTimeout(saveTimerRef.current);
      if (useLocalViewConfig && onViewConfigChange) {
        const cur = viewsToSave.find((v) => v.id === activeViewId) ?? viewsToSave[0];
        if (cur) {
          const parsed = extractFiltersFromView(cur);
          onViewConfigChange({
            groupBy: cur.layout === "table" ? cur.groupBy ?? null : undefined,
            kanbanGroupBy: cur.layout === "kanban" ? cur.groupBy ?? null : undefined,
            calculations: cur.calculations,
            columnWidths: cur.columnWidths,
            filter: parsed.filters.map((r) => ({ id: r.id, field: r.field, op: r.op, value: r.value })),
            sort: cur.sorts,
            visibleFields: cur.visibleFields,
          });
        }
        viewsDirtyRef.current = false;
        return Promise.resolve(viewsToSave);
      }
      const save = saveQueue.current.then(async () => {
        const { savedViews: confirmed } = await callOp<{ savedViews: SavedViewSpec[] }>(
          "collection.saveViews", { collectionId, savedViews: viewsToSave }, token,
        );
        lastSavedAt.current = performance.now();
        confirmedViewsRef.current = confirmed;
        if (savedViewsRef.current === viewsToSave) {
          viewsDirtyRef.current = false;
          syncSavedViews(confirmed);
          setToolbarError(null);
        } else {
          setPendingViewIds((pending) => {
            const unconfirmed = pending.filter((id) => !confirmed.some((view) => view.id === id));
            return unconfirmed.length === pending.length ? pending : unconfirmed;
          });
        }
        return confirmed;
      })
        .catch((err) => {
          if (savedViewsRef.current === viewsToSave) {
            viewsDirtyRef.current = false;
            syncSavedViews(confirmedViewsRef.current);
            setToolbarError(err instanceof Error ? err.message : "保存视图配置失败");
          }
          return undefined;
        });
      saveQueue.current = save;
      return save;
    },
    [activeViewId, collectionId, onViewConfigChange, syncSavedViews, token, useLocalViewConfig],
  );

  const commitSavedViews = useCallback(
    (updater: (prev: SavedViewSpec[]) => SavedViewSpec[], immediate = false) => {
      const current = savedViewsRef.current;
      const next = updater(current);
      if (stableStringify(next) === stableStringify(current)) return;
      viewsDirtyRef.current = true;
      savedViewsRef.current = next;
      setSavedViews(next);
      if (immediate) return flushSavedViews(next);
      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = window.setTimeout(() => flushSavedViews(savedViewsRef.current), 260);
    },
    [flushSavedViews],
  );

  const updateActiveView = useCallback(
    (updater: (cur: SavedViewSpec) => SavedViewSpec, immediate = false) => {
      commitSavedViews(
        (prev) =>
          prev.map((v) => (v.id === activeView.id ? updater(v) : v)),
        immediate,
      );
    },
    [activeView.id, commitSavedViews],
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
      updateActiveView((cur) => {
        const current = extractFiltersFromView(cur);
        const resolved = typeof next === "function" ? next(current.filters) : next;
        return serializeViewFilters(cur, resolved, current.combinator);
      }, false);
    },
    [updateActiveView],
  );

  const setFilterCombinator = useCallback(
    (nextCombinator: FilterCombinator) => {
      updateActiveView((cur) => {
        const current = extractFiltersFromView(cur);
        return serializeViewFilters(cur, current.filters, nextCombinator);
      }, true);
    },
    [updateActiveView],
  );

  const setSorts = useCallback(
    (next: SortRule[] | ((prev: SortRule[]) => SortRule[])) => {
      updateActiveView((cur) => {
        const resolved = typeof next === "function" ? next(cur.sorts ?? []) : next;
        const copy: SavedViewSpec = { ...cur };
        if (resolved.length > 0) copy.sorts = resolved;
        else delete copy.sorts;
        return copy;
      }, false);
    },
    [updateActiveView],
  );

  const handleGroupBy = useCallback(
    (fieldId: string | null) => {
      updateActiveView((cur) => ({ ...cur, groupBy: fieldId }), true);
    },
    [updateActiveView],
  );

  const handleVisibleFieldsChange = useCallback(
    (next: string[]) => {
      updateActiveView((cur) => ({ ...cur, visibleFields: next }), true);
    },
    [updateActiveView],
  );

  const handleCalculationsChange = useCallback(
    (next: Record<string, CalcType>) => {
      updateActiveView((cur) => ({ ...cur, calculations: next }), true);
    },
    [updateActiveView],
  );

  const handlePersistWidths = useCallback(
    (next: Record<string, number>) => {
      updateActiveView((cur) => ({ ...cur, columnWidths: next }), false);
    },
    [updateActiveView],
  );

  const handleCardCoverFieldChange = useCallback(
    (fieldId: string | null) => {
      updateActiveView((cur) => ({ ...cur, cardCoverField: fieldId }), true);
    },
    [updateActiveView],
  );

  const handleDateFieldChange = useCallback(
    (fieldId: string | null) => {
      updateActiveView((cur) => ({ ...cur, dateField: fieldId }), true);
    },
    [updateActiveView],
  );

  const handleEndDateFieldChange = useCallback(
    (fieldId: string | null) => {
      updateActiveView((cur) => ({ ...cur, endDateField: fieldId }), true);
    },
    [updateActiveView],
  );

  function toggleHideEmpty(next: boolean) {
    updateActiveView((cur) => ({ ...cur, hideEmpty: next }), true);
  }

  function selectView(target: SavedViewSpec, replace: boolean) {
    selectionRequest.current++;
    setLocalViewId(target.id);
    setPop(null);
    if (isInlineView(target.layout)) {
      onViewChange?.(target.layout);
    }
    if (!inline) {
      try {
        localStorage.setItem(activeViewStorageKey(collectionId), target.id);
      } catch {
        /* ignore */
      }
    }
    if (pageRoute) navigate({ ...pageRoute, viewId: target.id }, { replace });
  }

  function handleSelectView(viewId: string) {
    const target = selectableViews.find((v) => v.id === viewId);
    if (target && target.id !== activeViewId) selectView(target, false);
  }

  function selectViewAfterSave(
    save: Promise<SavedViewSpec[] | undefined> | undefined,
    viewId: string,
    replace: boolean,
  ) {
    const request = ++selectionRequest.current;
    const href = location.href;
    void save?.then((confirmed) => {
      if (request !== selectionRequest.current || href !== location.href) return;
      if (!confirmed?.some((view) => view.id === viewId)) return;
      const target = savedViewsRef.current.find((view) => view.id === viewId);
      if (target) selectView(target, replace);
    });
  }

  function handleCreateView(viewName: string, layout: CollectionView) {
    const id = `v_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const nextView: SavedViewSpec = { id, name: viewName, layout };
    if (!useLocalViewConfig) setPendingViewIds((pending) => [...pending, id]);
    const save = commitSavedViews((prev) => [...prev, nextView], true);
    selectViewAfterSave(save, id, false);
  }

  function handleRenameView(viewId: string, nextName: string) {
    commitSavedViews(
      (prev) => prev.map((v) => (v.id === viewId ? { ...v, name: nextName } : v)),
      true,
    );
  }

  function handleDeleteView(viewId: string) {
    const fallback = selectableViews.find((view) => view.id !== viewId);
    if (!fallback) return;
    const save = commitSavedViews((prev) => prev.filter((view) => view.id !== viewId), true);
    if (activeViewId === viewId) selectViewAfterSave(save, fallback.id, true);
  }

  function showBar(next: boolean) {
    setBarOpen(next);
    saveJson(barKey, next);
  }

  const onFields = useCallback(
    (
      nextFields: Field[],
      meta?: {
        templates?: RecordTemplateItem[];
        savedViews?: SavedViewSpec[];
        relationTitles?: Record<string, string>;
        requestedAt?: number;
      },
    ) => {
      setFields(nextFields);
      if (meta?.templates) setTemplates(meta.templates);
      if (meta?.savedViews && !viewsDirtyRef.current && !useLocalViewConfig &&
          (meta.requestedAt ?? 0) >= lastSavedAt.current) {
        syncSavedViews(meta.savedViews);
      }
      if (meta?.relationTitles) {
        setRelationTitles((prev) => ({ ...prev, ...meta.relationTitles }));
      }
    },
    [syncSavedViews, useLocalViewConfig],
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
    if (groupBy && kanbanGroupFields.some((f) => f.id === groupBy)) {
      return groupBy;
    }
    return kanbanGroupFields[0]?.id ?? null;
  }, [groupBy, kanbanGroupFields]);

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
  const groupActive =
    (view === "table" && Boolean(groupBy)) || (view === "kanban" && Boolean(effectiveKanbanGroupBy));
  const groupLabel = activeGroupFieldName ? `分组：${activeGroupFieldName}` : "分组";

  const query: ViewQueryProps = {
    filters,
    filterCombinator,
    sorts,
    visibleFields,
    onFilters: setFilters,
    onFilterCombinator: setFilterCombinator,
    onSorts: setSorts,
    onVisibleFieldsChange: handleVisibleFieldsChange,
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
      {/* 内联可编辑数据库标题 */}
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

      {/* 唯一单行工具栏（6 视图共享，持久化至 collection.props.savedViews） */}
      <div className={styles.head}>
        <DatabaseToolbar
          key={collectionId}
          views={selectableViews}
          activeViewId={activeView.id}
          onSelectView={handleSelectView}
          onCreateView={handleCreateView}
          onRenameView={handleRenameView}
          onDeleteView={handleDeleteView}
        >
          {/* 筛选 */}
          <span className={styles.anchor}>
            <ToolButton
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
            {filters.length > 0 && (
              <button
                type="button"
                className={styles.conditionPill}
                aria-label="清除筛选"
                onClick={() => setFilters([])}
              >
                筛选 {filters.length} ×
              </button>
            )}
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
            {sorts.length > 0 && (
              <button
                type="button"
                className={styles.conditionPill}
                aria-label="清除排序"
                onClick={() => setSorts([])}
              >
                排序 {sorts.length} ×
              </button>
            )}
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

          {/* 分组（表格 & 看板） */}
          <span className={styles.anchor}>
            <ToolButton
              data-active={groupSupported && groupActive ? "true" : undefined}
              data-grouped={activeGroupFieldName ? view : undefined}
              data-pop-anchor="tool-group"
              data-testid="toolbar-group-btn"
              aria-haspopup="menu"
              aria-expanded={pop?.kind === "group"}
              aria-label={groupLabel}
              label={groupLabel}
              iconRight={view === "kanban" && activeGroupFieldName && <span aria-hidden="true">⌄</span>}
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
            {view === "table" && activeGroupFieldName && (
              <button
                type="button"
                className={`${styles.toolBtn} ${styles.clearGroupBtn}`}
                data-active="true"
                aria-label="取消分组"
                title="取消分组"
                onClick={(event) => {
                  if (event.detail === 0) {
                    event.currentTarget.parentElement
                      ?.querySelector<HTMLButtonElement>('[data-pop-anchor="tool-group"]')?.focus();
                  }
                  handleGroupBy(null);
                  setPop(null);
                }}
              >
                ×
              </button>
            )}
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
                          handleGroupBy(f.id);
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
              data-active={searchQuery.trim() ? "true" : undefined}
              aria-label="搜索"
              label="搜索"
              title="表内搜索"
              onClick={() => {
                setSearchOpen(true);
                window.setTimeout(() => searchInputRef.current?.focus(), 0);
              }}
            >
              <SearchIcon />
            </ToolButton>
          )}

          {/* 属性设置按钮 */}
          <ToolButton
            aria-haspopup="dialog"
            aria-label="属性设置"
            label="属性"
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
            filterCombinator={filterCombinator}
            sorts={sorts}
            onFilters={setFilters}
            onFilterCombinator={setFilterCombinator}
            onSorts={setSorts}
            pop={barPop}
            setPop={setPop}
          />
        )}
      </div>

      {view === "table" ? (
        <TableView
          key={activeView.id}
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
          key={activeView.id}
          collectionId={collectionId}
          token={token}
          onRecordsChanged={onRecordsChanged}
          peekCloseSignal={peekCloseSignal}
          onPeekChange={onPeekChange}
          groupField={effectiveKanbanGroupBy}
          onGroupFieldChange={handleGroupBy}
          hideEmpty={hideEmpty}
          {...query}
        />
      ) : view === "calendar" ? (
        <CalendarView
          key={activeView.id}
          collectionId={collectionId}
          token={token}
          onRecordsChanged={onRecordsChanged}
          peekCloseSignal={peekCloseSignal}
          onPeekChange={onPeekChange}
          dateField={activeView.dateField ?? null}
          onDateFieldChange={handleDateFieldChange}
          {...query}
        />
      ) : view === "gallery" ? (
        <Suspense fallback={<div className={styles.viewLoading}>正在加载画廊视图…</div>}>
          <LazyGalleryView
            key={activeView.id}
            collectionId={collectionId}
            token={token}
            onRecordsChanged={onRecordsChanged}
            peekCloseSignal={peekCloseSignal}
            onPeekChange={onPeekChange}
            cardCoverField={activeView.cardCoverField ?? null}
            onCardCoverFieldChange={handleCardCoverFieldChange}
            {...query}
          />
        </Suspense>
      ) : view === "timeline" ? (
        <Suspense fallback={<div className={styles.viewLoading}>正在加载时间线视图…</div>}>
          <LazyTimelineView
            key={activeView.id}
            collectionId={collectionId}
            token={token}
            onRecordsChanged={onRecordsChanged}
            peekCloseSignal={peekCloseSignal}
            onPeekChange={onPeekChange}
            dateField={activeView.dateField ?? null}
            endDateField={activeView.endDateField ?? null}
            onDateFieldChange={handleDateFieldChange}
            onEndDateFieldChange={handleEndDateFieldChange}
            {...query}
          />
        </Suspense>
      ) : (
        <ListView
          key={activeView.id}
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
          visibleFields={visibleFields}
          token={token}
          collectionId={collectionId}
          onClose={() => setSettingsState({ open: false })}
          onSaved={(nextFields, nextVisibleIds) => {
            setFields(nextFields);
            handleVisibleFieldsChange(nextVisibleIds);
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
