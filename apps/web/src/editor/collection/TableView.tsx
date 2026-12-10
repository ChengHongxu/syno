import { Button, EmptyState, IconButton } from "@syno/ui";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { callOp } from "../../lib/api.ts";
import styles from "./TableView.module.css";
import { RecordPeek, type Field, type FieldType, type RecordRow } from "./RecordPeek.tsx";
import type { RecordTemplateItem } from "./TemplateManagerModal.tsx";
import { StatusPill, Tag } from "./PropertyCells.tsx";
import { AddFieldPopover, ColumnMenuPopover } from "./AddFieldPopover.tsx";
import { buildFilterQueryParams, useQueryFilters } from "./FilterPanel.tsx";
import { usePeekExclusion } from "./usePeekExclusion.ts";
import { withDefaultSchema } from "./defaultSchema.ts";
import type { ViewQueryProps } from "./CollectionPane.tsx";
import { PaginationFooter } from "./PaginationFooter.tsx";
import { TableHeaderRow } from "./TableHeaderRow.tsx";
import { TableBatchBar } from "./TableBatchBar.tsx";
import { CalcMenuPopover, TableFooterRow } from "./TableFooterRow.tsx";
import { TableCell, matchPrincipal, type CollectionPrincipal } from "./TableCell.tsx";
import {
  COLLECTION_PAGE_SIZE,
  STATUS_GROUPS,
  formatDateValue,
  getPrimaryFieldId,
  isDateObject,
  isNumericColumn,
  normalizeOptions,
  type CalcType,
  type NormalizedOption,
  type SavedViewSpec,
} from "./optionUtils.ts";

export { FieldSettingsModal } from "./TableFieldSettingsModal.tsx";
export type { CollectionPrincipal } from "./TableCell.tsx";

const GROUPABLE_TYPES = new Set<FieldType>(["status", "select", "checkbox", "person"]);
const MemoTableCell = memo(TableCell);

interface Props extends ViewQueryProps {
  collectionId: string;
  token: string;
  principals?: CollectionPrincipal[];
  onRecordsChanged?: () => void;
  peekCloseSignal?: number;
  onPeekChange?: (open: boolean) => void;
  groupBy: string | null;
  onGroupBy: (fieldId: string | null) => void;
  calculations: Record<string, CalcType>;
  onCalculationsChange: (next: Record<string, CalcType>) => void;
  persistedWidths?: Record<string, number>;
  onPersistWidths: (next: Record<string, number>) => void;
}

function widthKey(collectionId: string): string {
  return `syno:colwidths:${collectionId}`;
}

const CHECK_COL_WIDTH = 34;
const MIN_COL_WIDTH = 80;
const MAX_COL_WIDTH = 640;

function defaultColWidth(field: Field, isPrimary: boolean): number {
  if (isPrimary) return 240;
  switch (field.type) {
    case "text":
    case "url":
    case "relation":
    case "file":
    case "formula":
    case "rollup":
      return 180;
    case "date":
    case "multiSelect":
    case "person":
    case "createdTime":
    case "lastEditedTime":
    case "createdBy":
    case "lastEditedBy":
      return 160;
    case "status":
    case "select":
    case "number":
    case "checkbox":
    case "uniqueId":
    default:
      return 140;
  }
}

function loadWidths(collectionId: string): Record<string, number> {
  try {
    const raw = localStorage.getItem(widthKey(collectionId));
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return {};
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "number" && Number.isFinite(v)) {
        out[k] = Math.min(MAX_COL_WIDTH, Math.max(MIN_COL_WIDTH, v));
      }
    }
    return out;
  } catch {
    return {};
  }
}

interface RowGroup {
  key: string;
  label: string;
  pillType: "status" | "tag" | "plain";
  color?: string;
  rows: RecordRow[];
  createValues: Record<string, unknown>;
}

interface TableQueryResult {
  fields: Field[];
  rows: RecordRow[];
  nextCursor: string | null;
  total: number;
  templates?: RecordTemplateItem[];
  savedViews?: SavedViewSpec[];
  relationTitles?: Record<string, string>;
}

export default function TableView({
  collectionId,
  token,
  principals = [],
  onRecordsChanged,
  peekCloseSignal,
  onPeekChange,
  filters,
  filterCombinator = "and",
  sorts,
  visibleFields,
  onVisibleFieldsChange,
  onFilters,
  onSorts,
  onFields,
  searchQuery,
  createdEvent,
  schemaVersion,
  onOpenSettings,
  onOpenRecordFullPage,
  groupBy,
  onGroupBy,
  calculations,
  onCalculationsChange,
  persistedWidths,
  onPersistWidths,
}: Props) {
  const [fields, setFields] = useState<Field[]>([]);
  const primaryFieldId = useMemo(() => getPrimaryFieldId(fields), [fields]);

  // 主标题列始终强制可见；若当前视图有独立 visibleFields，则按当前视图优先过滤
  const shown = useMemo(() => {
    if (visibleFields && visibleFields.length > 0) {
      const set = new Set(visibleFields);
      const filtered = fields.filter((f) => f.id === primaryFieldId || set.has(f.id));
      if (filtered.length > 0) return filtered;
    }
    return fields.filter((f) => !f.hidden || f.id === primaryFieldId);
  }, [fields, primaryFieldId, visibleFields]);

  const [rows, setRows] = useState<RecordRow[]>([]);
  const [total, setTotal] = useState(0);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [relationTitles, setRelationTitles] = useState<Record<string, string>>({});
  const [selectedRecord, setSelectedRecord] = useState<RecordRow | null>(null);
  const selectedRecordIdRef = useRef<string | null>(null);
  selectedRecordIdRef.current = selectedRecord?.id ?? null;
  const closePeek = useCallback(() => setSelectedRecord(null), []);

  const mergeRelationTitles = useCallback((extra?: Record<string, string>) => {
    if (!extra || Object.keys(extra).length === 0) return;
    setRelationTitles((prev) => ({ ...prev, ...extra }));
  }, []);

  usePeekExclusion({
    peekOpen: selectedRecord !== null,
    onPeekChange,
    peekCloseSignal,
    closePeek,
  });

  const queryFilters = useQueryFilters(filters, fields);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);

  // 列宽（优先服务端持久化，兜底 localStorage）
  const [widths, setWidths] = useState<Record<string, number>>(() => ({
    ...loadWidths(collectionId),
    ...(persistedWidths ?? {}),
  }));
  useEffect(() => {
    if (persistedWidths && Object.keys(persistedWidths).length > 0) {
      setWidths((prev) => ({ ...prev, ...persistedWidths }));
    }
  }, [persistedWidths]);

  // 轻量浮层状态：新增列 Popover、列操作菜单、内联列重命名、列尾统计菜单
  const [addFieldAnchor, setAddFieldAnchor] = useState<DOMRect | null>(null);
  const [colMenu, setColMenu] = useState<{ field: Field; anchor: DOMRect } | null>(null);
  const [renamingFieldId, setRenamingFieldId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [calcMenu, setCalcMenu] = useState<{ field: Field; anchor: DOMRect } | null>(null);

  // 行多选 + 折叠分组
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(new Set());

  const scrollerRef = useRef<HTMLDivElement>(null);
  const selectAllRef = useRef<HTMLInputElement>(null);
  const lastCreatedSeqRef = useRef(0);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const filterParams = buildFilterQueryParams(queryFilters, filterCombinator);
      const data = await withDefaultSchema(collectionId, token, () =>
        callOp<TableQueryResult>(
          "collection.query",
          {
            collectionId,
            limit: COLLECTION_PAGE_SIZE,
            sorts: sorts.length ? sorts : undefined,
            ...filterParams,
          },
          token,
        ),
      );
      setFields(data.fields);
      onFields(data.fields, {
        templates: data.templates ?? [],
        savedViews: data.savedViews,
        relationTitles: data.relationTitles,
      });
      setRows(data.rows);
      setNextCursor(data.nextCursor ?? null);
      setTotal(typeof data.total === "number" ? data.total : data.rows.length);
      setRelationTitles(data.relationTitles ?? {});
      setSelectedIds((prev) => new Set([...prev].filter((id) => data.rows.some((r) => r.id === id))));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "加载失败");
    } finally {
      setLoading(false);
    }
  }, [collectionId, token, sorts, queryFilters, filterCombinator, onFields]);

  const loadMore = useCallback(async () => {
    if (!nextCursor || loadingMore) return;
    setLoadingMore(true);
    try {
      const filterParams = buildFilterQueryParams(queryFilters, filterCombinator);
      const data = await callOp<TableQueryResult>(
        "collection.query",
        {
          collectionId,
          limit: COLLECTION_PAGE_SIZE,
          cursor: nextCursor,
          sorts: sorts.length ? sorts : undefined,
          ...filterParams,
        },
        token,
      );
      setRows((prev) => {
        const seen = new Set(prev.map((r) => r.id));
        const appended = data.rows.filter((r) => !seen.has(r.id));
        return [...prev, ...appended];
      });
      setNextCursor(data.nextCursor ?? null);
      if (typeof data.total === "number") setTotal(data.total);
      mergeRelationTitles(data.relationTitles);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "加载更多失败");
    } finally {
      setLoadingMore(false);
    }
  }, [collectionId, token, nextCursor, loadingMore, queryFilters, filterCombinator, sorts, mergeRelationTitles]);

  useEffect(() => {
    void load();
  }, [load, schemaVersion]);

  // 响应工具栏「新建 ▾」创建的记录
  useEffect(() => {
    if (!createdEvent || createdEvent.seq === lastCreatedSeqRef.current) return;
    lastCreatedSeqRef.current = createdEvent.seq;
    mergeRelationTitles(createdEvent.relationTitles);
    setRows((prev) => {
      if (prev.some((r) => r.id === createdEvent.record.id)) return prev;
      setTotal((t) => t + 1);
      return [...prev, createdEvent.record];
    });
    if (createdEvent.fromTemplate) {
      setSelectedRecord(createdEvent.record);
    }
  }, [createdEvent, mergeRelationTitles]);

  // 表内搜索过滤
  const visibleRows = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return rows;
    return rows.filter((r) => {
      if ((r.title || "").toLowerCase().includes(q)) return true;
      return shown.some((f) => {
        const v = r.props[f.id];
        if (v === undefined || v === null) return false;
        if (isDateObject(v)) return formatDateValue(v).toLowerCase().includes(q);
        if (Array.isArray(v)) return v.some((x) => String(x).toLowerCase().includes(q));
        if (f.type === "person" && typeof v === "string") {
          const matched = matchPrincipal(v, principals);
          if (
            matched &&
            (matched.displayName.toLowerCase().includes(q) || matched.handle.toLowerCase().includes(q))
          ) {
            return true;
          }
        }
        return String(v).toLowerCase().includes(q);
      });
    });
  }, [rows, shown, searchQuery, principals]);

  // 全选框 indeterminate 状态
  const selectedVisible = useMemo(
    () => visibleRows.filter((r) => selectedIds.has(r.id)),
    [visibleRows, selectedIds],
  );
  const allChecked = visibleRows.length > 0 && selectedVisible.length === visibleRows.length;
  const someChecked = selectedVisible.length > 0 && !allChecked;

  useEffect(() => {
    if (selectAllRef.current) {
      selectAllRef.current.indeterminate = someChecked;
    }
  }, [someChecked]);

  // 按字段分组
  const groupField = useMemo(
    () => (groupBy ? fields.find((f) => f.id === groupBy && GROUPABLE_TYPES.has(f.type)) ?? null : null),
    [fields, groupBy],
  );

  const groupedRows = useMemo((): RowGroup[] | null => {
    if (!groupField) return null;
    const fid = groupField.id;

    if (groupField.type === "status") {
      const opts = normalizeOptions(groupField.options, true);
      const ordered = [...opts].sort(
        (a, b) =>
          STATUS_GROUPS.indexOf(a.group ?? "in_progress") -
          STATUS_GROUPS.indexOf(b.group ?? "in_progress"),
      );
      const optionSet = new Set(ordered.map((o) => o.label));
      const groups: RowGroup[] = ordered.map((o) => ({
        key: `status:${o.label}`,
        label: o.label,
        pillType: "status",
        color: o.color,
        rows: visibleRows.filter((r) => r.props[fid] === o.label),
        createValues: { [fid]: o.label },
      }));
      const unset = visibleRows.filter((r) => {
        const val = r.props[fid];
        return typeof val !== "string" || !optionSet.has(val);
      });
      if (unset.length > 0) {
        groups.push({
          key: "__unset__",
          label: `无${groupField.name}`,
          pillType: "plain",
          rows: unset,
          createValues: {},
        });
      }
      return groups;
    }

    if (groupField.type === "select") {
      const opts = normalizeOptions(groupField.options, false);
      const optionSet = new Set(opts.map((o) => o.label));
      const groups: RowGroup[] = opts.map((o) => ({
        key: `select:${o.label}`,
        label: o.label,
        pillType: "tag",
        color: o.color,
        rows: visibleRows.filter((r) => r.props[fid] === o.label),
        createValues: { [fid]: o.label },
      }));
      const unset = visibleRows.filter((r) => {
        const val = r.props[fid];
        return typeof val !== "string" || !optionSet.has(val);
      });
      if (unset.length > 0) {
        groups.push({
          key: "__unset__",
          label: `无${groupField.name}`,
          pillType: "plain",
          rows: unset,
          createValues: {},
        });
      }
      return groups;
    }

    if (groupField.type === "checkbox") {
      return [
        {
          key: "check:true",
          label: `已勾选（${groupField.name}）`,
          pillType: "plain",
          rows: visibleRows.filter((r) => r.props[fid] === true),
          createValues: { [fid]: true },
        },
        {
          key: "check:false",
          label: `未勾选（${groupField.name}）`,
          pillType: "plain",
          rows: visibleRows.filter((r) => r.props[fid] !== true),
          createValues: { [fid]: false },
        },
      ];
    }

    // person
    const byPerson = new Map<string, RecordRow[]>();
    const empty: RecordRow[] = [];
    for (const r of visibleRows) {
      const raw = typeof r.props[fid] === "string" ? r.props[fid].trim() : "";
      if (!raw) {
        empty.push(r);
      } else {
        const list = byPerson.get(raw) ?? [];
        list.push(r);
        byPerson.set(raw, list);
      }
    }
    const groups: RowGroup[] = [...byPerson.entries()]
      .sort(([a], [b]) => a.localeCompare(b, "zh-CN"))
      .map(([name, list]) => {
        const matched = matchPrincipal(name, principals);
        return {
          key: `person:${name}`,
          label: matched ? matched.displayName || matched.handle || name : name,
          pillType: "plain",
          rows: list,
          createValues: { [fid]: name },
        };
      });
    if (empty.length > 0 || groups.length === 0) {
      groups.push({
        key: "__unset__",
        label: "未分配",
        pillType: "plain",
        rows: empty,
        createValues: {},
      });
    }
    return groups;
  }, [groupField, visibleRows, principals]);

  async function addRow(values: Record<string, unknown> = {}) {
    if (adding) return;
    setAdding(true);
    try {
      const data = await callOp<{ record: RecordRow; relationTitles?: Record<string, string> }>(
        "record.create",
        { collectionId, values },
        token,
      );
      mergeRelationTitles(data.relationTitles);
      setRows((prev) => {
        if (prev.some((r) => r.id === data.record.id)) return prev;
        setTotal((t) => t + 1);
        return [...prev, data.record];
      });
      onRecordsChanged?.();
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "新增失败");
    } finally {
      setAdding(false);
    }
  }

  const saved = useCallback((updated: RecordRow) => {
    setRows((prev) => prev.map((r) => (r.id === updated.id ? updated : r)));
  }, []);

  const handleCellSaved = useCallback(
    (updated: RecordRow) => {
      saved(updated);
      if (selectedRecordIdRef.current === updated.id) {
        setSelectedRecord(updated);
      }
    },
    [saved],
  );

  const persistSchemaRef = useRef<(nextFields: Field[]) => Promise<Field[]>>(async () => []);
  const fieldsRef = useRef(fields);
  fieldsRef.current = fields;

  async function persistSchema(nextFields: Field[]) {
    const data = await callOp<{ fields: Field[] }>(
      "collection.updateSchema",
      {
        collectionId,
        fields: nextFields.map((f) => ({
          ...f,
          name: f.name.trim(),
          hidden: f.id === primaryFieldId ? undefined : f.hidden || undefined,
          sensitive: f.sensitive || undefined,
        })),
      },
      token,
    );
    setFields(data.fields);
    onFields(data.fields);
    setError(null);
    return data.fields;
  }
  persistSchemaRef.current = persistSchema;

  const updateFieldOptions = useCallback(async (fieldId: string, nextOptions: NormalizedOption[]) => {
    const nextFields = fieldsRef.current.map((f) =>
      f.id === fieldId ? { ...f, options: nextOptions } : f,
    );
    try {
      await persistSchemaRef.current(nextFields);
    } catch (e) {
      setError(e instanceof Error ? e.message : "更新选项失败");
    }
  }, []);

  async function handleCreateField(newField: Field, startInlineRename: boolean) {
    const nextFields = [...fields, newField];
    const savedFields = await persistSchema(nextFields);
    if (visibleFields && visibleFields.length > 0 && onVisibleFieldsChange) {
      onVisibleFieldsChange([...new Set([...visibleFields, newField.id])]);
    }
    requestAnimationFrame(() => {
      const el = scrollerRef.current;
      if (el) el.scrollLeft = el.scrollWidth;
    });
    if (startInlineRename) {
      const created = savedFields.find((f) => f.id === newField.id) ?? newField;
      setRenamingFieldId(created.id);
      setRenameDraft(created.name);
    }
  }

  async function commitColumnRename(fieldId: string) {
    const target = fields.find((f) => f.id === fieldId);
    setRenamingFieldId(null);
    if (!target) return;
    const trimmed = renameDraft.trim();
    if (!trimmed || trimmed === target.name) return;
    if (fields.some((f) => f.id !== fieldId && f.name.trim() === trimmed)) {
      setError(`列名「${trimmed}」已存在`);
      return;
    }
    try {
      await persistSchema(fields.map((f) => (f.id === fieldId ? { ...f, name: trimmed } : f)));
    } catch (e) {
      setError(e instanceof Error ? e.message : "重命名列失败");
    }
  }

  async function hideColumn(fieldId: string) {
    if (fieldId === primaryFieldId) return;
    if (onVisibleFieldsChange) {
      const nextVis = shown.filter((f) => f.id !== fieldId).map((f) => f.id);
      onVisibleFieldsChange(nextVis);
      return;
    }
    try {
      await persistSchema(fields.map((f) => (f.id === fieldId ? { ...f, hidden: true } : f)));
    } catch (e) {
      setError(e instanceof Error ? e.message : "隐藏列失败");
    }
  }

  async function deleteColumn(fieldId: string) {
    if (fieldId === primaryFieldId || fields.length <= 1) return;
    try {
      await persistSchema(fields.filter((f) => f.id !== fieldId));
      if (groupBy === fieldId) onGroupBy(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "删除列失败");
    }
  }

  function commitWidth(fieldId: string, width: number) {
    const next = { ...widths, [fieldId]: Math.min(MAX_COL_WIDTH, Math.max(MIN_COL_WIDTH, Math.round(width))) };
    setWidths(next);
    try {
      localStorage.setItem(widthKey(collectionId), JSON.stringify(next));
    } catch {
      /* ignore */
    }
    onPersistWidths(next);
  }

  function previewWidth(fieldId: string, width: number) {
    setWidths((prev) => ({
      ...prev,
      [fieldId]: Math.min(MAX_COL_WIDTH, Math.max(MIN_COL_WIDTH, Math.round(width))),
    }));
  }

  const toggleRowSelect = useCallback((id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const togglePeekRow = useCallback((row: RecordRow) => {
    setSelectedRecord((cur) => (cur?.id === row.id ? null : row));
  }, []);

  function toggleSelectAll() {
    if (allChecked) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(visibleRows.map((r) => r.id)));
    }
  }

  async function handleBatchUpdate(fieldId: string, value: unknown) {
    const ids = selectedVisible.map((r) => r.id);
    if (ids.length === 0) return;
    const results = await Promise.allSettled(
      ids.map((id) =>
        callOp<{ record: RecordRow; relationTitles?: Record<string, string> }>(
          "record.update",
          { recordId: id, values: { [fieldId]: value } },
          token,
        ),
      ),
    );
    const updatedMap = new Map<string, RecordRow>();
    let failed = 0;
    for (const res of results) {
      if (res.status === "fulfilled") {
        updatedMap.set(res.value.record.id, res.value.record);
        mergeRelationTitles(res.value.relationTitles);
      } else {
        failed += 1;
      }
    }
    setRows((prev) => prev.map((r) => updatedMap.get(r.id) ?? r));
    if (selectedRecord && updatedMap.has(selectedRecord.id)) {
      setSelectedRecord(updatedMap.get(selectedRecord.id) ?? null);
    }
    setError(failed > 0 ? `${failed} 条记录批量修改失败` : null);
  }

  async function handleBatchDelete() {
    const ids = selectedVisible.map((r) => r.id);
    if (ids.length === 0) return;
    const results = await Promise.allSettled(
      ids.map((id) => callOp<{ deletedIds: string[] }>("node.delete", { nodeId: id }, token)),
    );
    const deleted = new Set(ids.filter((_, idx) => results[idx]?.status === "fulfilled"));
    const failed = ids.length - deleted.size;
    setRows((prev) => prev.filter((r) => !deleted.has(r.id)));
    setTotal((t) => Math.max(0, t - deleted.size));
    setSelectedIds((prev) => new Set([...prev].filter((id) => !deleted.has(id))));
    if (selectedRecord && deleted.has(selectedRecord.id)) {
      setSelectedRecord(null);
    }
    setError(failed > 0 ? `${failed} 条记录删除失败` : null);
    onRecordsChanged?.();
  }

  const orderedFields = useMemo(() => {
    const primary = shown.find((f) => f.id === primaryFieldId);
    if (!primary) return shown;
    return [primary, ...shown.filter((f) => f.id !== primaryFieldId)];
  }, [shown, primaryFieldId]);

  function colWidth(field: Field): number {
    return widths[field.id] ?? defaultColWidth(field, field.id === primaryFieldId);
  }

  const activeFilters = queryFilters.length;
  const peekIndex = selectedRecord ? visibleRows.findIndex((r) => r.id === selectedRecord.id) : -1;
  const totalColSpan = orderedFields.length + 2;

  const batchEditableFields = useMemo(
    () =>
      fields.filter(
        (f) =>
          f.type === "status" ||
          f.type === "select" ||
          f.type === "checkbox" ||
          f.type === "person" ||
          f.type === "text",
      ),
    [fields],
  );

  function renderDataRow(r: RecordRow) {
    return (
      <TableDataRow
        key={r.id}
        row={r}
        isChecked={selectedIds.has(r.id)}
        isPeek={selectedRecord?.id === r.id}
        orderedFields={orderedFields}
        primaryFieldId={primaryFieldId}
        principals={principals}
        relationTitles={relationTitles}
        token={token}
        onToggleSelect={toggleRowSelect}
        onTogglePeek={togglePeekRow}
        onRelationTitles={mergeRelationTitles}
        onUpdateFieldOptions={updateFieldOptions}
        onSaved={handleCellSaved}
        onError={setError}
      />
    );
  }

  if (loading && rows.length === 0 && fields.length === 0) {
    return <p className={styles.hint}>加载数据表中…</p>;
  }
  if (error && rows.length === 0 && fields.length === 0) {
    return <p className={styles.hint}>{error}</p>;
  }

  return (
    <div className={styles.wrap} data-testid="table-view">
      {error && (
        <div className={styles.errorBanner} role="alert">
          {error}
        </div>
      )}

      <div className={styles.scroller} ref={scrollerRef} data-scroll-x="true">
        <table className={styles.table}>
          <colgroup>
            <col style={{ width: CHECK_COL_WIDTH }} />
            {orderedFields.map((f) => (
              <col key={f.id} style={{ width: colWidth(f) }} />
            ))}
            <col />
          </colgroup>

          <TableHeaderRow
            collectionId={collectionId}
            orderedFields={orderedFields}
            primaryFieldId={primaryFieldId}
            sorts={sorts}
            widths={widths}
            defaultColWidth={defaultColWidth}
            allChecked={allChecked}
            selectAllRef={selectAllRef}
            renamingFieldId={renamingFieldId}
            renameDraft={renameDraft}
            onToggleSelectAll={toggleSelectAll}
            onRenameDraftChange={setRenameDraft}
            onCommitRename={(fid) => void commitColumnRename(fid)}
            onCancelRename={() => setRenamingFieldId(null)}
            onToggleColMenu={(field, anchor) =>
              setColMenu((cur) => (cur?.field.id === field.id ? null : { field, anchor }))
            }
            onPreviewWidth={previewWidth}
            onCommitWidth={commitWidth}
            onOpenAddField={setAddFieldAnchor}
          />

          <tbody>
            {groupedRows ? (
              groupedRows.map((group) => {
                const collapsed = collapsedGroups.has(group.key);
                return (
                  <GroupSection
                    key={group.key}
                    group={group}
                    collapsed={collapsed}
                    colSpan={totalColSpan}
                    adding={adding}
                    onToggle={() =>
                      setCollapsedGroups((prev) => {
                        const next = new Set(prev);
                        if (next.has(group.key)) next.delete(group.key);
                        else next.add(group.key);
                        return next;
                      })
                    }
                    onAddInGroup={() => void addRow(group.createValues)}
                    renderRow={renderDataRow}
                  />
                );
              })
            ) : visibleRows.length === 0 ? (
              <tr>
                <td colSpan={totalColSpan} className={styles.emptyCell}>
                  <EmptyState>
                    <p className={styles.emptyText}>
                      {activeFilters > 0 || searchQuery.trim()
                        ? "没有符合条件的记录"
                        : "还没有记录"}
                    </p>
                    <div className={styles.emptyActions}>
                      {activeFilters > 0 && (
                        <Button variant="secondary" size="sm" onClick={() => onFilters([])} type="button">
                          清除筛选
                        </Button>
                      )}
                      <Button
                        variant="secondary"
                        size="sm"
                        onClick={() => void addRow()}
                        disabled={adding}
                        type="button"
                      >
                        <PlusIcon /> 新建记录
                      </Button>
                    </div>
                  </EmptyState>
                </td>
              </tr>
            ) : (
              visibleRows.map(renderDataRow)
            )}

            {!groupedRows && visibleRows.length > 0 && (
              <tr>
                <td colSpan={totalColSpan} className={styles.newRowCell}>
                  <Button
                    variant="ghost"
                    size="lg"
                    className={styles.newRowBtn}
                    onClick={() => void addRow()}
                    disabled={adding}
                    type="button"
                  >
                    <PlusIcon /> {adding ? "创建中…" : "新建"}
                  </Button>
                </td>
              </tr>
            )}
          </tbody>

          {shown.length > 0 && (
            <TableFooterRow
              orderedFields={orderedFields}
              primaryFieldId={primaryFieldId}
              calculations={calculations}
              visibleRows={visibleRows}
              onToggleCalcMenu={(field, anchor) =>
                setCalcMenu((cur) => (cur?.field.id === field.id ? null : { field, anchor }))
              }
            />
          )}
        </table>
      </div>

      <PaginationFooter
        loaded={rows.length}
        total={total}
        hasMore={nextCursor !== null}
        loadingMore={loadingMore}
        onLoadMore={() => void loadMore()}
      />

      {selectedVisible.length > 0 && (
        <TableBatchBar
          count={selectedVisible.length}
          fields={batchEditableFields}
          onApply={handleBatchUpdate}
          onDelete={handleBatchDelete}
          onClear={() => setSelectedIds(new Set())}
        />
      )}

      {addFieldAnchor && (
        <AddFieldPopover
          anchor={addFieldAnchor}
          fields={fields}
          token={token}
          onCreateField={handleCreateField}
          onClose={() => setAddFieldAnchor(null)}
        />
      )}

      {colMenu && (
        <ColumnMenuPopover
          anchor={colMenu.anchor}
          field={colMenu.field}
          isPrimary={colMenu.field.id === primaryFieldId}
          canGroup={GROUPABLE_TYPES.has(colMenu.field.type)}
          isGroupedByThis={groupBy === colMenu.field.id}
          onRename={() => {
            setRenamingFieldId(colMenu.field.id);
            setRenameDraft(colMenu.field.name);
          }}
          onSortAsc={() => onSorts([{ field: colMenu.field.id, dir: "asc" }])}
          onSortDesc={() => onSorts([{ field: colMenu.field.id, dir: "desc" }])}
          onGroupBy={() => onGroupBy(groupBy === colMenu.field.id ? null : colMenu.field.id)}
          onEditField={() => onOpenSettings(colMenu.field.id)}
          onHide={() => void hideColumn(colMenu.field.id)}
          onDelete={() => void deleteColumn(colMenu.field.id)}
          onClose={() => setColMenu(null)}
        />
      )}

      {calcMenu && (
        <CalcMenuPopover
          anchor={calcMenu.anchor}
          field={calcMenu.field}
          current={calculations[calcMenu.field.id] ?? "none"}
          numeric={isNumericColumn(calcMenu.field, visibleRows, calcMenu.field.id)}
          onSelect={(calc) => {
            const next = { ...calculations };
            if (calc === "none") delete next[calcMenu.field.id];
            else next[calcMenu.field.id] = calc;
            onCalculationsChange(next);
            setCalcMenu(null);
          }}
          onClose={() => setCalcMenu(null)}
        />
      )}

      {selectedRecord && (
        <RecordPeek
          record={selectedRecord}
          fields={fields}
          relationTitles={relationTitles}
          onRelationTitles={mergeRelationTitles}
          onUpdateFieldOptions={updateFieldOptions}
          onSchemaChanged={(nextFields) => {
            setFields(nextFields);
            onFields(nextFields);
            onRecordsChanged?.();
          }}
          onOpenFullPage={onOpenRecordFullPage}
          onDeleted={(deletedId) => {
            setRows((prev) => prev.filter((r) => r.id !== deletedId));
            setTotal((t) => Math.max(0, t - 1));
            setSelectedRecord(null);
            onRecordsChanged?.();
          }}
          onNodesChanged={onRecordsChanged}
          token={token}
          onSaved={(updated) => {
            saved(updated);
            setSelectedRecord(updated);
          }}
          onError={setError}
          onClose={() => setSelectedRecord(null)}
          onPrev={peekIndex > 0 ? () => setSelectedRecord(visibleRows[peekIndex - 1] ?? null) : undefined}
          onNext={
            peekIndex >= 0 && peekIndex < visibleRows.length - 1
              ? () => setSelectedRecord(visibleRows[peekIndex + 1] ?? null)
              : undefined
          }
        />
      )}
    </div>
  );
}

/* ------------------------------ 记忆化数据行 ------------------------------ */

const TableDataRow = memo(function TableDataRow({
  row,
  isChecked,
  isPeek,
  orderedFields,
  primaryFieldId,
  principals,
  relationTitles,
  token,
  onToggleSelect,
  onTogglePeek,
  onRelationTitles,
  onUpdateFieldOptions,
  onSaved,
  onError,
}: {
  row: RecordRow;
  isChecked: boolean;
  isPeek: boolean;
  orderedFields: Field[];
  primaryFieldId: string | null;
  principals: CollectionPrincipal[];
  relationTitles: Record<string, string>;
  token: string;
  onToggleSelect: (id: string) => void;
  onTogglePeek: (row: RecordRow) => void;
  onRelationTitles: (extra?: Record<string, string>) => void;
  onUpdateFieldOptions: (fieldId: string, next: NormalizedOption[]) => Promise<void>;
  onSaved: (r: RecordRow) => void;
  onError: (msg: string | null) => void;
}) {
  return (
    <tr
      data-row=""
      data-row-id={row.id}
      data-peek={isPeek ? "true" : undefined}
      data-selected={isChecked ? "true" : undefined}
    >
      <td className={styles.checkTd}>
        <input
          id={`table-row-select-${row.id}`}
          name="tableRowSelect"
          type="checkbox"
          className={styles.rowCheck}
          checked={isChecked}
          onChange={() => onToggleSelect(row.id)}
          aria-label={`选择 ${row.title || "无标题"}`}
          data-testid="row-select-checkbox"
        />
      </td>
      {orderedFields.map((f) => {
        const isPrimary = f.id === primaryFieldId;
        const raw = row.props[f.id];
        const numericComputed =
          (f.type === "formula" || f.type === "rollup") && typeof raw === "number";
        return (
          <td
            key={f.id}
            data-type={f.type}
            data-field-id={f.id}
            data-numeric={numericComputed ? "true" : undefined}
            className={isPrimary ? styles.firstCell : undefined}
          >
            {isPrimary && (
              <Button
                variant="secondary"
                size="sm"
                className={styles.openBtn}
                onClick={() => onTogglePeek(row)}
                aria-label={isPeek ? "关闭侧边预览" : `打开 ${row.title || "无标题"}`}
                data-testid="row-open-btn"
                type="button"
              >
                <OpenIcon />
                {isPeek ? "关闭" : "打开"}
              </Button>
            )}
            <div className={styles.cellContent}>
              <MemoTableCell
                field={f}
                isPrimary={isPrimary}
                row={row}
                principals={principals}
                relationTitles={relationTitles}
                onRelationTitles={onRelationTitles}
                onUpdateFieldOptions={onUpdateFieldOptions}
                token={token}
                onSaved={onSaved}
                onError={onError}
              />
            </div>
          </td>
        );
      })}
      <td className={styles.tailTd} />
    </tr>
  );
});

/* ------------------------------ 分组区块 ------------------------------ */

function GroupSection({
  group,
  collapsed,
  colSpan,
  adding,
  onToggle,
  onAddInGroup,
  renderRow,
}: {
  group: RowGroup;
  collapsed: boolean;
  colSpan: number;
  adding: boolean;
  onToggle: () => void;
  onAddInGroup: () => void;
  renderRow: (r: RecordRow) => React.ReactNode;
}) {
  return (
    <>
      <tr className={styles.groupRow} data-testid="table-group-header" data-group-key={group.key}>
        <td colSpan={colSpan}>
          <div className={styles.groupHeaderInner}>
            <IconButton
              type="button"
              size="sm"
              aria-expanded={!collapsed}
              aria-label={collapsed ? `展开「${group.label}」分组` : `折叠「${group.label}」分组`}
              onClick={onToggle}
            >
              <span className={styles.groupChevron} data-collapsed={collapsed ? "true" : undefined}>
                ▾
              </span>
            </IconButton>
            {group.pillType === "status" ? (
              <StatusPill color={(group.color as "blue") ?? "gray"} size="sm">
                {group.label}
              </StatusPill>
            ) : group.pillType === "tag" ? (
              <Tag color={(group.color as "blue") ?? "gray"}>{group.label}</Tag>
            ) : (
              <span className={styles.groupLabelPlain}>{group.label}</span>
            )}
            <span className={styles.groupCount} data-testid="table-group-count">
              {group.rows.length}
            </span>
            <Button type="button" variant="ghost" size="sm" disabled={adding} onClick={onAddInGroup}>
              + 新建
            </Button>
          </div>
        </td>
      </tr>
      {!collapsed && group.rows.map(renderRow)}
    </>
  );
}

/* ------------------------------ 单色线性图标 ------------------------------ */

const ICON = {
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

function PlusIcon() {
  return (
    <svg {...ICON}>
      <path d="M12 5v14M5 12h14" />
    </svg>
  );
}

function OpenIcon() {
  return (
    <svg {...ICON} width={13} height={13}>
      <path d="M15 3h6v6M21 3l-7 7M9 21H3v-6M3 21l7-7" />
    </svg>
  );
}
