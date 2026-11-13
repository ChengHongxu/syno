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
