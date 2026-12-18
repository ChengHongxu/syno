import { Button } from "@syno/ui";
import { useLayoutEffect } from "react";
import { LoadingSkeleton } from "../components/LoadingSkeleton.tsx";
import { errText } from "../layout/shell/types.ts";
import { monthGridRange, parseYmd } from "./calendar-utils.ts";
import { useDayTaskActions } from "./DayTasks.tsx";
import { DaySummary, MonthGrid, MonthToolbar, useDiaryDates } from "./JournalCalendar.tsx";
import { useDatedTasks, useJournalConfig, useJournalRange, type JournalActions } from "./useJournalData.ts";
import styles from "./MiniCalendarPanel.module.css";

export default function MiniCalendarPanel({ token, onConfigure, selected, month: anchor, onSelect, onMonth, overPopover, onPeekChange, ...actions }: JournalActions & {
  token: string;
  selected: string;
  month: string;
  onSelect: (date: string) => void;
  onMonth: (date: string) => void;
  onConfigure: () => void;
  overPopover: boolean;
  onPeekChange: (open: boolean) => void;
}) {
  const month = parseYmd(anchor) ?? new Date();
  const { from, to } = monthGridRange(month.getFullYear(), month.getMonth());
  const config = useJournalConfig(token);
  // The first query snapshot can arrive before the subscription sets loading.
  const awaitingConfig = !config.data && !config.error;
  const diaryData = useJournalRange(token, from, to, undefined, true);
  const taskData = useDatedTasks(token, config.data, from, to);
  const taskActions = useDayTaskActions(token, config.data, taskData, actions, overPopover);
  const peekOpen = Boolean(taskActions.peek);
  useLayoutEffect(() => {
    onPeekChange(peekOpen);
    return () => onPeekChange(false);
  }, [onPeekChange, peekOpen]);
  const byDate = useDiaryDates(diaryData.items);
  return <div className={styles.panel}>
    <MonthToolbar date={month} compact onDate={onMonth} onConfigure={onConfigure} />
    {awaitingConfig ? <div className={styles.gridSkeleton}><LoadingSkeleton label="正在加载月历配置…" rows={6} /></div>
      : <MonthGrid month={month} selected={selected} config={config.data} journals={byDate} tasks={taskData} actions={taskActions}
        compact onSelect={onSelect} onOpenJournal={actions.onOpenJournal} />}
    {Boolean(config.error) && <p className={styles.error} role="alert">{errText(config.error)} <Button size="sm" variant="ghost" onClick={() => void config.refresh()}>重试</Button></p>}
    <DaySummary key={selected} date={selected} journals={byDate} journalError={diaryData.error} tasks={taskData} actions={taskActions}
      onOpenJournal={actions.onOpenJournal} hasTaskBoard={Boolean(config.data?.taskCollectionId)} compact />
    {taskActions.peek}
  </div>;
}
