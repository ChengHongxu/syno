import { useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { buildMonthGrid, toLocalYmd, WEEKDAYS } from "../../journal/calendar-utils.ts";
import {
  parseDateFieldValue,
  serializeDateFieldValue,
  type DateFieldValue,
} from "./optionUtils.ts";
import { useCollectionPopover } from "./useCollectionPopover.ts";
import styles from "./DatePickerPopover.module.css";

const POPOVER_W = 286;
const POPOVER_EST_H = 390;

function normalizeTimeStr(raw: string, fallback: string): string {
  const m = /^(\d{1,2}):(\d{2})$/.exec(raw.trim());
  if (!m) return fallback;
  const h = Math.min(23, Math.max(0, Number(m[1])));
  const min = Math.min(59, Math.max(0, Number(m[2])));
  return `${String(h).padStart(2, "0")}:${String(min).padStart(2, "0")}`;
}

export interface DatePickerPopoverProps {
  anchor: DOMRect;
  label: string;
  value: unknown;
  onSave: (val: string | DateFieldValue | null) => unknown;
  onClose: () => void;
  selectDayImmediately?: boolean;
}

export function DatePickerPopover({
  anchor,
  label,
  value,
  onSave,
  onClose,
  selectDayImmediately = false,
}: DatePickerPopoverProps) {
  const today = useMemo(() => new Date(), []);
  const todayYmd = useMemo(() => toLocalYmd(today), [today]);

  const initial = useMemo(() => parseDateFieldValue(value), [value]);

  const [startDate, setStartDate] = useState(() => initial?.startDate ?? todayYmd);
  const [startTime, setStartTime] = useState(() => initial?.startTime ?? "09:00");
  const [hasEnd, setHasEnd] = useState(() => initial?.hasEnd ?? false);
  const [endDate, setEndDate] = useState(() => initial?.endDate || initial?.startDate || todayYmd);
  const [endTime, setEndTime] = useState(() => initial?.endTime ?? "18:00");
  const [includeTime, setIncludeTime] = useState(() => initial?.includeTime ?? false);
  // 区间模式下交替选择起止日期
  const [pickingEnd, setPickingEnd] = useState(false);

  const initialCursor = useMemo(() => {
    const base = initial?.startDate ?? todayYmd;
    const [y, m] = base.split("-").map(Number);
    return {
      year: y && Number.isFinite(y) ? y : today.getFullYear(),
      month: m && Number.isFinite(m) ? m - 1 : today.getMonth(),
    };
  }, [initial?.startDate, todayYmd, today]);

  const [cursorYear, setCursorYear] = useState(initialCursor.year);
  const [cursorMonth, setCursorMonth] = useState(initialCursor.month);

  const boxRef = useCollectionPopover(onClose, selectDayImmediately ? "[data-selected]" : undefined);

  const days = useMemo(
    () => buildMonthGrid(cursorYear, cursorMonth, todayYmd).flatMap(({ days }) => days),
    [cursorYear, cursorMonth, todayYmd],
  );

  function shiftMonth(delta: number) {
    const d = new Date(cursorYear, cursorMonth + delta, 1);
    setCursorYear(d.getFullYear());
    setCursorMonth(d.getMonth());
  }

  function jumpToday() {
    if (selectDayImmediately) {
      handleDayClick(todayYmd);
      return;
    }
    setCursorYear(today.getFullYear());
    setCursorMonth(today.getMonth());
    if (!hasEnd) {
      setStartDate(todayYmd);
    } else if (pickingEnd) {
      if (todayYmd < startDate) {
        setEndDate(startDate);
        setStartDate(todayYmd);
      } else {
        setEndDate(todayYmd);
      }
      setPickingEnd(false);
    } else {
      setStartDate(todayYmd);
      if (endDate && endDate < todayYmd) setEndDate(todayYmd);
      setPickingEnd(true);
    }
  }

  function handleDayClick(ymd: string) {
    if (selectDayImmediately) {
      void onSave(ymd);
      onClose();
      return;
    }
    if (!hasEnd) {
      setStartDate(ymd);
      return;
    }
    if (!pickingEnd) {
      setStartDate(ymd);
      if (!endDate || endDate < ymd) {
        setEndDate(ymd);
      }
      setPickingEnd(true);
    } else {
      if (ymd < startDate) {
        setEndDate(startDate);
        setStartDate(ymd);
      } else {
        setEndDate(ymd);
      }
      setPickingEnd(false);
    }
  }

  function toggleHasEnd() {
    setHasEnd((prev) => {
      const next = !prev;
      if (next) {
        setEndDate((cur) => (cur && cur >= startDate ? cur : startDate));
        setPickingEnd(true);
      } else {
        setPickingEnd(false);
      }
      return next;
    });
  }

  function toggleIncludeTime() {
    setIncludeTime((prev) => !prev);
  }

  function commitSave() {
    const normStartDate = /^\d{4}-\d{2}-\d{2}$/.test(startDate.trim()) ? startDate.trim() : todayYmd;
    let normEndDate = hasEnd
      ? /^\d{4}-\d{2}-\d{2}$/.test(endDate.trim())
        ? endDate.trim()
        : normStartDate
      : "";
    if (hasEnd && normEndDate < normStartDate) {
      normEndDate = normStartDate;
    }
    const normStartTime = normalizeTimeStr(startTime, "09:00");
    const normEndTime = normalizeTimeStr(endTime, "18:00");
    const serialized = serializeDateFieldValue({
      startDate: normStartDate,
      startTime: normStartTime,
      endDate: normEndDate,
      endTime: normEndTime,
      hasEnd,
      includeTime,
    });
    void onSave(serialized);
    onClose();
  }

  function clearValue() {
    void onSave(null);
    onClose();
  }

  // 智能视口定位：下方空间不足则向上翻折
  const left = Math.max(8, Math.min(anchor.left, window.innerWidth - POPOVER_W - 8));
  const height = selectDayImmediately ? 280 : POPOVER_EST_H;
  const spaceBelow = window.innerHeight - anchor.bottom - 12;
  const top =
    spaceBelow >= height || spaceBelow >= anchor.top
      ? Math.min(anchor.bottom + 4, window.innerHeight - 120)
      : Math.max(8, anchor.top - height - 4);

  const rangeStart = startDate;
  const rangeEnd = hasEnd ? endDate : "";

  return createPortal(
    <div
      ref={boxRef}
      className={styles.popover}
      style={{ left, top, width: POPOVER_W }}
      role="dialog"
      aria-label={`${label} 日期选择器`}
      data-testid="date-picker-popover"
      onClick={(e) => e.stopPropagation()}
    >
      {/* 顶部起止日期 / 时间回显输入区 */}
      {!selectDayImmediately && <div className={styles.echoSection}>
        <div className={styles.echoRow}>
          <input
            type="text"
            className={styles.dateInput}
            value={startDate}
            onChange={(e) => setStartDate(e.target.value)}
            onFocus={() => setPickingEnd(false)}
            placeholder="YYYY-MM-DD"
            aria-label="开始日期"
          />
          {includeTime && (
            <input
              type="text"
              className={styles.timeInput}
              value={startTime}
              onChange={(e) => setStartTime(e.target.value)}
              onBlur={() => setStartTime((v) => normalizeTimeStr(v, "09:00"))}
              placeholder="09:00"
              maxLength={5}
              aria-label="开始时间"
            />
          )}
        </div>
        {hasEnd && (
          <div className={styles.echoRow}>
            <input
              type="text"
              className={styles.dateInput}
              value={endDate}
              onChange={(e) => setEndDate(e.target.value)}
              onFocus={() => setPickingEnd(true)}
              placeholder="YYYY-MM-DD"
              aria-label="结束日期"
            />
            {includeTime && (
              <input
                type="text"
                className={styles.timeInput}
                value={endTime}
                onChange={(e) => setEndTime(e.target.value)}
                onBlur={() => setEndTime((v) => normalizeTimeStr(v, "18:00"))}
                placeholder="18:00"
                maxLength={5}
                aria-label="结束时间"
              />
            )}
          </div>
        )}
      </div>}

      {/* 月份导航 */}
      <div className={styles.navRow}>
        <span className={styles.monthLabel}>
          {cursorYear} 年 {cursorMonth + 1} 月
        </span>
        <div className={styles.navActions}>
          <button type="button" className={styles.todayBtn} onClick={jumpToday}>
            今天
          </button>
          <button
            type="button"
            className={styles.navBtn}
            onClick={() => shiftMonth(-1)}
            aria-label="上一月"
            title="上一月"
          >
            ‹
          </button>
          <button
            type="button"
            className={styles.navBtn}
            onClick={() => shiftMonth(1)}
            aria-label="下一月"
            title="下一月"
          >
            ›
          </button>
        </div>
      </div>

      {/* 星期头 + 日历网格 */}
      <div className={styles.weekdays} aria-hidden="true">
        {WEEKDAYS.map((w) => (
          <span key={w} className={styles.weekday}>
            {w}
          </span>
        ))}
      </div>
      <div className={styles.grid} role="grid" aria-label="月历">
        {days.map((d) => {
          const isStart = d.ymd === rangeStart;
          const isEnd = hasEnd && rangeEnd !== "" && d.ymd === rangeEnd;
          const inRange =
            hasEnd && rangeStart && rangeEnd && d.ymd > rangeStart && d.ymd < rangeEnd;
          return (
            <button
              key={d.ymd}
              type="button"
              className={styles.dayBtn}
              data-ymd={d.ymd}
              data-outside={d.outside || undefined}
              data-today={d.isToday || undefined}
              data-selected={isStart || isEnd || undefined}
              data-in-range={inRange || undefined}
              aria-pressed={isStart || isEnd}
              aria-label={d.ymd}
              onClick={() => handleDayClick(d.ymd)}
            >
              {d.dayOfMonth}
            </button>
          );
        })}
      </div>

      {!selectDayImmediately && <>
      {/* 底部两个开关：结束日期 + 包含时间 */}
      <div className={styles.toggles}>
        <button
          type="button"
          role="switch"
          aria-checked={hasEnd}
          className={styles.toggleRow}
          onClick={toggleHasEnd}
        >
          <span>结束日期</span>
          <span className={styles.switchTrack} data-on={hasEnd || undefined}>
            <span className={styles.switchThumb} />
          </span>
        </button>
        <button
          type="button"
          role="switch"
          aria-checked={includeTime}
          className={styles.toggleRow}
          onClick={toggleIncludeTime}
        >
          <span>包含时间</span>
          <span className={styles.switchTrack} data-on={includeTime || undefined}>
            <span className={styles.switchThumb} />
          </span>
        </button>
      </div>

      {/* 底部操作：清空 / 确定 */}
      <div className={styles.footer}>
        <button type="button" className={styles.clearBtn} onClick={clearValue}>
          清空
        </button>
        <button type="button" className={styles.confirmBtn} onClick={commitSave}>
          确定
        </button>
      </div>
      </>}
    </div>,
    document.body,
  );
}
