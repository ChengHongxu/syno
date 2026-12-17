import { Button, Modal } from "@syno/ui";
import { useState } from "react";
import { errText } from "../layout/shell/types.ts";
import { monthGridRange, parseYmd, toLocalYmd } from "./calendar-utils.ts";
import { useDayTaskActions } from "./DayTasks.tsx";
import { DaySummary, MonthGrid, MonthToolbar, useDiaryDates } from "./JournalCalendar.tsx";
import { useDatedTasks, useJournalConfig, useJournalRange, type JournalActions } from "./useJournalData.ts";
import styles from "./MiniCalendarPanel.module.css";

export default function MiniCalendarPanel({ token, onConfigure, onCollapse, popup, ...actions }: JournalActions & {
  token: string;
  onConfigure: () => void;
  onCollapse: () => void;
  popup?: boolean;
}) {
  const [selected, setSelected] = useState(toLocalYmd);
  const [anchor, setAnchor] = useState(selected);
  const month = parseYmd(anchor) ?? new Date();
  const { from, to } = monthGridRange(month.getFullYear(), month.getMonth());
  const config = useJournalConfig(token);
  const diaryData = useJournalRange(token, from, to);
  const taskData = useDatedTasks(token, config.data, from, to);
  const taskActions = useDayTaskActions(token, config.data, taskData, actions, popup);
  const byDate = useDiaryDates(diaryData.items);
  const panel = <section className={styles.panel} aria-label="迷你月历">
    <MonthToolbar date={month} compact onDate={(date) => { setAnchor(date); setSelected(date); }}
      onConfigure={onConfigure} onCollapse={popup ? undefined : onCollapse} />
    {Boolean(config.error) && <p className={styles.error} role="alert">{errText(config.error)} <Button size="sm" variant="ghost" onClick={() => void config.refresh()}>重试</Button></p>}
    <MonthGrid month={month} selected={selected} config={config.data} journals={byDate} tasks={taskData} actions={taskActions}
      compact onSelect={setSelected} onOpenJournal={actions.onOpenJournal} />
    <DaySummary date={selected} journals={byDate} journalError={diaryData.error} tasks={taskData} actions={taskActions}
      onOpenJournal={actions.onOpenJournal} compact />
  </section>;
  const content = <>{panel}{taskActions.peek}</>;
  return popup ? <Modal open title="日历" size="sm" onClose={onCollapse}>{content}</Modal> : content;
}
