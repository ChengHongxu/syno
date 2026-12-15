import { useEffect, useMemo, useState, type ReactNode } from "react";
import { getPrincipalSelf, type PrincipalSelf } from "../lib/api.ts";
import { SpaceFilterControl } from "@syno/ui";
import { useOpQuery } from "../state/queryStore.ts";
import { useWorkspacePresence } from "../state/presenceStore.ts";
import { DISPATCH_TASK_LABEL, UNTITLED_PAGE_LABEL } from "../lib/domain-labels.ts";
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
  FileDocIcon,
  TableIcon,
} from "../components/icons.tsx";
import type { InboxCounts } from "../proposals/ProposalInbox.tsx";
import { displayNavTitle, formatEditedFull, isCaptureNotebook, type NavNode, type SpaceRow } from "./shell/types.ts";
import { AppLink } from "../router/AppLink.tsx";
import { pageRoute, toInboxCategory } from "./shell/routes.ts";
import { navigate } from "../router/router.ts";
import styles from "./HomePane.module.css";

interface Props {
  token: string;
  spaceFilter: string | null;
  defaultSpaceId: string | null;
  spaces: SpaceRow[];
  nodes: NavNode[];
  inboxCounts: InboxCounts;
  creating: boolean;
  onCreateDoc: (spaceId: string) => void;
  onCreateCollection: (spaceId: string) => void;
  onOpenCapture: () => void;
  onDispatchAgent: () => void;
}

const MAX_EXCERPT_LEN = 120;
const RECENT_LIMIT = 8;
const INBOX_QUEUE = [
  { tab: "proposals", label: "待批提案", detail: "审核 Agent 提交的修改" },
  { tab: "memories", label: "待确认记忆", detail: "查看和确认待生效的记忆" },
  { tab: "mentions", label: "未读提及", detail: "查看提到你的内容" },
  { tab: "stale", label: "过期知识", detail: "复盘待验证的页面" },
  { tab: "failedTasks", label: "异常执行", detail: "查看 Agent 自主会话异常告警" },
] as const;

function normalizeExcerpt(raw: string): string {
  const collapsed = raw.replace(/\s+/g, " ").trim();
  if (!collapsed) return "";
  return collapsed.length > MAX_EXCERPT_LEN
    ? `${collapsed.slice(0, MAX_EXCERPT_LEN - 1)}…`
    : collapsed;
}

function extractStaticExcerpt(node: NavNode): string | null {
  const props = node.props;
  if (props) {
    const desc = typeof props.description === "string" ? normalizeExcerpt(props.description) : "";
    if (desc) return desc;
    const summary = typeof props.summary === "string" ? normalizeExcerpt(props.summary) : "";
    if (summary) return summary;
  }
  if (node.type === "collection") {
    const schema = props?.schema as { fields?: Array<{ name?: unknown }> } | undefined;
    if (schema && Array.isArray(schema.fields) && schema.fields.length > 0) {
      const names = schema.fields
        .map((f) => (typeof f?.name === "string" ? f.name.trim() : ""))
        .filter(Boolean);
      if (names.length > 0) {
        const preview = names.slice(0, 4).join("、");
        return `包含 ${names.length} 个字段：${preview}${names.length > 4 ? "…" : ""}`;
      }
    }
    return "多视图结构化数据库";
  }
  return null;
}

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

export default function HomePane({
  token, spaceFilter, defaultSpaceId, spaces, nodes, inboxCounts, creating,
  onCreateDoc, onCreateCollection, onOpenCapture, onDispatchAgent,
}: Props) {
  const [self, setSelf] = useState<PrincipalSelf | null>(null);
  const [showAll, setShowAll] = useState(false);
  const [createIn, setCreateIn] = useState<string | null>(null);
  const { data: recent, loading } = useOpQuery<{ nodes: NavNode[] }>("node.list", {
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
  const targetSpaceId = createIn && spaceNames.has(createIn) ? createIn : defaultSpaceId;

  useEffect(() => {
    let live = true;
    void getPrincipalSelf(token).then((principal) => { if (live) setSelf(principal); }).catch(() => {});
    return () => { live = false; };
  }, [token]);

  const recents = useMemo(() => {
    const candidates = new Map(nodes.map((node) => [node.id, node]));
    for (const node of recent?.nodes ?? []) candidates.set(node.id, node);
    return [...candidates.values()].filter((node) => {
      const ownerSpace = node.spaceId ?? defaultSpaceId;
      if (!ownerSpace || !spaceNames.has(ownerSpace) || (spaceFilter && ownerSpace !== spaceFilter)) return false;
      if (node.type === "collection" || isCaptureNotebook(node)) return true;
      const title = node.title.trim();
      return Boolean((title && title !== UNTITLED_PAGE_LABEL) || node.excerpt?.trim() || extractStaticExcerpt(node));
    }).sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""));
  }, [defaultSpaceId, nodes, recent, spaceFilter, spaceNames]);
  const recentNodes = showAll ? recents : recents.slice(0, RECENT_LIMIT);
  const userName = self?.displayName || self?.handle;
  return (
    <div className={styles.home} data-testid="home-pane">
      <header className={styles.hero}>
        <h1 className={styles.greeting} data-testid="home-greeting">
          {greetingPrefix()}{userName ? `，${userName}` : ""}
        </h1>
        <div className={styles.quickBar} role="group" aria-label="工作台操作">
          <button type="button" className={styles.quickBtn} data-primary="true"
            data-testid="home-new-doc" onClick={() => targetSpaceId && onCreateDoc(targetSpaceId)} disabled={creating || !targetSpaceId}>
            <span aria-hidden>+</span> 新建文档
          </button>
          <button type="button" className={styles.quickBtn} data-testid="home-new-collection"
            onClick={() => targetSpaceId && onCreateCollection(targetSpaceId)} disabled={creating || !targetSpaceId}>
            <TableIcon size={16} /> 新建数据库
          </button>
          <button type="button" className={styles.quickBtn} onClick={onOpenCapture}>
            <BoltIcon size={16} /> 快速捕获
          </button>
          <button type="button" className={styles.quickBtn} data-testid="home-dispatch-agent" onClick={onDispatchAgent}>
            <AgentIcon size={16} /> {DISPATCH_TASK_LABEL}
          </button>
          {spaces.length > 1 && <label className={styles.createSpace}>
            新建至
            <select value={targetSpaceId ?? ""} onChange={(event) => setCreateIn(event.target.value)}>
              {!targetSpaceId && <option value="" disabled>选择空间</option>}
              {spaces.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
            </select>
          </label>}
        </div>
      </header>

      <section className={styles.section} data-testid="home-recent">
        <div className={styles.sectionHeader}>
          <h2 className={styles.sectionTitle}>继续编辑</h2>
          {recents.length > RECENT_LIMIT && (
            <button type="button" className={styles.sectionLink} aria-expanded={showAll}
              onClick={() => setShowAll(!showAll)} data-testid="home-open-all-pages">
              {showAll ? "收起列表" : "查看全部 →"}
            </button>
          )}
        </div>
        <SpaceFilterControl spaces={spaces} value={spaceFilter} aria-label="继续编辑的空间筛选"
          onChange={(spaceId) => {
            setShowAll(false);
            navigate({ kind: "home", spaceId: spaceId ?? undefined });
          }} />
        {recentNodes.length === 0 ? (
          <p className={styles.emptyLine}>{loading ? "正在加载页面…" : "暂无最近编辑的页面"}</p>
        ) : (
          <div className={styles.cardGrid}>
            {recentNodes.map((node) => {
              const icon = readPageIcon(node.props);
              const cover = readPageCover(node.props);
              const spaceName = spaceNames.get(node.spaceId ?? defaultSpaceId ?? "");
              const typeLabel = node.type === "collection" ? "数据库" : "文档";
              const pageIcon = icon ? <span className={styles.cardEmoji}>{icon}</span>
                : node.type === "collection" ? <TableIcon size={16} /> : <FileDocIcon size={16} />;
              const excerpt = node.type !== "collection" && typeof node.excerpt === "string"
                ? normalizeExcerpt(node.excerpt)
                : extractStaticExcerpt(node);
              return (
                <AppLink key={node.id} to={pageRoute(node)} className={styles.docCard}
                  data-home-node-id={node.id} data-has-cover={String(Boolean(cover))}>
                  <div className={styles.cardHeading}>
                    {cover ? (
                      <CoverThumb key={cover.value} cover={cover} token={token} fallback={pageIcon} />
                    ) : (
                      <span className={styles.cardThumb} aria-hidden>{pageIcon}</span>
                    )}
                    <span className={styles.cardTitle}>{displayNavTitle(node)}</span>
                  </div>
                  <p className={styles.cardExcerpt} data-empty={!excerpt ? true : undefined}>
                    {(excerpt ?? "暂无摘要") || "空白文档"}
                  </p>
                  <div className={styles.cardFooter}>
                    <time className={styles.cardTime} dateTime={node.updatedAt} title={formatEditedFull(node.updatedAt)}>
                      {formatRelativeTimeZh(node.updatedAt, "编辑") || "最近更新"}
                    </time>
                    {spaceName && <span className={styles.cardTypeBadge} title={`${spaceName} · ${typeLabel}`}>{spaceName}</span>}
                  </div>
                </AppLink>
              );
            })}
          </div>
        )}

      </section>

      <section className={styles.section} data-testid="home-action-queue">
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
            <button type="button" className={styles.sectionLink} onClick={onDispatchAgent}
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
  );
}
