import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { callOp } from "../../lib/api.ts";
import { CardBadge, RecordPeek, type Field, type RecordRow } from "./RecordPeek.tsx";
import { buildFilterQueryParams, useQueryFilters } from "./FilterPanel.tsx";
import { usePeekExclusion } from "./usePeekExclusion.ts";
import { withDefaultSchema } from "./defaultSchema.ts";
import type { ViewQueryProps } from "./CollectionPane.tsx";
import type { RecordTemplateItem } from "./TemplateManagerModal.tsx";
import { PaginationFooter } from "./PaginationFooter.tsx";
import {
  COLLECTION_PAGE_SIZE,
  extractDateStart,
  formatDateValue,
  isDateObject,
  parseDateFieldValue,
  serializeDateFieldValue,
  type NormalizedOption,
  type SavedViewSpec,
} from "./optionUtils.ts";
import styles from "./CalendarView.module.css";

interface Props extends ViewQueryProps {
  collectionId: string;
  token: string;
  onRecordsChanged?: () => void;
  peekCloseSignal?: number;
  onPeekChange?: (open: boolean) => void;
  dateField?: string | null;
  onDateFieldChange?: (fieldId: string | null) => void;
}

const WEEKDAYS = ["一", "二", "三", "四", "五", "六", "日"] as const;

function dateFieldKey(collectionId: string): string {
  return `syno:calendar-field:${collectionId}`;
}

function loadDateField(collectionId: string): string | null {
  try {
    return localStorage.getItem(dateFieldKey(collectionId));
  } catch {
    return null;
  }
}

function toLocalYmd(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/** 将记录中的字符串或 { start, end?, includeTime? } 日期对象解析成起始 YYYY-MM-DD */
function recordYmd(raw: unknown): string | null {
  return extractDateStart(raw);
}

function addDaysYmd(ymd: string, deltaDays: number): string {
  const [y, m, d] = ymd.split("-").map(Number);
  if (!y || !m || !d) return ymd;
  const dt = new Date(y, m - 1, d + deltaDays);
  return toLocalYmd(dt);
}

function diffDaysYmd(fromYmd: string, toYmd: string): number {
  const [y1, m1, d1] = fromYmd.split("-").map(Number);
  const [y2, m2, d2] = toYmd.split("-").map(Number);
  if (!y1 || !m1 || !d1 || !y2 || !m2 || !d2) return 0;
  const t1 = Date.UTC(y1, m1 - 1, d1);
  const t2 = Date.UTC(y2, m2 - 1, d2);
  return Math.round((t2 - t1) / 86400000);
}

interface CalendarDay {
  ymd: string;
  dayOfMonth: number;
  weekdayLabel: string;
  outside: boolean;
  isToday: boolean;
}

function buildMonthGrid(year: number, monthIndex: number, todayYmd: string): CalendarDay[] {
  const firstOfMonth = new Date(year, monthIndex, 1);
  // 周一为一周起点：JS getDay() 周日=0 -> 偏移 6，周一=1 -> 偏移 0
  const startOffset = (firstOfMonth.getDay() + 6) % 7;
  const daysInMonth = new Date(year, monthIndex + 1, 0).getDate();
  const totalCells = Math.ceil((startOffset + daysInMonth) / 7) * 7;

  const cells: CalendarDay[] = [];
  for (let i = 0; i < totalCells; i++) {
    const d = new Date(year, monthIndex, 1 - startOffset + i);
    const ymd = toLocalYmd(d);
    cells.push({
      ymd,
      dayOfMonth: d.getDate(),
      weekdayLabel: WEEKDAYS[i % 7]!,
      outside: d.getMonth() !== monthIndex,
      isToday: ymd === todayYmd,
    });
  }
  return cells;
}

export default function CalendarView({
  collectionId,
  token,
  onRecordsChanged,
  peekCloseSignal,
  onPeekChange,
  filters,
  filterCombinator = "and",
  sorts,
  onFields,
  searchQuery,
  createdEvent,
  schemaVersion,
  onOpenRecordFullPage,
  dateField: dateFieldProp,
  onDateFieldChange,
}: Props) {
  const today = useMemo(() => new Date(), []);
  const todayYmd = useMemo(() => toLocalYmd(today), [today]);

  const [cursorYear, setCursorYear] = useState(() => today.getFullYear());
  const [cursorMonth, setCursorMonth] = useState(() => today.getMonth());
  const [allFields, setAllFields] = useState<Field[]>([]);
  const [records, setRecords] = useState<RecordRow[]>([]);
  const [total, setTotal] = useState(0);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [relationTitles, setRelationTitles] = useState<Record<string, string>>({});
  const [dateFieldId, setDateFieldId] = useState<string | null>(() => dateFieldProp ?? loadDateField(collectionId));
  useEffect(() => {
    if (dateFieldProp !== undefined) setDateFieldId(dateFieldProp);
  }, [dateFieldProp]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [peekId, setPeekId] = useState<string | null>(null);
  const [showUnscheduled, setShowUnscheduled] = useState(false);
  const [dragRecordId, setDragRecordId] = useState<string | null>(null);
  const [dropYmd, setDropYmd] = useState<string | null>(null);
  const [addingField, setAddingField] = useState(false);
  const lastCreatedSeqRef = useRef(0);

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
        callOp<{
          fields: Field[];
          rows: RecordRow[];
          nextCursor: string | null;
          total: number;
          templates?: RecordTemplateItem[];
          savedViews?: SavedViewSpec[];
          relationTitles?: Record<string, string>;
        }>(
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

      const dateFields = data.fields.filter((f) => f.type === "date");
      setDateFieldId((prev) => {
        if (prev && dateFields.some((f) => f.id === prev)) return prev;
        return dateFields[0]?.id ?? null;
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : "加载日历失败");
    } finally {
      setLoading(false);
    }
  }, [collectionId, token, queryFilters, filterCombinator, sorts, onFields]);

  const loadMore = useCallback(async () => {
    if (!nextCursor || loadingMore) return;
    setLoadingMore(true);
    try {
      const filterParams = buildFilterQueryParams(queryFilters, filterCombinator);
      const data = await callOp<{
        rows: RecordRow[];
        nextCursor: string | null;
        total: number;
        relationTitles?: Record<string, string>;
      }>(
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

  // 响应统一工具栏「新建 ▾」创建的记录
  useEffect(() => {
    if (!createdEvent || createdEvent.seq === lastCreatedSeqRef.current) return;
    lastCreatedSeqRef.current = createdEvent.seq;
    if (createdEvent.relationTitles) {
      setRelationTitles((prev) => ({ ...prev, ...createdEvent.relationTitles }));
    }
    setRecords((prev) =>
      prev.some((r) => r.id === createdEvent.record.id) ? prev : [...prev, createdEvent.record],
    );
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

  const dateFields = useMemo(() => allFields.filter((f) => f.type === "date"), [allFields]);
  const activeDateField = useMemo(
    () => dateFields.find((f) => f.id === dateFieldId) ?? dateFields[0] ?? null,
    [dateFields, dateFieldId],
  );

  // 如果记录集中在其他月份且当前月完全空白，首次加载自动定位到最近一条有日期记录的月份，避免打开看到整屏空白
  const [autoJumped, setAutoJumped] = useState(false);
  useEffect(() => {
    if (autoJumped || !activeDateField || records.length === 0) return;
    const ymds = records
      .map((r) => recordYmd(r.props[activeDateField.id]))
      .filter((x): x is string => Boolean(x))
      .sort();
    setAutoJumped(true);
    if (ymds.length === 0) return;
    const curPrefix = `${cursorYear}-${String(cursorMonth + 1).padStart(2, "0")}`;
    if (ymds.some((y) => y.startsWith(curPrefix))) return;
    const target = ymds[0]!;
    const [y, m] = target.split("-").map(Number);
    if (y && m) {
      setCursorYear(y);
      setCursorMonth(m - 1);
    }
  }, [autoJumped, activeDateField, records, cursorYear, cursorMonth]);

  function chooseDateField(id: string) {
    setDateFieldId(id);
    onDateFieldChange?.(id);
    try {
      localStorage.setItem(dateFieldKey(collectionId), id);
    } catch {
      /* ignore */
    }
  }

  function shiftMonth(delta: number) {
    const next = new Date(cursorYear, cursorMonth + delta, 1);
    setCursorYear(next.getFullYear());
    setCursorMonth(next.getMonth());
  }

  function jumpToday() {
    const now = new Date();
    setCursorYear(now.getFullYear());
    setCursorMonth(now.getMonth());
  }

  async function addDefaultDateField() {
    if (addingField) return;
    setAddingField(true);
    try {
      const taken = new Set(allFields.map((f) => f.id));
      let id = "due_date";
      for (let i = 2; taken.has(id); i++) id = `due_date_${i}`;
      const existingNames = new Set(allFields.map((f) => f.name));
      let name = "日期";
      for (let i = 2; existingNames.has(name); i++) name = `日期 ${i}`;
      const res = await callOp<{ fields: Field[] }>(
        "collection.updateSchema",
        {
          collectionId,
          fields: [...allFields, { id, name, type: "date" }],
        },
        token,
      );
      setAllFields(res.fields);
      onFields(res.fields);
      chooseDateField(id);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "添加日期字段失败");
    } finally {
      setAddingField(false);
    }
  }

  async function createOnDate(ymd: string) {
    if (!activeDateField) return;
    try {
      const res = await callOp<{ record: RecordRow; relationTitles?: Record<string, string> }>(
        "record.create",
        {
          collectionId,
          values: { [activeDateField.id]: ymd },
        },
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
      setError(e instanceof Error ? e.message : "新增日程记录失败");
    }
  }

  async function moveRecordToDate(recordId: string, ymd: string) {
    if (!activeDateField) return;
    try {
      const existing = records.find((r) => r.id === recordId)?.props[activeDateField.id];
      const parsed = parseDateFieldValue(existing);
      let nextValue: unknown = ymd;
      if (parsed && (parsed.hasEnd || parsed.includeTime || isDateObject(existing))) {
        const delta = diffDaysYmd(parsed.startDate, ymd);
        const shiftedEnd = parsed.hasEnd && parsed.endDate ? addDaysYmd(parsed.endDate, delta) : "";
        nextValue = serializeDateFieldValue({
          startDate: ymd,
          startTime: parsed.startTime,
          endDate: shiftedEnd,
          endTime: parsed.endTime,
          hasEnd: parsed.hasEnd,
          includeTime: parsed.includeTime,
        });
      }
      const res = await callOp<{ record: RecordRow; relationTitles?: Record<string, string> }>(
        "record.update",
        {
          recordId,
          values: { [activeDateField.id]: nextValue },
        },
        token,
      );
      if (res.relationTitles) {
        setRelationTitles((prev) => ({ ...prev, ...res.relationTitles }));
      }
      setRecords((prev) => prev.map((r) => (r.id === recordId ? res.record : r)));
      onRecordsChanged?.();
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "移动记录日期失败");
    }
  }

  const badgeFields = useMemo(() => {
    const statusFields = allFields.filter((f) => !f.hidden && f.type === "status");
    const others = allFields.filter(
      (f) => !f.hidden && (f.type === "select" || f.type === "multiSelect" || f.type === "relation"),
    );
    return [...statusFields, ...others].slice(0, 2);
  }, [allFields]);

  const visibleRecords = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return records;
    const textFields = allFields.filter(
      (f) =>
        !f.hidden &&
        (f.type === "text" ||
          f.type === "select" ||
          f.type === "status" ||
          f.type === "person" ||
          f.type === "url"),
    );
    return records.filter((r) => {
      if ((r.title || "").toLowerCase().includes(q)) return true;
      return textFields.some((f) => String(r.props[f.id] ?? "").toLowerCase().includes(q));
    });
  }, [records, allFields, searchQuery]);

  const { byDay, unscheduled } = useMemo(() => {
    const map = new Map<string, RecordRow[]>();
    const rest: RecordRow[] = [];
    if (!activeDateField) return { byDay: map, unscheduled: rest };
    for (const r of visibleRecords) {
      const ymd = recordYmd(r.props[activeDateField.id]);
      if (!ymd) {
        rest.push(r);
        continue;
      }
      const list = map.get(ymd) ?? [];
      list.push(r);
      map.set(ymd, list);
    }
    return { byDay: map, unscheduled: rest };
  }, [visibleRecords, activeDateField]);

  const cells = useMemo(
    () => buildMonthGrid(cursorYear, cursorMonth, todayYmd),
    [cursorYear, cursorMonth, todayYmd],
  );

  const peekIndex = peekId ? visibleRecords.findIndex((r) => r.id === peekId) : -1;

  if (loading && records.length === 0 && allFields.length === 0) {
    return <p className={styles.hint}>加载日历…</p>;
  }

  if (!activeDateField) {
    return (
      <div className={styles.wrap} data-testid="calendar-view">
        <div className={styles.emptyState}>
          <h3 className={styles.emptyTitle}>当前数据库还没有「日期」字段</h3>
          <p className={styles.emptyDesc}>
            日历视图需要按一个日期字段排列记录。你可以一键添加默认「日期」字段，或在表格字段设置中自行配置。
          </p>
          {error && <span className={styles.error} role="alert">{error}</span>}
          <button
            type="button"
            className={styles.primaryBtn}
            disabled={addingField}
            onClick={() => void addDefaultDateField()}
          >
            {addingField ? "添加中…" : "+ 添加日期字段并开启日历"}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className={styles.wrap} data-testid="calendar-view">
      <header className={styles.toolbar}>
        <div className={styles.monthNav}>
          <button
            type="button"
            className={styles.navBtn}
            aria-label="上个月"
            title="上个月"
            onClick={() => shiftMonth(-1)}
          >
            ‹
          </button>
          <h2 className={styles.monthTitle}>
            {cursorYear} 年 {cursorMonth + 1} 月
          </h2>
          <button
            type="button"
            className={styles.navBtn}
            aria-label="下个月"
            title="下个月"
            onClick={() => shiftMonth(1)}
          >
            ›
          </button>
          <button type="button" className={styles.todayBtn} onClick={jumpToday}>
            今天
          </button>
        </div>

        {error && <span className={styles.error} role="alert">{error}</span>}
        <span className={styles.spacer} />

        {unscheduled.length > 0 && (
          <button
            type="button"
            className={styles.unscheduledBtn}
            data-active={showUnscheduled || undefined}
            onClick={() => setShowUnscheduled((v) => !v)}
          >
            未排期（{unscheduled.length}）
          </button>
        )}

        {dateFields.length > 1 && (
          <label className={styles.fieldPicker}>
            <span>日期依据</span>
            <select
              className={styles.select}
              aria-label="日历日期字段"
              value={activeDateField.id}
              onChange={(e) => chooseDateField(e.target.value)}
            >
              {dateFields.map((f) => (
                <option key={f.id} value={f.id}>{f.name}</option>
              ))}
            </select>
          </label>
        )}
      </header>

      {showUnscheduled && unscheduled.length > 0 && (
        <section className={styles.unscheduledBox} aria-label="未排期记录">
          <div className={styles.unscheduledHeader}>
            未设置「{activeDateField.name}」的记录（可拖入下方日期格排期，或点击打开详情）
          </div>
          <div className={styles.unscheduledList}>
            {unscheduled.map((r) => (
              <button
                key={r.id}
                type="button"
                draggable
                className={styles.eventCard}
                style={{ width: "auto", maxWidth: 220 }}
                onDragStart={(e) => {
                  setDragRecordId(r.id);
                  e.dataTransfer.setData("text/plain", r.id);
                  e.dataTransfer.effectAllowed = "move";
                }}
                onDragEnd={() => {
                  setDragRecordId(null);
                  setDropYmd(null);
                }}
                onClick={() => setPeekId(r.id)}
              >
                <span className={styles.eventTitle}>{r.title || "无标题"}</span>
              </button>
            ))}
          </div>
        </section>
      )}

      <div className={styles.calendarBoard} role="grid" aria-label={`${cursorYear}年${cursorMonth + 1}月日历`}>
        <div className={styles.weekdays} role="row">
          {WEEKDAYS.map((w) => (
            <div key={w} className={styles.weekday} role="columnheader">
              周{w}
            </div>
          ))}
        </div>
        <div className={styles.grid}>
          {cells.map((cell) => {
            const dayRecords = byDay.get(cell.ymd) ?? [];
            return (
              <div
                key={cell.ymd}
                role="gridcell"
                data-ymd={cell.ymd}
                data-outside={cell.outside || undefined}
                data-today={cell.isToday || undefined}
                data-empty={dayRecords.length === 0 || undefined}
                data-drop={dropYmd === cell.ymd || undefined}
                className={styles.dayCell}
                onDragOver={(e) => {
                  if (!dragRecordId) return;
                  e.preventDefault();
                  e.dataTransfer.dropEffect = "move";
                  if (dropYmd !== cell.ymd) setDropYmd(cell.ymd);
                }}
                onDragLeave={() => {
                  if (dropYmd === cell.ymd) setDropYmd(null);
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  const id = dragRecordId || e.dataTransfer.getData("text/plain");
                  setDragRecordId(null);
                  setDropYmd(null);
                  if (id) void moveRecordToDate(id, cell.ymd);
                }}
              >
                <div className={styles.dayTop}>
                  <span className={styles.dayNum} title={cell.ymd}>
                    {cell.dayOfMonth === 1 ? `${Number(cell.ymd.slice(5, 7))}月1日` : cell.dayOfMonth}
                  </span>
                  <button
                    type="button"
                    className={styles.addDayBtn}
                    aria-label={`在 ${cell.ymd} 新建记录`}
                    title={`在 ${cell.ymd} 新建记录`}
                    onClick={() => void createOnDate(cell.ymd)}
                  >
                    +
                  </button>
                </div>
                <div className={styles.events}>
                  {dayRecords.map((rec) => {
                    const rawDate = rec.props[activeDateField.id];
                    const parsedDate = parseDateFieldValue(rawDate);
                    const dateMeta =
                      parsedDate && (parsedDate.includeTime || parsedDate.hasEnd)
                        ? formatDateValue(rawDate)
                        : null;
                    return (
                      <button
                        key={rec.id}
                        type="button"
                        draggable
                        className={styles.eventCard}
                        onDragStart={(e) => {
                          setDragRecordId(rec.id);
                          e.dataTransfer.setData("text/plain", rec.id);
                          e.dataTransfer.effectAllowed = "move";
                        }}
                        onDragEnd={() => {
                          setDragRecordId(null);
                          setDropYmd(null);
                        }}
                        onClick={() => setPeekId(rec.id)}
                      >
                        <span className={styles.eventTitle}>{rec.title || "无标题"}</span>
                        {dateMeta && <span className={styles.eventMeta}>{dateMeta}</span>}
                        {badgeFields.length > 0 && (
                          <span className={styles.eventBadges}>
                            {badgeFields.map((bf) => (
                              <CardBadge
                                key={bf.id}
                                field={bf}
                                value={rec.props[bf.id]}
                                relationTitles={relationTitles}
                              />
                            ))}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>
      </div>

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
