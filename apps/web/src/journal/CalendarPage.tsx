import { Badge, Button, IconButton, Select, Tabs, Tag } from "@syno/ui";
import { useState } from "react";
import { EditIcon, SettingsIcon } from "../components/icons.tsx";
import { errText, type SpaceRow } from "../layout/shell/types.ts";
import { UNTITLED_PAGE_LABEL } from "../lib/domain-labels.ts";
import { resolveTagColor } from "../lib/tags.ts";
import { useWorkspaceTags } from "../lib/useWorkspaceTags.ts";
import { AppLink } from "../router/AppLink.tsx";
import { navigate, type Route } from "../router/router.ts";
import { monthDate, monthGridRange, parseYmd, toLocalYmd, type JournalListItem } from "./calendar-utils.ts";
import { DaySummary, MonthGrid, MonthToolbar, useDiaryDates } from "./JournalCalendar.tsx";
import { useDayTaskActions } from "./DayTasks.tsx";
import { useDatedTasks, useJournalConfig, useJournalRange, type JournalActions } from "./useJournalData.ts";
import { useLegacyJournalMigration } from "./useLegacyJournalMigration.ts";
import styles from "./CalendarPage.module.css";

const VIEWS = [{ value: "month", label: "月历" }, { value: "stream", label: "日记流" }] as const;

function JournalStream({ items, token }: { items: JournalListItem[]; token: string }) {
  const { colors } = useWorkspaceTags(items.some(({ tags }) => tags.length) ? token : null);
  if (!items.length) return <p className={styles.message}>这个月还没有日记</p>;
  return <ul className={styles.stream}>
    {[...items].reverse().map((item) => <li key={item.id}>
      <AppLink to={{ kind: "page", nodeId: item.id, spaceId: item.spaceId }} className={styles.card}>
        <div className={styles.cardMeta}><time dateTime={item.journalDate}>{item.journalDate}</time><Badge>{item.spaceName}</Badge></div>
        <strong>{item.title.trim() || UNTITLED_PAGE_LABEL}</strong>
        {item.excerpt && <p>{item.excerpt}</p>}
        {!!item.tags.length && <div className={styles.cardMeta}>{item.tags.map((tag) => <Tag key={tag} size="sm" color={resolveTagColor(tag, colors)}>{tag}</Tag>)}</div>}
      </AppLink>
    </li>)}
  </ul>;
}

export default function CalendarPage({ token, route, spaces, onConfigure, ...actions }: JournalActions & {
  token: string;
  route: Extract<Route, { kind: "calendar" }>;
  spaces: SpaceRow[];
  onConfigure: () => void;
}) {
  const [view, setView] = useState<(typeof VIEWS)[number]["value"]>("month");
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
  const monthStart = `${displayMonth}-01`;
  const monthEnd = monthDate(year, month + 1, 0);
  const journals = useJournalRange(view === "stream" || showJournals ? token : null, view === "stream" ? monthStart : from, view === "stream" ? monthEnd : to,
    route.spaceId, view === "stream");
  const tasksInSpace = !route.spaceId || route.spaceId === config.data?.taskCollectionSpaceId;
  const taskConfig = view === "month" && showTasks && tasksInSpace ? config.data : undefined;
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
      <div className={styles.actions}>
        {view === "month" && <div className={styles.layers} role="group" aria-label="日历图层">
          <Button size="sm" variant={showJournals ? "secondary" : "ghost"} aria-pressed={showJournals}
            iconLeft={<span aria-hidden className={styles.journalDot} />} onClick={() => setShowJournals(!showJournals)}>日记</Button>
          <Button size="sm" variant={showTasks ? "secondary" : "ghost"} aria-pressed={showTasks}
            iconLeft={<span aria-hidden className={styles.taskDot} />} onClick={() => { taskActions.open(null); setShowTasks(!showTasks); }}>任务</Button>
        </div>}
        <Tabs aria-label="日历视图" value={view} options={VIEWS} onChange={setView} />
      </div>
    </div>
    {legacyCount > 0 && <div className={styles.migration}>
      <p>发现 {legacyCount} 篇旧版文件夹日记，迁入「日记」数据库后将不再占用侧边栏目录。</p>
      <Button size="sm" loading={migrating} onClick={() => void migrate()}>一键迁入日记库</Button>
    </div>}
    {Boolean(config.error) && <p className={styles.error} role="alert">{errText(config.error)} <Button variant="ghost" size="sm" onClick={() => void config.refresh()}>重试</Button></p>}
    {Boolean(journals.error) && <p className={styles.error} role="alert">{errText(journals.error)} <Button variant="ghost" size="sm" onClick={() => void journals.refresh()}>重试</Button></p>}
    {view === "stream" ? (
      journals.loading && !journals.data ? <p className={styles.message} role="status">正在加载日记…</p> : <JournalStream items={journals.items} token={token} />
    ) : <div className={styles.monthLayout}>
      <div className={styles.month}>
        <MonthGrid month={date} selected={anchor} config={config.data} journals={byDate} tasks={taskData} actions={taskActions}
          showJournals={showJournals} showTasks={showTasks} onOpenJournal={openDay} onSelect={(day) => navigate({ ...route, date: day }, { replace: true })} />
      </div>
      <aside className={styles.side}>
        <DaySummary date={anchor} journals={byDate} onOpenJournal={openDay} tasks={taskData} actions={taskActions}
          showJournals={showJournals} showTasks={showTasks} />
      </aside>
    </div>}
    {taskActions.peek}
  </div>;
}
