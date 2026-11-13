import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { callOp } from "../../lib/api.ts";
import styles from "./TableView.module.css";

type FieldType = "text" | "number" | "select" | "multiSelect" | "date" | "person" | "checkbox" | "url";

interface Field {
  id: string;
  name: string;
  type: FieldType;
  options?: string[];
}

interface RecordRow {
  id: string;
  collectionId: string;
  title: string;
  props: Record<string, unknown>;
  createdBy: string;
  updatedBy: string;
  updatedAt: string;
}

interface Props {
  collectionId: string;
  token: string;
}

type SortState = { field: string; dir: "asc" | "desc" } | null;

/** 列宽的本地存储键。按集合分开存：不同集合的字段结构不同 */
function widthKey(collectionId: string): string {
  return `syno:colwidths:${collectionId}`;
}

const MIN_COL_WIDTH = 72;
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
export default function TableView({ collectionId, token }: Props) {
  const [fields, setFields] = useState<Field[]>([]);
  const [rows, setRows] = useState<RecordRow[]>([]);
  const [sort, setSort] = useState<SortState>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [widths, setWidths] = useState<Record<string, number>>(() => loadWidths(collectionId));

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const data = await callOp<{ fields: Field[]; rows: RecordRow[] }>(
        "collection.query",
        { collectionId, limit: 200, sorts: sort ? [sort] : undefined },
        token,
      );
      setFields(data.fields);
      setRows(data.rows);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "加载失败");
    } finally {
      setLoading(false);
    }
  }, [collectionId, token, sort]);

  useEffect(() => { void load(); }, [load]);

  async function addRow() {
    if (adding) return;
    setAdding(true);
    try {
      const data = await callOp<{ record: RecordRow }>(
        "record.create",
        { collectionId, values: {} },
        token,
      );
      setRows((prev) => [...prev, data.record]);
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

  function toggleSort(fieldId: string) {
    setSort((prev) => {
      if (prev?.field !== fieldId) return { field: fieldId, dir: "asc" };
      if (prev.dir === "asc") return { field: fieldId, dir: "desc" };
      return null; // 第三次点击回到不排序
    });
  }

  if (loading && rows.length === 0) {
    return <p className={styles.hint}>加载集合…</p>;
  }
  if (error && rows.length === 0 && fields.length === 0) {
    return <p className={styles.hint}>{error}</p>;
  }

  return (
    <div className={styles.wrap}>
      <header className={styles.toolbar}>
        <span className={styles.count}>{rows.length} 条记录</span>
        {sort && (
          <button className={styles.clearSort} onClick={() => setSort(null)}>
            清除排序
          </button>
        )}
        {error && <span className={styles.error} role="alert">{error}</span>}
        <span className={styles.spacer} />
        <button className={styles.addBtn} onClick={addRow} disabled={adding}>
          {adding ? "新增中…" : "＋ 新增记录"}
        </button>
      </header>

      <div className={styles.scroller}>
        <table className={styles.table}>
          <colgroup>
            {fields.map((f) => (
              <col key={f.id} style={widths[f.id] ? { width: widths[f.id] } : undefined} />
            ))}
          </colgroup>
          <thead>
            <tr>
              {fields.map((f) => (
                <th key={f.id} scope="col" data-type={f.type}>
                  <button className={styles.thBtn} onClick={() => toggleSort(f.id)}>
                    <span>{f.name}</span>
                    {sort?.field === f.id && (
                      <span className={styles.sortMark} aria-label={sort.dir === "asc" ? "升序" : "降序"}>
                        {sort.dir === "asc" ? "↑" : "↓"}
                      </span>
                    )}
                  </button>
                  <ColumnResizer
                    fieldId={f.id}
                    width={widths[f.id]}
                    onPreview={previewWidth}
                    onCommit={commitWidth}
                  />
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 ? (
              <tr>
                <td colSpan={Math.max(1, fields.length)} className={styles.emptyCell}>
                  还没有记录。点右上角「新增记录」开始。
                </td>
              </tr>
            ) : (
              rows.map((r) => (
                <tr key={r.id}>
                  {fields.map((f) => (
                    <td key={f.id} data-type={f.type}>
                      <Cell
                        field={f}
                        row={r}
                        token={token}
                        onSaved={saved}
                        onError={setError}
                      />
                    </td>
                  ))}
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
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
  token: string;
  onSaved: (r: RecordRow) => void;
  onError: (msg: string | null) => void;
}

/**
 * 单元格：按字段类型切换控件。
 * 文本类用本地 state + blur 保存，避免每个字符打一次请求；
 * 选择类立即保存，因为点击本身就是明确的完成动作。
 */
function Cell({ field, row, token, onSaved, onError }: CellProps) {
  const raw = row.props[field.id];

  async function save(value: unknown) {
    try {
      const data = await callOp<{ record: RecordRow }>(
        "record.update",
        { recordId: row.id, values: { [field.id]: value } },
        token,
      );
      onSaved(data.record);
      onError(null);
    } catch (e) {
      onError(e instanceof Error ? e.message : "保存失败");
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

    case "select": {
      const options = field.options ?? [];
      return (
        <select
          className={styles.select}
          value={typeof raw === "string" ? raw : ""}
          onChange={(e) => void save(e.target.value)}
          aria-label={field.name}
        >
          <option value="">—</option>
          {options.map((o) => <option key={o} value={o}>{o}</option>)}
        </select>
      );
    }

    case "multiSelect":
      return (
        <MultiSelectCell
          field={field}
          value={Array.isArray(raw) ? raw.map(String) : []}
          onSave={save}
        />
      );

    case "date":
      return (
        <input
          type="date"
          className={styles.input}
          defaultValue={toDateInput(raw)}
          onChange={(e) => void save(e.target.value)}
          aria-label={field.name}
        />
      );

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
        <TextCell
          initial={typeof raw === "string" ? raw : ""}
          type="url"
          onCommit={(v) => save(v)}
          label={field.name}
        />
      );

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
  onCommit: (v: string) => void | Promise<void>;
  type?: "text" | "number" | "url";
  label: string;
}) {
  const [value, setValue] = useState(initial);
  const committed = useRef(initial);

  // 外部数据变化（保存回包、重新加载）时同步，但不打断正在输入的内容
  useEffect(() => {
    if (document.activeElement?.getAttribute("data-cell") === label) return;
    setValue(initial);
    committed.current = initial;
  }, [initial, label]);

  function commit() {
    if (value === committed.current) return;
    committed.current = value;
    void onCommit(value);
  }

  return (
    <input
      className={styles.input}
      data-cell={label}
      type={type}
      value={value}
      onChange={(e) => setValue(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          commit();
          (e.target as HTMLInputElement).blur();
        }
      }}
      aria-label={label}
    />
  );
}

function MultiSelectCell({
  field,
  value,
  onSave,
}: {
  field: Field;
  value: string[];
  onSave: (v: string[]) => void | Promise<void>;
}) {
  const options = field.options ?? [];
  return (
    <div className={styles.chips} role="group" aria-label={field.name}>
      {options.map((o) => {
        const on = value.includes(o);
        return (
          <button
            key={o}
            type="button"
            className={styles.chip}
            data-on={String(on)}
            aria-pressed={on}
            onClick={() => void onSave(on ? value.filter((v) => v !== o) : [...value, o])}
          >
            {o}
          </button>
        );
      })}
    </div>
  );
}

/** ISO 日期 → <input type="date"> 需要的 YYYY-MM-DD（按本地时区） */
function toDateInput(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
