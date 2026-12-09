import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { callOp } from "../../lib/api.ts";
import { CardBadge, RecordPeek, type Field, type RecordRow } from "./RecordPeek.tsx";
import { FormulaCellValue, formatDate } from "./PropertyCells.tsx";
import { buildFilterQueryParams, useQueryFilters } from "./FilterPanel.tsx";
import { usePeekExclusion } from "./usePeekExclusion.ts";
import { withDefaultSchema } from "./defaultSchema.ts";
import type { ViewQueryProps } from "./CollectionPane.tsx";
import type { RecordTemplateItem } from "./TemplateManagerModal.tsx";
import { PaginationFooter } from "./PaginationFooter.tsx";
import {
  COLLECTION_PAGE_SIZE,
  formatDateValue,
  getPrimaryFieldId,
  isDateObject,
  type NormalizedOption,
  type SavedViewSpec,
} from "./optionUtils.ts";
import styles from "./GalleryView.module.css";

interface Props extends ViewQueryProps {
  collectionId: string;
  token: string;
  onRecordsChanged?: () => void;
  peekCloseSignal?: number;
  onPeekChange?: (open: boolean) => void;
  cardCoverField?: string | null;
  onCardCoverFieldChange?: (fieldId: string | null) => void;
}

interface GalleryQueryResult {
  fields: Field[];
  rows: RecordRow[];
  nextCursor: string | null;
  total: number;
  templates?: RecordTemplateItem[];
  savedViews?: SavedViewSpec[];
  relationTitles?: Record<string, string>;
}

type CardSize = "sm" | "md" | "lg";

interface HydratedFileMeta {
  id: string;
  name: string;
  mime: string;
  url: string;
}

function isSafeImageUrl(url: string): boolean {
  const s = url.trim();
  return s.startsWith("/api/files/") || s.startsWith("https://") || s.startsWith("http://");
}

function extractImageFromFileValue(raw: unknown): string | null {
  if (!Array.isArray(raw)) return null;
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const f = item as Partial<HydratedFileMeta>;
    if (typeof f.url === "string" && typeof f.mime === "string" && f.mime.startsWith("image/") && isSafeImageUrl(f.url)) {
      return f.url;
    }
  }
  return null;
}

function extractPageCoverUrl(props: Record<string, unknown>): string | null {
  const raw = props["cover"];
  if (typeof raw === "string" && isSafeImageUrl(raw)) return raw;
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    if (typeof obj.url === "string" && isSafeImageUrl(obj.url)) return obj.url;
    if (typeof obj.value === "string" && isSafeImageUrl(obj.value)) return obj.value;
  }
  return null;
}

function resolveCardCoverUrl(
  record: RecordRow,
  fileFields: readonly Field[],
  coverSetting: string | null,
): string | null {
  if (coverSetting === "none") return null;
  if (coverSetting === "page_cover") {
    return extractPageCoverUrl(record.props);
  }
  if (coverSetting && coverSetting !== "auto") {
    return extractImageFromFileValue(record.props[coverSetting]);
  }
  const pageCover = extractPageCoverUrl(record.props);
  if (pageCover) return pageCover;
  for (const ff of fileFields) {
    const found = extractImageFromFileValue(record.props[ff.id]);
    if (found) return found;
  }
  return null;
}

export default function GalleryView({
  collectionId,
  token,
  onRecordsChanged,
  peekCloseSignal,
  onPeekChange,
  filters,
  filterCombinator = "and",
  sorts,
  visibleFields,
  onFilters,
  onFields,
  searchQuery,
  createdEvent,
  schemaVersion,
  onOpenRecordFullPage,
  cardCoverField = "auto",
  onCardCoverFieldChange,
}: Props) {
  const [allFields, setAllFields] = useState<Field[]>([]);
  const [records, setRecords] = useState<RecordRow[]>([]);
  const [total, setTotal] = useState(0);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [relationTitles, setRelationTitles] = useState<Record<string, string>>({});
  const [peekId, setPeekId] = useState<string | null>(null);
  const [cardSize, setCardSize] = useState<CardSize>("md");
  const [localCoverField, setLocalCoverField] = useState<string>(cardCoverField ?? "auto");
  const lastCreatedSeqRef = useRef(0);

  useEffect(() => {
    setLocalCoverField(cardCoverField ?? "auto");
  }, [cardCoverField]);

  const closePeek = useCallback(() => setPeekId(null), []);
  usePeekExclusion({
    peekOpen: peekId !== null,
    onPeekChange,
    peekCloseSignal,
    closePeek,
  });

  const queryFilters = useQueryFilters(filters, allFields);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const filterParams = buildFilterQueryParams(queryFilters, filterCombinator);
      const data = await withDefaultSchema(collectionId, token, () =>
        callOp<GalleryQueryResult>(
          "collection.query",
          {
            collectionId,
            limit: COLLECTION_PAGE_SIZE,
            ...filterParams,
            ...(sorts.length ? { sorts } : {}),
          },
          token,
        ),
      );
      setAllFields(data.fields);
      onFields(data.fields, {
        templates: data.templates ?? [],
        savedViews: data.savedViews,
        relationTitles: data.relationTitles,
      });
      setRecords(data.rows);
      setNextCursor(data.nextCursor ?? null);
      setTotal(typeof data.total === "number" ? data.total : data.rows.length);
      setRelationTitles(data.relationTitles ?? {});
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "加载画廊失败");
    } finally {
      setLoading(false);
    }
  }, [collectionId, token, queryFilters, filterCombinator, sorts, onFields]);

  const loadMore = useCallback(async () => {
    if (!nextCursor || loadingMore) return;
    setLoadingMore(true);
    try {
      const filterParams = buildFilterQueryParams(queryFilters, filterCombinator);
      const data = await callOp<GalleryQueryResult>(
        "collection.query",
        {
          collectionId,
          limit: COLLECTION_PAGE_SIZE,
          cursor: nextCursor,
          ...filterParams,
          ...(sorts.length ? { sorts } : {}),
        },
        token,
      );
      setRecords((prev) => {
        const seen = new Set(prev.map((r) => r.id));
        return [...prev, ...data.rows.filter((r) => !seen.has(r.id))];
      });
      setNextCursor(data.nextCursor ?? null);
      if (typeof data.total === "number") setTotal(data.total);
      if (data.relationTitles) {
        setRelationTitles((prev) => ({ ...prev, ...data.relationTitles }));
      }
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "加载更多失败");
    } finally {
      setLoadingMore(false);
    }
  }, [collectionId, token, nextCursor, loadingMore, queryFilters, filterCombinator, sorts]);

  useEffect(() => {
    void load();
  }, [load, schemaVersion]);

  useEffect(() => {
    if (!createdEvent || createdEvent.seq === lastCreatedSeqRef.current) return;
    lastCreatedSeqRef.current = createdEvent.seq;
    if (createdEvent.relationTitles) {
      setRelationTitles((prev) => ({ ...prev, ...createdEvent.relationTitles }));
    }
    setRecords((prev) => {
      if (prev.some((r) => r.id === createdEvent.record.id)) return prev;
      setTotal((t) => t + 1);
      return [...prev, createdEvent.record];
    });
    setPeekId(createdEvent.record.id);
  }, [createdEvent]);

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
      } catch (e) {
        setError(e instanceof Error ? e.message : "更新选项失败");
      }
    },
    [allFields, collectionId, onFields, token],
  );

  const primaryFieldId = useMemo(() => getPrimaryFieldId(allFields), [allFields]);
  const fileFields = useMemo(() => allFields.filter((f) => f.type === "file"), [allFields]);

  const previewFields = useMemo(() => {
    const pool =
      visibleFields && visibleFields.length > 0
        ? allFields.filter((f) => visibleFields.includes(f.id))
        : allFields.filter((f) => !f.hidden);
    return pool
      .filter((f) => f.id !== primaryFieldId && f.type !== "file")
      .slice(0, 4);
  }, [allFields, visibleFields, primaryFieldId]);

  const visibleRecords = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return records;
    return records.filter((r) => {
      if ((r.title || "").toLowerCase().includes(q)) return true;
      return allFields.some((f) => {
        const v = r.props[f.id];
        if (v === undefined || v === null) return false;
        if (isDateObject(v)) return formatDateValue(v).toLowerCase().includes(q);
        if (Array.isArray(v)) return v.some((x) => String(x).toLowerCase().includes(q));
        return String(v).toLowerCase().includes(q);
      });
    });
  }, [records, allFields, searchQuery]);

  async function handleCreateRecord() {
    if (creating) return;
    setCreating(true);
    try {
      const res = await callOp<{ record: RecordRow; relationTitles?: Record<string, string> }>(
        "record.create",
        { collectionId, values: {} },
        token,
      );
      if (res.relationTitles) {
        setRelationTitles((prev) => ({ ...prev, ...res.relationTitles }));
      }
      setRecords((prev) => {
        if (prev.some((r) => r.id === res.record.id)) return prev;
        setTotal((t) => t + 1);
        return [...prev, res.record];
      });
      setPeekId(res.record.id);
      onRecordsChanged?.();
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "新建记录失败");
    } finally {
      setCreating(false);
    }
  }

  function changeCoverSource(next: string) {
    setLocalCoverField(next);
    onCardCoverFieldChange?.(next === "auto" ? null : next);
  }

  const peekIndex = peekId ? visibleRecords.findIndex((r) => r.id === peekId) : -1;
  const showCoverArea = localCoverField !== "none";

  if (loading && records.length === 0 && allFields.length === 0) {
    return <p className={styles.hint}>加载画廊视图中…</p>;
  }

  return (
    <div className={styles.wrap} data-testid="gallery-view">
      <div className={styles.subbar}>
        <label className={styles.controlLabel}>
          <span>卡片封面</span>
          <select
            className={styles.select}
            aria-label="卡片封面来源"
            value={localCoverField}
            onChange={(e) => changeCoverSource(e.target.value)}
          >
            <option value="auto">自动封面</option>
            <option value="page_cover">页面封面</option>
            {fileFields.map((ff) => (
              <option key={ff.id} value={ff.id}>
                文件列：{ff.name}
              </option>
            ))}
            <option value="none">无封面</option>
          </select>
        </label>

        <div className={styles.sizeGroup} role="group" aria-label="卡片尺寸">
          {(
            [
              ["sm", "小"],
              ["md", "中"],
              ["lg", "大"],
            ] as const
          ).map(([sz, lbl]) => (
            <button
              key={sz}
              type="button"
              className={styles.sizeBtn}
              data-active={cardSize === sz ? "true" : undefined}
              onClick={() => setCardSize(sz)}
            >
              {lbl}
            </button>
          ))}
        </div>

        {error && (
          <span className={styles.error} role="alert">
            {error}
          </span>
        )}
      </div>

      {visibleRecords.length === 0 && (queryFilters.length > 0 || searchQuery.trim()) ? (
        <div className={styles.emptyState}>
          <p className={styles.emptyText}>没有符合条件的记录</p>
          {queryFilters.length > 0 && (
            <button type="button" className={styles.outlineBtn} onClick={() => onFilters([])}>
              清除筛选
            </button>
          )}
        </div>
      ) : (
        <div className={styles.grid} data-size={cardSize} role="list" aria-label="记录画廊">
          {visibleRecords.map((rec) => {
            const coverUrl = showCoverArea ? resolveCardCoverUrl(rec, fileFields, localCoverField) : null;
            return (
              <button
                key={rec.id}
                type="button"
                role="listitem"
                className={styles.card}
                data-record-id={rec.id}
                onClick={() => setPeekId(rec.id)}
              >
                {showCoverArea && (
                  <div className={styles.coverArea} data-has-img={coverUrl ? "true" : undefined}>
                    {coverUrl ? (
                      <img src={coverUrl} alt="" loading="lazy" className={styles.coverImg} />
                    ) : (
                      <div className={styles.coverPlaceholder} aria-hidden="true">
                        <span className={styles.coverGlyph}>{(rec.title || "无").slice(0, 1)}</span>
                      </div>
                    )}
                  </div>
                )}
                <div className={styles.cardBody}>
                  <div className={styles.cardTitle}>{rec.title || "无标题"}</div>
                  {previewFields.length > 0 && (
                    <div className={styles.cardProps}>
                      {previewFields.map((pf) => (
                        <GalleryPropLine
                          key={pf.id}
                          field={pf}
                          record={rec}
                          relationTitles={relationTitles}
                        />
                      ))}
                    </div>
                  )}
                </div>
              </button>
            );
          })}

          <button
            type="button"
            className={styles.addCard}
            data-testid="gallery-add-card"
            disabled={creating}
            onClick={() => void handleCreateRecord()}
          >
            <span className={styles.addCardPlus} aria-hidden="true">+</span>
            <span>{creating ? "创建中…" : "新建记录"}</span>
          </button>
        </div>
      )}

      <PaginationFooter
        loaded={records.length}
        total={total}
        hasMore={nextCursor !== null}
        loadingMore={loadingMore}
        onLoadMore={() => void loadMore()}
      />

      {peekId && (
        <RecordPeek
          record={records.find((r) => r.id === peekId) ?? null}
          fields={allFields}
          relationTitles={relationTitles}
          onRelationTitles={(extra) => setRelationTitles((prev) => ({ ...prev, ...extra }))}
          onUpdateFieldOptions={updateFieldOptions}
          onSchemaChanged={(nextFields) => {
            setAllFields(nextFields);
            onFields(nextFields);
            onRecordsChanged?.();
          }}
          onOpenFullPage={onOpenRecordFullPage}
          onDeleted={(deletedId) => {
            setRecords((prev) => prev.filter((r) => r.id !== deletedId));
            setTotal((t) => Math.max(0, t - 1));
            closePeek();
            onRecordsChanged?.();
          }}
          onNodesChanged={onRecordsChanged}
          token={token}
          onSaved={(updated) => {
            setRecords((prev) => prev.map((r) => (r.id === updated.id ? updated : r)));
            onRecordsChanged?.();
          }}
          onError={setError}
          onClose={closePeek}
          onPrev={peekIndex > 0 ? () => setPeekId(visibleRecords[peekIndex - 1]?.id ?? null) : undefined}
          onNext={
            peekIndex >= 0 && peekIndex < visibleRecords.length - 1
              ? () => setPeekId(visibleRecords[peekIndex + 1]?.id ?? null)
              : undefined
          }
        />
      )}
    </div>
  );
}

function GalleryPropLine({
  field,
  record,
  relationTitles,
}: {
  field: Field;
  record: RecordRow;
  relationTitles: Record<string, string>;
}) {
  const val = record.props[field.id];
  const formulaErr = record._formulaErrors?.[field.id];
  if (!formulaErr && (val === undefined || val === null || val === "" || (Array.isArray(val) && val.length === 0))) {
    return null;
  }

  if (field.type === "formula" || field.type === "rollup") {
    return (
      <div className={styles.propRow}>
        <span className={styles.propLabel}>{field.name}</span>
        <FormulaCellValue value={val} error={formulaErr} label={field.name} className={styles.propVal} />
      </div>
    );
  }

  if (
    field.type === "status" ||
    field.type === "select" ||
    field.type === "multiSelect" ||
    field.type === "relation"
  ) {
    return (
      <div className={styles.propRow}>
        <span className={styles.propLabel}>{field.name}</span>
        <span className={styles.propBadges}>
          <CardBadge field={field} value={val} relationTitles={relationTitles} />
        </span>
      </div>
    );
  }

  if (field.type === "checkbox") {
    return (
      <div className={styles.propRow}>
        <span className={styles.propLabel}>{field.name}</span>
        <span className={styles.propVal}>{val === true ? "已勾选" : "未勾选"}</span>
      </div>
    );
  }

  const text =
    field.type === "date" || field.type === "createdTime" || field.type === "lastEditedTime"
      ? formatDate(val)
      : String(val);

  if (!text) return null;
  return (
    <div className={styles.propRow}>
      <span className={styles.propLabel}>{field.name}</span>
      <span className={styles.propVal}>{text}</span>
    </div>
  );
}
