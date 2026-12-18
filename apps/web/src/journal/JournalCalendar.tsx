import { Button, IconButton, Select } from "@syno/ui";
import { useMemo, useRef, useState } from "react";
import { CalendarIcon, SettingsIcon, Svg } from "../components/icons.tsx";
import type { RecordRow } from "../editor/collection/RecordPeek.tsx";
import { recordDisplayTitle } from "../editor/collection/optionUtils.ts";
import { errText } from "../layout/shell/types.ts";
import { UNTITLED_PAGE_LABEL } from "../lib/domain-labels.ts";
import { AppLink } from "../router/AppLink.tsx";
import { buildMonthGrid, monthDate, parseYmd, toLocalYmd, WEEKDAYS, type JournalConfigView, type JournalListItem } from "./calendar-utils.ts";
import { formatLunarDay, getSolarTerm } from "./lunar.ts";
import { DayTasks, type DayTaskActions } from "./DayTasks.tsx";
import type { DatedTasks, OpenJournal } from "./useJournalData.ts";
import styles from "./JournalCalendar.module.css";

const EMPTY_TASKS: RecordRow[] = [];
const EMPTY_JOURNALS: JournalListItem[] = [];
const taskDragType = "application/x-syno-calendar-task";
const monthOptions = Array.from({ length: 12 }, (_, i) => ({ value: String(i), label: `${i + 1}月` }));

function MonthArrow({ next }: { next?: boolean }) {
  return <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5"
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={next ? "m9 6 6 6-6 6" : "m15 6-6 6 6 6"} /></svg>;
}

export function MonthToolbar({ date, onDate, compact, onConfigure }: {
  date: Date;
  onDate: (ymd: string) => void;
  compact?: boolean;
  onConfigure?: () => void;
}) {
  const year = date.getFullYear();
  const month = date.getMonth();
  const years = useMemo(() => Array.from({ length: 201 }, (_, i) => ({ value: String(i + 1900), label: `${i + 1900}年` })), []);
  const yearOptions = year < 1900 || year > 2100 ? [...years, { value: String(year), label: `${year}年` }] : years;
  return <div className={styles.monthToolbar} data-compact={compact || undefined}>
    <div className={styles.monthPickers}>
      <Select label="年" wrapperClassName={styles.monthPicker} size="sm" value={String(year)} options={yearOptions}
        onChange={(value) => onDate(monthDate(Number(value), month))} />
      <Select label="月" wrapperClassName={styles.monthPicker} size="sm" value={String(month)} options={monthOptions}
        onChange={(value) => onDate(monthDate(year, Number(value)))} />
    </div>
    <div className={styles.toolbarActions}>
      <IconButton size="sm" aria-label="上一月" title="上一月" onClick={() => onDate(monthDate(year, month - 1))}><MonthArrow /></IconButton>
      <Button variant="ghost" size="sm" aria-label="回到今天" onClick={() => onDate(toLocalYmd())}>{compact ? "今" : "今天"}</Button>
      <IconButton size="sm" aria-label="下一月" title="下一月" onClick={() => onDate(monthDate(year, month + 1))}><MonthArrow next /></IconButton>
      {onConfigure && <IconButton size="sm" title="日记、日历与任务设置" aria-label="日记、日历与任务设置" onClick={onConfigure}><SettingsIcon /></IconButton>}
    </div>
  </div>;
}

export function useDiaryDates(items: JournalListItem[]) {
  return useMemo(() => {
    const byDate = new Map<string, JournalListItem[]>();
    for (const diary of items) {
      const day = byDate.get(diary.journalDate);
      if (day) day.push(diary);
      else byDate.set(diary.journalDate, [diary]);
    }
    return byDate;
  }, [items]);
}

function JournalLink({ item }: { item: JournalListItem }) {
  const title = item.title.trim() || UNTITLED_PAGE_LABEL;
  return <AppLink to={{ kind: "page", nodeId: item.id, spaceId: item.spaceId }} className={styles.journalEntry} title={`${item.spaceName} · ${title}`}>{title}</AppLink>;
}

export function MonthGrid({ month, selected, config, journals, tasks, compact, onSelect, onOpenJournal, actions, showJournals = true, showTasks = true }: {
  month: Date;
  selected: string;
  config?: JournalConfigView;
  journals: ReturnType<typeof useDiaryDates>;
  tasks: DatedTasks;
  compact?: boolean;
  onSelect: (ymd: string) => void;
  onOpenJournal: OpenJournal;
  actions: DayTaskActions;
  showJournals?: boolean;
  showTasks?: boolean;
}) {
  const [dragDate, setDragDate] = useState<string>();
  const [dragged, setDragged] = useState<string>();
  const firstClickDayRef = useRef<string | undefined>(undefined);
  const today = toLocalYmd();
  const year = month.getFullYear();
  const monthIndex = month.getMonth();
  const weeks = useMemo(() => buildMonthGrid(year, monthIndex, today), [year, monthIndex, today]);
  const showWeeks = config?.calendarShowWeekNumbers ?? true;
  const lunar = config?.calendarShowLunar ?? true;
  return <div className={styles.grid} data-weeks={showWeeks || undefined} data-compact={compact || undefined} aria-label={`${year}年${monthIndex + 1}月`}>
    {showWeeks && <span className={styles.weekDay}>周</span>}
    {WEEKDAYS.map((day) => <span key={day} className={styles.weekDay}>{day}</span>)}
    {weeks.map(({ week, days }) => <div className={styles.week} key={days[0]?.ymd}>
      {showWeeks && <span className={styles.weekNumber} title={`第 ${week} 周`}>{week}</span>}
      {days.map(({ ymd, dayOfMonth, outside, isToday }) => {
        const diaries = journals.get(ymd) ?? EMPTY_JOURNALS;
        const records = tasks.byDate.get(ymd) ?? EMPTY_TASKS;
        const sublabel = lunar ? getSolarTerm(ymd) || formatLunarDay(ymd) : "";
        const journalLabel = showJournals ? `，${diaries.length} 篇日记` : "";
        const taskLabel = showTasks && (!compact || config?.taskCollectionId) ? `，${records.length} 项到期任务` : "";
        const label = `${ymd}${sublabel ? `，${sublabel}` : ""}${journalLabel}${taskLabel}`;
        return <div key={ymd} className={styles.day} data-day={ymd} data-outside={outside || undefined}
          data-selected={ymd === selected || undefined} data-over={dragDate === ymd || undefined}
          onClick={(event) => {
            if (event.detail === 1) firstClickDayRef.current = ymd;
          }}
          onDoubleClick={(event) => {
            if (event.detail > 0 && firstClickDayRef.current !== ymd) return;
            if (event.target instanceof Element && event.target.closest("a, [data-task-item]")) return;
            onOpenJournal(ymd);
          }}
          onDragOver={!compact && dragged ? (event) => {
            if (!event.dataTransfer.types.includes(taskDragType)) return;
            event.preventDefault();
            event.dataTransfer.dropEffect = "move";
            setDragDate(ymd);
          } : undefined}
          onDragLeave={(event) => {
            if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setDragDate(undefined);
          }}
          onDrop={!compact && dragged ? (event) => {
            if (event.dataTransfer.getData(taskDragType) !== dragged) return;
            event.preventDefault();
            if (!records.some(({ id }) => id === dragged)) actions.move(dragged, ymd);
            setDragDate(undefined);
            setDragged(undefined);
          } : undefined}>
          <button type="button" className={styles.dayButton} aria-label={label} title={label} aria-pressed={ymd === selected}
            aria-current={isToday ? "date" : undefined} onClick={() => onSelect(ymd)}>
            <span className={styles.dayNumber}>{dayOfMonth}</span>
            {lunar && <span className={styles.lunar}>{sublabel}</span>}
            <span className={styles.dots} aria-hidden="true">
              {diaries.length > 0 && <span className={styles.journalDot} />}
              {records.length > 0 && <span className={styles.taskDot} />}
            </span>
          </button>
          {!compact && <div className={styles.entries}>
            {diaries.slice(0, 1).map((diary) => <JournalLink key={diary.id} item={diary} />)}
            {records.slice(0, 2).map((record) => <button type="button" key={record.id} data-task-item
              className={styles.taskEntry} title={recordDisplayTitle(record)} data-done={tasks.isComplete(record) || undefined}
              draggable={!actions.busy(record.id)} onDragStart={(event) => {
                event.dataTransfer.setData(taskDragType, record.id);
                event.dataTransfer.effectAllowed = "move";
                setDragged(record.id);
              }} onDragEnd={() => { setDragged(undefined); setDragDate(undefined); }} onClick={() => actions.open(record)}>
              {recordDisplayTitle(record)}
            </button>)}
            {diaries.length + records.length > Math.min(diaries.length, 1) + Math.min(records.length, 2) && (
              <button className={styles.more} type="button" onClick={() => onSelect(ymd)}>查看当天</button>
            )}
          </div>}
        </div>;
      })}
    </div>)}
  </div>;
}

export function DaySummary({ date, journals, journalError, onOpenJournal, tasks, actions, hasTaskBoard, compact, showJournals = true, showTasks = true }: {
  date: string;
  journals: ReturnType<typeof useDiaryDates>;
  journalError?: unknown;
  onOpenJournal: OpenJournal;
  tasks: DatedTasks;
  actions: DayTaskActions;
  showJournals?: boolean;
  showTasks?: boolean;
  hasTaskBoard?: boolean;
  compact?: boolean;
}) {
  const diaries = journals.get(date) ?? EMPTY_JOURNALS;
  const entries = tasks.byDate.get(date) ?? EMPTY_TASKS;
  const day = parseYmd(date);
  const taskHeading = !compact || entries.length > 0;
  return <section className={styles.summary} data-compact={compact || undefined} aria-label="当日摘要">
    <h2>{day ? `${day.getMonth() + 1}月${day.getDate()}日 周${WEEKDAYS[(day.getDay() + 6) % 7]}` : date}</h2>
    {Boolean(journalError) && <p className={styles.error} role="alert">{errText(journalError)}</p>}
    {showJournals && (diaries.length ? <div className={styles.journalList}>{diaries.map((item) => (
      <AppLink to={{ kind: "page", nodeId: item.id, spaceId: item.spaceId }} className={styles.journalCard} key={item.id}>
        <CalendarIcon />
        <span className={styles.journalDetails}>
          <strong>{item.title.trim() || UNTITLED_PAGE_LABEL}</strong>
          <span>{item.spaceName}</span>
          {item.excerpt && <span className={styles.journalExcerpt}>{item.excerpt}</span>}
        </span>
        <Svg><path d="M5 12h14m-6-6 6 6-6 6" /></Svg>
      </AppLink>
    ))}</div> : <Button size="sm" variant="secondary" onClick={() => onOpenJournal(date)}>
      新建这天日记
    </Button>)}
    {showTasks && (!compact || hasTaskBoard) && <div className={styles.dueSection}>
      {taskHeading && <h3>到期任务</h3>}
      <DayTasks rows={entries} data={tasks} actions={actions} date={date} allowCreate={!compact}
        emptyLabel={compact ? "当日无到期任务" : undefined} />
    </div>}
  </section>;
}
