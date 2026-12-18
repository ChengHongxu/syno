import { Button } from "@syno/ui";
import { useId, useState } from "react";
import { errText } from "../layout/shell/types.ts";
import { usePeekExclusion } from "../editor/collection/usePeekExclusion.ts";
import { AppLink } from "../router/AppLink.tsx";
import { addDaysYmd, parseYmd } from "./calendar-utils.ts";
import { DayTasks, useDayTaskActions } from "./DayTasks.tsx";
import { useDatedTasks, useJournalConfig, type JournalActions } from "./useJournalData.ts";
import styles from "./JournalContextBar.module.css";

interface JournalNavigationProps {
  date: string;
  spaceId?: string;
  target?: Parameters<JournalActions["onOpenJournal"]>[1];
  onOpenJournal: JournalActions["onOpenJournal"];
}

export function JournalNavigation({ date, spaceId, target, onOpenJournal }: JournalNavigationProps) {
  const previous = addDaysYmd(date, -1);
  const next = addDaysYmd(date, 1);
  return <nav className={styles.navigation} aria-label="日记导航" data-testid="journal-navigation">
    <Button type="button" variant="ghost" size="sm" disabled={!parseYmd(previous)} onClick={() => onOpenJournal(previous, target)}>‹ 前一天</Button>
    <Button type="button" variant="ghost" size="sm" disabled={!parseYmd(next)} onClick={() => onOpenJournal(next, target)}>后一天 ›</Button>
    <AppLink to={{ kind: "calendar", date, spaceId }} className={styles.link}>前往日历</AppLink>
  </nav>;
}

interface JournalDueTasksProps extends JournalActions {
  token: string;
  date: string;
  peekCloseSignal?: number;
  onPeekChange?: (open: boolean) => void;
}

export function JournalDueTasks({ token, date, peekCloseSignal, onPeekChange, ...actions }: JournalDueTasksProps) {
  const id = useId();
  const [expanded, setExpanded] = useState(false);
  const config = useJournalConfig(token);
  const data = useDatedTasks(token, config.data, date, date);
  const taskActions = useDayTaskActions(token, config.data, data, actions);
  const rows = data.byDate.get(date) ?? [];
  const incomplete = rows.filter((record) => !data.isComplete(record)).length;
  const error = config.error ?? data.error;
  usePeekExclusion({ peekOpen: Boolean(taskActions.peek), onPeekChange, peekCloseSignal, closePeek: () => taskActions.open(null) });

  return <>
    {(rows.length > 0 || Boolean(error)) && <div className={styles.tasks} data-testid="journal-due-tasks">
      <Button type="button" variant="ghost" size="sm" aria-expanded={expanded} aria-controls={expanded ? id : undefined}
        onClick={() => setExpanded(!expanded)}>
        当日到期任务 · {error ? "加载失败" : `${incomplete} 项未完成`} <span aria-hidden>{expanded ? "▾" : "▸"}</span>
      </Button>
      {expanded && <div id={id}>
        {config.error ? <div className={styles.error} role="alert">
          无法读取到期任务：{errText(config.error)} <Button variant="ghost" size="sm"
            onClick={() => void config.refresh({ fresh: true })}>重试</Button>
        </div> : <DayTasks date={date} rows={rows} data={data} actions={taskActions} showEmpty={false} />}
      </div>}
    </div>}
    {taskActions.peek}
  </>;
}

export default function JournalContextBar({ spaceId, ...props }: JournalDueTasksProps & { spaceId?: string }) {
  const { data } = useJournalConfig(props.token);
  const defaultSpace = data?.journalCollectionSpaceId ?? data?.journalSpaceId;
  const target = spaceId && spaceId !== defaultSpace ? { spaceId } : undefined;
  return <div className={styles.context} data-testid="journal-context-bar">
    <JournalNavigation date={props.date} spaceId={spaceId} target={target} onOpenJournal={props.onOpenJournal} />
    <JournalDueTasks {...props} />
  </div>;
}
