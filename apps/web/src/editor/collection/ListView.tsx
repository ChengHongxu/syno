import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { callOp } from "../../lib/api.ts";
import styles from "./ListView.module.css";
import collectionStyles from "./CollectionPane.module.css";
import { RecordTagBadges } from "./RecordTags.tsx";
import type { Field, RecordRow } from "./RecordPeek.tsx";
import { CardBadge } from "./CardBadge.tsx";
import { LazyRecordPeek } from "./LazyRecordPeek.tsx";
import { usePeekExclusion } from "./usePeekExclusion.ts";
import { useCollectionQuery } from "./useCollectionQuery.ts";
import type { ViewQueryProps } from "./CollectionPane.tsx";
import { PaginationFooter } from "./PaginationFooter.tsx";
import {
  normalizeOptions,
  type NormalizedOption,
  recordDisplayTitle,
  NEW_RECORD_LABEL,
} from "./optionUtils.ts";

interface Props extends ViewQueryProps {
  collectionId: string;
  token: string;
  /** 批量修改后通知外层（侧栏树里记录也是节点，标题可能变） */
  onRecordsChanged?: () => void;
  /** 自增信号：审计面板打开到 1 时清掉 Side Peek（D-25） */
  peekCloseSignal?: number;
  /** Side Peek 开关时通知外层（D-25 反向互斥） */
  onPeekChange?: (open: boolean) => void;
}

/** 删除是软删除，提示条停留这么久，期间可以撤销 */
const UNDO_MS = 8000;

/**
 * 紧凑列表视图：一行一条记录，只显示标题和关键字段。
 * 搜索、筛选与排序均接入 CollectionPane 统一单行工具栏。
 */
export default function ListView({
  collectionId,
  token,
  onRecordsChanged,
  peekCloseSignal,
  onPeekChange,
  filters,
  fixedFilters,
  initialFields,
  filterCombinator = "and",
  sorts,
  visibleFields,
  onFilters,
  onFields,
  searchQuery,
  createdEvent,
  schemaVersion,
  onOpenRecordFullPage,
  onDispatchAgent,
}: Props) {
  const {
    fields: allFields, setFields: setAllFields, rows: records, setRows: setRecords, total, setTotal, nextCursor,
    loading, loadingMore, error, setError, relationTitles, mergeRelationTitles, refreshAfterCreate, queryFilters, load, loadMore,
  } = useCollectionQuery({ collectionId, token, filters, filterCombinator, sorts, schemaVersion, onFields, fixedFilters, initialFields });
  const fields = useMemo(() => {
    if (visibleFields && visibleFields.length > 0) {
      const set = new Set(visibleFields);
      const picked = allFields.filter((f) => set.has(f.id));
      if (picked.length > 0) return picked;
    }
    return allFields.filter((f) => !f.hidden);
  }, [allFields, visibleFields]);
  const [notice, setNotice] = useState<string | null>(null);

  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [peekId, setPeekId] = useState<string | null>(null);
  const peekRecord = records.find((row) => row.id === peekId);
  const loadedPeek = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (peekId && loadedPeek.current === peekId && !peekRecord) setPeekId(null);
    loadedPeek.current = peekRecord?.id;
  }, [peekId, peekRecord]);
  // 最近一次批量删除：撤销提示条要用到的 id
  const [undo, setUndo] = useState<{ ids: string[]; busy: boolean } | null>(null);
  const undoTimer = useRef<number | undefined>(undefined);
  useEffect(() => {
    const visible = new Set(records.map((row) => row.id));
    setSelected((prev) => prev.size ? new Set([...prev].filter((id) => visible.has(id))) : prev);
  }, [records]);

  const lastCreatedSeqRef = useRef(0);

  useEffect(() => () => window.clearTimeout(undoTimer.current), []);

  const filterActive = queryFilters.length > 0 || Boolean(fixedFilters?.length);

  // 响应统一工具栏「新建 ▾」创建的记录
  useEffect(() => {
    if (!createdEvent || createdEvent.seq === lastCreatedSeqRef.current) return;
    lastCreatedSeqRef.current = createdEvent.seq;
    void refreshAfterCreate();
    if (createdEvent.fromTemplate) {
      setPeekId(createdEvent.record.id);
    }
  }, [createdEvent, refreshAfterCreate]);

  const updateFieldOptions = useCallback(
    async (fieldId: string, nextOptions: NormalizedOption[]) => {
      try {
        const res = await callOp<{ fields: Field[] }>(
          "collection.updateSchema",
          {
            collectionId,
            fields: allFields.map((f) => (f.id === fieldId ? { ...f, options: nextOptions } : f)),
          },
          token,
        );
        setAllFields(res.fields);
        onFields(res.fields);
      } catch (err) {
        setNotice(err instanceof Error ? err.message : "更新选项失败");
      }
    },
    [allFields, collectionId, onFields, token],
  );

  const visible = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return records;
    const textFields = fields.filter(
      (f) => f.type === "text" || f.type === "url" || f.type === "person" || f.type === "status" || f.type === "select",
    );
    return records.filter((r) => {
      if (recordDisplayTitle(r).toLowerCase().includes(q)) return true;
      return textFields.some((f) => String(r.props[f.id] ?? "").toLowerCase().includes(q));
    });
  }, [records, fields, searchQuery]);

  const badgeFields = useMemo(() => {
    const statusFields = fields.filter((f) => f.type === "status");
    const others = fields.filter((f) => f.type === "select" || f.type === "multiSelect" || f.type === "date");
    return [...statusFields, ...others];
  }, [fields]);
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
    onFilters?.([]);
  }

  const closePeek = useCallback(() => setPeekId(null), []);

  // Side Peek 与右侧审计面板互斥（D-25）
  usePeekExclusion({
    peekOpen: peekId !== null,
    onPeekChange,
    peekCloseSignal,
    closePeek,
  });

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

  if (loading && allFields.length === 0) {
    return <div className={collectionStyles.skeleton} role="status" aria-label="正在加载列表" aria-busy="true" />;
  }
  if (error && allFields.length === 0) {
    return (
      <div className={styles.state}>
        <p className={styles.error}>{error}</p>
        <button className={styles.ghostBtn} type="button" onClick={() => void load()}>重试</button>
      </div>
    );
  }

  return (
    <div className={styles.container} data-testid="list-view">
      {(notice || error) && <div className={styles.notice} role="alert">{notice ?? error}</div>}

      {selectedVisible.length > 0 && (
        <BatchBar
          count={selectedVisible.length}
          fields={fields.filter((f) => f.type === "status" || f.type === "select")}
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
          {records.length === 0 && !filterActive && !searchQuery.trim() ? (
            <p>数据库里还没有记录，点击右上角「{NEW_RECORD_LABEL}」添加第一条。</p>
          ) : (
            <>
              <p>没有匹配的记录</p>
              {queryFilters.length > 0 && onFilters && (
                <button className={styles.ghostBtn} type="button" onClick={clearFilters}>清除筛选</button>
              )}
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
            <span className={styles.headTitle}>
              名称
              <span className={styles.headCount}>
                {searchQuery.trim() || filterActive ? `${visible.length} / ${total}` : `${total}`}
              </span>
            </span>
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
                aria-label={`选择 ${recordDisplayTitle(r)}`}
              />
              <button className={styles.rowMain} type="button" onClick={() => setPeekId(r.id)}>
                <span className={styles.title}>{recordDisplayTitle(r)}</span>
                <span className={styles.badges}>
                  <RecordTagBadges record={r} token={token} />
                  {badgeFields.map((f) => (
                    <CardBadge key={f.id} field={f} value={r.props[f.id]} relationTitles={relationTitles} />
                  ))}
                </span>
              </button>
              <span className={styles.time}>{new Date(r.updatedAt).toLocaleDateString()}</span>
            </div>
          ))}
        </div>
      )}

      <PaginationFooter
        loaded={records.length}
        total={total}
        hasMore={nextCursor !== null}
        loadingMore={loadingMore}
        onLoadMore={() => void loadMore()}
      />

      {peekRecord && <LazyRecordPeek
        record={peekRecord}
        fields={allFields}
        relationTitles={relationTitles}
        onRelationTitles={mergeRelationTitles}
        onUpdateFieldOptions={updateFieldOptions}
        onSchemaChanged={(nextFields) => {
          setAllFields(nextFields);
          onFields(nextFields);
          onRecordsChanged?.();
        }}
        onOpenFullPage={onOpenRecordFullPage}
        onDispatchAgent={onDispatchAgent}
        onDeleted={(deletedId) => {
          setRecords((prev) => prev.filter((r) => r.id !== deletedId));
          closePeek();
          onRecordsChanged?.();
        }}
        onNodesChanged={onRecordsChanged}
        token={token}
        onSaved={(updated) => {
          setRecords((prev) => prev.map((r) => (r.id === updated.id ? updated : r)));
          setNotice(null);
          onRecordsChanged?.();
        }}
        onError={setNotice}
        onClose={closePeek}
      />}
    </div>
  );
}

/** 选中行后出现的批量操作条：把一个状态/单选字段统一设成某个值，或删除选中的记录 */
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
  const normalizedOptions = useMemo(
    () => normalizeOptions(field?.options, field?.type === "status"),
    [field],
  );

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
            {normalizedOptions.map((o) => <option key={o.label} value={o.label}>{o.label}</option>)}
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
