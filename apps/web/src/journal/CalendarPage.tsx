import { Button, IconButton, Select } from "@syno/ui";
import { useState } from "react";
import { EditIcon, SettingsIcon } from "../components/icons.tsx";
import { errText, type SpaceRow } from "../layout/shell/types.ts";
import { navigate, type Route } from "../router/router.ts";
import { monthGridRange, parseYmd, toLocalYmd } from "./calendar-utils.ts";
import { DaySummary, MonthGrid, MonthToolbar, useDiaryDates } from "./JournalCalendar.tsx";
import { useDayTaskActions } from "./DayTasks.tsx";
import { useDatedTasks, useJournalConfig, useJournalRange, type JournalActions } from "./useJournalData.ts";
import { useLegacyJournalMigration } from "./useLegacyJournalMigration.ts";
import styles from "./CalendarPage.module.css";

export default function CalendarPage({ token, route, spaces, onConfigure, ...actions }: JournalActions & {
  token: string;
  route: Extract<Route, { kind: "calendar" }>;
  spaces: SpaceRow[];
  onConfigure: () => void;
}) {
  const [showJournals, setShowJournals] = useState(true);
  const [showTasks, setShowTasks] = useState(true);
  const config = useJournalConfig(token);
  const { migrate, migrating } = useLegacyJournalMigration(token);
  const today = toLocalYmd();
  const anchor = route.date && parseYmd(route.date) ? route.date : today;
  const [displayMonth, setDisplayMonth] = useState(() => anchor.slice(0, 7));
  const date = parseYmd(`${displayMonth}-01`)!;
  const year = date.getFullYear();
  const month = date.getMonth();
  const { from, to } = monthGridRange(year, month);
  if (anchor < from || anchor > to) setDisplayMonth(anchor.slice(0, 7));
  const journals = useJournalRange(showJournals ? token : null, from, to, route.spaceId);
  const tasksInSpace = !route.spaceId || route.spaceId === config.data?.taskCollectionSpaceId;
  const taskConfig = showTasks && tasksInSpace ? config.data : undefined;
  const taskData = useDatedTasks(token, taskConfig, from, to);
  const taskActions = useDayTaskActions(token, taskConfig, taskData, actions);
  const byDate = useDiaryDates(journals.items);
  const openDay = (day: string) => actions.onOpenJournal(day,
    route.spaceId && route.spaceId !== config.data?.journalCollectionSpaceId ? { spaceId: route.spaceId } : undefined);
  const legacyCount = config.data?.legacyJournalCount ?? 0;
  const changeDate = (ymd: string) => {
    setDisplayMonth(ymd.slice(0, 7));
    navigate({ ...route, date: ymd });
  };

  return <div className={styles.page} data-testid="journal-calendar-page">
    <header className={styles.header}>
      <h1>日历</h1>
      <div className={styles.actions}>
        <Select label="空间筛选" size="sm" placeholder="全部空间" wrapperClassName={styles.spaceFilter} value={route.spaceId ?? ""}
          options={[{ value: "", label: "全部空间" }, ...spaces.map(({ id, name }) => ({ value: id, label: name }))]}
          onChange={(value) => navigate({ ...route, spaceId: String(value) || undefined })} />
        <Button variant="primary" size="sm" iconLeft={<EditIcon />} onClick={() => openDay(today)}>今日日记</Button>
        <IconButton size="sm" aria-label="日记、日历与任务设置" title="日记、日历与任务设置" onClick={onConfigure}><SettingsIcon /></IconButton>
      </div>
    </header>
    <div className={styles.toolbar}>
      <MonthToolbar date={date} onDate={changeDate} />
      <div className={styles.layers} role="group" aria-label="日历图层">
        <span className={styles.layerLabel}>显示</span>
        <Button size="sm" variant={showJournals ? "secondary" : "ghost"} aria-pressed={showJournals}
          iconLeft={<span aria-hidden className={styles.journalDot} />} onClick={() => setShowJournals(!showJournals)}>日记</Button>
        <Button size="sm" variant={showTasks ? "secondary" : "ghost"} aria-pressed={showTasks}
          iconLeft={<span aria-hidden className={styles.taskDot} />} onClick={() => { taskActions.open(null); setShowTasks(!showTasks); }}>任务</Button>
      </div>
    </div>
    {legacyCount > 0 && <div className={styles.migration}>
      <p>发现 {legacyCount} 篇旧版文件夹日记，迁入「日记」数据库后将不再占用侧边栏目录。</p>
      <Button size="sm" loading={migrating} onClick={() => void migrate()}>一键迁入日记库</Button>
    </div>}
    {Boolean(config.error) && <p className={styles.error} role="alert">{errText(config.error)} <Button variant="ghost" size="sm" onClick={() => void config.refresh()}>重试</Button></p>}
    {Boolean(journals.error) && <p className={styles.error} role="alert">{errText(journals.error)} <Button variant="ghost" size="sm" onClick={() => void journals.refresh()}>重试</Button></p>}
    <div className={styles.monthLayout}>
      <div className={styles.month}>
        <MonthGrid month={date} selected={anchor} config={config.data} journals={byDate} tasks={taskData} actions={taskActions}
          showJournals={showJournals} showTasks={showTasks} onOpenJournal={openDay} onSelect={(day) => navigate({ ...route, date: day }, { replace: true })} />
      </div>
      <aside className={styles.side}>
        <DaySummary date={anchor} journals={byDate} onOpenJournal={openDay} tasks={taskData} actions={taskActions}
          showJournals={showJournals} showTasks={showTasks} />
      </aside>
    </div>
    {taskActions.peek}
  </div>;
}
