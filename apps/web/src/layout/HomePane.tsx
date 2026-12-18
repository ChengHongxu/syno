import { Button, DropdownMenu, MenuItem, MenuLabel, MenuSeparator, Modal } from "@syno/ui";
import { lazy, Suspense, useEffect, useMemo, useState } from "react";
import { TASK_STATUS_LABEL, type AgentTaskView } from "../agents/agent-tasks.ts";
import { LoadingSkeleton } from "../components/LoadingSkeleton.tsx";
import { AgentIcon, BoltIcon, CalendarIcon, CheckIcon, FileDocIcon, HistoryIcon, TableIcon } from "../components/icons.tsx";
import { formatLunarDay } from "../journal/lunar.ts";
import { toLocalYmd } from "../journal/local-date.ts";
import { useDailyTaskCount, useJournalConfig, useJournalRange, type JournalActions } from "../journal/useJournalData.ts";
import { getCachedPrincipalSelf, getPrincipalSelf } from "../lib/api.ts";
import { DISPATCH_TASK_LABEL, UNTITLED_PAGE_LABEL } from "../lib/domain-labels.ts";
import { formatRelativeTimeZh } from "../lib/page-identity.ts";
import type { InboxCounts } from "../proposals/ProposalInbox.tsx";
import { AppLink } from "../router/AppLink.tsx";
import { useWorkspacePresence } from "../state/presenceStore.ts";
import { useOpQuery } from "../state/queryStore.ts";
import { findDuplicateHomeCardTitles } from "./home-card-context.ts";
import { buildHomeLibrary, homeLibraryRows, type HomeLibraryView } from "./home-library.ts";
import { HOME_WIDGETS, readHomeWidgets, writeHomeWidgets } from "./home-widgets.ts";
import { InboxIcon, MoreIcon } from "./shell/icons.tsx";
import { pageRoute, toInboxCategory } from "./shell/routes.ts";
import { formatEditedFull, getAncestorIds, type NavNode, type SpaceRow } from "./shell/types.ts";
import styles from "./HomePane.module.css";

const HomeTaskBoard = lazy(() => import("../journal/HomeTaskBoard.tsx"));
const MiniCalendarPanel = lazy(() => import("../journal/MiniCalendarPanel.tsx"));

interface Props extends Pick<JournalActions, "onOpenJournal" | "onOpenRecord"> {
  onConfigureJournal: () => void;
  onDispatchTask: JournalActions["onDispatchAgent"];
  onOpenPages: () => void;
  token: string;
  spaceFilter: string | null;
  defaultSpaceId: string | null;
  spaces: SpaceRow[];
  nodes: NavNode[];
  nodesById: ReadonlyMap<string, NavNode>;
  inboxCounts: InboxCounts;
  creating: boolean;
  onCreateDoc: (spaceId: string) => void;
  onCreateCollection: (spaceId: string) => void;
  onOpenCapture: (spaceId: string | null) => void;
  onDispatchAgent: (spaceId: string | null) => void;
}

const RECENT_VIEWS = [
  { id: "recent", label: "最近", empty: "暂无最近编辑的页面" },
  { id: "favorites", label: "收藏", empty: "暂无收藏页面" },
] as const;
const EMPTY_NODES: NavNode[] = [];
const EMPTY_EXPANDED = new Set<string>();
const INBOX_QUEUE = [
  { tab: "proposals", key: "proposals", label: "待批提案" },
  { tab: "memories", key: "memoryCandidates", label: "待确认记忆" },
  { tab: "mentions", key: "mentions", label: "未读提及" },
  { tab: "stale", key: "stale", label: "过期知识" },
  { tab: "failedTasks", key: "failedTasks", label: "异常执行" },
] as const;
const WEEKDAY = new Intl.DateTimeFormat("zh-CN", { weekday: "short" });

function greetingPrefix(): string {
  const hour = new Date().getHours();
  if (hour < 6) return "夜深了";
  if (hour < 12) return "早上好";
  if (hour < 14) return "中午好";
  if (hour < 18) return "下午好";
  return "晚上好";
}

function Greeting({ token }: { token: string }) {
  const [self, setSelf] = useState(() => getCachedPrincipalSelf(token));
  useEffect(() => {
    let live = true;
    void getPrincipalSelf(token).then((principal) => { if (live) setSelf(principal); }).catch(() => {});
    return () => { live = false; };
  }, [token]);
  const name = self?.displayName || self?.handle;
  return <h1 className={styles.greeting} data-testid="home-greeting">{greetingPrefix()}{name ? `，${name}` : ""}</h1>;
}

function Today({ token, nodesById, onOpenJournal, onOpenCalendar }:
  Pick<Props, "token" | "nodesById" | "onOpenJournal"> & { onOpenCalendar: () => void }) {
  const current = new Date();
  const today = toLocalYmd(current);
  const config = useJournalConfig(token).data;
  const { items, loading } = useJournalRange(token, today, today);
  const count = useDailyTaskCount(token, config, today);
  const journalSpaceId = config?.journalSpaceId;
  const journalParentId = config?.journalParentId;
  const journal = journalSpaceId ? items.find(({ spaceId, parentId }) => {
    if (spaceId !== journalSpaceId) return false;
    return !journalParentId || parentId === journalParentId || (parentId && getAncestorIds(nodesById, parentId).includes(journalParentId));
  }) : undefined;
  const title = journal && (journal.title.trim() || UNTITLED_PAGE_LABEL);
  const journalStatus = title ?? (journalSpaceId && loading ? "正在读取日记…"
    : journalSpaceId && !journalParentId ? "记录今天" : "记录或打开今日日记");
  const lunar = (config?.calendarShowLunar ?? true) ? formatLunarDay(today, true) : "";
  return <section className={styles.section} aria-labelledby="home-today-title" data-testid="home-today">
    <h2 id="home-today-title" className={styles.sectionTitle}><CalendarIcon /> 今日</h2>
    <div className={`${styles.surface} ${styles.todayCard}`}>
      <div className={styles.todayInfo}>
        <time dateTime={today} className={styles.todayDate}>
          {current.getMonth() + 1}月{current.getDate()}日 {WEEKDAY.format(current)}{lunar && ` · ${lunar}`}
        </time>
        <div className={styles.todayStatus}>
          <span className={styles.todayJournal} title={title}>{journalStatus}</span>
          {count > 0 && <AppLink to={{ kind: "tasks" }} className={styles.pill}>今日到期 {count} 项</AppLink>}
        </div>
      </div>
      <div className={styles.actions}>
        <Button variant="secondary" size="sm" aria-label={journal ? "打开今日日记" : undefined}
          onClick={() => onOpenJournal(today)}>今日日记</Button>
        <Button variant="ghost" size="sm" aria-haspopup="dialog" onClick={onOpenCalendar}>日历</Button>
      </div>
    </div>
  </section>;
}

function RecentPages({ token, spaceFilter, defaultSpaceId, nodes, spaceNames, onOpenPages }:
  Pick<Props, "token" | "spaceFilter" | "defaultSpaceId" | "nodes" | "onOpenPages"> & { spaceNames: ReadonlyMap<string, string> }) {
  const [view, setView] = useState<Exclude<HomeLibraryView, "all">>("recent");
  // Excerpts distinguish blank untitled pages from untitled pages with content.
  const { data, error } = useOpQuery<{ nodes: NavNode[] }>("node.list", {
    ...(spaceFilter ? { spaceId: spaceFilter } : {}), sortBy: "updatedAt", limit: 40,
    excludeTypes: ["record"], includeExcerpt: true,
  }, view === "recent" ? token : null);
  const library = useMemo(() => buildHomeLibrary(nodes, data?.nodes ?? EMPTY_NODES, spaceNames, defaultSpaceId),
    [nodes, data, spaceNames, defaultSpaceId]);
  const rows = useMemo(() => homeLibraryRows(library, { view, spaceId: spaceFilter, query: "", expanded: EMPTY_EXPANDED }),
    [library, view, spaceFilter]);
  const duplicateTitles = findDuplicateHomeCardTitles(rows.map(({ title }) => title));
  return <section className={styles.section} data-testid="home-recent" aria-labelledby="home-recent-title">
    <div className={styles.sectionHeader}>
      <div className={styles.actions}>
        <h2 id="home-recent-title" className={styles.sectionTitle}><HistoryIcon /> 最近编辑</h2>
        <div className={styles.actions} role="group" aria-label="最近编辑视图">
          {RECENT_VIEWS.map(({ id, label }) => <Button key={id} size="sm" variant="ghost" className={styles.viewButton}
            aria-pressed={view === id} onClick={() => setView(id)}>{label}</Button>)}
        </div>
      </div>
      <Button size="sm" variant="ghost" data-testid="home-open-all-pages" onClick={onOpenPages}>快速跳转</Button>
    </div>
    {rows.length > 0 ? <ul className={styles.cardStrip} data-scroll-x="true">
      {rows.map(({ node, title, parentPath }) => {
        const space = node.spaceId ? spaceNames.get(node.spaceId) : undefined;
        const context = duplicateTitles.has(title) ? [space, parentPath, title].filter(Boolean).join(" / ") : title;
        return <li className={styles.cardItem} key={node.id}>
          <AppLink to={pageRoute(node)} className={styles.docCard} data-home-node-id={node.id} title={context}>
            <span className={styles.cardIcon}>{node.type === "collection" ? <TableIcon /> : <FileDocIcon />}</span>
            <span className={styles.cardTitle}>{title}</span>
            <span className={styles.cardMeta}>
              {node.updatedAt && <time dateTime={node.updatedAt} title={formatEditedFull(node.updatedAt)}>{formatRelativeTimeZh(node.updatedAt)}</time>}
              {space && <span title={space}>{space}</span>}
            </span>
          </AppLink>
        </li>;
      })}
    </ul> : data || error || nodes.length || view === "favorites"
      ? <p className={styles.empty} role="status">{RECENT_VIEWS.find(({ id }) => id === view)?.empty}</p>
      : <LoadingSkeleton variant="cards" label="正在加载页面…" />}
  </section>;
}

function ActionQueue({ counts }: { counts: InboxCounts }) {
  return <section className={styles.section} data-testid="home-action-queue" aria-labelledby="home-queue-title">
    <h2 id="home-queue-title" className={styles.sectionTitle}><InboxIcon /> 待我处理</h2>
    <div className={`${styles.surface} ${styles.queue}`}>
      <div className={styles.actions}>
        {INBOX_QUEUE.map(({ tab, key, label }) => {
          const count = counts[key] ?? 0;
          return count > 0 && <AppLink key={tab} to={{ kind: "inbox", category: toInboxCategory(tab) }}
            className={styles.pill} data-testid={`home-open-inbox-${tab}`}>{label} {count}</AppLink>;
        })}
      </div>
      <AppLink to={{ kind: "inbox" }} className={styles.sectionLink}>打开收件箱 <span aria-hidden>→</span></AppLink>
    </div>
  </section>;
}

function AgentActivity({ token, onDispatch }: { token: string; onDispatch: () => void }) {
  const { data: agents } = useOpQuery<{ principals: Array<{ id: string }> }>("principal.list", { kind: "agent" }, token);
  const { data } = useOpQuery<{ tasks: AgentTaskView[] }>("agent.listTasks", { limit: 5 }, token);
  const presence = useWorkspacePresence(token);
  const roster = useMemo(() => agents && new Set(agents.principals.map(({ id }) => id)), [agents]);
  const online = presence.filter(({ kind, principalId }) => kind === "agent" && (!roster || roster.has(principalId)));
  return <section className={styles.section} data-testid="home-agent-activity" aria-labelledby="home-agent-title">
    <div className={styles.sectionHeader}>
      <h2 id="home-agent-title" className={styles.sectionTitle}><AgentIcon /> Agent 动态</h2>
      <div className={styles.actions}>
        <Button size="sm" variant="ghost" onClick={onDispatch} data-testid="home-agent-activity-dispatch">{DISPATCH_TASK_LABEL}</Button>
        <AppLink to={{ kind: "agents" }} className={styles.sectionLink} data-testid="home-open-agents">查看 Agents <span aria-hidden>→</span></AppLink>
      </div>
    </div>
    <div className={`${styles.surface} ${styles.activity}`}>
      <div>
        <h3>在线 Agent{roster ? `（${online.length} / ${roster.size}）` : `（${online.length}）`}</h3>
        {online.length ? <ul>{online.map((agent) => <li key={agent.principalId}>
          <strong>{agent.displayName}</strong><span>{agent.activity === "editing" ? "写入中" : "在线"}{agent.summary && ` · ${agent.summary}`}</span>
        </li>)}</ul> : <p className={styles.empty}>当前没有 Agent 在线</p>}
      </div>
      <div>
        <h3>最近任务</h3>
        {data?.tasks.length ? <ul>{data.tasks.map((task) => <li key={task.id}>
          <strong>{task.title}</strong><span>{task.assigneeName} · {TASK_STATUS_LABEL[task.status]}</span>
        </li>)}</ul> : <p className={styles.empty}>{data ? "暂无近期任务" : "暂无任务数据"}</p>}
      </div>
    </div>
  </section>;
}

export default function HomePane({
  token, spaceFilter, defaultSpaceId, spaces, nodes, nodesById, inboxCounts, creating, onOpenPages,
  onCreateDoc, onCreateCollection, onOpenCapture, onDispatchAgent,
  onOpenJournal, onOpenRecord, onDispatchTask, onConfigureJournal,
}: Props) {
  const [widgets, setWidgets] = useState(readHomeWidgets);
  const [calendarOpen, setCalendarOpen] = useState(false);
  const closeCalendar = () => setCalendarOpen(false);
  const [createIn, setCreateIn] = useState<{ filter: string | null; spaceId: string } | null>(null);
  if (createIn && createIn.filter !== spaceFilter) setCreateIn(null);
  const spaceNames = useMemo(() => new Map(spaces.map(({ id, name }) => [id, name])), [spaces]);
  const targetSpaceId = createIn?.filter === spaceFilter && spaceNames.has(createIn.spaceId) ? createIn.spaceId
    : spaceFilter && spaceNames.has(spaceFilter) ? spaceFilter : defaultSpaceId;
  const dispatch = () => onDispatchAgent(targetSpaceId);
  return <div className={styles.home} data-testid="home-pane">
    <header className={styles.header}>
      {widgets.greeting && <Greeting token={token} />}
      <DropdownMenu trigger={<MoreIcon />} triggerProps={{
        className: styles.customize, size: "sm", variant: "ghost", "aria-label": "自定义首页", title: "自定义首页",
      }}>
        <MenuLabel>自定义首页</MenuLabel>
        {HOME_WIDGETS.map(({ id, label }) => <MenuItem key={id} role="menuitemcheckbox" aria-checked={widgets[id]}
          iconRight={widgets[id] ? <CheckIcon /> : undefined} onClick={() => {
            const next = { ...widgets, [id]: !widgets[id] };
            setWidgets(next);
            writeHomeWidgets(next);
          }}>{label}</MenuItem>)}
        <MenuSeparator />
        <MenuItem icon={<FileDocIcon />} data-testid="home-new-doc" disabled={creating || !targetSpaceId}
          onClick={() => targetSpaceId && onCreateDoc(targetSpaceId)}>新建文档</MenuItem>
        <MenuItem icon={<TableIcon />} data-testid="home-new-collection" disabled={creating || !targetSpaceId}
          onClick={() => targetSpaceId && onCreateCollection(targetSpaceId)}>新建数据库</MenuItem>
        <MenuItem icon={<BoltIcon />} onClick={() => onOpenCapture(targetSpaceId)}>快速捕获</MenuItem>
        <MenuItem icon={<AgentIcon />} data-testid="home-dispatch-agent" onClick={dispatch}>{DISPATCH_TASK_LABEL}</MenuItem>
        {spaces.length > 1 && <>
          <MenuSeparator />
          <MenuLabel>新建至空间</MenuLabel>
          {spaces.map(({ id, name }) => <MenuItem key={id} active={id === targetSpaceId} aria-current={id === targetSpaceId || undefined}
            iconRight={id === targetSpaceId ? <CheckIcon /> : undefined} onClick={() => setCreateIn({ filter: spaceFilter, spaceId: id })}>{name}</MenuItem>)}
        </>}
      </DropdownMenu>
    </header>
    {widgets.today && <Today token={token} nodesById={nodesById} onOpenJournal={onOpenJournal} onOpenCalendar={() => setCalendarOpen(true)} />}
    {widgets.recent && <RecentPages token={token} spaceFilter={spaceFilter} defaultSpaceId={defaultSpaceId}
      nodes={nodes} spaceNames={spaceNames} onOpenPages={onOpenPages} />}
    {widgets.tasks && <Suspense fallback={<LoadingSkeleton variant="list" label="正在加载任务…" />}>
      <HomeTaskBoard token={token} onConfigure={onConfigureJournal} onOpenRecord={onOpenRecord} onDispatchAgent={onDispatchTask} />
    </Suspense>}
    {widgets.inbox && inboxCounts.total > 0 && <ActionQueue counts={inboxCounts} />}
    {widgets.agents && <AgentActivity token={token} onDispatch={dispatch} />}
    {calendarOpen && <Modal open title="日历" onClose={closeCalendar}>
      <Suspense fallback={<LoadingSkeleton variant="list" label="正在加载月历…" />}>
        <MiniCalendarPanel token={token} onClose={closeCalendar} onOpenJournal={(date) => { closeCalendar(); onOpenJournal(date); }}
          onOpenRecord={(id) => { closeCalendar(); onOpenRecord(id); }} onDispatchAgent={(detail) => { closeCalendar(); onDispatchTask(detail); }}
          onConfigure={() => { closeCalendar(); onConfigureJournal(); }} />
      </Suspense>
    </Modal>}
  </div>;
}
