import { useCallback, useEffect, useRef, useState } from "react";
import { callOp } from "../../lib/api.ts";
import styles from "./TableView.module.css";
import { RecordPeek, UrlOpen, type Field, type FieldType, type RecordRow, type RollupFn } from "./RecordPeek.tsx";
import { FileCell } from "./FileCell.tsx";
import { RelationPicker } from "./RelationPicker.tsx";
import { TemplateSplitButton, type RecordTemplateItem } from "./TemplateManagerModal.tsx";
import { DateValue, OptionValue, TypeIcon } from "./PropertyCells.tsx";
import { XIcon } from "../../components/icons.tsx";
import { useQueryFilters, type SortRule } from "./FilterPanel.tsx";
import { usePeekExclusion } from "./usePeekExclusion.ts";
import { withDefaultSchema } from "./defaultSchema.ts";
import type { ViewQueryProps } from "./CollectionPane.tsx";

const TYPE_LABEL: Record<FieldType, string> = {
  text: "文本", number: "数字", select: "单选", multiSelect: "多选",
  date: "日期", person: "人员", checkbox: "勾选", url: "链接",
  formula: "计算", relation: "关联", rollup: "汇总", file: "文件",
};

const ROLLUP_FN_LABELS: Record<RollupFn, string> = {
  count: "计数（关联记录数）",
  sum: "求和（数字字段）",
  avg: "平均值（数字字段）",
  min: "最小值（数字字段）",
  max: "最大值（数字字段）",
  checked: "已勾选数（勾选字段）",
  values: "拼接去重值（文本/选项/标题）",
};

interface Props extends ViewQueryProps {
  collectionId: string;
  token: string;
  onRecordsChanged?: () => void;
  /** 审计面板打开时自增，用来收起本视图的 Side Peek（D-25） */
  peekCloseSignal?: number;
  /** Side Peek 开关变化时通知外层（D-25） */
  onPeekChange?: (open: boolean) => void;
}

/** 列宽的本地存储键。按集合分开存：不同集合的字段结构不同 */
function widthKey(collectionId: string): string {
  return `syno:colwidths:${collectionId}`;
}

const MIN_COL_WIDTH = 100; /* 07 最小列宽 100 */
/** 07：标题列默认 200，其他列 140 */
const TITLE_COL_WIDTH = 200;
const COL_WIDTH = 140;
/** 表头末尾「+ / …」那一列的宽度：两个 28 按钮 + 内边距（推断） */
const TAIL_COL_WIDTH = 72;
const MAX_COL_WIDTH = 640;

/**
 * 读取记住的列宽。
 *
 * 存本地而不是存到 collection 的 props 里：列宽是「这台设备上这个人怎么看」，
 * 不是集合的定义。存进 props 会让别人的窗口宽度决定你的表格，
 * 还会让每次拖动列宽都产生一条审计记录。
 */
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
    return {}; // 隐私模式 / 存储被禁：只是不记住列宽，不影响使用
  }
}

/**
 * 集合表格视图。
 *
 * 三条取舍：
 * 1. 单元格编辑即保存。每次改动打一次 record.update，不做「保存按钮」——
 *    表格的价值就是快速录入，多一步确认会毁掉它。
 * 2. 保存中不做乐观回填：输入框用本地 state，保存成功后用返回值覆盖。
 *    直接乐观写回会让失败的编辑看起来成功了。
 * 3. 新增行追加到末尾（sort_key 递增），因此已有行不会跳位。
 */
export default function TableView({
  collectionId,
  token,
  onRecordsChanged,
  peekCloseSignal,
  onPeekChange,
  filters,
  sorts,
  onFilters,
  onSorts,
  onFields,
}: Props) {
  const [fields, setFields] = useState<Field[]>([]);
  // 字段设置面板要拿到全部字段；表格只画可见的
  const shown = fields.filter((f) => !f.hidden);
  const [rows, setRows] = useState<RecordRow[]>([]);
  const [templates, setTemplates] = useState<RecordTemplateItem[]>([]);
  const [relationTitles, setRelationTitles] = useState<Record<string, string>>({});
  const [selectedRecord, setSelectedRecord] = useState<RecordRow | null>(null);
  const closePeek = useCallback(() => setSelectedRecord(null), []);

  const mergeRelationTitles = useCallback((extra?: Record<string, string>) => {
    if (!extra || Object.keys(extra).length === 0) return;
    setRelationTitles((prev) => ({ ...prev, ...extra }));
  }, []);

  // Side Peek 与右侧审计面板互斥（D-25）
  usePeekExclusion({
    peekOpen: selectedRecord !== null,
    onPeekChange,
    peekCloseSignal,
    closePeek,
  });

  const queryFilters = useQueryFilters(filters, fields);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  // "new"：从表头 + 进来，面板打开时直接新建一个字段
  const [settingsOpen, setSettingsOpen] = useState<false | "edit" | "new">(false);
  const [widths, setWidths] = useState<Record<string, number>>(() => loadWidths(collectionId));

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
      onFields(data.fields);
      setRows(data.rows);
      setTotal(data.total);
      setTemplates(data.templates ?? []);
      setRelationTitles(data.relationTitles ?? {});
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "加载失败");
    } finally {
      setLoading(false);
    }
  }, [collectionId, token, sorts, queryFilters, onFields]);

  useEffect(() => { void load(); }, [load]);

  async function addRow() {
    if (adding) return;
    setAdding(true);
    try {
      const data = await callOp<{ record: RecordRow; relationTitles?: Record<string, string> }>(
        "record.create",
        { collectionId, values: {} },
        token,
      );
      mergeRelationTitles(data.relationTitles);
      setRows((prev) => [...prev, data.record]);
      setTotal((t) => t + 1);
      onRecordsChanged?.();
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "新增失败");
    } finally {
      setAdding(false);
    }
  }

  /** 单元格保存：成功后以服务端返回为准，失败回滚到旧值 */
  function saved(updated: RecordRow) {
    setRows((prev) => prev.map((r) => (r.id === updated.id ? updated : r)));
  }

  /** 列宽只在拖动结束时落盘一次，不是每一帧都写 localStorage */
  function commitWidth(fieldId: string, width: number) {
    const next = { ...widths, [fieldId]: Math.min(MAX_COL_WIDTH, Math.max(MIN_COL_WIDTH, width)) };
    setWidths(next);
    try {
      localStorage.setItem(widthKey(collectionId), JSON.stringify(next));
    } catch {
      // 存不进去就只是下次打开恢复默认，不影响当前会话
    }
  }

  /** 拖动期间只改本地 state，不落盘 */
  function previewWidth(fieldId: string, width: number) {
    setWidths((prev) => ({ ...prev, [fieldId]: Math.min(MAX_COL_WIDTH, Math.max(MIN_COL_WIDTH, width)) }));
  }

  /**
   * 点列头：升序 → 降序 → 取消。普通点击只保留这一列；
   * 按住 Shift 点击则在已有排序后追加（或循环这一列），实现多字段排序。
   */
  function toggleSort(fieldId: string, additive: boolean) {
    const cur = sorts.find((s) => s.field === fieldId);
    const nextDir: SortRule["dir"] | null = !cur ? "asc" : cur.dir === "asc" ? "desc" : null;
    if (!additive) {
      onSorts(nextDir ? [{ field: fieldId, dir: nextDir }] : []);
      return;
    }
    if (!cur) {
      onSorts([...sorts, { field: fieldId, dir: "asc" }]);
      return;
    }
    if (!nextDir) {
      onSorts(sorts.filter((s) => s.field !== fieldId));
      return;
    }
    onSorts(sorts.map((s) => (s.field === fieldId ? { ...s, dir: nextDir } : s)));
  }

  const activeFilters = queryFilters.length;
  const peekIndex = selectedRecord ? rows.findIndex((r) => r.id === selectedRecord.id) : -1;

  function colWidth(fieldId: string, index: number): number {
    return widths[fieldId] ?? (index === 0 ? TITLE_COL_WIDTH : COL_WIDTH);
  }
  // 固定布局：表宽 = 各列宽之和，列宽才真正等于设定值（07 表格不撑满容器）
  const tableWidth = shown.reduce((sum, f, i) => sum + colWidth(f.id, i), 0) + TAIL_COL_WIDTH;

  if (loading && rows.length === 0) {
    return <p className={styles.hint}>加载集合…</p>;
  }
  if (error && rows.length === 0 && fields.length === 0) {
    return <p className={styles.hint}>{error}</p>;
  }

  return (
    <div className={styles.wrap}>
      <header className={styles.toolbar}>
        <span className={styles.count}>
          {activeFilters > 0 ? `${rows.length} / ${total} 条记录` : `${rows.length} 条记录`}
        </span>
        {error && <span className={styles.error} role="alert">{error}</span>}
        <span className={styles.spacer} />
        <button
          className={styles.ghostBtn}
          onClick={() => setSettingsOpen("edit")}
          aria-haspopup="dialog"
          aria-label="字段设置"
          title="字段设置"
        >
          <SlidersIcon />
        </button>
        <TemplateSplitButton
          collectionId={collectionId}
          token={token}
          fields={fields}
          templates={templates}
          relationTitles={relationTitles}
          onTemplatesChange={setTemplates}
          onError={setError}
          onRecordCreated={(rec, opts) => {
            mergeRelationTitles(opts.relationTitles);
            setRows((prev) => (prev.some((r) => r.id === rec.id) ? prev : [...prev, rec]));
            setTotal((t) => t + 1);
            onRecordsChanged?.();
            if (opts.fromTemplate) {
              setSelectedRecord(rec);
            }
          }}
        />
      </header>

      <div className={styles.scroller}>
        <table className={styles.table} style={{ width: tableWidth }}>
          <colgroup>
            {shown.map((f, fi) => (
              <col key={f.id} style={{ width: colWidth(f.id, fi) }} />
            ))}
            <col style={{ width: TAIL_COL_WIDTH }} />
          </colgroup>
          <thead>
            <tr>
              {shown.map((f) => (
                <th key={f.id} scope="col" data-type={f.type}>
                  <button
                    className={styles.thBtn}
                    onClick={(e) => toggleSort(f.id, e.shiftKey)}
                    title="点击排序；按住 Shift 追加次级排序"
                  >
                    <TypeIcon type={f.type} className={styles.typeIcon} />
                    <span className={styles.thName}>{f.name}</span>
                    {f.sensitive && (
                      <span className={styles.sensitiveBadge} title="敏感字段：Agent 修改需人工审批">
                        敏感
                      </span>
                    )}
                    <SortMark sorts={sorts} fieldId={f.id} />
                  </button>
                  <ColumnResizer
                    fieldId={f.id}
                    width={widths[f.id]}
                    onPreview={previewWidth}
                    onCommit={commitWidth}
                  />
                </th>
              ))}
              {/* D-11：表头最右的 + 和 …（07）。字段的增改仍走现有字段设置面板 */}
              <th className={styles.tailTh}>
                <span className={styles.tailBtns}>
                  <button className={styles.tailBtn} onClick={() => setSettingsOpen("new")} aria-label="添加字段" title="添加字段" type="button">
                    <PlusIcon />
                  </button>
                  <button className={styles.tailBtn} onClick={() => setSettingsOpen("edit")} aria-label="字段设置" title="字段设置" type="button">
                    <DotsIcon />
                  </button>
                </span>
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 ? (
              <tr>
                {/* D-23：保留表头，下方 144 高的居中区域 + 两个描边按钮（12） */}
                <td colSpan={shown.length + 1} className={styles.emptyCell}>
                  <div className={styles.emptyBox}>
                    <p className={styles.emptyText}>{activeFilters > 0 ? "没有符合筛选条件的记录" : "还没有记录"}</p>
                    <div className={styles.emptyActions}>
                      {activeFilters > 0 && (
                        <button className={styles.outlineBtn} onClick={() => onFilters([])} type="button">清除筛选</button>
                      )}
                      <button className={styles.outlineBtn} onClick={addRow} disabled={adding} type="button">
                        <PlusIcon /> 新记录
                      </button>
                    </div>
                  </div>
                </td>
              </tr>
            ) : (
              rows.map((r) => (
                <tr key={r.id} data-peek={selectedRecord?.id === r.id || undefined}>
                  {shown.map((f, fi) => (
                    <td key={f.id} data-type={f.type} className={fi === 0 ? styles.firstCell : undefined}>
                      {fi === 0 && (
                        <button
                          className={styles.openBtn}
                          onClick={() => setSelectedRecord(selectedRecord?.id === r.id ? null : r)}
                          aria-label={selectedRecord?.id === r.id ? "关闭侧边预览" : `在侧边预览中打开 ${r.title || "无标题"}`}
                          type="button"
                        >
                          <OpenIcon />
                          {selectedRecord?.id === r.id ? "关闭" : "打开"}
                        </button>
                      )}
                      <Cell
                        field={f}
                        row={r}
                        relationTitles={relationTitles}
                        onRelationTitles={mergeRelationTitles}
                        token={token}
                        onSaved={(updated) => {
                          saved(updated);
                          if (selectedRecord?.id === updated.id) {
                            setSelectedRecord(updated);
                          }
                        }}
                        onError={setError}
                      />
                    </td>
                  ))}
                  <td className={styles.tailTd} />
                </tr>
              ))
            )}
            {rows.length > 0 && (
              <tr>
                {/* D-10：表尾「+ 新记录」行（07 高 37），工具栏按钮保留 */}
                <td colSpan={shown.length + 1} className={styles.newRowCell}>
                  <button className={styles.newRowBtn} onClick={addRow} disabled={adding} type="button">
                    <PlusIcon />
                    {adding ? "新增中…" : "新记录"}
                  </button>
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      {settingsOpen && (
        <FieldSettings
          fields={fields}
          startWithNew={settingsOpen === "new"}
          token={token}
          collectionId={collectionId}
          onClose={() => setSettingsOpen(false)}
          onSaved={(next) => {
            setFields(next);
            onFields(next);
            setError(null);
            void load();
          }}
        />
      )}
      {selectedRecord && (
        <RecordPeek
          record={selectedRecord}
          fields={fields}
          relationTitles={relationTitles}
          onRelationTitles={mergeRelationTitles}
          token={token}
          onSaved={(updated) => {
            saved(updated);
            setSelectedRecord(updated);
          }}
          onError={setError}
          onClose={() => setSelectedRecord(null)}
          onPrev={peekIndex > 0 ? () => setSelectedRecord(rows[peekIndex - 1] ?? null) : undefined}
          onNext={peekIndex >= 0 && peekIndex < rows.length - 1 ? () => setSelectedRecord(rows[peekIndex + 1] ?? null) : undefined}
        />
      )}
    </div>
  );
}

/** 列头的排序指示：箭头表示方向，多字段排序时再带上第几优先 */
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

/* ------------------------------ 字段设置 ------------------------------ */

const FIELD_TYPES: FieldType[] = ["text", "number", "select", "multiSelect", "date", "person", "checkbox", "url", "formula", "relation", "rollup", "file"];

/** 新字段的 id 由显示名生成，撞了就加数字 */
function slugId(name: string, taken: Set<string>): string {
  const base = name.trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 24);
  const stem = /^[a-z]/.test(base) ? base : `f_${base || "field"}`;
  let id = stem;
  for (let n = 2; taken.has(id); n++) id = `${stem}_${n}`;
  return id;
}

interface SettingsProps {
  fields: Field[];
  /** 从表头 + 打开时直接追加一个新字段并进入编辑 */
  startWithNew?: boolean;
  token: string;
  collectionId: string;
  onClose: () => void;
  onSaved: (fields: Field[]) => void;
}

function FieldSettings({ fields, startWithNew, token, collectionId, onClose, onSaved }: SettingsProps) {
  const [initialNew] = useState(() => (startWithNew ? slugId("新字段", new Set(fields.map((f) => f.id))) : null));
  const [draft, setDraft] = useState<Field[]>(() => {
    const base = fields.map((f) => ({ ...f }));
    return initialNew ? [...base, { id: initialNew, name: "新字段", type: "text" as const }] : base;
  });
  const [editing, setEditing] = useState<string | null>(initialNew);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  // 错误显示在面板里：工具栏的提示被遮罩挡住看不到
  const [error, setError] = useState<string | null>(null);
  const dialogRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    dialogRef.current?.querySelector("button")?.focus();
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  function patch(id: string, p: Partial<Field>) {
    setDraft((prev) => prev.map((f) => (f.id === id ? { ...f, ...p } : f)));
  }

  function addField() {
    const taken = new Set(draft.map((f) => f.id));
    const id = slugId("新字段", taken);
    setDraft((prev) => [...prev, { id, name: "新字段", type: "text" }]);
    setEditing(id);
  }

  async function save() {
    const names = draft.map((f) => f.name.trim());
    if (names.some((n) => n === "")) { setError("字段名不能为空"); return; }
    if (new Set(names).size !== names.length) { setError("字段名不能重复"); return; }
    for (const f of draft) {
      if ((f.type === "select" || f.type === "multiSelect") && !(f.options && f.options.length > 0)) {
        setError(`「${f.name}」是选项类型，至少要有一个选项`);
        return;
      }
    }
    for (const f of draft) {
      if (f.type === "formula" && !f.formula?.trim()) {
        setError(`「${f.name}」是计算字段，必须填写公式`);
        return;
      }
      if (f.type === "relation" && !f.relationTarget?.trim()) {
        setError(`「${f.name}」是关联字段，必须选择目标集合`);
        return;
      }
      if (f.type === "rollup") {
        if (!f.rollupRelation?.trim()) {
          setError(`「${f.name}」是汇总字段，必须选择关联字段`);
          return;
        }
        const rel = draft.find((x) => x.id === f.rollupRelation && x.type === "relation");
        if (!rel) {
          setError(`汇总字段「${f.name}」引用的关联字段不存在`);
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
            hidden: f.hidden || undefined,
            sensitive: f.sensitive || undefined,
          })),
        },
        token,
      );
      onSaved(data.fields);
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : "保存字段失败");
    } finally {
      setSaving(false);
    }
  }

  const visible = draft.filter((f) => !f.hidden);

  return (
    <div className={styles.backdrop} onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div
        ref={dialogRef}
        className={styles.dialog}
        role="dialog"
        aria-modal="true"
        aria-label="字段设置"
      >
        <header className={styles.dialogHead}>
          <h2>字段设置</h2>
          <button className={styles.iconBtn} onClick={onClose} aria-label="关闭"><XIcon /></button>
        </header>
        <ul className={styles.fieldList}>
          {draft.map((f) => (
            <li key={f.id} className={f.hidden ? styles.fieldHidden : undefined}>
              {editing === f.id ? (
                <FieldEditor
                  field={f}
                  allFields={draft}
                  token={token}
                  onChange={(p) => patch(f.id, p)}
                  onDone={() => setEditing(null)}
                />
              ) : (
                <div className={styles.fieldRow}>
                  <button className={styles.fieldMain} onClick={() => setEditing(f.id)}>
                    <span className={styles.fieldName}>{f.name}</span>
                    <span className={styles.fieldType}>{TYPE_LABEL[f.type]}</span>
                    {f.sensitive && <span className={styles.sensitiveBadge}>敏感</span>}
                  </button>
                  <button
                    className={styles.iconBtn}
                    aria-pressed={!f.hidden}
                    aria-label={f.hidden ? `显示「${f.name}」` : `隐藏「${f.name}」`}
                    disabled={!f.hidden && visible.length <= 1}
                    title={!f.hidden && visible.length <= 1 ? "至少保留一个可见字段" : undefined}
                    onClick={() => patch(f.id, { hidden: !f.hidden })}
                  >
                    {f.hidden ? "显示" : "隐藏"}
                  </button>
                  {confirmDelete === f.id ? (
                    <span className={styles.confirmDel}>
                      删除后数据不可恢复
                      <button className={styles.dangerBtn} onClick={() => {
                        setDraft((prev) => prev.filter((x) => x.id !== f.id));
                        setConfirmDelete(null);
                      }}>确认删除</button>
                      <button className={styles.iconBtn} onClick={() => setConfirmDelete(null)}>取消</button>
                    </span>
                  ) : (
                    <button
                      className={styles.iconBtn}
                      aria-label={`删除字段「${f.name}」`}
                      disabled={draft.length <= 1}
                      title={draft.length <= 1 ? "至少保留一个字段" : undefined}
                      onClick={() => setConfirmDelete(f.id)}
                    >
                      删除
                    </button>
                  )}
                </div>
              )}
            </li>
          ))}
        </ul>
        <footer className={styles.dialogFoot}>
          {error && <p className={styles.dialogError} role="alert">{error}</p>}
          <button className={styles.ghostBtn} onClick={addField}>＋ 新增字段</button>
          <span className={styles.spacer} />
          <button className={styles.ghostBtn} onClick={onClose}>取消</button>
          <button className={styles.addBtn} onClick={() => void save()} disabled={saving}>
            {saving ? "保存中…" : "保存"}
          </button>
        </footer>
      </div>
    </div>
  );
}

function FieldEditor({ field, allFields, token, onChange, onDone }: {
  field: Field;
  allFields: Field[];
  token: string;
  onChange: (p: Partial<Field>) => void;
  onDone: () => void;
}) {
  const needsOptions = field.type === "select" || field.type === "multiSelect";
  const relationFields = allFields.filter((f) => f.type === "relation" && f.id !== field.id);
  const [collections, setCollections] = useState<Array<{ id: string; title: string }>>([]);
  const [targetFields, setTargetFields] = useState<Field[]>([]);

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
            .map((n) => ({ id: n.id, title: n.title || "未命名集合" })),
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

  return (
    <div className={styles.editor}>
      <label className={styles.editorLabel}>
        名称
        <input
          className={styles.input}
          autoFocus
          value={field.name}
          maxLength={120}
          onChange={(e) => onChange({ name: e.target.value })}
          onKeyDown={(e) => { if (e.key === "Enter") onDone(); }}
        />
      </label>
      <label className={styles.editorLabel}>
        类型
        <select
          className={styles.select}
          value={field.type}
          onChange={(e) => {
            const type = e.target.value as FieldType;
            const opt = type === "select" || type === "multiSelect";
            const defaultRel = type === "rollup" ? relationFields[0]?.id : undefined;
            onChange({
              type,
              options: opt ? (field.options ?? ["选项 1"]) : undefined,
              ...(type === "rollup"
                ? {
                    rollupRelation: field.rollupRelation ?? defaultRel,
                    rollupFn: field.rollupFn ?? "count",
                  }
                : {}),
            });
          }}
        >
          {FIELD_TYPES.map((t) => <option key={t} value={t}>{TYPE_LABEL[t]}</option>)}
        </select>
      </label>
      {field.type === "formula" && (
        <label className={styles.editorLabel}>
          公式
          <input
            className={styles.input}
            value={field.formula ?? ""}
            placeholder={'e.g. prop("price") * prop("qty")'}
            onChange={(e) => onChange({ formula: e.target.value })}
          />
          <span className={styles.typeHint}>支持 prop("id")、sum、count、concat、if、四则运算</span>
        </label>
      )}
      {field.type === "relation" && (
        <label className={styles.editorLabel}>
          目标集合
          {collections.length > 0 ? (
            <select
              className={styles.select}
              value={field.relationTarget ?? ""}
              onChange={(e) => onChange({ relationTarget: e.target.value })}
            >
              <option value="">请选择目标集合…</option>
              {collections.map((col) => (
                <option key={col.id} value={col.id}>
                  {col.title}（{col.id.slice(-6)}）
                </option>
              ))}
            </select>
          ) : (
            <input
              className={styles.input}
              value={field.relationTarget ?? ""}
              placeholder="集合节点的 id"
              onChange={(e) => onChange({ relationTarget: e.target.value })}
            />
          )}
        </label>
      )}
      {field.type === "rollup" && (
        <>
          <label className={styles.editorLabel}>
            关联字段
            <select
              className={styles.select}
              value={field.rollupRelation ?? ""}
              onChange={(e) => onChange({ rollupRelation: e.target.value })}
            >
              <option value="">请选择本集合的关联字段…</option>
              {relationFields.map((rf) => (
                <option key={rf.id} value={rf.id}>{rf.name}</option>
              ))}
            </select>
          </label>
          <label className={styles.editorLabel}>
            目标字段
            <select
              className={styles.select}
              value={field.rollupTargetField ?? "title"}
              onChange={(e) => onChange({ rollupTargetField: e.target.value })}
            >
              <option value="title">记录标题</option>
              {targetFields.map((tf) => (
                <option key={tf.id} value={tf.id}>{tf.name}（{TYPE_LABEL[tf.type]}）</option>
              ))}
            </select>
          </label>
          <label className={styles.editorLabel}>
            汇总方式
            <select
              className={styles.select}
              value={field.rollupFn ?? "count"}
              onChange={(e) => onChange({ rollupFn: e.target.value as RollupFn })}
            >
              {(Object.keys(ROLLUP_FN_LABELS) as RollupFn[]).map((fn) => (
                <option key={fn} value={fn}>{ROLLUP_FN_LABELS[fn]}</option>
              ))}
            </select>
          </label>
        </>
      )}
      {needsOptions && (
        <label className={styles.editorLabel}>
          选项（每行一个）
          <textarea
            className={styles.optionsBox}
            rows={3}
            value={(field.options ?? []).join("\n")}
            onChange={(e) => onChange({
              options: e.target.value.split("\n").map((x) => x.trim()).filter(Boolean).slice(0, 50),
            })}
          />
        </label>
      )}
      <label className={styles.checkRow}>
        <input
          type="checkbox"
          checked={Boolean(field.sensitive)}
          onChange={(e) => onChange({ sensitive: e.target.checked || undefined })}
        />
        <span>敏感字段（Agent 修改该列值或结构时需人工审批）</span>
      </label>
      <p className={styles.typeHint}>改类型时，能转换的值会保留，不能转换的会清空。</p>
      <button className={styles.ghostBtn} onClick={onDone}>完成</button>
    </div>
  );
}

/* ------------------------------ 列宽拖拽 ------------------------------ */

interface ResizerProps {
  fieldId: string;
  width: number | undefined;
  onPreview: (fieldId: string, width: number) => void;
  onCommit: (fieldId: string, width: number) => void;
}

/**
 * 表头右缘的拖拽条。
 *
 * 用 pointer 事件 + setPointerCapture，而不是 mousemove：
 * 指针移出表头（甚至移出窗口）时仍能收到移动，松手也一定能收到。
 * 拖拽期间把 body 光标锁成 col-resize，否则指针会闪回默认箭头。
 *
 * 键盘也能调：左右方向键 ±16px。表格在只读或窄屏下拖不准，
 * 而键盘调节不需要精确的指针控制。
 */
function ColumnResizer({ fieldId, width, onPreview, onCommit }: ResizerProps) {
  const start = useRef<{ x: number; base: number } | null>(null);

  function begin(e: React.PointerEvent<HTMLSpanElement>) {
    e.preventDefault();
    e.stopPropagation(); // 别让表头按钮把拖拽当成点击排序
    const el = e.currentTarget;
    el.setPointerCapture(e.pointerId);
    // 没有记住过宽度时以当前实际渲染宽度为起点，否则第一次拖动会跳变
    const base = width ?? el.parentElement?.getBoundingClientRect().width ?? MIN_COL_WIDTH;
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
    onCommit(fieldId, (width ?? MIN_COL_WIDTH) + delta);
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

interface CellProps {
  field: Field;
  row: RecordRow;
  relationTitles: Record<string, string>;
  onRelationTitles: (extra?: Record<string, string>) => void;
  token: string;
  onSaved: (r: RecordRow) => void;
  onError: (msg: string | null) => void;
}

/**
 * 单元格：按字段类型切换控件。
 * 文本类用本地 state + blur 保存，避免每个字符打一次请求；
 * 选择类立即保存，因为点击本身就是明确的完成动作。
 */
function Cell({ field, row, relationTitles, onRelationTitles, token, onSaved, onError }: CellProps) {
  const raw = row.props[field.id];

  /** 返回是否保存成功；失败时文本格会退回上次保存的值 */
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

  switch (field.type) {
    case "checkbox":
      return (
        <input
          type="checkbox"
          className={styles.check}
          checked={raw === true}
          onChange={(e) => void save(e.target.checked)}
          aria-label={field.name}
        />
      );

    case "select":
      // D-17：标签显示、空值留白，点开 300 宽下拉（08）
      return (
        <OptionValue
          label={field.name}
          options={field.options ?? []}
          selected={typeof raw === "string" && raw !== "" ? [raw] : []}
          multi={false}
          onChange={(next) => save(next[0] ?? "")}
        />
      );

    case "multiSelect":
      // D-18：只显示已选标签，编辑走同一个下拉
      return (
        <OptionValue
          label={field.name}
          options={field.options ?? []}
          selected={Array.isArray(raw) ? raw.map(String) : []}
          multi
          onChange={(next) => save(next)}
        />
      );

    case "date":
      // D-16：中文日期、空值留白；选择器仍是原生的（退一步做法）
      return <DateValue value={raw} label={field.name} onSave={(v) => save(v)} />;

    case "number":
      return (
        <TextCell
          initial={raw === undefined || raw === null ? "" : String(raw)}
          type="number"
          onCommit={(v) => save(v === "" ? "" : Number(v))}
          label={field.name}
        />
      );

    case "url":
      return (
        <div className={styles.urlCell}>
          <TextCell
            initial={typeof raw === "string" ? raw : ""}
            type="url"
            onCommit={(v) => save(v)}
            label={field.name}
          />
          <UrlOpen value={raw} />
        </div>
      );

    case "file": {
      // 文件字段：值在读取时已被服务端补全成元数据数组
      return (
        <FileCell
          value={raw}
          token={token}
          label={field.name}
          onChange={(ids) => save(ids)}
          onError={onError}
        />
      );
    }

    case "formula":
    case "rollup":
      // 计算 / 汇总字段只读：显示服务端派生结果，不可编辑
      return (
        <span className={styles.formulaCell} aria-label={field.name}>
          {raw === null || raw === undefined ? "" : String(raw)}
        </span>
      );

    case "relation": {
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
    }

    default:
      return (
        <TextCell
          initial={typeof raw === "string" ? raw : ""}
          onCommit={(v) => save(v)}
          label={field.name}
        />
      );
  }
}

function TextCell({
  initial,
  onCommit,
  type = "text",
  label,
}: {
  initial: string;
  onCommit: (v: string) => boolean | void | Promise<boolean | void>;
  type?: "text" | "number" | "url";
  label: string;
}) {
  const [value, setValue] = useState(initial);
  const committed = useRef(initial);
  // Esc 时 setValue 还没生效，blur 读到的仍是旧 value；用这个标记跳过那一次保存
  const skipCommit = useRef(false);

  // 外部数据变化（保存回包、重新加载）时同步，但不打断正在输入的内容
  useEffect(() => {
    if (document.activeElement?.getAttribute("data-cell") === label) return;
    setValue(initial);
    committed.current = initial;
  }, [initial, label]);

  async function commit() {
    if (skipCommit.current) {
      skipCommit.current = false;
      return;
    }
    if (value === committed.current) return;
    const previous = committed.current;
    committed.current = value;
    // 服务端拒绝时（如不合法的链接）退回上次保存的值，免得格子里显示的不是真实数据
    if ((await onCommit(value)) === false) {
      committed.current = previous;
      setValue(previous);
    }
  }

  return (
    <input
      className={styles.input}
      data-cell={label}
      type={type}
      value={value}
      onChange={(e) => setValue(e.target.value)}
      onBlur={() => void commit()}
      onKeyDown={(e) => {
        const input = e.target as HTMLInputElement;
        if (e.key === "Enter") {
          e.preventDefault();
          // 先失焦触发保存，再把焦点交给下一行同一列 —— 和电子表格一致，连续录入不用摸鼠标
          input.blur();
          focusSibling(input, e.shiftKey ? -1 : 1);
        } else if (e.key === "Escape") {
          e.preventDefault();
          // 放弃本次编辑：回到上次保存的值再失焦，blur 时值没变就不会保存
          setValue(committed.current);
          skipCommit.current = true;
          input.blur();
        }
      }}
      aria-label={label}
    />
  );
}

/**
 * 把焦点移到上/下一行同一列的可编辑控件。
 * 按 DOM 结构找而不是维护一张坐标表：行会因排序、筛选重排，DOM 才是当下真实的顺序。
 */
function focusSibling(from: HTMLElement, dir: 1 | -1) {
  const td = from.closest("td");
  const tr = td?.parentElement as HTMLTableRowElement | null;
  if (!td || !tr) return;
  const col = Array.prototype.indexOf.call(tr.children, td);
  const target = (dir === 1 ? tr.nextElementSibling : tr.previousElementSibling) as HTMLTableRowElement | null;
  const cell = target?.children[col];
  cell?.querySelector<HTMLElement>("input, select, button, [tabindex]")?.focus();
}

/* ------------------------------ 图标 ------------------------------ */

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

function SlidersIcon() {
  return <svg {...ICON}><path d="M4 7h10M18 7h2M4 17h4M12 17h8" /><circle cx="16" cy="7" r="2" /><circle cx="10" cy="17" r="2" /></svg>;
}

function PlusIcon() {
  return <svg {...ICON}><path d="M12 5v14M5 12h14" /></svg>;
}

function DotsIcon() {
  return <svg {...ICON}><circle cx="5" cy="12" r="1" /><circle cx="12" cy="12" r="1" /><circle cx="19" cy="12" r="1" /></svg>;
}

function OpenIcon() {
  return <svg {...ICON}><path d="M15 3h6v6M21 3l-7 7M9 21H3v-6M3 21l7-7" /></svg>;
}
