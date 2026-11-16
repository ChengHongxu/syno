import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { callOp } from "../../lib/api.ts";
import styles from "./ListView.module.css";
import { CardBadge, RecordPeek, type Field, type RecordRow } from "./RecordPeek.tsx";

interface Props {
  collectionId: string;
  token: string;
  /** 批量修改后通知外层（侧栏树里记录也是节点，标题可能变） */
  onRecordsChanged?: () => void;
}

interface QueryResult {
  fields: Field[];
  rows: RecordRow[];
  total: number;
}

/** 删除是软删除，提示条停留这么久，期间可以撤销 */
const UNDO_MS = 8000;

/** 可以拿来筛选的字段：有固定选项的单选、多选，以及复选框 */
function isFilterable(f: Field): boolean {
  return f.type === "select" || f.type === "multiSelect" || f.type === "checkbox";
}

/** 筛选条件 → collection.query 的 filters。多选用 contains，其余用 eq。 */
function toQueryFilter(field: Field, value: string) {
  if (value === "__empty") return { field: field.id, op: "empty" as const };
  if (field.type === "checkbox") return { field: field.id, op: "eq" as const, value: value === "true" };
  return { field: field.id, op: field.type === "multiSelect" ? ("contains" as const) : ("eq" as const), value };
}

/**
 * 紧凑列表视图：一行一条记录，只显示标题和关键字段。
 * 搜索在本地按标题与文本字段过滤；字段筛选交给 collection.query，
 * 和 Agent 读到的结果一致。
 */
export default function ListView({ collectionId, token, onRecordsChanged }: Props) {
  const [fields, setFields] = useState<Field[]>([]);
  const [records, setRecords] = useState<RecordRow[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [search, setSearch] = useState("");
  const [filterFieldId, setFilterFieldId] = useState("");
  const [filterValue, setFilterValue] = useState("");
  // 排序交给 collection.query：空值永远排最后，和 Agent 读到的顺序一致
  const [sortFieldId, setSortFieldId] = useState("");
  const [sortDir, setSortDir] = useState<"asc" | "desc">("asc");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [peekId, setPeekId] = useState<string | null>(null);
  // 最近一次批量删除：撤销提示条要用到的 id
  const [undo, setUndo] = useState<{ ids: string[]; busy: boolean } | null>(null);
  const undoTimer = useRef<number | undefined>(undefined);

  useEffect(() => () => window.clearTimeout(undoTimer.current), []);

  const filterField = fields.find((f) => f.id === filterFieldId) ?? null;
  const filterActive = filterField !== null && filterValue !== "";

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const filters = filterActive && filterField ? [toQueryFilter(filterField, filterValue)] : undefined;
      const sorts = sortFieldId ? [{ field: sortFieldId, dir: sortDir }] : undefined;
      const data = await callOp<QueryResult>(
        "collection.query",
        { collectionId, limit: 200, ...(filters ? { filters } : {}), ...(sorts ? { sorts } : {}) },
        token,
      );
      setFields(data.fields.filter((f) => !f.hidden)); // 隐藏的字段不进入视图
      setRecords(data.rows);
      setTotal(data.total);
      setError(null);
      // 筛选后不可见的行不再算选中，避免批量操作改到看不见的记录
      setSelected((prev) => new Set([...prev].filter((id) => data.rows.some((r) => r.id === id))));
    } catch (err) {
      setError(err instanceof Error ? err.message : "加载失败");
    } finally {
      setLoading(false);
    }
  }, [collectionId, token, filterActive, filterField, filterValue, sortFieldId, sortDir]);

  useEffect(() => {
    void load();
  }, [load]);

  const visible = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return records;
    const textFields = fields.filter((f) => f.type === "text" || f.type === "url" || f.type === "person");
    return records.filter((r) => {
      if ((r.title || "").toLowerCase().includes(q)) return true;
      return textFields.some((f) => String(r.props[f.id] ?? "").toLowerCase().includes(q));
    });
  }, [records, fields, search]);

  const badgeFields = fields.filter((f) => f.type === "select" || f.type === "multiSelect" || f.type === "date");
  const filterable = fields.filter(isFilterable);
  const selectedVisible = visible.filter((r) => selected.has(r.id));
  const allChecked = visible.length > 0 && selectedVisible.length === visible.length;

  function toggle(id: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function toggleAll() {
    setSelected(allChecked ? new Set() : new Set(visible.map((r) => r.id)));
  }

  function clearFilters() {
    setSearch("");
    setFilterFieldId("");
    setFilterValue("");
    setSortFieldId("");
    setSortDir("asc");
  }

  const closePeek = useCallback(() => setPeekId(null), []);

  async function deleteSelected() {
    const ids = selectedVisible.map((r) => r.id);
    const results = await Promise.allSettled(
      ids.map((id) => callOp<{ deletedIds: string[] }>("node.delete", { nodeId: id }, token)),
    );
    const deleted = ids.filter((_, i) => results[i]?.status === "fulfilled");
    const failed = ids.length - deleted.length;
    const gone = new Set(deleted);
    setRecords((prev) => prev.filter((r) => !gone.has(r.id)));
    setTotal((t) => t - deleted.length);
    setSelected((prev) => new Set([...prev].filter((id) => !gone.has(id))));
    if (peekId && gone.has(peekId)) setPeekId(null);
    setNotice(failed > 0 ? `${failed} 条删除失败，其余 ${deleted.length} 条已删除` : null);
    window.clearTimeout(undoTimer.current);
    if (deleted.length > 0) {
      setUndo({ ids: deleted, busy: false });
      undoTimer.current = window.setTimeout(() => setUndo(null), UNDO_MS);
      onRecordsChanged?.();
    }
  }

  async function undoDelete() {
    if (!undo) return;
    window.clearTimeout(undoTimer.current);
    setUndo({ ...undo, busy: true });
    const results = await Promise.allSettled(
      undo.ids.map((id) => callOp("node.restore", { nodeId: id }, token)),
    );
    const failed = results.filter((r) => r.status === "rejected").length;
    setUndo(null);
    setNotice(failed > 0 ? `${failed} 条恢复失败` : null);
    onRecordsChanged?.();
    void load();
  }

  if (loading && fields.length === 0) return <div className={styles.state}>加载中…</div>;
  if (error && fields.length === 0) {
    return (
      <div className={styles.state}>
        <p className={styles.error}>{error}</p>
        <button className={styles.ghostBtn} type="button" onClick={() => void load()}>重试</button>
      </div>
    );
  }

  return (
    <div className={styles.container}>
      <div className={styles.toolbar}>
        <input
          className={styles.search}
          type="search"
          placeholder="搜索标题或文本"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          aria-label="搜索记录"
        />
        {filterable.length > 0 && (
          <div className={styles.filter}>
            <select
              className={styles.select}
              value={filterFieldId}
              onChange={(e) => { setFilterFieldId(e.target.value); setFilterValue(""); }}
              aria-label="筛选字段"
            >
              <option value="">筛选字段…</option>
              {filterable.map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}
            </select>
            {filterField && (
              <select
                className={styles.select}
                value={filterValue}
                onChange={(e) => setFilterValue(e.target.value)}
                aria-label="筛选值"
              >
                <option value="">任意值</option>
                {filterField.type === "checkbox" ? (
                  <>
                    <option value="true">已勾选</option>
                    <option value="false">未勾选</option>
                  </>
                ) : (
                  (filterField.options ?? []).map((o) => <option key={o} value={o}>{o}</option>)
                )}
                {filterField.type !== "checkbox" && <option value="__empty">为空</option>}
              </select>
            )}
          </div>
        )}
        <div className={styles.filter}>
          <select
            className={styles.select}
            value={sortFieldId}
            onChange={(e) => setSortFieldId(e.target.value)}
            aria-label="排序字段"
          >
            <option value="">排序字段…</option>
            {fields.map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}
          </select>
          {sortFieldId && (
            <button
              className={styles.ghostBtn}
              type="button"
              onClick={() => setSortDir((d) => (d === "asc" ? "desc" : "asc"))}
              aria-label={sortDir === "asc" ? "当前升序，点击改为降序" : "当前降序，点击改为升序"}
            >
              {sortDir === "asc" ? "升序" : "降序"}
            </button>
          )}
        </div>
        <span className={styles.count}>
          {search.trim() || filterActive ? `${visible.length} / ${total} 条` : `${total} 条`}
        </span>
      </div>

      {(notice || error) && <div className={styles.notice} role="alert">{notice ?? error}</div>}

      {selectedVisible.length > 0 && (
        <BatchBar
          count={selectedVisible.length}
          fields={fields.filter((f) => f.type === "select")}
          onApply={async (fieldId, value) => {
            const ids = selectedVisible.map((r) => r.id);
            const results = await Promise.allSettled(
              ids.map((id) => callOp<{ record: RecordRow }>("record.update", { recordId: id, values: { [fieldId]: value } }, token)),
            );
            const updated = new Map<string, RecordRow>();
            let failed = 0;
            results.forEach((res) => {
              if (res.status === "fulfilled") updated.set(res.value.record.id, res.value.record);
              else failed += 1;
            });
            setRecords((prev) => prev.map((r) => updated.get(r.id) ?? r));
            setNotice(failed > 0 ? `${failed} 条修改失败，其余 ${updated.size} 条已保存` : null);
            if (failed === 0) setSelected(new Set());
            onRecordsChanged?.();
            // 改的正是筛选字段时，行可能已不再命中，重新查一次
            if (filterActive && fieldId === filterFieldId) void load();
          }}
          onDelete={deleteSelected}
          onClear={() => setSelected(new Set())}
        />
      )}

      {undo && (
        <div className={styles.toast} role="status">
          <span>已删除 {undo.ids.length} 条记录</span>
          <button className={styles.toastBtn} type="button" disabled={undo.busy} onClick={undoDelete}>
            {undo.busy ? "恢复中…" : "撤销"}
          </button>
        </div>
      )}

      {visible.length === 0 ? (
        <div className={styles.state}>
          {records.length === 0 && !filterActive ? (
            <p>集合里还没有记录，切到表格或看板视图新建。</p>
          ) : (
            <>
              <p>没有匹配的记录</p>
              <button className={styles.ghostBtn} type="button" onClick={clearFilters}>清除筛选</button>
            </>
          )}
        </div>
      ) : (
        <div className={styles.list} role="list">
          <div className={styles.headRow}>
            <input
              type="checkbox"
              className={styles.check}
              checked={allChecked}
              onChange={toggleAll}
              aria-label="全选"
            />
            <span className={styles.headTitle}>名称</span>
            <span className={styles.headTime}>更新时间</span>
          </div>
          {visible.map((r) => (
            <div
              key={r.id}
              className={styles.row}
              data-selected={String(selected.has(r.id))}
              role="listitem"
            >
              <input
                type="checkbox"
                className={styles.check}
                checked={selected.has(r.id)}
                onChange={() => toggle(r.id)}
                aria-label={`选择 ${r.title || "无标题"}`}
              />
              <button className={styles.rowMain} type="button" onClick={() => setPeekId(r.id)}>
                <span className={styles.title}>{r.title || "无标题"}</span>
                <span className={styles.badges}>
                  {badgeFields.map((f) => <CardBadge key={f.id} field={f} value={r.props[f.id]} />)}
                </span>
              </button>
              <span className={styles.time}>{new Date(r.updatedAt).toLocaleDateString()}</span>
            </div>
          ))}
        </div>
      )}

      <RecordPeek
        record={records.find((r) => r.id === peekId) ?? null}
        fields={fields}
        token={token}
        onSaved={(updated) => {
          setRecords((prev) => prev.map((r) => (r.id === updated.id ? updated : r)));
          setNotice(null);
          onRecordsChanged?.();
        }}
        onError={setNotice}
        onClose={closePeek}
      />
    </div>
  );
}

/** 选中行后出现的批量操作条：把一个单选字段统一设成某个值，或删除选中的记录 */
function BatchBar({
  count,
  fields,
  onApply,
  onDelete,
  onClear,
}: {
  count: number;
  fields: Field[];
  onApply: (fieldId: string, value: string | null) => Promise<void>;
  onDelete: () => Promise<void>;
  onClear: () => void;
}) {
  const [fieldId, setFieldId] = useState(fields[0]?.id ?? "");
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const field = fields.find((f) => f.id === fieldId);

  return (
    <div className={styles.batch} role="region" aria-label="批量操作">
      <span className={styles.batchCount}>已选 {count} 条</span>
      {fields.length > 0 && (
        <>
          <span>把</span>
          <select className={styles.select} value={fieldId} onChange={(e) => { setFieldId(e.target.value); setValue(""); }} aria-label="批量修改字段">
            {fields.map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}
          </select>
          <span>设为</span>
          <select className={styles.select} value={value} onChange={(e) => setValue(e.target.value)} aria-label="批量修改值">
            <option value="">（清空）</option>
            {(field?.options ?? []).map((o) => <option key={o} value={o}>{o}</option>)}
          </select>
          <button
            className={styles.primaryBtn}
            type="button"
            disabled={busy || !field}
            onClick={async () => {
              setBusy(true);
              try {
                await onApply(fieldId, value === "" ? null : value);
              } finally {
                setBusy(false);
              }
            }}
          >
            {busy ? "保存中…" : "应用"}
          </button>
        </>
      )}
      <button
        className={styles.dangerBtn}
        type="button"
        disabled={deleting}
        onClick={async () => {
          setDeleting(true);
          try {
            await onDelete();
          } finally {
            setDeleting(false);
          }
        }}
      >
        {deleting ? "删除中…" : `删除 ${count} 条`}
      </button>
      <button className={styles.ghostBtn} type="button" onClick={onClear}>取消选择</button>
    </div>
  );
}
