import { useEffect, useMemo, useState } from "react";
import { callOp, getPrincipalSelf, type PrincipalSelf } from "../lib/api.ts";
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
  StarIcon,
  TableIcon,
} from "../components/icons.tsx";
import type { PresenceEntry } from "../editor/EditorPane.tsx";
import type { CategoryTab, InboxCounts } from "../proposals/ProposalInbox.tsx";
import type { NavNode } from "./shell/types.ts";
import styles from "./HomePane.module.css";

interface Props {
  token: string;
  spaceId: string | null;
  nodes: NavNode[];
  favoriteNodes: NavNode[];
  inboxCounts: InboxCounts;
  presence: PresenceEntry[];
  agentRefreshKey: number;
  creating: boolean;
  canCreate: boolean;
  busyImport: boolean;
  onOpenNode: (nodeId: string) => void;
  onOpenAllPages: () => void;
  onCreateDoc: () => void;
  onCreateCollection: () => void;
  onOpenCapture: () => void;
  onOpenSearch: () => void;
  onOpenInbox: (tab: CategoryTab) => void;
  onImportMarkdown: () => void;
  onConnectAgent: () => void;
  onOpenAgents: () => void;
}

const MAX_EXCERPT_LEN = 120;
const RECENT_LIMIT = 8;
const INBOX_QUEUE = [
  { tab: "proposals", label: "待批提案", detail: "审核 Agent 提交的修改" },
  { tab: "mentions", label: "未读提及", detail: "查看提到你的内容" },
  { tab: "stale", label: "过期知识", detail: "复盘待验证的页面" },
  { tab: "failedTasks", label: "失败任务", detail: "查看任务失败原因" },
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

function ImportMdIcon({ className }: { className?: string }) {
  return (
    <svg
      className={className}
      width={16}
      height={16}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
      <polyline points="17 8 12 3 7 8" />
      <line x1="12" y1="3" x2="12" y2="15" />
    </svg>
  );
}

function greetingPrefix(): string {
  const hour = new Date().getHours();
  if (hour < 6) return "夜深了";
  if (hour < 12) return "早上好";
  if (hour < 14) return "中午好";
  if (hour < 18) return "下午好";
  return "晚上好";
}

function CoverThumb({ cover, token }: { cover: PageCover; token: string }) {
  const [resolvedUrl, setResolvedUrl] = useState("");
  const { type, value, positionY } = cover;

  useEffect(() => {
    if (type !== "url") {
      setResolvedUrl("");
      return;
    }
    if (!isProtectedFileUrl(value)) {
      setResolvedUrl(value);
      return;
    }
    let cancelled = false;
    const { promise, release } = acquireProtectedImageUrl(value, token);
    promise
      .then((blobUrl) => {
        if (!cancelled) setResolvedUrl(blobUrl);
      })
      .catch(() => {
        if (!cancelled) setResolvedUrl("");
      });
    return () => {
      cancelled = true;
      release();
    };
  }, [type, value, token]);

  if (type === "url") {
    return (
      <div className={styles.cardCover}>
        {resolvedUrl ? (
          <img
            src={resolvedUrl}
            alt=""
            className={styles.cardCoverImg}
            style={{ objectPosition: `50% ${positionY}%` }}
            loading="lazy"
          />
        ) : (
          <div className={styles.cardCoverLoading} aria-hidden />
        )}
      </div>
    );
  }
  return (
    <div
      className={styles.cardCover}
      style={{ background: value }}
      aria-hidden
    />
  );
}

export default function HomePane({
  token,
  spaceId,
  nodes,
  favoriteNodes,
  inboxCounts,
  presence,
  agentRefreshKey,
  creating,
  canCreate,
  busyImport,
  onOpenNode,
  onOpenAllPages,
  onCreateDoc,
  onCreateCollection,
  onOpenCapture,
  onOpenSearch,
  onOpenInbox,
  onImportMarkdown,
  onConnectAgent,
  onOpenAgents,
}: Props) {
  const [self, setSelf] = useState<PrincipalSelf | null>(null);
  const [recent, setRecent] = useState<{ spaceId: string; nodes: NavNode[] } | null>(null);
  const [agentCount, setAgentCount] = useState<number | null>(null);
  const [tasks, setTasks] = useState<AgentTaskView[] | null>(null);

  useEffect(() => {
    let cancelled = false;
    void getPrincipalSelf(token).then((principal) => {
      if (!cancelled) setSelf(principal);
    }).catch(() => {});
    void callOp<{ principals: PrincipalSelf[] }>("principal.list", { kind: "agent" }, token).then(({ principals }) => {
      if (!cancelled) setAgentCount(principals.length);
    }).catch(() => {});
    void callOp<{ tasks: AgentTaskView[] }>("agent.listTasks", { limit: 5 }, token).then(({ tasks }) => {
      if (!cancelled) setTasks(tasks);
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [token, agentRefreshKey]);

  useEffect(() => {
    if (!spaceId) return;
    let cancelled = false;
    void callOp<{ nodes: NavNode[] }>("node.list", {
      spaceId,
      sortBy: "updatedAt",
      limit: RECENT_LIMIT,
      excludeTypes: ["record"],
      includeExcerpt: true,
    }, token).then(({ nodes }) => {
      if (!cancelled) setRecent({ spaceId, nodes });
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [spaceId, token, nodes]);

  const localRecents = useMemo(() => [...nodes]
    .sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""))
    .slice(0, RECENT_LIMIT), [nodes]);
  const recentNodes = recent?.spaceId === spaceId ? recent.nodes : localRecents;
  const onlineAgents = presence.filter((entry) => entry.kind === "agent");
  const userName = self?.displayName || self?.handle;
  const openPage = (event: React.MouseEvent<HTMLAnchorElement>, id: string) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    onOpenNode(id);
  };

  return (
    <div className={styles.home} data-testid="home-pane">
      <header className={styles.hero}>
        <h1 className={styles.greeting} data-testid="home-greeting">
          {greetingPrefix()}{userName ? `，${userName}` : ""}
        </h1>
        <div className={styles.quickBar} role="group" aria-label="工作台操作">
          <button type="button" className={styles.quickBtn} data-primary="true"
            data-testid="home-new-doc" onClick={onCreateDoc} disabled={creating || !canCreate}>
            <span aria-hidden>+</span> 新建文档
          </button>
          <button type="button" className={styles.quickBtn} data-testid="home-new-collection"
            onClick={onCreateCollection} disabled={creating || !canCreate}>
            <TableIcon size={16} /> 新建数据库
          </button>
          <button type="button" className={styles.quickBtn} data-testid="home-quick-capture" onClick={onOpenCapture}>
            <BoltIcon size={16} /> 快速捕获
          </button>
          <button type="button" className={styles.quickBtn} data-testid="home-open-search" onClick={onOpenSearch}>
            命令面板
          </button>
          <button type="button" className={styles.quickBtn} data-testid="home-import-markdown"
            onClick={onImportMarkdown} disabled={!canCreate || busyImport}>
            <ImportMdIcon /> 导入 Markdown
          </button>
        </div>
      </header>

      <section className={styles.section} data-testid="home-recent">
        <div className={styles.sectionHeader}>
          <h2 className={styles.sectionTitle}>继续编辑</h2>
          {nodes.length > 0 && (
            <div className={styles.sectionActions}>
              <span className={styles.sectionMeta}>共 {nodes.length} 个页面</span>
              <button type="button" className={styles.sectionLink} onClick={onOpenAllPages} data-testid="home-open-all-pages">
                查看全部 <span aria-hidden>→</span>
              </button>
            </div>
          )}
        </div>
        {recentNodes.length === 0 ? (
          <p className={styles.emptyLine}>当前空间还没有页面</p>
        ) : (
          <div className={styles.cardGrid}>
            {recentNodes.map((node) => {
              const icon = readPageIcon(node.props);
              const cover = readPageCover(node.props);
              const typeLabel = node.type === "collection" ? "数据库" : "文档";
              const pageIcon = icon ? <span className={styles.cardEmoji}>{icon}</span>
                : node.type === "collection" ? <TableIcon size={16} /> : <FileDocIcon size={16} />;
              const excerpt = extractStaticExcerpt(node)
                ?? (typeof node.excerpt === "string" ? normalizeExcerpt(node.excerpt) : null);
              return (
                <a key={node.id} href={`?n=${encodeURIComponent(node.id)}`} className={styles.docCard}
                  data-home-node-id={node.id} data-has-cover={String(Boolean(cover))}
                  onClick={(event) => openPage(event, node.id)}>
                  {cover ? <CoverThumb cover={cover} token={token} /> : (
                    <div className={styles.cardCompactHeader}>
                      <div className={styles.cardCompactIcon} aria-hidden>{pageIcon}</div>
                      <span className={styles.cardTypeBadge}>{typeLabel}</span>
                    </div>
                  )}
                  <div className={cover ? styles.cardBody : styles.cardBodyNoCover}>
                    {cover && <div className={styles.cardIconWrap} aria-hidden>{pageIcon}</div>}
                    <div className={styles.cardTitle}>{node.title || "无标题"}</div>
                    {excerpt !== null && (
                      <p className={styles.cardExcerpt} data-empty={excerpt === "" ? true : undefined}>
                        {excerpt || "空白文档"}
                      </p>
                    )}
                    <div className={styles.cardFooter}>
                      <span className={styles.cardTime}>{formatRelativeTimeZh(node.updatedAt, "编辑") || "最近更新"}</span>
                      {cover && <span className={styles.cardTypeBadge}>{typeLabel}</span>}
                    </div>
                  </div>
                </a>
              );
            })}
          </div>
        )}

        {favoriteNodes.length > 0 && (
          <div className={styles.favorites} role="group" aria-label="收藏夹" data-testid="home-favorites">
            <span className={styles.favoriteLabel}><StarIcon filled size={16} /> 收藏夹</span>
            <ul className={styles.favoriteList}>
              {favoriteNodes.map((page) => (
                <li key={page.id}>
                  <a href={`?n=${encodeURIComponent(page.id)}`} className={styles.sectionLink}
                    data-home-fav-id={page.id} onClick={(event) => openPage(event, page.id)}>
                    {page.title || "无标题"}
                  </a>
                </li>
              ))}
            </ul>
          </div>
        )}
      </section>

      <section className={styles.section} data-testid="home-action-queue">
        <h2 className={styles.sectionTitle}>待我处理</h2>
        {inboxCounts.total === 0 ? <p className={styles.emptyLine}>没有待处理事项</p> : (
          <ul className={styles.queue}>
            {INBOX_QUEUE.map(({ tab, label, detail }) => (
              <li key={tab}>
                <button type="button" className={styles.queueRow} data-testid={`home-open-inbox-${tab}`}
                  onClick={() => onOpenInbox(tab)}>
                  <strong>{label}</strong>
                  <span className={styles.sectionMeta}>{detail}</span>
                  <span className={styles.queueCount} data-kind={tab} data-empty={inboxCounts[tab] === 0 || undefined}>
                    {inboxCounts[tab]}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className={styles.section} data-testid="home-agent-activity">
        <div className={styles.sectionHeader}>
          <h2 className={styles.sectionTitle}><AgentIcon size={16} /> Agent 动态</h2>
          <div className={styles.sectionActions}>
            <button type="button" className={styles.sectionLink} onClick={onConnectAgent}
              data-testid="home-connect-agent">接入 Agent</button>
            <button type="button" className={styles.sectionLink} onClick={onOpenAgents}
              data-testid="home-open-agents">查看 Agents <span aria-hidden>→</span></button>
          </div>
        </div>
        <div className={styles.agentActivity}>
          <div>
            <h3 className={styles.subheading}>在线 Agent{agentCount === null ? "" : `（${onlineAgents.length}/${agentCount}）`}</h3>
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
        {inboxCounts.proposals > 0 && (
          <button type="button" className={styles.proposalLink} onClick={() => onOpenInbox("proposals")}>
            {inboxCounts.proposals} 条待审提案 <span aria-hidden>→</span>
          </button>
        )}
      </section>
    </div>
  );
}
