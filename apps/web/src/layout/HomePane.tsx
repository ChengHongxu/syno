import { LoadingSkeleton } from "../components/LoadingSkeleton.tsx";
import { lazy, Suspense, useEffect, useMemo, useState, type ReactNode } from "react";
import { getPrincipalSelf, type PrincipalSelf } from "../lib/api.ts";
import { Badge, Button, DropdownMenu, MenuItem, MenuLabel, MenuSeparator } from "@syno/ui";
import { useOpQuery } from "../state/queryStore.ts";
import { useWorkspacePresence } from "../state/presenceStore.ts";
import { DISPATCH_TASK_LABEL, formatReviewState } from "../lib/domain-labels.ts";
import { TASK_STATUS_LABEL, type AgentTaskView } from "../agents/agent-tasks.ts";
import {
  formatRelativeTimeZh,
  readPageCover,
  readPageIcon,
  type PageCover,
} from "../lib/page-identity.ts";
import {
  acquireProtectedImageUrl,
  isProtectedFileUrl,
} from "../editor/blocks/imageUpload.ts";
import {
  AgentIcon,
  BoltIcon,
  CheckIcon,
  CalendarIcon,
  FileDocIcon,
  StarIcon,
  TableIcon,
} from "../components/icons.tsx";
import type { InboxCounts } from "../proposals/ProposalInbox.tsx";
import { formatEditedFull, type NavNode, type SpaceRow } from "./shell/types.ts";
import { AppLink } from "../router/AppLink.tsx";
import { findDuplicateHomeCardTitles } from "./home-card-context.ts";
import {
  buildHomeLibrary, homeCardExcerpt, homeLibraryRows, readHomeRecentLayout, writeHomeRecentLayout,
  type HomeLibraryRow, type HomeLibraryView, type HomeRecentLayout,
} from "./home-library.ts";
import { ChevronIcon, SearchIcon } from "./shell/icons.tsx";
import { pageRoute, toInboxCategory } from "./shell/routes.ts";
import { navigate } from "../router/router.ts";
import { toLocalYmd } from "../journal/local-date.ts";
import type { JournalActions } from "../journal/useJournalData.ts";
import styles from "./HomePane.module.css";

const HomeTaskBoard = lazy(() => import("../journal/HomeTaskBoard.tsx"));
const MiniCalendarPanel = lazy(() => import("../journal/MiniCalendarPanel.tsx"));
const WIDE_HOME = "(min-width: 1180px)";
const CALENDAR_COLLAPSED_KEY = "syno.home.mini-calendar-collapsed";

interface Props extends Pick<JournalActions, "onOpenJournal" | "onOpenRecord"> {
  onConfigureJournal: () => void;
  onDispatchTask: JournalActions["onDispatchAgent"];
  token: string;
  spaceFilter: string | null;
  defaultSpaceId: string | null;
  spaces: SpaceRow[];
  nodes: NavNode[];
  inboxCounts: InboxCounts;
  creating: boolean;
  onCreateDoc: (spaceId: string) => void;
  onCreateCollection: (spaceId: string) => void;
  onOpenCapture: (spaceId: string | null) => void;
  onDispatchAgent: (spaceId: string | null) => void;
}

const LIBRARY_VIEWS = [
  { id: "recent", label: "最近", empty: "暂无最近编辑的页面" },
  { id: "favorites", label: "收藏", empty: "暂无收藏页面" },
  { id: "all", label: "全部页面", empty: "暂无页面" },
] as const;
const EMPTY_NODES: NavNode[] = [];
const RECENT_CARD_LIMIT = 8;
const INBOX_QUEUE = [
  { tab: "proposals", label: "待批提案", detail: "审核 Agent 提交的修改" },
  { tab: "memories", label: "待确认记忆", detail: "查看和确认待生效的记忆" },
  { tab: "mentions", label: "未读提及", detail: "查看提到你的内容" },
  { tab: "stale", label: "过期知识", detail: "复盘待验证的页面" },
  { tab: "failedTasks", label: "异常执行", detail: "查看 Agent 自主会话异常告警" },
] as const;

function greetingPrefix(): string {
  const hour = new Date().getHours();
  if (hour < 6) return "夜深了";
  if (hour < 12) return "早上好";
  if (hour < 14) return "中午好";
  if (hour < 18) return "下午好";
  return "晚上好";
}

function CoverThumb({ cover, token, fallback }: {
  cover: PageCover;
  token: string;
  fallback: ReactNode;
}) {
  const [resolvedUrl, setResolvedUrl] = useState("");
  const { type, value, positionY } = cover;
  const protectedUrl = type === "url" && isProtectedFileUrl(value);

  useEffect(() => {
    if (!protectedUrl) return;
    let cancelled = false;
    const { promise, release } = acquireProtectedImageUrl(value, token);
    promise.then((url) => {
      if (!cancelled) setResolvedUrl(url);
    }).catch(() => {});
    return () => {
      cancelled = true;
      release();
    };
  }, [protectedUrl, value, token]);

  const url = type === "url" ? (protectedUrl ? resolvedUrl : value) : "";
  return (
    <span className={styles.cardThumb} style={type === "url" ? undefined : { background: value }} aria-hidden>
      {url ? (
        <img src={url} alt="" style={{ objectPosition: `50% ${positionY}%` }} loading="lazy" />
      ) : type === "url" ? fallback : null}
    </span>
  );
}

function PageIcon({ node }: { node: NavNode }) {
  const icon = readPageIcon(node.props);
  if (icon) return <span className={styles.cardEmoji}>{icon}</span>;
  return node.type === "collection" ? <TableIcon size={16} /> : <FileDocIcon size={16} />;
}

function FavoriteMark() {
  return <span className={styles.favorite} role="img" aria-label="已收藏" title="已收藏">
    <StarIcon filled size={16} />
  </span>;
}

function RecentCards({ rows, spaceNames, token }: {
  rows: HomeLibraryRow[];
  spaceNames: ReadonlyMap<string, string>;
  token: string;
}) {
  const duplicateTitles = findDuplicateHomeCardTitles(rows.map(({ title }) => title));
  return (
    <div className={styles.cardGrid}>
      {rows.map(({ node, title, favorite, parentPath }) => {
        const cover = readPageCover(node.props);
        const spaceName = node.spaceId && spaceNames.get(node.spaceId);
        const typeLabel = node.type === "collection" ? "数据库" : "文档";
        const duplicateTitle = duplicateTitles.has(title);
        const editedFull = formatEditedFull(node.updatedAt, duplicateTitle);
        const identity = duplicateTitle ? [typeLabel, spaceName].filter(Boolean).join(" · ") : spaceName;
        const pageIcon = <PageIcon node={node} />;
        const excerpt = homeCardExcerpt(node);
        return (
          <AppLink key={node.id} to={pageRoute(node)} className={styles.docCard}
            data-home-node-id={node.id} data-has-cover={String(Boolean(cover))}>
            <div className={styles.cardHeading}>
              {cover ? (
                <CoverThumb key={cover.value} cover={cover} token={token} fallback={pageIcon} />
              ) : (
                <span className={styles.cardThumb} aria-hidden>{pageIcon}</span>
              )}
              <span className={styles.cardTitle}>{title}</span>
              {favorite && <FavoriteMark />}
            </div>
            {parentPath && <div className={styles.cardParent} title={`上级页面：${parentPath}`}>
              上级：{parentPath}
            </div>}
            <p className={styles.cardExcerpt} data-empty={!excerpt ? true : undefined}>
              {(excerpt ?? "暂无摘要") || "空白文档"}
            </p>
            <div className={styles.cardFooter} data-duplicate={duplicateTitle || undefined}>
              <time className={styles.cardTime} dateTime={node.updatedAt} title={editedFull}>
                {(duplicateTitle && editedFull) || formatRelativeTimeZh(node.updatedAt, "编辑") || "最近更新"}
              </time>
              {identity && <span className={styles.cardTypeBadge} title={spaceName ? `${spaceName} · ${typeLabel}` : typeLabel}>{identity}</span>}
            </div>
          </AppLink>
        );
      })}
    </div>
  );
}

function LibraryTable({ rows, spaceNames, hierarchical, togglePage }: {
  rows: HomeLibraryRow[];
  spaceNames: ReadonlyMap<string, string>;
  hierarchical: boolean;
  togglePage: (id: string) => void;
}) {
  return (
    <table className={styles.libraryTable} aria-labelledby="home-recent-title" data-testid="home-library-table">
      <thead>
        <tr>
          <th scope="col">页面名称</th>
          <th scope="col" className={styles.columnSpace}>空间</th>
          <th scope="col" className={styles.columnStatus}>状态 / 类型</th>
          <th scope="col" className={styles.columnEdited}>最近编辑</th>
        </tr>
      </thead>
      <tbody>
        {rows.map(({ node, title, favorite, depth, expanded, parentPath }) => {
          const spaceName = node.spaceId && spaceNames.get(node.spaceId);
          const review = formatReviewState(node.reviewState);
          return (
            <tr key={node.id}>
              <td>
                <div className={styles.pageCell}
                  style={depth ? { paddingInlineStart: `min(calc(${depth} * var(--space-md)), 25%)` } : undefined}>
                  {expanded !== undefined ? (
                    <button type="button" className={styles.disclosure} aria-expanded={expanded}
                      aria-label={`${expanded ? "收起" : "展开"}「${title}」`} onClick={() => togglePage(node.id)}>
                      <ChevronIcon open={expanded} />
                    </button>
                  ) : hierarchical && <span className={styles.disclosure} aria-hidden />}
                  <AppLink to={pageRoute(node)} className={styles.pageLink} data-home-node-id={node.id} title={title}>
                    <span className={styles.pageIcon} aria-hidden><PageIcon node={node} /></span>
                    <span className={styles.pageIdentity}>
                      <span className={styles.ellipsis}>{title}</span>
                      <span className={`${styles.pagePath} ${styles.ellipsis}`} title={parentPath}>
                        {spaceName && <span className={styles.mobileSpace}>{spaceName}{parentPath && " / "}</span>}
                        {parentPath}
                      </span>
                    </span>
                  </AppLink>
                  {favorite && <FavoriteMark />}
                </div>
              </td>
              <td className={styles.columnSpace}><span className={styles.ellipsis} title={spaceName || undefined}>{spaceName}</span></td>
              <td className={styles.columnStatus}>
                <div className={styles.badges}>
                  {node.type === "collection" && <Badge>数据库</Badge>}
                  {review.tone !== "neutral" && <Badge tone={review.tone}>{review.label}</Badge>}
                </div>
              </td>
              <td className={styles.columnEdited}>
                {node.updatedAt ? <time dateTime={node.updatedAt} title={formatEditedFull(node.updatedAt)}>
                  {formatRelativeTimeZh(node.updatedAt) || "—"}
                </time> : "—"}
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

export default function HomePane({
  token, spaceFilter, defaultSpaceId, spaces, nodes, inboxCounts, creating,
  onCreateDoc, onCreateCollection, onOpenCapture, onDispatchAgent,
  onOpenJournal, onOpenRecord, onDispatchTask, onConfigureJournal,
}: Props) {
  const [wide, setWide] = useState(() => window.matchMedia(WIDE_HOME).matches);
  const [calendarCollapsed, setCalendarCollapsed] = useState(() => {
    try { return localStorage.getItem(CALENDAR_COLLAPSED_KEY) === "true"; } catch { return false; }
  });
  const [calendarPopup, setCalendarPopup] = useState(false);
  useEffect(() => {
    const media = window.matchMedia(WIDE_HOME);
    const change = () => { setWide(media.matches); setCalendarPopup(false); };
    media.addEventListener("change", change);
    return () => media.removeEventListener("change", change);
  }, []);
  function collapseCalendar(collapsed: boolean) {
    setCalendarCollapsed(collapsed);
    try { localStorage.setItem(CALENDAR_COLLAPSED_KEY, String(collapsed)); } catch { /* use in-memory state */ }
  }
  const sidebarCalendar = wide && !calendarCollapsed;
  const currentDate = new Date();
  const currentDateLabel = new Intl.DateTimeFormat("zh-CN", { month: "long", day: "numeric" }).format(currentDate);
  const [self, setSelf] = useState<PrincipalSelf | null>(null);
  const [view, setView] = useState<HomeLibraryView>("recent");
  const [recentLayout, setRecentLayout] = useState(readHomeRecentLayout);
  const [query, setQuery] = useState("");
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const [createIn, setCreateIn] = useState<{ filter: string | null; spaceId: string } | null>(null);
  const filterChanged = createIn !== null && createIn.filter !== spaceFilter;
  if (filterChanged) setCreateIn(null);
  const { data: recent, error } = useOpQuery<{ nodes: NavNode[] }>("node.list", {
    ...(spaceFilter ? { spaceId: spaceFilter } : {}), sortBy: "updatedAt", limit: 40,
    excludeTypes: ["record"], includeExcerpt: true,
  }, token);
  const { data: agents } = useOpQuery<{ principals: Array<{ id: string }> }>("principal.list", { kind: "agent" }, token);
  const { data: taskData } = useOpQuery<{ tasks: AgentTaskView[] }>("agent.listTasks", { limit: 5 }, token);
  const workspacePresence = useWorkspacePresence(token);
  const roster = useMemo(() => agents && new Set(agents.principals.map(({ id }) => id)), [agents]);
  const onlineAgents = workspacePresence.filter(({ kind, principalId }) => kind === "agent" && (!roster || roster.has(principalId)));
  const tasks = taskData?.tasks;
  const spaceNames = useMemo(() => new Map(spaces.map(({ id, name }) => [id, name])), [spaces]);
  const targetSpaceId = createIn && !filterChanged && spaceNames.has(createIn.spaceId) ? createIn.spaceId
    : spaceFilter && spaceNames.has(spaceFilter) ? spaceFilter : defaultSpaceId;
  const targetSpaceName = targetSpaceId && spaceNames.get(targetSpaceId);
  const createCollection = () => { if (targetSpaceId) onCreateCollection(targetSpaceId); };
  const dispatchAgent = () => onDispatchAgent(targetSpaceId);

  useEffect(() => {
    let live = true;
    void getPrincipalSelf(token).then((principal) => { if (live) setSelf(principal); }).catch(() => {});
    return () => { live = false; };
  }, [token]);

  const library = useMemo(() => buildHomeLibrary(nodes, recent?.nodes ?? EMPTY_NODES, spaceNames, defaultSpaceId),
    [nodes, recent, spaceNames, defaultSpaceId]);
  const rows = useMemo(() => homeLibraryRows(library, { view, spaceId: spaceFilter, query, expanded }),
    [library, view, spaceFilter, query, expanded]);
  const showCards = view === "recent" && recentLayout === "cards";
  const changeRecentLayout = (layout: HomeRecentLayout) => {
    setRecentLayout(layout);
    writeHomeRecentLayout(layout);
  };
  const searching = Boolean(query.trim());
  const emptyText = searching ? "没有匹配的页面" : LIBRARY_VIEWS.find(({ id }) => id === view)?.empty;
  const togglePage = (id: string) => setExpanded((current) => {
    const next = new Set(current);
    if (!next.delete(id)) next.add(id);
    return next;
  });
  const userName = self?.displayName || self?.handle;
  return (
    <div className={styles.home} data-testid="home-pane">
      <header className={styles.hero}>
        <h1 className={styles.greeting} data-testid="home-greeting">
          {greetingPrefix()}{userName ? `，${userName}` : ""}
        </h1>
        <div className={styles.heroActions} role="group" aria-label="工作台操作">
          <div className={styles.quickBar}>
            <Button variant="primary" className={styles.createDoc} title={targetSpaceName ? `新建至 ${targetSpaceName}` : undefined}
              data-testid="home-new-doc" onClick={() => targetSpaceId && onCreateDoc(targetSpaceId)} disabled={creating || !targetSpaceId}>
              <span aria-hidden>+</span> 新建文档
            </Button>
            <DropdownMenu trigger={<ChevronIcon open />} triggerProps={{
              className: styles.createMore, variant: "primary", "aria-label": "更多新建操作",
            }}>
              <MenuItem data-testid="home-new-collection" icon={<TableIcon size={16} />}
                disabled={creating || !targetSpaceId} onClick={createCollection}>新建数据库</MenuItem>
              <MenuItem icon={<BoltIcon size={16} />} onClick={() => onOpenCapture(targetSpaceId)}>快速捕获</MenuItem>
              <MenuItem data-testid="home-dispatch-agent" icon={<AgentIcon size={16} />}
                onClick={dispatchAgent}>{DISPATCH_TASK_LABEL}</MenuItem>
              {spaces.length > 1 && <>
                <MenuSeparator />
                <MenuLabel>新建至空间</MenuLabel>
                {spaces.map(({ id, name }) => (
                  <MenuItem key={id} active={id === targetSpaceId} aria-current={id === targetSpaceId || undefined}
                    iconRight={id === targetSpaceId ? <CheckIcon size={16} /> : undefined}
                    onClick={() => setCreateIn({ filter: spaceFilter, spaceId: id })}>{name}</MenuItem>
                ))}
              </>}
            </DropdownMenu>
          </div>
          <Button iconLeft={<CalendarIcon size={16} />} onClick={() => onOpenJournal(toLocalYmd(currentDate))}>今日日记 · {currentDateLabel}</Button>
          {!sidebarCalendar && <Button variant="ghost" iconLeft={<CalendarIcon size={16} />} aria-expanded={!wide && calendarPopup}
            onClick={() => { if (wide) collapseCalendar(false); else setCalendarPopup(true); }}>日历</Button>}
        </div>
      </header>

      <div className={styles.workbench} data-calendar-sidebar={sidebarCalendar || undefined}>
        <div className={styles.workbenchMain}>
          <Suspense fallback={<LoadingSkeleton variant="list" label="正在加载任务…" />}>
            <HomeTaskBoard token={token} onConfigure={onConfigureJournal} onOpenRecord={onOpenRecord} onDispatchAgent={onDispatchTask} />
          </Suspense>

          <section className={styles.section} data-testid="home-recent" aria-labelledby="home-recent-title">
            <div className={styles.sectionHeader}>
              <h2 id="home-recent-title" className={styles.sectionTitle}>库</h2>
              {view === "recent" && <div className={styles.layoutOptions} role="group" aria-label="最近页面布局">
                <button type="button" className={styles.sectionLink} aria-pressed={!showCards}
                  onClick={() => changeRecentLayout("list")}>列表</button>
                <button type="button" className={styles.sectionLink} aria-pressed={showCards}
                  onClick={() => changeRecentLayout("cards")}>卡片</button>
              </div>}
            </div>
            <div className={styles.libraryToolbar}>
              <div className={styles.libraryViews} role="group" aria-label="页面库视图">
                {LIBRARY_VIEWS.map(({ id, label }) => (
                  <button key={id} type="button" className={styles.viewButton} aria-pressed={view === id}
                    data-testid={id === "all" ? "home-open-all-pages" : undefined} onClick={() => setView(id)}>{label}</button>
                ))}
              </div>
              <div className={styles.libraryFilters}>
                {spaces.length > 0 && <select className={styles.spaceFilter} aria-label="页面库空间筛选" value={spaceFilter ?? ""}
                  onChange={(event) => navigate({ kind: "home", spaceId: event.target.value || undefined })}>
                  <option value="">全部空间</option>
                  {spaces.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
                </select>}
                <label className={styles.librarySearch}>
                  <SearchIcon />
                  <input type="search" aria-label="搜索页面标题" placeholder="搜索标题" value={query}
                    onChange={(event) => setQuery(event.target.value)} />
                </label>
              </div>
            </div>
            {rows.length === 0 ? (
              recent || error || nodes.length ? <p className={styles.emptyLine} role="status">{emptyText}</p>
                : <LoadingSkeleton variant={showCards ? "cards" : "list"} label="正在加载页面…" />
            ) : showCards ? (
              <RecentCards rows={searching ? rows : rows.slice(0, RECENT_CARD_LIMIT)}
                spaceNames={spaceNames} token={token} />
            ) : (
              <LibraryTable rows={rows} spaceNames={spaceNames} hierarchical={view === "all" && !searching} togglePage={togglePage} />
            )}
          </section>

          <section className={styles.section} data-testid="home-action-queue" data-empty={inboxCounts.total === 0 || undefined}>
            <h2 className={styles.sectionTitle}>待我处理</h2>
            {inboxCounts.total === 0 ? <p className={styles.emptyLine}>没有待处理事项</p> : (
              <ul className={styles.queue}>
                {INBOX_QUEUE.map(({ tab, label, detail }) => {
                  const count = inboxCounts[tab === "memories" ? "memoryCandidates" : tab] ?? 0;
                  if (count === 0) return null;
                  return (
                    <li key={tab}>
                      <AppLink to={{ kind: "inbox", category: toInboxCategory(tab) }} className={styles.queueRow}
                        data-testid={`home-open-inbox-${tab}`}>
                        <span className={styles.queueLabel}>
                          <strong>{label}</strong><span className={styles.sectionMeta}>{detail}</span>
                        </span>
                        <span className={styles.queueCount} data-kind={tab}>{count}</span>
                      </AppLink>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>

          <section className={styles.section} data-testid="home-agent-activity">
            <div className={styles.sectionHeader}>
              <h2 className={styles.sectionTitle}><AgentIcon size={16} /> Agent 动态</h2>
              <div className={styles.sectionActions}>
                <button type="button" className={styles.sectionLink} onClick={dispatchAgent}
                  data-testid="home-agent-activity-dispatch">{DISPATCH_TASK_LABEL}</button>
                <AppLink to={{ kind: "agents" }} className={styles.sectionLink}
                  data-testid="home-open-agents">查看 Agents <span aria-hidden>→</span></AppLink>
              </div>
            </div>
            <div className={styles.agentActivity}>
              <div>
                <h3 className={styles.subheading}>在线 Agent{roster ? `（${onlineAgents.length} / ${roster.size}）` : `（${onlineAgents.length}）`}</h3>
                {onlineAgents.length === 0 ? <p className={styles.emptyLine}>当前没有 Agent 在线</p> : (
                  <ul className={styles.activityList}>
                    {onlineAgents.map((agent) => (
                      <li key={agent.principalId}>
                        <span className={styles.onlineDot} aria-hidden />
                        <strong>{agent.displayName}</strong>
                        <span className={styles.sectionMeta}>
                          {agent.activity === "editing" ? "写入中" : "在线"}
                          {agent.summary ? ` · ${agent.summary}` : ""}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
              <div>
                <h3 className={styles.subheading}>最近任务</h3>
                {tasks?.length ? (
                  <ul className={styles.activityList}>
                    {tasks.map((task) => (
                      <li key={task.id}>
                        <strong>{task.title}</strong>
                        <span className={styles.sectionMeta}>{task.assigneeName} · {TASK_STATUS_LABEL[task.status]}</span>
                      </li>
                    ))}
                  </ul>
                ) : <p className={styles.emptyLine}>{tasks ? "暂无近期任务" : "暂无任务数据"}</p>}
              </div>
            </div>
          </section>
        </div>
        {(sidebarCalendar || calendarPopup) && <div className={styles.calendarSidebar}>
          <Suspense fallback={<LoadingSkeleton variant="list" label="正在加载月历…" />}>
            <MiniCalendarPanel token={token} popup={!sidebarCalendar} onOpenJournal={onOpenJournal} onOpenRecord={onOpenRecord}
              onDispatchAgent={onDispatchTask} onCollapse={() => { if (sidebarCalendar) collapseCalendar(true); else setCalendarPopup(false); }}
              onConfigure={onConfigureJournal} />
          </Suspense>
        </div>}
      </div>
    </div>
  );
}
