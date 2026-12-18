import { Button, DropdownMenu, MenuItem, MenuLabel, MenuSeparator, Tabs, Tooltip } from "@syno/ui";
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { TASK_STATUS_LABEL, type AgentTaskView } from "../agents/agent-tasks.ts";
import { LoadingSkeleton } from "../components/LoadingSkeleton.tsx";
import { AgentIcon, CalendarIcon, CheckIcon, EditIcon, ExternalLinkIcon, FileDocIcon, HistoryIcon, TableIcon } from "../components/icons.tsx";
import { acquireProtectedImageUrl, isProtectedFileUrl } from "../editor/blocks/imageUpload.ts";
import { formatLunarDay } from "../journal/lunar.ts";
import { taskCollectionRoute } from "../journal/task-collection-route.ts";
import { toLocalYmd } from "../journal/local-date.ts";
import { useDailyTaskCount, useJournalConfig, type JournalActions } from "../journal/useJournalData.ts";
import { getCachedPrincipalSelf, getPrincipalSelf } from "../lib/api.ts";
import { DISPATCH_TASK_LABEL } from "../lib/domain-labels.ts";
import { formatRelativeTimeZh, readPageCover, readPageIcon } from "../lib/page-identity.ts";
import type { InboxCounts } from "../proposals/ProposalInbox.tsx";
import { AppLink } from "../router/AppLink.tsx";
import { useWorkspacePresence } from "../state/presenceStore.ts";
import { useOpQuery } from "../state/queryStore.ts";
import { findDuplicateHomeCardTitles } from "./home-card-context.ts";
import { buildHomeLibrary, homeLibraryRows, type HomeLibraryView } from "./home-library.ts";
import { HomeCalendarContents, HomeCalendarPopover, useHomeCalendar, useHomeCalendarDate } from "./HomeCalendar.tsx";
import { HOME_WIDGETS, readHomeWidgets, resetHomeWidgets, writeHomeWidgets } from "./home-widgets.ts";
import { ChevronIcon, InboxIcon, MoreIcon, PlusIcon, SearchIcon } from "./shell/icons.tsx";
import { pageRoute, toInboxCategory } from "./shell/routes.ts";
import { formatEditedFull, type NavNode, type SpaceRow } from "./shell/types.ts";
import controls from "./HomeControls.module.css";
import styles from "./HomePane.module.css";

const HomeTaskBoard = lazy(() => import("../journal/HomeTaskBoard.tsx"));

interface Props extends Pick<JournalActions, "onOpenJournal" | "onOpenRecord"> {
  onConfigureJournal: () => void;
  onDispatchTask: JournalActions["onDispatchAgent"];
  onOpenPages: () => void;
  token: string;
  spaceFilter: string | null;
  defaultSpaceId: string | null;
  spaces: SpaceRow[];
  nodes: NavNode[];
  inboxCounts: InboxCounts;
  creating: boolean;
  onCreateDoc: (spaceId: string) => void;
  onCreateCollection: (spaceId: string) => void;
  onDispatchAgent: (spaceId: string | null) => void;
}

const RECENT_VIEWS = [
  { value: "recent", label: "最近", empty: "暂无最近编辑的页面" },
  { value: "favorites", label: "收藏", empty: "暂无收藏页面" },
] as const;
const EMPTY_NODES: NavNode[] = [];
const EMPTY_EXPANDED = new Set<string>();
const INBOX_QUEUE = [
  { tab: "proposals", key: "proposals", label: "待批提案", tone: "accent" },
  { tab: "memories", key: "memoryCandidates", label: "待确认记忆", tone: "accent" },
  { tab: "mentions", key: "mentions", label: "未读提及", tone: "accent" },
  { tab: "stale", key: "stale", label: "过期知识", tone: "warn" },
  { tab: "failedTasks", key: "failedTasks", label: "异常执行", tone: "danger" },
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

function Greeting({ token, current, today }: { token: string; current: Date; today: string }) {
  const [self, setSelf] = useState(() => getCachedPrincipalSelf(token));
  useEffect(() => {
    let live = true;
    void getPrincipalSelf(token).then((principal) => { if (live) setSelf(principal); }).catch(() => {});
    return () => { live = false; };
  }, [token]);
  const name = self?.displayName || self?.handle;
  const config = useJournalConfig(token).data;
  const { count, viewId } = useDailyTaskCount(token, config, today);
  const taskRoute = taskCollectionRoute(config, viewId ?? "today");
  const lunar = (config?.calendarShowLunar ?? true) ? formatLunarDay(today, true) : "";
  return <div className={styles.heroInfo}>
    <h1 className={styles.greeting} data-testid="home-greeting">{greetingPrefix()}{name ? `，${name}` : ""}</h1>
    <div className={styles.heroDate}>
      <time dateTime={today}>
        {current.getMonth() + 1}月{current.getDate()}日 {WEEKDAY.format(current)}{lunar && ` · ${lunar}`}
      </time>
      {count > 0 && taskRoute && <AppLink to={taskRoute} className={styles.pill}>今日到期 {count} 项</AppLink>}
    </div>
  </div>;
}

function PageCardIdentity({ node, token }: { node: NavNode; token: string }) {
  const cover = readPageCover(node.props);
  const image = cover?.type === "url" ? cover.value : undefined;
  const protectedImage = image && isProtectedFileUrl(image) ? image : undefined;
  const [resolved, setResolved] = useState<{ source: string; token: string; url: string }>();
  const [failed, setFailed] = useState<string>();
  const identity = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const container = identity.current;
    if (!protectedImage || !container) return;
    let live = true;
    let release: (() => void) | undefined;
    const loadCover = () => {
      if (!live || release) return;
      const request = acquireProtectedImageUrl(protectedImage, token);
      release = request.release;
      void request.promise.then((url) => {
        if (live) setResolved({ source: protectedImage, token, url });
      }).catch(() => {});
    };
    const observer = typeof IntersectionObserver === "undefined" ? null : new IntersectionObserver((entries) => {
      if (!entries.some(({ isIntersecting }) => isIntersecting)) return;
      observer?.disconnect();
      loadCover();
    });
    if (observer) observer.observe(container);
    else loadCover();
    return () => { live = false; observer?.disconnect(); release?.(); };
  }, [protectedImage, token]);
  const url = protectedImage
    ? resolved?.source === protectedImage && resolved.token === token ? resolved.url : undefined
    : image;
  const icon = readPageIcon(node.props);
  return <span ref={identity} className={styles.cardIdentity} aria-hidden="true">
    {cover && cover.type !== "url" ? <span className={styles.cardCover} style={{ background: cover.value }} />
      : url && url !== failed ? <img className={styles.cardCover} src={url} alt="" loading="lazy" decoding="async"
        style={{ objectPosition: `50% ${cover?.positionY ?? 50}%` }} onError={() => setFailed(url)} />
      : <span className={styles.cardIcon}>{icon ?? (node.type === "collection" ? <TableIcon /> : <FileDocIcon />)}</span>}
  </span>;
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
  return <section className={controls.section} data-testid="home-recent" aria-labelledby="home-recent-title">
    <div className={controls.sectionHeader}>
      <div className={controls.actions}>
        <h2 id="home-recent-title" className={controls.sectionTitle}><HistoryIcon /> 最近编辑</h2>
        <Tabs aria-label="最近编辑视图" options={RECENT_VIEWS} value={view} onChange={setView} />
      </div>
      <Button type="button" variant="ghost" className={controls.tool} iconLeft={<SearchIcon />}
        data-testid="home-open-all-pages" onClick={onOpenPages}>快速跳转</Button>
    </div>
    {rows.length > 0 ? <ul className={styles.cardGrid}>
      {rows.map(({ node, title, parentPath }) => {
        const space = node.spaceId ? spaceNames.get(node.spaceId) : undefined;
        const context = duplicateTitles.has(title) ? [space, parentPath, title].filter(Boolean).join(" / ") : title;
        return <li className={styles.cardItem} key={node.id}>
          <AppLink to={pageRoute(node)} className={styles.docCard} data-home-node-id={node.id} title={context}>
            <PageCardIdentity node={node} token={token} />
            <span className={styles.cardTitle}>{title}</span>
            <span className={styles.cardMeta}>
              {node.updatedAt && <time dateTime={node.updatedAt} title={formatEditedFull(node.updatedAt)}>{formatRelativeTimeZh(node.updatedAt)}</time>}
              {space && <span title={space}>{space}</span>}
            </span>
          </AppLink>
        </li>;
      })}
    </ul> : data || error || nodes.length || view === "favorites"
      ? <p className={styles.empty} role="status">{RECENT_VIEWS.find(({ value }) => value === view)?.empty}</p>
      : <LoadingSkeleton variant="cards" label="正在加载页面…" />}
  </section>;
}

function ActionQueue({ counts }: { counts: InboxCounts }) {
  return <section className={controls.section} data-testid="home-action-queue" aria-labelledby="home-queue-title">
    <div className={controls.sectionHeader}>
      <h2 id="home-queue-title" className={controls.sectionTitle}><InboxIcon /> 待我处理</h2>
      <AppLink to={{ kind: "inbox" }} className={controls.tool}><InboxIcon /> 打开收件箱</AppLink>
    </div>
    <div className={`${controls.surface} ${controls.actions}`}>
      {INBOX_QUEUE.map(({ tab, key, label, tone }) => {
        const count = counts[key] ?? 0;
        return count > 0 && <AppLink key={tab} to={{ kind: "inbox", category: toInboxCategory(tab) }}
          className={styles.pill} data-tone={tone} data-testid={`home-open-inbox-${tab}`}>{label} {count}</AppLink>;
      })}
    </div>
  </section>;
}

function AgentActivity({ token, onDispatch }: { token: string; onDispatch: () => void }) {
  const { data: agents } = useOpQuery<{ principals: Array<{ id: string }> }>("principal.list", { kind: "agent" }, token);
  const { data } = useOpQuery<{ tasks: AgentTaskView[] }>("agent.listTasks", { limit: 5 }, token);
  const presence = useWorkspacePresence(token);
  const roster = useMemo(() => agents && new Set(agents.principals.map(({ id }) => id)), [agents]);
  const online = presence.filter(({ kind, principalId }) => kind === "agent" && (!roster || roster.has(principalId)));
  return <section className={controls.section} data-testid="home-agent-activity" aria-labelledby="home-agent-title">
    <div className={controls.sectionHeader}>
      <h2 id="home-agent-title" className={controls.sectionTitle}><AgentIcon /> Agent 动态</h2>
      <div className={controls.actions}>
        <Button type="button" variant="ghost" className={controls.tool} iconLeft={<AgentIcon />}
          onClick={onDispatch} data-testid="home-agent-activity-dispatch">{DISPATCH_TASK_LABEL}</Button>
        <AppLink to={{ kind: "agents" }} className={controls.tool} data-testid="home-open-agents"><ExternalLinkIcon /> 查看 Agents</AppLink>
      </div>
    </div>
    <div className={`${controls.surface} ${styles.activity}`}>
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
  token, spaceFilter, defaultSpaceId, spaces, nodes, inboxCounts, creating, onOpenPages,
  onCreateDoc, onCreateCollection, onDispatchAgent,
  onOpenJournal, onOpenRecord, onDispatchTask, onConfigureJournal,
}: Props) {
  const [widgets, setWidgets] = useState(readHomeWidgets);
  const calendar = useHomeCalendar();
  const calendarDate = useHomeCalendarDate();
  const layout = useRef<HTMLDivElement>(null);
  const current = new Date();
  const today = toLocalYmd(current);
  const [createIn, setCreateIn] = useState<{ filter: string | null; spaceId: string } | null>(null);
  if (createIn && createIn.filter !== spaceFilter) setCreateIn(null);
  const spaceNames = useMemo(() => new Map(spaces.map(({ id, name }) => [id, name])), [spaces]);
  const targetSpaceId = createIn?.filter === spaceFilter && spaceNames.has(createIn.spaceId) ? createIn.spaceId
    : spaceFilter && spaceNames.has(spaceFilter) ? spaceFilter : defaultSpaceId;
  const dispatch = () => onDispatchAgent(targetSpaceId);
  const calendarContents = calendar.popoverOpen || calendar.railOpen ? <HomeCalendarContents token={token} {...calendarDate}
    floating={calendar.popoverOpen} onOpenJournal={onOpenJournal} onOpenRecord={onOpenRecord} onDispatchAgent={onDispatchTask}
    onConfigure={onConfigureJournal} onPeekChange={calendar.onPeekChange}
    onPin={calendar.popoverOpen && calendar.wide ? () => calendar.pin(true) : undefined}
    onUnpin={calendar.railOpen ? () => {
      calendar.pin(false);
      calendar.anchor.current?.focus({ preventScroll: true });
    } : undefined}
    onClose={calendar.popoverOpen ? calendar.closePopover : undefined} /> : null;
  return <div className={styles.home} ref={layout} data-calendar-rail={calendar.railOpen || undefined} data-testid="home-pane">
    <div className={styles.main}>
      <header className={styles.header}>
        {widgets.greeting && <Greeting token={token} current={current} today={today} />}
        <div className={styles.heroActions}>
          <DropdownMenu trigger="新建" triggerProps={{
            className: controls.action, variant: "secondary", iconLeft: <PlusIcon />, iconRight: <ChevronIcon open />,
          }}>
            <MenuItem icon={<FileDocIcon />} data-testid="home-new-doc" disabled={creating || !targetSpaceId}
              onClick={() => targetSpaceId && onCreateDoc(targetSpaceId)}>新建文档</MenuItem>
            <MenuItem icon={<TableIcon />} data-testid="home-new-collection" disabled={creating || !targetSpaceId}
              onClick={() => targetSpaceId && onCreateCollection(targetSpaceId)}>新建数据库</MenuItem>
            {spaces.length > 1 && <>
              <MenuSeparator />
              <MenuLabel>新建至空间</MenuLabel>
              {spaces.map(({ id, name }) => <MenuItem key={id} active={id === targetSpaceId} aria-current={id === targetSpaceId || undefined}
                iconRight={id === targetSpaceId ? <CheckIcon /> : undefined} onClick={() => setCreateIn({ filter: spaceFilter, spaceId: id })}>{name}</MenuItem>)}
            </>}
          </DropdownMenu>
          <Tooltip label="记录或打开今日日记">
            <Button type="button" variant="secondary" className={controls.action} iconLeft={<EditIcon />}
              aria-label="今日日记" onClick={() => onOpenJournal(today)}>今日日记</Button>
          </Tooltip>
          <Button type="button" ref={calendar.anchor} variant="secondary" className={controls.action} iconLeft={<CalendarIcon />}
            aria-haspopup={calendar.railAvailable ? undefined : "dialog"} aria-expanded={calendar.popoverOpen || calendar.railOpen}
            aria-controls={calendar.popoverOpen || calendar.railOpen ? calendar.id : undefined}
            onPointerEnter={(event) => calendar.onEnter(event.pointerType)} onPointerLeave={(event) => calendar.onLeave(event.pointerType)}
            onClick={(event) => calendar.toggle(event.detail === 0)}>日历</Button>
          <DropdownMenu trigger={<MoreIcon />} triggerProps={{
            className: `${controls.action} ${controls.iconAction}`, variant: "secondary", "aria-label": "自定义首页", title: "自定义首页",
          }}>
            <MenuLabel>显示模块</MenuLabel>
            {HOME_WIDGETS.map(({ id, label }) => <MenuItem key={id} role="menuitemcheckbox" aria-checked={widgets[id]}
              iconRight={widgets[id] ? <CheckIcon /> : undefined} onClick={() => {
                const next = { ...widgets, [id]: !widgets[id] };
                setWidgets(next);
                writeHomeWidgets(next);
              }}>{label}</MenuItem>)}
            <MenuSeparator />
            <MenuLabel>布局</MenuLabel>
            {calendar.wide && <MenuItem role="menuitemcheckbox" aria-checked={calendar.pinned}
              iconRight={calendar.pinned ? <CheckIcon /> : undefined}
              onClick={() => calendar.pin(!calendar.pinned)}>固定右侧月历栏</MenuItem>}
            <MenuItem onClick={() => {
              setWidgets(resetHomeWidgets());
              calendar.pin(false);
            }}>恢复默认布局</MenuItem>
          </DropdownMenu>
        </div>
      </header>
      {widgets.recent && <RecentPages token={token} spaceFilter={spaceFilter} defaultSpaceId={defaultSpaceId}
        nodes={nodes} spaceNames={spaceNames} onOpenPages={onOpenPages} />}
      {widgets.tasks && <Suspense fallback={<LoadingSkeleton variant="list" label="正在加载任务…" />}>
        <HomeTaskBoard token={token} onConfigure={onConfigureJournal} onOpenRecord={onOpenRecord} onDispatchAgent={onDispatchTask} />
      </Suspense>}
      {widgets.inbox && inboxCounts.total > 0 && <ActionQueue counts={inboxCounts} />}
      {widgets.agents && <AgentActivity token={token} onDispatch={dispatch} />}
    </div>
    {calendar.railOpen && <aside className={`${styles.calendarSurface} ${styles.calendarRail}`} id={calendar.id}
      aria-label="迷你月历" data-testid="home-calendar-rail">{calendarContents}</aside>}
    {calendar.popoverOpen && <HomeCalendarPopover id={calendar.id} anchor={calendar.anchor} popup={calendar.popup} layout={layout}
      focusOnOpen={calendar.opening === "keyboard"} onClose={calendar.closePopover}
      onEnter={calendar.cancelDelay} onLeave={calendar.onLeave}>{calendarContents}</HomeCalendarPopover>}
  </div>;
}
