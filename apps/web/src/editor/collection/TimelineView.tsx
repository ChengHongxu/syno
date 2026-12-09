import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { callOp } from "../../lib/api.ts";
import { RecordPeek, type Field, type RecordRow } from "./RecordPeek.tsx";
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
  getOptionColor,
  isDateObject,
  parseDateFieldValue,
  type NormalizedOption,
  type SavedViewSpec,
  type VividTagColor,
} from "./optionUtils.ts";
import styles from "./TimelineView.module.css";

interface Props extends ViewQueryProps {
  collectionId: string;
  token: string;
  onRecordsChanged?: () => void;
  peekCloseSignal?: number;
  onPeekChange?: (open: boolean) => void;
  dateField?: string | null;
  endDateField?: string | null;
  onDateFieldChange?: (fieldId: string | null) => void;
  onEndDateFieldChange?: (fieldId: string | null) => void;
}

type TimelineScale = "week" | "month";

interface TimelineQueryResult {
  fields: Field[];
  rows: RecordRow[];
  nextCursor: string | null;
  total: number;
  templates?: RecordTemplateItem[];
  savedViews?: SavedViewSpec[];
  relationTitles?: Record<string, string>;
}

const DAY_MS = 86_400_000;

function toLocalYmd(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function ymdToUtcMs(ymd: string): number {
  const [y, m, d] = ymd.split("-").map(Number);
  if (!y || !m || !d) return Number.NaN;
  return Date.UTC(y, m - 1, d);
}

function utcMsToYmd(ms: number): string {
  const dt = new Date(ms);
  const y = dt.getUTCFullYear();
  const m = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const d = String(dt.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function startOfWeekUtcMs(ms: number): number {
  const dt = new Date(ms);
  const offset = (dt.getUTCDay() + 6) % 7; // 周一起算
  return ms - offset * DAY_MS;
}

function startOfMonthUtcMs(ms: number): number {
  const dt = new Date(ms);
  return Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth(), 1);
}

interface TimelineRangeItem {
  record: RecordRow;
  startYmd: string;
  endYmd: string;
  startMs: number;
  endMs: number;
  tone: VividTagColor | "default";
}

export default function TimelineView({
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
  endDateField: endDateFieldProp,
  onDateFieldChange,
  onEndDateFieldChange,
}: Props) {
  const todayYmd = useMemo(() => toLocalYmd(new Date()), []);
  const todayMs = useMemo(() => ymdToUtcMs(todayYmd), [todayYmd]);

  const [scale, setScale] = useState<TimelineScale>("month");
  const [anchorMs, setAnchorMs] = useState<number>(() => todayMs);
  const [allFields, setAllFields] = useState<Field[]>([]);
  const [records, setRecords] = useState<RecordRow[]>([]);
  const [total, setTotal] = useState(0);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [relationTitles, setRelationTitles] = useState<Record<string, string>>({});
  const [peekId, setPeekId] = useState<string | null>(null);
  const [dateFieldId, setDateFieldId] = useState<string | null>(dateFieldProp ?? null);
  const [endDateFieldId, setEndDateFieldId] = useState<string | null>(endDateFieldProp ?? null);
  const [showUnscheduled, setShowUnscheduled] = useState(false);
  const [addingField, setAddingField] = useState(false);
  const [creating, setCreating] = useState(false);
  const [autoPositioned, setAutoPositioned] = useState(false);
  const lastCreatedSeqRef = useRef(0);

  useEffect(() => {
    if (dateFieldProp !== undefined) setDateFieldId(dateFieldProp);
  }, [dateFieldProp]);
  useEffect(() => {
    if (endDateFieldProp !== undefined) setEndDateFieldId(endDateFieldProp);
  }, [endDateFieldProp]);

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
        callOp<TimelineQueryResult>(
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

      const dFields = data.fields.filter((f) => f.type === "date");
      setDateFieldId((prev) => {
        if (prev && dFields.some((f) => f.id === prev)) return prev;
        return dFields[0]?.id ?? null;
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : "加载时间线失败");
    } finally {
      setLoading(false);
    }
  }, [collectionId, token, queryFilters, filterCombinator, sorts, onFields]);

  const loadMore = useCallback(async () => {
    if (!nextCursor || loadingMore) return;
    setLoadingMore(true);
    try {
      const filterParams = buildFilterQueryParams(queryFilters, filterCombinator);
      const data = await callOp<TimelineQueryResult>(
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

  const dateFields = useMemo(() => allFields.filter((f) => f.type === "date"), [allFields]);
  const activeDateField = useMemo(
    () => dateFields.find((f) => f.id === dateFieldId) ?? dateFields[0] ?? null,
    [dateFields, dateFieldId],
  );
  const activeEndField = useMemo(
    () => (endDateFieldId ? dateFields.find((f) => f.id === endDateFieldId) ?? null : null),
    [dateFields, endDateFieldId],
  );
  const colorField = useMemo(
    () => allFields.find((f) => f.type === "status") ?? allFields.find((f) => f.type === "select") ?? null,
    [allFields],
  );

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

  const { scheduled, unscheduled } = useMemo(() => {
    const items: TimelineRangeItem[] = [];
    const rest: RecordRow[] = [];
    if (!activeDateField) return { scheduled: items, unscheduled: rest };

    for (const rec of visibleRecords) {
      const parsedStart = parseDateFieldValue(rec.props[activeDateField.id]);
      if (!parsedStart) {
        rest.push(rec);
        continue;
      }
      const startYmd = parsedStart.startDate;
      let endYmd = parsedStart.hasEnd && parsedStart.endDate ? parsedStart.endDate : startYmd;
      if (activeEndField && activeEndField.id !== activeDateField.id) {
        const altEnd = extractDateStart(rec.props[activeEndField.id]);
        if (altEnd) endYmd = altEnd;
      }
      const sMs = ymdToUtcMs(startYmd);
      let eMs = ymdToUtcMs(endYmd);
      if (!Number.isFinite(sMs)) {
        rest.push(rec);
        continue;
      }
      if (!Number.isFinite(eMs) || eMs < sMs) eMs = sMs;

      let tone: VividTagColor | "default" = "default";
      if (colorField) {
        const rawColorVal = rec.props[colorField.id];
        if (typeof rawColorVal === "string" && rawColorVal) {
          tone = getOptionColor(colorField.options, rawColorVal, colorField.type === "status");
        }
      }
      items.push({ record: rec, startYmd, endYmd: utcMsToYmd(eMs), startMs: sMs, endMs: eMs, tone });
    }
    return { scheduled: items, unscheduled: rest };
  }, [visibleRecords, activeDateField, activeEndField, colorField]);

  // 首次打开时，如果今日窗口内完全没有排期记录但其他时间有，自动定位到首条记录所在时间窗
  useEffect(() => {
    if (autoPositioned || scheduled.length === 0) return;
    setAutoPositioned(true);
    const hasNearToday = scheduled.some(
      (it) => it.endMs >= todayMs - 30 * DAY_MS && it.startMs <= todayMs + 60 * DAY_MS,
    );
    if (!hasNearToday) {
      const earliest = Math.min(...scheduled.map((it) => it.startMs));
      if (Number.isFinite(earliest)) setAnchorMs(earliest);
    }
  }, [autoPositioned, scheduled, todayMs]);

  // 计算时间轴窗口（week: 4 周 = 28 天；month: 3 个月 ≈ 90 天）
  const timelineWindow = useMemo(() => {
    if (scale === "week") {
      const startMs = startOfWeekUtcMs(anchorMs);
      const totalDays = 28;
      const dayWidth = 38;
      const endMs = startMs + totalDays * DAY_MS;
      const groups: Array<{ key: string; label: string; days: number }> = [];
      for (let w = 0; w < 4; w++) {
        const wStart = new Date(startMs + w * 7 * DAY_MS);
        groups.push({
          key: `w-${w}`,
          label: `${wStart.getUTCMonth() + 1}月${wStart.getUTCDate()}日 周`,
          days: 7,
        });
      }
      const ticks: Array<{ key: string; label: string; isToday: boolean; isWeekend: boolean }> = [];
      for (let i = 0; i < totalDays; i++) {
        const d = new Date(startMs + i * DAY_MS);
        const ymd = utcMsToYmd(startMs + i * DAY_MS);
        const dow = d.getUTCDay();
        ticks.push({
          key: ymd,
          label: String(d.getUTCDate()),
          isToday: ymd === todayYmd,
          isWeekend: dow === 0 || dow === 6,
        });
      }
      const sDt = new Date(startMs);
      const eDt = new Date(endMs - DAY_MS);
      const title = `${sDt.getUTCFullYear()}年${sDt.getUTCMonth() + 1}月${sDt.getUTCDate()}日 — ${eDt.getUTCMonth() + 1}月${eDt.getUTCDate()}日`;
      return { startMs, endMs, totalDays, dayWidth, groups, ticks, title };
    }

    // month scale: 3 个完整自然月（anchor 所在月及后 2 个月）
    const startMs = startOfMonthUtcMs(anchorMs);
    const sDt = new Date(startMs);
    const endDate = new Date(Date.UTC(sDt.getUTCFullYear(), sDt.getUTCMonth() + 3, 1));
    const endMs = endDate.getTime();
    const totalDays = Math.round((endMs - startMs) / DAY_MS);
    const dayWidth = 14;
    const groups: Array<{ key: string; label: string; days: number }> = [];
    for (let m = 0; m < 3; m++) {
      const mStart = Date.UTC(sDt.getUTCFullYear(), sDt.getUTCMonth() + m, 1);
      const mEnd = Date.UTC(sDt.getUTCFullYear(), sDt.getUTCMonth() + m + 1, 1);
      const mDt = new Date(mStart);
      groups.push({
        key: `${mDt.getUTCFullYear()}-${mDt.getUTCMonth() + 1}`,
        label: `${mDt.getUTCFullYear()} 年 ${mDt.getUTCMonth() + 1} 月`,
        days: Math.round((mEnd - mStart) / DAY_MS),
      });
    }
    const ticks: Array<{ key: string; label: string; isToday: boolean; isWeekend: boolean }> = [];
    for (let i = 0; i < totalDays; i++) {
      const ms = startMs + i * DAY_MS;
      const d = new Date(ms);
      const dayNum = d.getUTCDate();
      const ymd = utcMsToYmd(ms);
      const dow = d.getUTCDay();
      ticks.push({
        key: ymd,
        label: dayNum === 1 || dayNum % 5 === 0 ? String(dayNum) : "",
        isToday: ymd === todayYmd,
        isWeekend: dow === 0 || dow === 6,
      });
    }
    const eDt = new Date(endMs - DAY_MS);
    const title = `${sDt.getUTCFullYear()} 年 ${sDt.getUTCMonth() + 1} 月 — ${eDt.getUTCFullYear()} 年 ${eDt.getUTCMonth() + 1} 月`;
    return { startMs, endMs, totalDays, dayWidth, groups, ticks, title };
  }, [scale, anchorMs, todayYmd]);

  const trackWidthPx = timelineWindow.totalDays * timelineWindow.dayWidth;
  const todayOffsetDays = (todayMs - timelineWindow.startMs) / DAY_MS;
  const showTodayLine = todayOffsetDays >= 0 && todayOffsetDays < timelineWindow.totalDays;
  const todayLeftPx = Math.round((todayOffsetDays + 0.5) * timelineWindow.dayWidth);

  function shiftWindow(dir: -1 | 1) {
    if (scale === "week") {
      setAnchorMs((cur) => cur + dir * 14 * DAY_MS);
    } else {
      const d = new Date(anchorMs);
      setAnchorMs(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + dir, 1));
    }
  }

  async function addDefaultDateField() {
    if (addingField) return;
    setAddingField(true);
    try {
      const taken = new Set(allFields.map((f) => f.id));
      let id = "schedule";
      for (let i = 2; taken.has(id); i++) id = `schedule_${i}`;
      const existingNames = new Set(allFields.map((f) => f.name));
      let name = "排期";
      for (let i = 2; existingNames.has(name); i++) name = `排期 ${i}`;
      const res = await callOp<{ fields: Field[] }>(
        "collection.updateSchema",
        { collectionId, fields: [...allFields, { id, name, type: "date" }] },
        token,
      );
      setAllFields(res.fields);
      onFields(res.fields);
      setDateFieldId(id);
      onDateFieldChange?.(id);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "添加日期字段失败");
    } finally {
      setAddingField(false);
    }
  }

  async function createOnToday() {
    if (!activeDateField || creating) return;
    setCreating(true);
    try {
      const endYmd = utcMsToYmd(todayMs + 2 * DAY_MS);
      const res = await callOp<{ record: RecordRow; relationTitles?: Record<string, string> }>(
        "record.create",
        {
          collectionId,
          values: { [activeDateField.id]: { start: todayYmd, end: endYmd } },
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
      setError(e instanceof Error ? e.message : "新建排期记录失败");
    } finally {
      setCreating(false);
    }
  }

  const peekIndex = peekId ? visibleRecords.findIndex((r) => r.id === peekId) : -1;

  if (loading && records.length === 0 && allFields.length === 0) {
    return <p className={styles.hint}>加载时间线视图中…</p>;
  }

  if (!activeDateField) {
    return (
      <div className={styles.wrap} data-testid="timeline-view">
        <div className={styles.emptyState}>
          <h3 className={styles.emptyTitle}>当前数据库还没有「日期」字段</h3>
          <p className={styles.emptyDesc}>
            时间线视图需要按日期区间横向展开排期条。你可以一键添加「排期」日期字段，或在属性设置中自行配置。
          </p>
          {error && <span className={styles.error} role="alert">{error}</span>}
          <button
            type="button"
            className={styles.primaryBtn}
            disabled={addingField}
            onClick={() => void addDefaultDateField()}
          >
            {addingField ? "添加中…" : "+ 添加日期字段并开启时间线"}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className={styles.wrap} data-testid="timeline-view">
      <header className={styles.toolbar}>
        <div className={styles.navGroup}>
          <button
            type="button"
            className={styles.navBtn}
            aria-label="上一时间段"
            title="上一时间段"
            onClick={() => shiftWindow(-1)}
          >
            ‹
          </button>
          <span className={styles.rangeTitle}>{timelineWindow.title}</span>
          <button
            type="button"
            className={styles.navBtn}
            aria-label="下一时间段"
            title="下一时间段"
            onClick={() => shiftWindow(1)}
          >
            ›
          </button>
          <button type="button" className={styles.todayBtn} onClick={() => setAnchorMs(todayMs)}>
            今天
          </button>
        </div>

        <div className={styles.scaleGroup} role="group" aria-label="时间刻度">
          <button
            type="button"
            className={styles.scaleBtn}
            data-active={scale === "week" ? "true" : undefined}
            data-testid="timeline-scale-week"
            onClick={() => setScale("week")}
          >
            按周
          </button>
          <button
            type="button"
            className={styles.scaleBtn}
            data-active={scale === "month" ? "true" : undefined}
            data-testid="timeline-scale-month"
            onClick={() => setScale("month")}
          >
            按月
          </button>
        </div>

        {error && <span className={styles.error} role="alert">{error}</span>}
        <span className={styles.spacer} />

        {unscheduled.length > 0 && (
          <button
            type="button"
            className={styles.unscheduledBtn}
            data-active={showUnscheduled ? "true" : undefined}
            onClick={() => setShowUnscheduled((v) => !v)}
          >
            未排期（{unscheduled.length}）
          </button>
        )}

        {dateFields.length > 1 && (
          <label className={styles.fieldPicker}>
            <span>日期</span>
            <select
              className={styles.select}
              aria-label="时间线开始日期字段"
              value={activeDateField.id}
              onChange={(e) => {
                setDateFieldId(e.target.value);
                onDateFieldChange?.(e.target.value);
              }}
            >
              {dateFields.map((f) => (
                <option key={f.id} value={f.id}>{f.name}</option>
              ))}
            </select>
          </label>
        )}

        {dateFields.length > 1 && (
          <label className={styles.fieldPicker}>
            <span>结束</span>
            <select
              className={styles.select}
              aria-label="时间线结束日期字段"
              value={endDateFieldId ?? ""}
              onChange={(e) => {
                const next = e.target.value || null;
                setEndDateFieldId(next);
                onEndDateFieldChange?.(next);
              }}
            >
              <option value="">同字段区间</option>
              {dateFields.map((f) => (
                <option key={f.id} value={f.id}>{f.name}</option>
              ))}
            </select>
          </label>
        )}
      </header>

      {showUnscheduled && unscheduled.length > 0 && (
        <section className={styles.unscheduledBox} aria-label="未排期记录">
          <div className={styles.unscheduledHead}>
            未设置「{activeDateField.name}」的记录（点击打开详情以设置排期）
          </div>
          <div className={styles.unscheduledList}>
            {unscheduled.map((r) => (
              <button
                key={r.id}
                type="button"
                className={styles.unscheduledPill}
                onClick={() => setPeekId(r.id)}
              >
                {r.title || "无标题"}
              </button>
            ))}
          </div>
        </section>
      )}

      <div className={styles.board} data-scroll-x="true">
        <div className={styles.gridInner} style={{ width: 200 + trackWidthPx }}>
          {/* 顶部时间刻度表头 */}
          <div className={styles.headerRow}>
            <div className={styles.sidebarHead}>记录名称</div>
            <div className={styles.axisHead} style={{ width: trackWidthPx }}>
              <div className={styles.groupRow}>
                {timelineWindow.groups.map((g) => (
                  <div
                    key={g.key}
                    className={styles.groupCell}
                    style={{ width: g.days * timelineWindow.dayWidth }}
                  >
                    {g.label}
                  </div>
                ))}
              </div>
              <div className={styles.tickRow}>
                {timelineWindow.ticks.map((t) => (
                  <div
                    key={t.key}
                    className={styles.tickCell}
                    data-today={t.isToday ? "true" : undefined}
                    data-weekend={t.isWeekend ? "true" : undefined}
                    style={{ width: timelineWindow.dayWidth }}
                  >
                    {t.label}
                  </div>
                ))}
              </div>
            </div>
          </div>

          {/* 轨道内容区（含今日垂直参考线） */}
          <div className={styles.bodyWrap}>
            {showTodayLine && (
              <div
                className={styles.todayLine}
                data-testid="timeline-today-line"
                style={{ left: 200 + todayLeftPx }}
                aria-hidden="true"
              />
            )}

            {scheduled.length === 0 ? (
              <div className={styles.emptyTrack}>
                <span>暂无已排期记录</span>
              </div>
            ) : (
              scheduled.map((item) => {
                const winEndExclusive = timelineWindow.endMs;
                const barEndExclusive = item.endMs + DAY_MS;
                const inRange = barEndExclusive > timelineWindow.startMs && item.startMs < winEndExclusive;
                const clippedStart = Math.max(item.startMs, timelineWindow.startMs);
                const clippedEnd = Math.min(barEndExclusive, winEndExclusive);
                const leftPx = Math.round(((clippedStart - timelineWindow.startMs) / DAY_MS) * timelineWindow.dayWidth);
                const widthPx = Math.max(
                  24,
                  Math.round(((clippedEnd - clippedStart) / DAY_MS) * timelineWindow.dayWidth) - 2,
                );
                const rangeTip =
                  item.startYmd === item.endYmd ? item.startYmd : `${item.startYmd} → ${item.endYmd}`;

                return (
                  <div key={item.record.id} className={styles.trackRow} data-record-id={item.record.id}>
                    <button
                      type="button"
                      className={styles.sidebarCell}
                      onClick={() => setPeekId(item.record.id)}
                      title={`${item.record.title || "无标题"}（${rangeTip}）`}
                    >
                      <span className={styles.rowDot} data-color={item.tone} aria-hidden="true" />
                      <span className={styles.rowTitle}>{item.record.title || "无标题"}</span>
                    </button>
                    <div className={styles.trackCell} style={{ width: trackWidthPx }}>
                      {inRange && (
                        <button
                          type="button"
                          className={styles.bar}
                          data-color={item.tone}
                          data-testid="timeline-bar"
                          style={{ left: leftPx, width: widthPx }}
                          title={`${item.record.title || "无标题"} · ${rangeTip}`}
                          onClick={() => setPeekId(item.record.id)}
                        >
                          <span className={styles.barText}>{item.record.title || "无标题"}</span>
                        </button>
                      )}
                    </div>
                  </div>
                );
              })
            )}

            <div className={styles.addRow}>
              <button
                type="button"
                className={styles.addRowBtn}
                disabled={creating}
                onClick={() => void createOnToday()}
              >
                {creating ? "创建中…" : "+ 新建排期记录"}
              </button>
            </div>
          </div>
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
