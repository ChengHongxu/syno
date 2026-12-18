import { Button } from "@syno/ui";
import { useState } from "react";
import { errText } from "../layout/shell/types.ts";
import { CalendarIcon } from "../components/icons.tsx";
import { DatePickerPopover } from "../editor/collection/DatePickerPopover.tsx";
import { usePeekExclusion } from "../editor/collection/usePeekExclusion.ts";
import { AppLink } from "../router/AppLink.tsx";
import { addDaysYmd, WEEKDAYS } from "./calendar-utils.ts";
import { DayTasks, useDayTaskActions } from "./DayTasks.tsx";
import { useDatedTasks, useJournalConfig, type JournalActions } from "./useJournalData.ts";
import styles from "./JournalContextBar.module.css";

export default function JournalContextBar({ token, date, weekday, spaceId, collectionId, peekCloseSignal, onPeekChange, ...actions }: JournalActions & {
  token: string;
  date: string;
  weekday: number;
  spaceId?: string;
  collectionId?: string;
  peekCloseSignal?: number;
  onPeekChange?: (open: boolean) => void;
}) {
  const [picker, setPicker] = useState<DOMRect | null>(null);
  const [expanded, setExpanded] = useState(false);
  const config = useJournalConfig(token);
  const data = useDatedTasks(token, config.data, date, date);
  const taskActions = useDayTaskActions(token, config.data, data, actions);
  const rows = data.byDate.get(date);
  const incomplete = rows?.filter((record) => !data.isComplete(record)).length;
  const error = config.error ?? data.error;
  const label = `${date} 周${WEEKDAYS[(weekday + 6) % 7]}`;
  const defaultSpace = config.data?.journalCollectionSpaceId ?? config.data?.journalSpaceId;
  const target = collectionId ? { collectionId } : spaceId && spaceId !== defaultSpace ? { spaceId } : undefined;
  const open = (day: string) => actions.onOpenJournal(day, target);
  const previous = addDaysYmd(date, -1);
  const next = addDaysYmd(date, 1);
  usePeekExclusion({ peekOpen: Boolean(taskActions.peek), onPeekChange, peekCloseSignal, closePeek: () => taskActions.open(null) });

  return <section className={styles.context} aria-label="日记导航" data-testid="journal-context-bar">
    <nav className={styles.navigation} aria-label="日记日期">
      <Button type="button" variant="ghost" size="sm" disabled={previous.length !== 10} onClick={() => open(previous)}>‹ 前一天</Button>
      <Button type="button" variant="ghost" size="sm" iconLeft={<CalendarIcon size={16} />} aria-expanded={Boolean(picker)}
        aria-haspopup="dialog" onClick={(event) => setPicker(picker ? null : event.currentTarget.getBoundingClientRect())}>{label}</Button>
      <Button type="button" variant="ghost" size="sm" disabled={next.length !== 10} onClick={() => open(next)}>后一天 ›</Button>
      <AppLink to={{ kind: "calendar", date, spaceId }} className={styles.link}>前往日历</AppLink>
    </nav>
    {picker && <DatePickerPopover value={date} label="日记" anchor={picker} selectDayImmediately
      onClose={() => setPicker(null)} onSave={(value) => { if (typeof value === "string" && value !== date) open(value); }} />}
    {error ? <div className={styles.tasks} role="alert">
      无法读取到期任务：{errText(error)} <Button variant="ghost" size="sm"
        onClick={() => void (config.error ? config : data).refresh({ fresh: true })}>重试</Button>
    </div> : rows?.length ? <div className={styles.tasks}>
      <Button type="button" variant="ghost" size="sm" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        当日到期任务 · {incomplete} 项未完成 <span aria-hidden>{expanded ? "▾" : "▸"}</span>
      </Button>
      {expanded && <DayTasks date={date} rows={rows} data={data} actions={taskActions} showEmpty={false} />}
    </div> : null}
    {taskActions.peek}
  </section>;
}
