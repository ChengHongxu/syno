import { Button, EmptyState, IconButton } from "@syno/ui";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { callOp } from "../../lib/api.ts";
import styles from "./TableView.module.css";
import { RecordPeek, UrlOpen, type Field, type FieldType, type RecordRow, type RollupFn } from "./RecordPeek.tsx";
import { FileCell } from "./FileCell.tsx";
import { RelationPicker } from "./RelationPicker.tsx";
import type { RecordTemplateItem } from "./TemplateManagerModal.tsx";
import { DateValue, OptionValue, StatusPill, Tag, TypeIcon } from "./PropertyCells.tsx";
import { AddFieldPopover, ColumnMenuPopover } from "./AddFieldPopover.tsx";
import { XIcon } from "../../components/icons.tsx";
import { useQueryFilters, type SortRule } from "./FilterPanel.tsx";
import { usePeekExclusion } from "./usePeekExclusion.ts";
import { withDefaultSchema } from "./defaultSchema.ts";
import type { ViewQueryProps } from "./CollectionPane.tsx";
import {
  ALL_FIELD_TYPES,
  CALC_LABELS,
  COMMON_CALCS,
  DEFAULT_SELECT_OPTIONS,
  DEFAULT_STATUS_OPTIONS,
  FIELD_TYPE_LABEL,
  NUMERIC_CALCS,
  STATUS_GROUPS,
  computeCalculation,
  formatDateValue,
  getOptionLabels,
  getPrimaryFieldId,
  isDateObject,
  isNumericColumn,
  normalizeOptions,
  type CalcType,
  type NormalizedOption,
} from "./optionUtils.ts";

const ROLLUP_FN_LABELS: Record<RollupFn, string> = {
  count: "计数（关联记录数）",
  sum: "求和（数字字段）",
  avg: "平均值（数字字段）",
  min: "最小值（数字字段）",
  max: "最大值（数字字段）",
  checked: "已勾选数（勾选字段）",
  values: "拼接去重值（文本/选项/标题）",
};

const GROUPABLE_TYPES = new Set<FieldType>(["status", "select", "checkbox", "person"]);

export interface CollectionPrincipal {
  id: string;
  handle: string;
  displayName: string;
  kind?: string;
}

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
      return 160;
    case "status":
    case "select":
    case "number":
    case "checkbox":
    default:
      return 140;
  }
}

const AVATAR_TONES = ["blue", "teal", "purple", "orange", "green", "pink", "brown", "yellow"] as const;

function matchPrincipal(raw: string, principals: readonly CollectionPrincipal[]): CollectionPrincipal | undefined {
  const key = raw.trim();
  if (!key) return undefined;
  const lower = key.toLowerCase();
  return principals.find(
    (p) =>
      p.id === key ||
      p.handle === key ||
      p.displayName === key ||
      p.handle.toLowerCase() === lower ||
      p.displayName.toLowerCase() === lower,
  );
}

function personInitial(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return "?";
  const first = Array.from(trimmed)[0] ?? "?";
  return first.toUpperCase();
}

function avatarTone(key: string, kind?: string): string {
  if (kind === "agent") return "agent";
  let h = 0;
  for (let i = 0; i < key.length; i++) {
    h = (h * 31 + key.charCodeAt(i)) >>> 0;
  }
  return AVATAR_TONES[h % AVATAR_TONES.length]!;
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

function formatComputedValue(raw: unknown): string {
  if (raw === null || raw === undefined) return "";
  if (typeof raw === "number") {
    return Number.isFinite(raw) ? raw.toLocaleString("zh-CN", { maximumFractionDigits: 4 }) : "";
  }
  if (typeof raw === "boolean") return raw ? "是" : "否";
  if (isDateObject(raw)) return formatDateValue(raw);
  if (Array.isArray(raw)) {
    return raw.map((item) => formatComputedValue(item)).filter(Boolean).join(", ");
  }
  return String(raw);
}

interface RowGroup {
  key: string;
  label: string;
  pillType: "status" | "tag" | "plain";
  color?: string;
  rows: RecordRow[];
  createValues: Record<string, unknown>;
}

export default function TableView({
  collectionId,
  token,
  principals = [],
  onRecordsChanged,
  peekCloseSignal,
  onPeekChange,
  filters,
  sorts,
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
  // 主标题列始终强制可见
  const shown = useMemo(
    () => fields.filter((f) => !f.hidden || f.id === primaryFieldId),
    [fields, primaryFieldId],
  );

  const [rows, setRows] = useState<RecordRow[]>([]);
  const [relationTitles, setRelationTitles] = useState<Record<string, string>>({});
  const [selectedRecord, setSelectedRecord] = useState<RecordRow | null>(null);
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
      const data = await withDefaultSchema(collectionId, token, () =>
        callOp<{
          fields: Field[];
          rows: RecordRow[];
          total: number;
          templates?: RecordTemplateItem[];
          relationTitles?: Record<string, string>;
        }>(
          "collection.query",
          {
            collectionId,
            limit: 200,
            sorts: sorts.length ? sorts : undefined,
            filters: queryFilters.length ? queryFilters : undefined,
          },
          token,
        ),
      );
      setFields(data.fields);
      onFields(data.fields, {
        templates: data.templates ?? [],
        relationTitles: data.relationTitles,
      });
      setRows(data.rows);
      setRelationTitles(data.relationTitles ?? {});
      setSelectedIds((prev) => new Set([...prev].filter((id) => data.rows.some((r) => r.id === id))));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "加载失败");
    } finally {
      setLoading(false);
    }
  }, [collectionId, token, sorts, queryFilters, onFields]);

  useEffect(() => {
    void load();
  }, [load, schemaVersion]);

  // 响应工具栏「新建 ▾」创建的记录
  useEffect(() => {
    if (!createdEvent || createdEvent.seq === lastCreatedSeqRef.current) return;
    lastCreatedSeqRef.current = createdEvent.seq;
    mergeRelationTitles(createdEvent.relationTitles);
    setRows((prev) =>
      prev.some((r) => r.id === createdEvent.record.id) ? prev : [...prev, createdEvent.record],
    );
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
      // 按三阶段顺序排列：todo → in_progress → complete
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
      setRows((prev) => (prev.some((r) => r.id === data.record.id) ? prev : [...prev, data.record]));
      onRecordsChanged?.();
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "新增失败");
    } finally {
      setAdding(false);
    }
  }

  function saved(updated: RecordRow) {
    setRows((prev) => prev.map((r) => (r.id === updated.id ? updated : r)));
  }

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

  const updateFieldOptions = useCallback(
    async (fieldId: string, nextOptions: NormalizedOption[]) => {
      const nextFields = fields.map((f) => (f.id === fieldId ? { ...f, options: nextOptions } : f));
      try {
        await persistSchema(nextFields);
      } catch (e) {
        setError(e instanceof Error ? e.message : "更新选项失败");
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [fields, collectionId, token, primaryFieldId],
  );

  async function handleCreateField(newField: Field, startInlineRename: boolean) {
    const nextFields = [...fields, newField];
    const savedFields = await persistSchema(nextFields);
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

  function toggleRowSelect(id: string) {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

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
    onRecordsChanged?.();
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
    const isChecked = selectedIds.has(r.id);
    const isPeek = selectedRecord?.id === r.id;
    return (
      <tr
        key={r.id}
        data-row=""
        data-row-id={r.id}
        data-peek={isPeek ? "true" : undefined}
        data-selected={isChecked ? "true" : undefined}
      >
        <td className={styles.checkTd}>
          <input
            id={`table-row-select-${r.id}`}
            name="tableRowSelect"
            type="checkbox"
            className={styles.rowCheck}
            checked={isChecked}
            onChange={() => toggleRowSelect(r.id)}
            aria-label={`选择 ${r.title || "无标题"}`}
            data-testid="row-select-checkbox"
          />
        </td>
        {orderedFields.map((f) => {
          const isPrimary = f.id === primaryFieldId;
          const raw = r.props[f.id];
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
                  variant="secondary" size="sm" className={styles.openBtn}
                  onClick={() => setSelectedRecord(isPeek ? null : r)}
                  aria-label={isPeek ? "关闭侧边预览" : `打开 ${r.title || "无标题"}`}
                  data-testid="row-open-btn"
                  type="button"
                >
                  <OpenIcon />
                  {isPeek ? "关闭" : "打开"}
                </Button>
              )}
              <div className={styles.cellContent}>
              <Cell
                field={f}
                isPrimary={isPrimary}
                row={r}
                principals={principals}
                relationTitles={relationTitles}
                onRelationTitles={mergeRelationTitles}
                onUpdateFieldOptions={updateFieldOptions}
                token={token}
                onSaved={(updated) => {
                  saved(updated);
                  if (selectedRecord?.id === updated.id) {
                    setSelectedRecord(updated);
                  }
                  onRecordsChanged?.();
                }}
                onError={setError}
              />
              </div>
            </td>
          );
        })}
        <td className={styles.tailTd} />
      </tr>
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
          <thead>
            <tr>
              <th scope="col" className={styles.checkTh}>
                <input
                  id={`table-select-all-${collectionId}`}
                  name="tableSelectAll"
                  ref={selectAllRef}
                  type="checkbox"
                  className={styles.rowCheck}
                  checked={allChecked}
                  onChange={toggleSelectAll}
                  aria-label="全选记录"
                  data-testid="table-select-all"
                />
              </th>
              {orderedFields.map((f) => {
                const isPrimary = f.id === primaryFieldId;
                const isRenaming = renamingFieldId === f.id;
                return (
                  <th
                    key={f.id}
                    scope="col"
                    data-type={f.type}
                    data-field-id={f.id}
                    data-primary={isPrimary ? "true" : undefined}
                  >
                    {isRenaming ? (
                      <div className={styles.thRenameWrap}>
                        <TypeIcon type={f.type} primary={isPrimary} className={styles.typeIcon} />
                        <input
                          id={`table-col-rename-${collectionId}-${f.id}`}
                          name="columnRename"
                          className={styles.thRenameInput}
                          value={renameDraft}
                          autoFocus
                          aria-label="重命名列"
                          data-testid="col-rename-input"
                          onChange={(e) => setRenameDraft(e.target.value)}
                          onBlur={() => void commitColumnRename(f.id)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") {
                              e.preventDefault();
                              e.currentTarget.blur();
                            } else if (e.key === "Escape") {
                              e.preventDefault();
                              setRenamingFieldId(null);
                            }
                          }}
                        />
                      </div>
                    ) : (
                      <Button
                        type="button"
                        variant="ghost"
                        size="lg"
                        className={styles.thBtn}
                        onClick={(e) => {
                          const rect = e.currentTarget.getBoundingClientRect();
                          setColMenu((cur) =>
                            cur?.field.id === f.id ? null : { field: f, anchor: rect },
                          );
                        }}
                        title={`点击打开「${f.name}」列操作菜单`}
                      >
                        <TypeIcon type={f.type} primary={isPrimary} className={styles.typeIcon} />
                        <span className={styles.thName}>{f.name}</span>
                        {f.sensitive && (
                          <span className={styles.sensitiveBadge} title="敏感字段：Agent 修改需人工审批">
                            敏感
                          </span>
                        )}
                        <SortMark sorts={sorts} fieldId={f.id} />
                      </Button>
                    )}
                    <ColumnResizer
                      fieldId={f.id}
                      width={widths[f.id]}
                      defaultWidth={defaultColWidth(f, isPrimary)}
                      onPreview={previewWidth}
                      onCommit={commitWidth}
                    />
                  </th>
                );
              })}
              {/* 轻量表头 + 按钮（点击弹出 AddFieldPopover，无重复属性按钮） */}
              <th className={styles.tailTh}>
                <span className={styles.tailBtns}>
                  <IconButton
                    size="sm"
                    onClick={(e) => setAddFieldAnchor(e.currentTarget.getBoundingClientRect())}
                    aria-label="添加字段"
                    title="添加属性列"
                    data-testid="table-add-field-btn"
                    type="button"
                  >
                    <PlusIcon />
                  </IconButton>
                </span>
              </th>
            </tr>
          </thead>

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
                        <Button
                          variant="secondary" size="sm"
                          onClick={() => onFilters([])}
                          type="button"
                        >
                          清除筛选
                        </Button>
                      )}
                      <Button
                        variant="secondary" size="sm"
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

          {/* 列尾统计行（Calculate） */}
          {shown.length > 0 && (
            <tfoot>
              <tr className={styles.calcRow} data-testid="table-calc-row">
                <td className={styles.calcCheckTd} />
                {orderedFields.map((f) => {
                  const isPrimary = f.id === primaryFieldId;
                  const activeCalc = calculations[f.id] ?? "none";
                  const result = computeCalculation(activeCalc, f.id, visibleRows);
                  return (
                    <td
                      key={f.id}
                      data-type={f.type}
                      className={isPrimary ? styles.calcPrimaryTd : undefined}
                    >
                      <Button
                        type="button"
                        variant="ghost" size="sm" className={styles.calcBtn}
                        data-has-calc={result ? "true" : undefined}
                        data-calc-field={f.id}
                        data-testid={`calc-btn-${f.id}`}
                        aria-haspopup="menu"
                        aria-label={`「${f.name}」列统计：${result ?? "计算"}`}
                        onClick={(e) => {
                          const rect = e.currentTarget.getBoundingClientRect();
                          setCalcMenu((cur) =>
                            cur?.field.id === f.id ? null : { field: f, anchor: rect },
                          );
                        }}
                      >
                        {result ?? "＋ 计算"}
                      </Button>
                    </td>
                  );
                })}
                <td />
              </tr>
            </tfoot>
          )}
        </table>
      </div>

      {/* 底部浮动批量操作条 */}
      {selectedVisible.length > 0 && (
        <TableBatchBar
          count={selectedVisible.length}
          fields={batchEditableFields}
          onApply={handleBatchUpdate}
          onDelete={handleBatchDelete}
          onClear={() => setSelectedIds(new Set())}
        />
      )}

      {/* 表头 + 轻量新增列浮层 */}
      {addFieldAnchor && (
        <AddFieldPopover
          anchor={addFieldAnchor}
          fields={fields}
          token={token}
          onCreateField={handleCreateField}
          onClose={() => setAddFieldAnchor(null)}
        />
      )}

      {/* 列头轻量操作菜单 */}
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

      {/* 列尾统计选择菜单 */}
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
            setSelectedRecord(null);
            onRecordsChanged?.();
          }}
          onNodesChanged={onRecordsChanged}
          token={token}
          onSaved={(updated) => {
            saved(updated);
            setSelectedRecord(updated);
            onRecordsChanged?.();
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
            <Button
              type="button"
              variant="ghost" size="sm"
              disabled={adding}
              onClick={onAddInGroup}
            >
              + 新建
            </Button>
          </div>
        </td>
      </tr>
      {!collapsed && group.rows.map(renderRow)}
    </>
  );
}

/* ------------------------------ 列尾统计菜单 ------------------------------ */

function CalcMenuPopover({
  anchor,
  field,
  current,
  numeric,
  onSelect,
  onClose,
}: {
  anchor: DOMRect;
  field: Field;
  current: CalcType;
  numeric: boolean;
  onSelect: (calc: CalcType) => void;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey, true);
    window.addEventListener("resize", onClose);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey, true);
      window.removeEventListener("resize", onClose);
    };
  }, [onClose]);

  const menuH = numeric ? 300 : 185;
  const width = 176;
  const left = Math.max(8, Math.min(anchor.right - width, window.innerWidth - width - 8));
  const spaceBelow = window.innerHeight - anchor.bottom - 8;
  const top =
    spaceBelow >= menuH ? anchor.bottom + 4 : Math.max(8, anchor.top - menuH - 4);

  return createPortal(
    <div
      ref={ref}
      className={styles.calcPopover}
      style={{ left, top, width }}
      role="menu"
      aria-label={`「${field.name}」统计方式`}
      data-testid="calc-menu-popover"
    >
      <div className={styles.calcPopSection}>通用统计</div>
      {COMMON_CALCS.map((c) => (
        <Button variant="ghost" size="sm"
          key={c}
          type="button"
          role="menuitemradio"
          aria-checked={current === c}
          className={styles.calcMenuItem}
          data-active={current === c ? "true" : undefined}
          data-calc-option={c}
          onClick={() => onSelect(c)}
        >
          <span>{CALC_LABELS[c]}</span>
          {current === c && <span className={styles.calcCheck}>✓</span>}
        </Button>
      ))}
      {numeric && (
        <>
          <div className={styles.calcDivider} />
          <div className={styles.calcPopSection}>数值统计</div>
          {NUMERIC_CALCS.map((c) => (
            <Button variant="ghost" size="sm"
              key={c}
              type="button"
              role="menuitemradio"
              aria-checked={current === c}
              className={styles.calcMenuItem}
              data-active={current === c ? "true" : undefined}
              data-calc-option={c}
              onClick={() => onSelect(c)}
            >
              <span>{CALC_LABELS[c]}</span>
              {current === c && <span className={styles.calcCheck}>✓</span>}
            </Button>
          ))}
        </>
      )}
    </div>,
    document.body,
  );
}

/* ------------------------------ 底部浮动批量操作条 ------------------------------ */

function TableBatchBar({
  count,
  fields,
  onApply,
  onDelete,
  onClear,
}: {
  count: number;
  fields: Field[];
  onApply: (fieldId: string, value: unknown) => Promise<void>;
  onDelete: () => Promise<void>;
  onClear: () => void;
}) {
  const batchId = useId();
  const defaultField =
    fields.find((f) => f.type === "status") ??
    fields.find((f) => f.type === "select") ??
    fields[0];
  const [fieldId, setFieldId] = useState(defaultField?.id ?? "");
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [deleting, setDeleting] = useState(false);

  const activeField = fields.find((f) => f.id === fieldId) ?? defaultField ?? null;
  const activeId = activeField?.id ?? "";
  const optionLabels = useMemo(() => {
    if (!activeField) return [];
    if (activeField.type === "status") {
      return normalizeOptions(activeField.options, true).map((o) => o.label);
    }
    return getOptionLabels(activeField.options);
  }, [activeField]);

  async function apply() {
    if (!activeField || busy) return;
    setBusy(true);
    try {
      let nextVal: unknown = value;
      if (activeField.type === "checkbox") {
        nextVal = value === "true";
      } else if (activeField.type === "select" || activeField.type === "status") {
        nextVal = value === "" ? null : value;
      }
      await onApply(activeField.id, nextVal);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className={styles.batchBar} role="region" aria-label="批量操作" data-testid="table-batch-bar">
      <span className={styles.batchCount}>已选 {count} 项</span>
      {activeField && (
        <>
          <span className={styles.batchSep} />
          <select
            id={`${batchId}-field`}
            name="batchField"
            className={styles.batchSelect}
            value={activeId}
            aria-label="批量修改属性字段"
            data-testid="batch-field-select"
            onChange={(e) => {
              const nextId = e.target.value;
              setFieldId(nextId);
              const nextF = fields.find((f) => f.id === nextId);
              setValue(nextF?.type === "checkbox" ? "true" : "");
            }}
          >
            {fields.map((f) => (
              <option key={f.id} value={f.id}>
                {f.name}
              </option>
            ))}
          </select>

          {activeField.type === "status" || activeField.type === "select" ? (
            <select
              id={`${batchId}-value-option`}
              name="batchValue"
              className={styles.batchSelect}
              value={value}
              aria-label="批量修改属性值"
              data-testid="batch-value-select"
              onChange={(e) => setValue(e.target.value)}
            >
              <option value="">（清空）</option>
              {optionLabels.map((lbl) => (
                <option key={lbl} value={lbl}>
                  {lbl}
                </option>
              ))}
            </select>
          ) : activeField.type === "checkbox" ? (
            <select
              id={`${batchId}-value-checkbox`}
              name="batchValue"
              className={styles.batchSelect}
              value={value || "true"}
              aria-label="批量修改勾选状态"
              data-testid="batch-value-select"
              onChange={(e) => setValue(e.target.value)}
            >
              <option value="true">已勾选</option>
              <option value="false">未勾选</option>
            </select>
          ) : (
            <input
              id={`${batchId}-value-text`}
              name="batchValue"
              type="text"
              className={styles.batchInput}
              value={value}
              placeholder="输入新值…"
              aria-label="批量修改文本值"
              onChange={(e) => setValue(e.target.value)}
            />
          )}

          <Button
            type="button"
            variant="primary" size="sm"
            disabled={busy}
            data-testid="batch-apply-btn"
            onClick={() => void apply()}
          >
            {busy ? "应用中…" : "批量修改"}
          </Button>
        </>
      )}
      <span className={styles.batchSep} />
      <Button
        type="button"
        variant="danger" size="sm"
        disabled={deleting}
        data-testid="batch-delete-btn"
        onClick={async () => {
          setDeleting(true);
          try {
            await onDelete();
          } finally {
            setDeleting(false);
          }
        }}
      >
        {deleting ? "删除中…" : `批量删除 (${count})`}
      </Button>
      <Button type="button" variant="ghost" size="sm" onClick={onClear}>
        取消
      </Button>
    </div>
  );
}

/** 列头的排序指示 */
function SortMark({ sorts, fieldId }: { sorts: SortRule[]; fieldId: string }) {
  const i = sorts.findIndex((s) => s.field === fieldId);
  if (i < 0) return null;
  const s = sorts[i]!;
  const label = `${s.dir === "asc" ? "升序" : "降序"}${sorts.length > 1 ? `，第 ${i + 1} 优先` : ""}`;
  return (
    <span className={styles.sortMark} aria-label={label} data-sort-dir={s.dir}>
      {s.dir === "asc" ? "↑" : "↓"}
      {sorts.length > 1 && <sup>{i + 1}</sup>}
    </span>
  );
}

/* ------------------------------ 属性设置弹窗（4 视图共享，导出供 CollectionPane 挂载） ------------------------------ */

function slugId(name: string, taken: Set<string>): string {
  const base = name.trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 24);
  const stem = /^[a-z]/.test(base) ? base : `f_${base || "field"}`;
  let id = stem;
  for (let n = 2; taken.has(id); n++) id = `${stem}_${n}`;
  return id;
}

export function FieldSettingsModal({
  fields,
  focusFieldId,
  token,
  collectionId,
  onClose,
  onSaved,
}: {
  fields: Field[];
  focusFieldId?: string;
  token: string;
  collectionId: string;
  onClose: () => void;
  onSaved: (fields: Field[]) => void;
}) {
  const [draft, setDraft] = useState<Field[]>(() => fields.map((f) => ({ ...f })));
  const [editing, setEditing] = useState<string | null>(focusFieldId ?? null);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const dialogRef = useRef<HTMLDivElement>(null);

  const primaryFieldId = useMemo(() => getPrimaryFieldId(draft), [draft]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  function patch(id: string, p: Partial<Field>) {
    setDraft((prev) => prev.map((f) => (f.id === id ? { ...f, ...p } : f)));
  }

  function addField() {
    const taken = new Set(draft.map((f) => f.id));
    const names = new Set(draft.map((f) => f.name));
    let name = "新属性";
    for (let n = 2; names.has(name); n++) name = `新属性 ${n}`;
    const id = slugId(name, taken);
    setDraft((prev) => [...prev, { id, name, type: "text" }]);
    setEditing(id);
  }

  async function save() {
    const names = draft.map((f) => f.name.trim());
    if (names.some((n) => n === "")) {
      setError("属性名不能为空");
      return;
    }
    if (new Set(names).size !== names.length) {
      setError("属性名不能重复");
      return;
    }
    for (const f of draft) {
      if ((f.type === "select" || f.type === "multiSelect" || f.type === "status") && !(f.options && f.options.length > 0)) {
        setError(`「${f.name}」是选项类型，至少要有一个选项`);
        return;
      }
      if (f.type === "formula" && !f.formula?.trim()) {
        setError(`「${f.name}」是公式字段，必须填写公式`);
        return;
      }
      if (f.type === "relation" && !f.relationTarget?.trim()) {
        setError(`「${f.name}」是关系字段，必须选择目标数据库`);
        return;
      }
      if (f.type === "rollup") {
        if (!f.rollupRelation?.trim()) {
          setError(`「${f.name}」是 Rollup 字段，必须选择关系字段`);
          return;
        }
        const rel = draft.find((x) => x.id === f.rollupRelation && x.type === "relation");
        if (!rel) {
          setError(`Rollup 字段「${f.name}」引用的关系字段不存在`);
          return;
        }
      }
    }
    setError(null);
    setSaving(true);
    try {
      const data = await callOp<{ fields: Field[] }>(
        "collection.updateSchema",
        {
          collectionId,
          fields: draft.map((f) => ({
            ...f,
            name: f.name.trim(),
            hidden: f.id === primaryFieldId ? undefined : f.hidden || undefined,
            sensitive: f.sensitive || undefined,
          })),
        },
        token,
      );
      onSaved(data.fields);
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : "保存属性失败");
    } finally {
      setSaving(false);
    }
  }

  const visible = draft.filter((f) => !f.hidden || f.id === primaryFieldId);
  const protectedTip = "主标题列不可隐藏或删除";

  return (
    <div
      className={styles.backdrop}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        className={styles.dialog}
        role="dialog"
        aria-modal="true"
        aria-label="属性设置"
        data-testid="field-settings-modal"
      >
        <header className={styles.dialogHead}>
          <h2>属性设置</h2>
          <IconButton size="sm" onClick={onClose} aria-label="关闭" type="button">
            <XIcon />
          </IconButton>
        </header>
        <ul className={styles.fieldList}>
          {draft.map((f) => {
            const isPrimary = f.id === primaryFieldId;
            return (
              <li
                key={f.id}
                className={f.hidden && !isPrimary ? styles.fieldHidden : undefined}
                data-field-row={f.id}
                data-primary={isPrimary ? "true" : undefined}
              >
                {editing === f.id ? (
                  <FieldEditor
                    field={f}
                    allFields={draft}
                    isPrimary={isPrimary}
                    token={token}
                    onChange={(p) => patch(f.id, p)}
                    onDone={() => setEditing(null)}
                  />
                ) : (
                  <div className={styles.fieldRow}>
                    <Button variant="ghost" size="sm"
                      type="button"
                      className={styles.fieldMain}
                      onClick={() => setEditing(f.id)}
                    >
                      <TypeIcon type={f.type} primary={isPrimary} className={styles.typeIcon} />
                      <span className={styles.fieldName}>{f.name}</span>
                      <span className={styles.fieldType}>{FIELD_TYPE_LABEL[f.type]}</span>
                      {isPrimary && <span className={styles.primaryBadge}>主标题</span>}
                      {f.sensitive && <span className={styles.sensitiveBadge}>敏感</span>}
                    </Button>
                    <IconButton
                      type="button"
                      size="sm"
                      aria-pressed={!f.hidden}
                      aria-label={f.hidden ? `显示「${f.name}」` : `隐藏「${f.name}」`}
                      data-testid={`field-hide-${f.id}`}
                      disabled={isPrimary || (!f.hidden && visible.length <= 1)}
                      title={
                        isPrimary
                          ? protectedTip
                          : !f.hidden && visible.length <= 1
                            ? "至少保留一个可见属性"
                            : undefined
                      }
                      onClick={() => {
                        if (!isPrimary) patch(f.id, { hidden: !f.hidden });
                      }}
                    >
                      {f.hidden ? "显示" : "隐藏"}
                    </IconButton>
                    {confirmDelete === f.id ? (
                      <span className={styles.confirmDel}>
                        不可恢复
                        <Button
                          type="button"
                          variant="danger" size="sm"
                          onClick={() => {
                            setDraft((prev) => prev.filter((x) => x.id !== f.id));
                            setConfirmDelete(null);
                          }}
                        >
                          确认删除
                        </Button>
                        <IconButton
                          type="button"
                          size="sm"
                          onClick={() => setConfirmDelete(null)}
                        >
                          取消
                        </IconButton>
                      </span>
                    ) : (
                      <IconButton
                        type="button"
                        size="sm"
                        aria-label={`删除属性「${f.name}」`}
                        data-testid={`field-delete-${f.id}`}
                        disabled={isPrimary || draft.length <= 1}
                        title={
                          isPrimary
                            ? protectedTip
                            : draft.length <= 1
                              ? "至少保留一个属性"
                              : undefined
                        }
                        onClick={() => {
                          if (!isPrimary) setConfirmDelete(f.id);
                        }}
                      >
                        删除
                      </IconButton>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
        <footer className={styles.dialogFoot}>
          {error && (
            <p className={styles.dialogError} role="alert">
              {error}
            </p>
          )}
          <Button type="button" variant="ghost" size="sm" onClick={addField}>
            ＋ 新增属性
          </Button>
          <span className={styles.spacer} />
          <Button type="button" variant="ghost" size="sm" onClick={onClose}>
            取消
          </Button>
          <Button
            type="button"
            variant="primary" size="sm"
            onClick={() => void save()}
            disabled={saving}
          >
            {saving ? "保存中…" : "保存"}
          </Button>
        </footer>
      </div>
    </div>
  );
}

function FieldEditor({
  field,
  allFields,
  isPrimary,
  token,
  onChange,
  onDone,
}: {
  field: Field;
  allFields: Field[];
  isPrimary: boolean;
  token: string;
  onChange: (p: Partial<Field>) => void;
  onDone: () => void;
}) {
  const needsOptions =
    field.type === "select" || field.type === "multiSelect" || field.type === "status";
  const relationFields = allFields.filter((f) => f.type === "relation" && f.id !== field.id);
  const [collections, setCollections] = useState<Array<{ id: string; title: string }>>([]);
  const [targetFields, setTargetFields] = useState<Field[]>([]);

  const existingNormalized = useMemo(
    () => normalizeOptions(field.options, field.type === "status"),
    [field.options, field.type],
  );
  const [optText, setOptText] = useState(() => existingNormalized.map((o) => o.label).join("\n"));

  useEffect(() => {
    if (field.type !== "relation") return;
    let cancelled = false;
    callOp<{ nodes: Array<{ id: string; type: string; title: string }> }>(
      "node.list",
      { limit: 200 },
      token,
    )
      .then((res) => {
        if (cancelled) return;
        setCollections(
          res.nodes
            .filter((n) => n.type === "collection")
            .map((n) => ({ id: n.id, title: n.title || "未命名数据库" })),
        );
      })
      .catch(() => {
        if (!cancelled) setCollections([]);
      });
    return () => {
      cancelled = true;
    };
  }, [field.type, token]);

  const selectedRel = relationFields.find((r) => r.id === field.rollupRelation);
  useEffect(() => {
    const targetColId = selectedRel?.relationTarget;
    if (field.type !== "rollup" || !targetColId) {
      setTargetFields([]);
      return;
    }
    let cancelled = false;
    callOp<{ fields: Field[] }>("collection.query", { collectionId: targetColId, limit: 1 }, token)
      .then((res) => {
        if (!cancelled) setTargetFields(res.fields ?? []);
      })
      .catch(() => {
        if (!cancelled) setTargetFields([]);
      });
    return () => {
      cancelled = true;
    };
  }, [field.type, selectedRel?.relationTarget, token]);

  function commitOptionsText(raw: string) {
    setOptText(raw);
    const lines = raw
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean);
    const prevByLabel = new Map(existingNormalized.map((o) => [o.label, o]));
    const next = lines.map((lbl) => prevByLabel.get(lbl) ?? lbl);
    onChange({ options: normalizeOptions(next, field.type === "status") });
  }

  return (
    <div className={styles.editor}>
      <label className={styles.editorLabel}>
        名称
        <input
          id={`field-editor-name-${field.id}`}
          name="fieldName"
          className={styles.editorInput}
          autoFocus
          value={field.name}
          maxLength={120}
          onChange={(e) => onChange({ name: e.target.value })}
          onKeyDown={(e) => {
            if (e.key === "Enter") onDone();
          }}
        />
      </label>
      <label className={styles.editorLabel}>
        类型
        <select
          id={`field-editor-type-${field.id}`}
          name="fieldType"
          className={styles.select}
          value={field.type}
          disabled={isPrimary}
          title={isPrimary ? "主标题列固定为文本类型" : undefined}
          onChange={(e) => {
            const type = e.target.value as FieldType;
            const isOpt = type === "select" || type === "multiSelect";
            const isSt = type === "status";
            const defaultRel = type === "rollup" ? relationFields[0]?.id : undefined;
            const nextOpts = isSt
              ? DEFAULT_STATUS_OPTIONS
              : isOpt
                ? field.options && field.options.length > 0
                  ? normalizeOptions(field.options, false)
                  : DEFAULT_SELECT_OPTIONS
                : undefined;
            if (nextOpts) {
              setOptText(nextOpts.map((o) => o.label).join("\n"));
            }
            onChange({
              type,
              options: nextOpts,
              ...(type === "rollup"
                ? {
                    rollupRelation: field.rollupRelation ?? defaultRel,
                    rollupFn: field.rollupFn ?? "count",
                  }
                : {}),
            });
          }}
        >
          {ALL_FIELD_TYPES.map((t) => (
            <option key={t} value={t}>
              {FIELD_TYPE_LABEL[t]}
            </option>
          ))}
        </select>
      </label>
      {field.type === "formula" && (
        <label className={styles.editorLabel}>
          公式
          <input
            id={`field-editor-formula-${field.id}`}
            name="fieldFormula"
            className={styles.editorInput}
            value={field.formula ?? ""}
            placeholder='例如：prop("num") * 2'
            onChange={(e) => onChange({ formula: e.target.value })}
          />
          <span className={styles.typeHint}>支持 prop("id")、sum、count、concat、if、四则运算</span>
        </label>
      )}
      {field.type === "relation" && (
        <label className={styles.editorLabel}>
          目标数据库
          {collections.length > 0 ? (
            <select
              id={`field-editor-relation-${field.id}`}
              name="fieldRelationTarget"
              className={styles.select}
              value={field.relationTarget ?? ""}
              onChange={(e) => onChange({ relationTarget: e.target.value })}
            >
              <option value="">请选择目标数据库…</option>
              {collections.map((col) => (
                <option key={col.id} value={col.id}>
                  {col.title}（{col.id.slice(-6)}）
                </option>
              ))}
            </select>
          ) : (
            <input
              id={`field-editor-relation-id-${field.id}`}
              name="fieldRelationTarget"
              className={styles.editorInput}
              value={field.relationTarget ?? ""}
              placeholder="数据库节点 ID"
              onChange={(e) => onChange({ relationTarget: e.target.value })}
            />
          )}
        </label>
      )}
      {field.type === "rollup" && (
        <>
          <label className={styles.editorLabel}>
            关系字段
            <select
              id={`field-editor-rollup-rel-${field.id}`}
              name="fieldRollupRelation"
              className={styles.select}
              value={field.rollupRelation ?? ""}
              onChange={(e) => onChange({ rollupRelation: e.target.value })}
            >
              <option value="">请选择本数据库的关系字段…</option>
              {relationFields.map((rf) => (
                <option key={rf.id} value={rf.id}>
                  {rf.name}
                </option>
              ))}
            </select>
          </label>
          <label className={styles.editorLabel}>
            目标字段
            <select
              id={`field-editor-rollup-target-${field.id}`}
              name="fieldRollupTargetField"
              className={styles.select}
              value={field.rollupTargetField ?? "title"}
              onChange={(e) => onChange({ rollupTargetField: e.target.value })}
            >
              <option value="title">记录标题</option>
              {targetFields.map((tf) => (
                <option key={tf.id} value={tf.id}>
                  {tf.name}（{FIELD_TYPE_LABEL[tf.type]}）
                </option>
              ))}
            </select>
          </label>
          <label className={styles.editorLabel}>
            汇总方式
            <select
              id={`field-editor-rollup-fn-${field.id}`}
              name="fieldRollupFn"
              className={styles.select}
              value={field.rollupFn ?? "count"}
              onChange={(e) => onChange({ rollupFn: e.target.value as RollupFn })}
            >
              {(Object.keys(ROLLUP_FN_LABELS) as RollupFn[]).map((fn) => (
                <option key={fn} value={fn}>
                  {ROLLUP_FN_LABELS[fn]}
                </option>
              ))}
            </select>
          </label>
        </>
      )}
      {needsOptions && (
        <label className={styles.editorLabel}>
          选项（每行一个，已有选项颜色自动保留）
          <textarea
            id={`field-editor-options-${field.id}`}
            name="fieldOptions"
            className={styles.optionsBox}
            value={optText}
            onChange={(e) => commitOptionsText(e.target.value)}
          />
        </label>
      )}
      <label className={styles.checkRow}>
        <input
          id={`field-editor-sensitive-${field.id}`}
          name="fieldSensitive"
          type="checkbox"
          checked={Boolean(field.sensitive)}
          onChange={(e) => onChange({ sensitive: e.target.checked || undefined })}
        />
        <span>敏感字段（Agent 修改该列值或结构时需人工审批）</span>
      </label>
      <p className={styles.typeHint}>修改类型时，兼容的值会保留，不兼容的会清空。</p>
      <Button type="button" variant="ghost" size="sm" onClick={onDone}>
        完成
      </Button>
    </div>
  );
}

/* ------------------------------ 列宽拖拽 ------------------------------ */

function ColumnResizer({
  fieldId,
  width,
  defaultWidth,
  onPreview,
  onCommit,
}: {
  fieldId: string;
  width: number | undefined;
  defaultWidth: number;
  onPreview: (fieldId: string, width: number) => void;
  onCommit: (fieldId: string, width: number) => void;
}) {
  const start = useRef<{ x: number; base: number } | null>(null);

  function begin(e: React.PointerEvent<HTMLSpanElement>) {
    e.preventDefault();
    e.stopPropagation();
    const el = e.currentTarget;
    el.setPointerCapture(e.pointerId);
    const base = width ?? el.parentElement?.getBoundingClientRect().width ?? defaultWidth;
    start.current = { x: e.clientX, base };
    document.body.style.cursor = "col-resize";
  }

  function move(e: React.PointerEvent<HTMLSpanElement>) {
    const s = start.current;
    if (!s) return;
    onPreview(fieldId, s.base + (e.clientX - s.x));
  }

  function end(e: React.PointerEvent<HTMLSpanElement>) {
    const s = start.current;
    if (!s) return;
    start.current = null;
    document.body.style.cursor = "";
    e.currentTarget.releasePointerCapture(e.pointerId);
    onCommit(fieldId, s.base + (e.clientX - s.x));
  }

  function onKeyDown(e: React.KeyboardEvent<HTMLSpanElement>) {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    const delta = e.key === "ArrowRight" ? 16 : -16;
    onCommit(fieldId, (width ?? defaultWidth) + delta);
  }

  return (
    <span
      className={styles.resizer}
      role="separator"
      aria-orientation="vertical"
      aria-label="调整列宽"
      tabIndex={0}
      onPointerDown={begin}
      onPointerMove={move}
      onPointerUp={end}
      onPointerCancel={end}
      onKeyDown={onKeyDown}
    />
  );
}

/* ------------------------------ 单元格 ------------------------------ */

function Cell({
  field,
  isPrimary,
  row,
  principals,
  relationTitles,
  onRelationTitles,
  onUpdateFieldOptions,
  token,
  onSaved,
  onError,
}: {
  field: Field;
  isPrimary: boolean;
  row: RecordRow;
  principals: CollectionPrincipal[];
  relationTitles: Record<string, string>;
  onRelationTitles: (extra?: Record<string, string>) => void;
  onUpdateFieldOptions: (fieldId: string, next: NormalizedOption[]) => Promise<void>;
  token: string;
  onSaved: (r: RecordRow) => void;
  onError: (msg: string | null) => void;
}) {
  const raw = row.props[field.id];

  async function save(value: unknown): Promise<boolean> {
    try {
      const data = await callOp<{ record: RecordRow; relationTitles?: Record<string, string> }>(
        "record.update",
        { recordId: row.id, values: { [field.id]: value } },
        token,
      );
      onRelationTitles(data.relationTitles);
      onSaved(data.record);
      onError(null);
      return true;
    } catch (e) {
      onError(e instanceof Error ? e.message : "保存失败");
      return false;
    }
  }

  const cellInputId = `cell-${row.id}-${field.id}`;
  const cellInputName = `cell-${field.id}`;

  if (isPrimary && field.type === "text") {
    return (
      <div className={styles.primaryCellInner}>
        <DocPageIcon className={styles.docIcon} />
        <TextCell
          id={cellInputId}
          name={cellInputName}
          initial={typeof raw === "string" ? raw : ""}
          placeholder="无标题"
          onCommit={(v) => save(v)}
          label={field.name}
        />
      </div>
    );
  }

  switch (field.type) {
    case "checkbox":
      return (
        <input
          id={cellInputId}
          name={cellInputName}
          type="checkbox"
          className={styles.check}
          checked={raw === true}
          onChange={(e) => void save(e.target.checked)}
          aria-label={field.name}
        />
      );

    case "status":
      return (
        <OptionValue
          label={field.name}
          options={field.options ?? DEFAULT_STATUS_OPTIONS}
          selected={typeof raw === "string" && raw !== "" ? [raw] : []}
          multi={false}
          isStatus
          onChange={(next) => save(next[0] ?? "")}
          onUpdateOptions={(next) => onUpdateFieldOptions(field.id, next)}
        />
      );

    case "select":
      return (
        <OptionValue
          label={field.name}
          options={field.options ?? []}
          selected={typeof raw === "string" && raw !== "" ? [raw] : []}
          multi={false}
          onChange={(next) => save(next[0] ?? "")}
          onUpdateOptions={(next) => onUpdateFieldOptions(field.id, next)}
        />
      );

    case "multiSelect":
      return (
        <OptionValue
          label={field.name}
          options={field.options ?? []}
          selected={Array.isArray(raw) ? raw.map(String) : []}
          multi
          onChange={(next) => save(next)}
          onUpdateOptions={(next) => onUpdateFieldOptions(field.id, next)}
        />
      );

    case "date":
      return <DateValue value={raw} label={field.name} onSave={(v) => save(v)} />;

    case "number":
      return (
        <TextCell
          id={cellInputId}
          name={cellInputName}
          initial={raw === undefined || raw === null ? "" : String(raw)}
          type="number"
          onCommit={(v) => save(v === "" ? null : Number(v))}
          label={field.name}
        />
      );

    case "url": {
      const href = typeof raw === "string" ? raw : "";
      return (
        <div className={styles.urlCell}>
          <TextCell
            id={cellInputId}
            name={cellInputName}
            initial={href}
            type="url"
            onCommit={(v) => save(v)}
            label={field.name}
          />
          <UrlOpen value={href} />
        </div>
      );
    }

    case "file":
      return (
        <div className={styles.fileCellWrap}>
          <FileCell
            label={field.name}
            value={raw}
            token={token}
            onChange={(next) => save(next)}
            onError={onError}
          />
        </div>
      );

    case "formula":
    case "rollup":
      return (
        <span className={styles.formulaCell} aria-label={field.name}>
          {formatComputedValue(raw)}
        </span>
      );

    case "person":
      return (
        <PersonCell
          inputId={`${cellInputId}-search`}
          inputName={cellInputName}
          value={typeof raw === "string" ? raw : ""}
          label={field.name}
          principals={principals}
          onSave={(next) => save(next)}
        />
      );

    case "relation":
      return (
        <RelationPicker
          label={field.name}
          targetCollectionId={field.relationTarget}
          value={raw}
          relationTitles={relationTitles}
          token={token}
          onChange={(next) => save(next)}
        />
      );

    default:
      return (
        <TextCell
          id={cellInputId}
          name={cellInputName}
          initial={typeof raw === "string" ? raw : ""}
          onCommit={(v) => save(v)}
          label={field.name}
        />
      );
  }
}

function PersonCell({
  inputId,
  inputName,
  value,
  label,
  principals,
  onSave,
}: {
  inputId: string;
  inputName: string;
  value: string;
  label: string;
  principals: CollectionPrincipal[];
  onSave: (v: string) => Promise<boolean> | boolean | void;
}) {
  const btnRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  const [draft, setDraft] = useState("");

  const rawStr = value.trim();
  const matched = useMemo(() => matchPrincipal(rawStr, principals), [rawStr, principals]);
  const displayLabel = matched ? matched.displayName || matched.handle || rawStr : rawStr;
  const tone = displayLabel ? avatarTone(matched?.id ?? displayLabel, matched?.kind) : "blue";

  const close = useCallback((restoreFocus = false) => {
    setAnchor(null);
    if (restoreFocus) btnRef.current?.focus();
  }, []);

  useEffect(() => {
    if (!anchor) return;
    const onDown = (e: MouseEvent) => {
      if (popRef.current?.contains(e.target as Node)) return;
      if (btnRef.current?.contains(e.target as Node)) return;
      close(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        close(true);
      }
    };
    const onScrollOrResize = () => close(false);
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey, true);
    window.addEventListener("resize", onScrollOrResize);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey, true);
      window.removeEventListener("resize", onScrollOrResize);
    };
  }, [anchor, close]);

  const filtered = useMemo(() => {
    const q = draft.trim().toLowerCase();
    if (!q) return principals;
    return principals.filter(
      (p) =>
        p.displayName.toLowerCase().includes(q) ||
        p.handle.toLowerCase().includes(q) ||
        p.id.toLowerCase().includes(q),
    );
  }, [principals, draft]);

  const trimmedDraft = draft.trim();
  const exactPrincipal = useMemo(
    () =>
      trimmedDraft
        ? principals.find(
            (p) =>
              p.displayName.toLowerCase() === trimmedDraft.toLowerCase() ||
              p.handle.toLowerCase() === trimmedDraft.toLowerCase(),
          )
        : undefined,
    [principals, trimmedDraft],
  );

  function pick(nextValue: string) {
    close(true);
    if (nextValue === value) return;
    void onSave(nextValue);
  }

  const popWidth = 240;
  const popHeight = 260;
  const left = anchor ? Math.max(8, Math.min(anchor.left, window.innerWidth - popWidth - 8)) : 0;
  const top = anchor
    ? window.innerHeight - anchor.bottom - 8 >= popHeight
      ? anchor.bottom + 4
      : Math.max(8, anchor.top - popHeight - 4)
    : 0;

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        className={styles.personTrigger}
        aria-label={displayLabel ? `${label}：${displayLabel}` : `${label}：空`}
        aria-haspopup="listbox"
        aria-expanded={Boolean(anchor)}
        data-cell={label}
        onClick={() => {
          if (anchor) {
            close(false);
          } else {
            setDraft("");
            setAnchor(btnRef.current?.getBoundingClientRect() ?? null);
          }
        }}
      >
        {displayLabel ? (
          <span className={styles.personChip} data-testid="person-chip">
            <span className={styles.personAvatar} data-tone={tone} aria-hidden="true">
              {personInitial(displayLabel)}
            </span>
            <span className={styles.personName}>{displayLabel}</span>
          </span>
        ) : null}
      </button>

      {anchor &&
        createPortal(
          <div
            ref={popRef}
            className={styles.personPopover}
            style={{ left, top }}
            role="dialog"
            aria-label={`选择${label}`}
            data-testid="person-picker-popover"
          >
            <div className={styles.personSearchWrap}>
              <input
                id={inputId}
                name={inputName}
                type="text"
                className={styles.personSearchInput}
                autoFocus
                value={draft}
                placeholder="搜索成员或输入姓名…"
                aria-label={`搜索或输入${label}`}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    if (exactPrincipal) {
                      pick(exactPrincipal.displayName || exactPrincipal.handle);
                    } else if (trimmedDraft) {
                      pick(trimmedDraft);
                    } else if (filtered.length === 1) {
                      const only = filtered[0]!;
                      pick(only.displayName || only.handle);
                    }
                  }
                }}
              />
            </div>

            <div className={styles.personList} role="listbox" aria-label="成员列表">
              {filtered.map((p) => {
                const name = p.displayName || p.handle;
                const active = matched?.id === p.id;
                const pTone = avatarTone(p.id, p.kind);
                return (
                  <button
                    key={p.id}
                    type="button"
                    role="option"
                    aria-selected={active}
                    className={styles.personOption}
                    data-active={active ? "true" : undefined}
                    onClick={() => pick(name)}
                  >
                    <span className={styles.personOptionMain}>
                      <span className={styles.personAvatar} data-tone={pTone} aria-hidden="true">
                        {personInitial(name)}
                      </span>
                      <span className={styles.personOptionText}>{name}</span>
                      {p.kind === "agent" && <span className={styles.personAgentTag}>Agent</span>}
                    </span>
                    {active && <span className={styles.calcCheck}>✓</span>}
                  </button>
                );
              })}

              {trimmedDraft && !exactPrincipal && (
                <button
                  type="button"
                  role="option"
                  aria-selected={false}
                  className={styles.personOption}
                  onClick={() => pick(trimmedDraft)}
                >
                  <span className={styles.personOptionMain}>
                    <span
                      className={styles.personAvatar}
                      data-tone={avatarTone(trimmedDraft)}
                      aria-hidden="true"
                    >
                      {personInitial(trimmedDraft)}
                    </span>
                    <span className={styles.personOptionText}>使用「{trimmedDraft}」</span>
                  </span>
                </button>
              )}

              {filtered.length === 0 && !trimmedDraft && (
                <div className={styles.personEmpty}>暂无成员，可直接输入姓名后回车</div>
              )}

              {rawStr && (
                <>
                  <div className={styles.calcDivider} />
                  <button
                    type="button"
                    className={styles.personClearBtn}
                    onClick={() => pick("")}
                  >
                    清除人员
                  </button>
                </>
              )}
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}

function TextCell({
  id,
  name,
  initial,
  onCommit,
  type = "text",
  placeholder,
  label,
}: {
  id: string;
  name: string;
  initial: string;
  onCommit: (v: string) => boolean | void | Promise<boolean | void>;
  type?: "text" | "number" | "url";
  placeholder?: string;
  label: string;
}) {
  const [value, setValue] = useState(initial);
  const committed = useRef(initial);
  const skipCommit = useRef(false);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (document.activeElement === inputRef.current) return;
    setValue(initial);
    committed.current = initial;
  }, [initial]);

  async function commit() {
    if (skipCommit.current) {
      skipCommit.current = false;
      return;
    }
    if (value === committed.current) return;
    const previous = committed.current;
    committed.current = value;
    if ((await onCommit(value)) === false) {
      committed.current = previous;
      setValue(previous);
    }
  }

  return (
    <input
      id={id}
      name={name}
      ref={inputRef}
      className={styles.input}
      data-cell={label}
      type={type}
      placeholder={placeholder}
      value={value}
      onChange={(e) => setValue(e.target.value)}
      onBlur={() => void commit()}
      onKeyDown={(e) => {
        const input = e.target as HTMLInputElement;
        if (e.key === "Enter") {
          e.preventDefault();
          input.blur();
          focusSibling(input, e.shiftKey ? -1 : 1);
        } else if (e.key === "Escape") {
          e.preventDefault();
          setValue(committed.current);
          skipCommit.current = true;
          input.blur();
        }
      }}
      aria-label={label}
    />
  );
}

function focusSibling(from: HTMLElement, dir: 1 | -1) {
  const td = from.closest("td");
  const tr = td?.parentElement as HTMLTableRowElement | null;
  if (!td || !tr) return;
  const col = Array.prototype.indexOf.call(tr.children, td);
  const target = (dir === 1 ? tr.nextElementSibling : tr.previousElementSibling) as HTMLTableRowElement | null;
  const cell = target?.children[col];
  cell?.querySelector<HTMLElement>("input, select, button, [tabindex]")?.focus();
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

function DocPageIcon({ className }: { className?: string }) {
  return (
    <svg {...ICON} className={className} width={15} height={15}>
      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
      <polyline points="14 2 14 8 20 8" />
    </svg>
  );
}
