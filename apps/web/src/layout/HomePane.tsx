import { useEffect, useMemo, useState } from "react";
import { EmptyState } from "@syno/ui";
import { callOp, getPrincipalSelf, type PrincipalSelf } from "../lib/api.ts";
import { formatShortcut } from "../lib/shortcuts.ts";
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
import AllPagesModal from "./AllPagesModal.tsx";
import styles from "./HomePane.module.css";

export interface HomeNodeItem {
  id: string;
  spaceId?: string;
  title: string;
  type?: string;
  parentId?: string | null;
  reviewState?: string;
  excerpt?: string;
  props?: Record<string, unknown>;
  updatedAt?: string;
}

export type HomeInboxTab = "proposals" | "mentions" | "stale" | "failedTasks";

interface Props {
  token: string;
  spaceId?: string | null;
  spaceName: string;
  spaceCount?: number;
  nodes: HomeNodeItem[];
  favoriteNodes: HomeNodeItem[];
  inboxTotal: number;
  inboxStaleCount: number;
  creating: boolean;
  canCreate: boolean;
  busyImport: boolean;
  onOpenNode: (nodeId: string) => void;
  onCreateDoc: () => void;
  onCreateCollection: () => void;
  onOpenCapture: () => void;
  onOpenSearch: () => void;
  onOpenInbox: (tab?: HomeInboxTab) => void;
  onImportMarkdown: () => void;
  onConnectAgent?: () => void;
}

const MAX_EXCERPT_LEN = 120;
const excerptCache = new Map<string, { updatedAt: string; text: string }>();

function normalizeExcerpt(raw: string): string {
  const collapsed = raw.replace(/\s+/g, " ").trim();
  if (!collapsed) return "";
  return collapsed.length > MAX_EXCERPT_LEN
    ? `${collapsed.slice(0, MAX_EXCERPT_LEN - 1)}…`
    : collapsed;
}

function extractStaticExcerpt(node: HomeNodeItem): string | null {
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

function formatTodayZh(): string {
  try {
    return new Intl.DateTimeFormat("zh-CN", {
      month: "long",
      day: "numeric",
      weekday: "long",
    }).format(new Date());
  } catch {
    return "";
  }
}

function CoverThumb({ cover, token }: { cover: PageCover; token: string }) {
  const [resolvedUrl, setResolvedUrl] = useState("");

  useEffect(() => {
    if (cover.type !== "url") {
      setResolvedUrl("");
      return;
    }
    if (!isProtectedFileUrl(cover.value)) {
      setResolvedUrl(cover.value);
      return;
    }
    let cancelled = false;
    const { promise, release } = acquireProtectedImageUrl(cover.value, token);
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
  }, [cover, token]);

  if (cover.type === "url") {
    return (
      <div className={styles.cardCover}>
        {resolvedUrl ? (
          <img
            src={resolvedUrl}
            alt=""
            className={styles.cardCoverImg}
            style={{ objectPosition: `50% ${cover.positionY}%` }}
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
      style={{ background: cover.value }}
      aria-hidden
    />
  );
}

export default function HomePane({
  token,
  spaceId,
  spaceName,
  spaceCount = 1,
  nodes,
  favoriteNodes,
  inboxTotal,
  inboxStaleCount,
  creating,
  canCreate,
  busyImport,
  onOpenNode,
  onCreateDoc,
  onCreateCollection,
  onOpenCapture,
  onOpenSearch,
  onOpenInbox,
  onImportMarkdown,
  onConnectAgent,
}: Props) {
  const [self, setSelf] = useState<PrincipalSelf | null>(null);
  const [allPagesOpen, setAllPagesOpen] = useState(false);

  useEffect(() => {
    let cancelled = false;
    getPrincipalSelf(token)
      .then((p) => {
        if (!cancelled) setSelf(p);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [token]);

  const visibleNodes = useMemo(
    () => nodes.filter((n) => n.type !== "record"),
    [nodes],
  );

  const recentNodes = useMemo(() => {
    return [...visibleNodes]
      .sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""))
      .slice(0, 8);
  }, [visibleNodes]);

  const [docExcerpts, setDocExcerpts] = useState<Record<string, string>>(() => {
    const init: Record<string, string> = {};
    for (const [id, entry] of excerptCache.entries()) {
      init[id] = entry.text;
    }
    return init;
  });

  const effectiveSpaceId = spaceId ?? recentNodes[0]?.spaceId ?? null;

  useEffect(() => {
    const cachedSync: Record<string, string> = {};
    let hasCachedSync = false;
    let missingCount = 0;

    for (const node of recentNodes) {
      if (node.type === "collection") continue;
      if (readPageCover(node.props)) continue;
      if (extractStaticExcerpt(node) !== null) continue;
      const stamp = node.updatedAt ?? "";
      if (typeof node.excerpt === "string") {
        const text = normalizeExcerpt(node.excerpt);
        excerptCache.set(node.id, { updatedAt: stamp, text });
        cachedSync[node.id] = text;
        hasCachedSync = true;
        continue;
      }
      const cached = excerptCache.get(node.id);
      if (cached && cached.updatedAt === stamp) {
        cachedSync[node.id] = cached.text;
        hasCachedSync = true;
      } else {
        missingCount += 1;
      }
    }

    if (hasCachedSync) {
      setDocExcerpts((prev) => {
        for (const [id, text] of Object.entries(cachedSync)) {
          if (prev[id] !== text) return { ...prev, ...cachedSync };
        }
        return prev;
      });
    }

    if (missingCount === 0 || !effectiveSpaceId) return;

    let cancelled = false;
    void callOp<{ nodes: HomeNodeItem[] }>(
      "node.list",
      { spaceId: effectiveSpaceId, limit: 8, excludeTypes: ["record"], includeExcerpt: true },
      token,
    )
      .then((res) => {
        if (cancelled || !Array.isArray(res.nodes)) return;
        const fetched: Record<string, string> = {};
        for (const item of res.nodes) {
          if (typeof item.excerpt !== "string") continue;
          const text = normalizeExcerpt(item.excerpt);
          excerptCache.set(item.id, { updatedAt: item.updatedAt ?? "", text });
          fetched[item.id] = text;
        }
        if (Object.keys(fetched).length === 0) return;
        setDocExcerpts((prev) => {
          let changed = false;
          const next = { ...prev };
          for (const [id, text] of Object.entries(fetched)) {
            if (next[id] !== text) {
              next[id] = text;
              changed = true;
            }
          }
          return changed ? next : prev;
        });
      })
      .catch(() => {});

    return () => {
      cancelled = true;
    };
  }, [recentNodes, effectiveSpaceId, token]);

  const stats = useMemo(() => {
    let docs = 0;
    let collections = 0;
    let verified = 0;
    for (const n of visibleNodes) {
      if (n.type === "collection") collections += 1;
      else docs += 1;
      if (n.reviewState === "verified") verified += 1;
    }
    return { docs, collections, verified };
  }, [visibleNodes]);

  const userName = self?.displayName || self?.handle || "";
  const greetingText = userName ? `${greetingPrefix()}，${userName}` : greetingPrefix();

  return (
    <div className={styles.home} data-testid="home-pane">
      {/* 顶部问候与日期 */}
      <header className={styles.hero}>
        <p className={styles.dateLine}>
          {spaceName} · {formatTodayZh()}
        </p>
        <h1 className={styles.greeting} data-testid="home-greeting">
          {greetingText}
        </h1>
      </header>

      {/* 快捷新建条 */}
      <section className={styles.quickBar} aria-label="快捷操作">
        <button
          type="button"
          className={styles.quickBtn}
          data-primary="true"
          onClick={onCreateDoc}
          disabled={creating || !canCreate}
          data-testid="home-new-doc"
        >
          <span className={styles.quickGlyph} aria-hidden>＋</span>
          <span>新建文档</span>
        </button>
        <button
          type="button"
          className={styles.quickBtn}
          onClick={onCreateCollection}
          disabled={creating || !canCreate}
          data-testid="home-new-collection"
        >
          <TableIcon size={16} className={styles.quickIcon} />
          <span>新建数据库</span>
        </button>
        <button
          type="button"
          className={styles.quickBtn}
          onClick={onImportMarkdown}
          disabled={!canCreate || busyImport}
          data-testid="home-import-markdown"
        >
          <ImportMdIcon className={styles.quickIcon} />
          <span>{busyImport ? "导入中…" : "导入 Markdown"}</span>
        </button>
        <button
          type="button"
          className={styles.quickBtn}
          onClick={onOpenCapture}
          data-testid="home-quick-capture"
        >
          <BoltIcon size={16} className={styles.quickIcon} />
          <span>快速捕获</span>
          <kbd className={styles.kbd}>{formatShortcut("Alt+N")}</kbd>
        </button>
        <button
          type="button"
          className={styles.quickBtn}
          onClick={onOpenSearch}
          data-testid="home-open-search"
        >
          <span className={styles.quickGlyph} aria-hidden>⌘</span>
          <span>命令面板</span>
          <kbd className={styles.kbd}>{formatShortcut("Mod+K")}</kbd>
        </button>
        {onConnectAgent && (
          <button
            type="button"
            className={styles.quickBtn}
            onClick={onConnectAgent}
            data-testid="home-connect-agent"
          >
            <AgentIcon size={16} className={styles.quickIcon} />
            <span>接入 Agent</span>
          </button>
        )}
      </section>

      {/* 最近访问 / 近期修改 */}
      <section className={styles.section} data-testid="home-recent">
        <div className={styles.sectionHeader}>
          <h2 className={styles.sectionTitle}>最近编辑</h2>
          {visibleNodes.length > 0 && (
            <div className={styles.sectionActions}>
              <span className={styles.sectionMeta}>共 {visibleNodes.length} 个页面</span>
              <button
                type="button"
                className={styles.sectionLink}
                onClick={() => setAllPagesOpen(true)}
                data-testid="home-open-all-pages"
              >
                查看全部
                <span aria-hidden> →</span>
              </button>
            </div>
          )}
        </div>
        {recentNodes.length === 0 ? (
          <EmptyState className={styles.emptyCard}>
            <p className={styles.emptyTitle}>当前空间还没有页面</p>
            <p className={styles.emptyDesc}>
              新建第一篇文档写起来，或将现有的 Markdown 笔记导入「{spaceName}」。
            </p>
            <div className={styles.emptyActions}>
              <button
                type="button"
                className={styles.quickBtn}
                onClick={onCreateDoc}
                disabled={creating || !canCreate}
              >
                新建文档
              </button>
              <button
                type="button"
                className={styles.quickBtn}
                onClick={onImportMarkdown}
                disabled={!canCreate || busyImport}
              >
                导入 Markdown
              </button>
              {onConnectAgent && (
                <button
                  type="button"
                  className={styles.quickBtn}
                  onClick={onConnectAgent}
                >
                  接入第一个 Agent
                </button>
              )}
            </div>
          </EmptyState>
        ) : (
          <div className={styles.cardGrid}>
            {recentNodes.map((node) => {
              const icon = readPageIcon(node.props);
              const cover = readPageCover(node.props);
              const isCollection = node.type === "collection";
              const typeLabel = isCollection ? "数据库" : "文档";
              const staticExcerpt = extractStaticExcerpt(node);
              const hasFetchedExcerpt = Object.prototype.hasOwnProperty.call(docExcerpts, node.id);
              const excerptText = staticExcerpt ?? (hasFetchedExcerpt ? docExcerpts[node.id] : null);
              const timeText = formatRelativeTimeZh(node.updatedAt, "编辑") || "最近更新";

              return (
                <a
                  key={node.id}
                  href={`?n=${encodeURIComponent(node.id)}`}
                  className={styles.docCard}
                  data-home-node-id={node.id}
                  data-has-cover={cover ? "true" : "false"}
                  onClick={(event) => {
                    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
                    event.preventDefault();
                    onOpenNode(node.id);
                  }}
                >
                  {cover ? (
                    <>
                      <CoverThumb cover={cover} token={token} />
                      <div className={styles.cardBody}>
                        <div className={styles.cardIconWrap} aria-hidden>
                          {icon ? (
                            <span className={styles.cardEmoji}>{icon}</span>
                          ) : isCollection ? (
                            <TableIcon size={16} className={styles.quickIcon} />
                          ) : (
                            <FileDocIcon size={16} className={styles.quickIcon} />
                          )}
                        </div>
                        <div className={styles.cardTitle}>{node.title || "无标题"}</div>
                        <div className={styles.cardFooter}>
                          <span className={styles.cardTime}>{timeText}</span>
                          <span className={styles.cardTypeBadge}>{typeLabel}</span>
                        </div>
                      </div>
                    </>
                  ) : (
                    <>
                      <div className={styles.cardCompactHeader}>
                        <div className={styles.cardCompactIcon} aria-hidden>
                          {icon ? (
                            <span className={styles.cardEmoji}>{icon}</span>
                          ) : isCollection ? (
                            <TableIcon size={16} className={styles.quickIcon} />
                          ) : (
                            <FileDocIcon size={16} className={styles.quickIcon} />
                          )}
                        </div>
                        <span className={styles.cardTypeBadge}>{typeLabel}</span>
                      </div>
                      <div className={styles.cardBodyNoCover}>
                        <div className={styles.cardTitle}>{node.title || "无标题"}</div>
                        {excerptText !== null && (
                          <p
                            className={
                              excerptText
                                ? styles.cardExcerpt
                                : `${styles.cardExcerpt} ${styles.cardExcerptEmpty}`
                            }
                          >
                            {excerptText || "空白文档"}
                          </p>
                        )}
                        <div className={styles.cardFooter}>
                          <span className={styles.cardTime}>{timeText}</span>
                        </div>
                      </div>
                    </>
                  )}
                </a>
              );
            })}
          </div>
        )}
      </section>

      {/* 收藏夹快捷卡片区 */}
      {favoriteNodes.length > 0 && (
        <section className={styles.section} data-testid="home-favorites">
          <div className={styles.sectionHeader}>
            <h2 className={styles.sectionTitle}>
              <StarIcon filled size={16} className={styles.starIcon} />
              <span>收藏夹</span>
            </h2>
            <span className={styles.sectionMeta}>{favoriteNodes.length} 个常用页面</span>
          </div>
          <div className={styles.favGrid}>
            {favoriteNodes.map((fav) => {
              const icon = readPageIcon(fav.props);
              return (
                <a
                  key={fav.id}
                  href={`?n=${encodeURIComponent(fav.id)}`}
                  className={styles.favCard}
                  data-home-fav-id={fav.id}
                  onClick={(event) => {
                    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
                    event.preventDefault();
                    onOpenNode(fav.id);
                  }}
                >
                  <span className={styles.favIcon} aria-hidden>
                    {icon ? (
                      icon
                    ) : fav.type === "collection" ? (
                      <TableIcon size={16} className={styles.quickIcon} />
                    ) : (
                      <FileDocIcon size={16} className={styles.quickIcon} />
                    )}
                  </span>
                  <div className={styles.favMeta}>
                    <span className={styles.favTitle}>{fav.title || "无标题"}</span>
                    <span className={styles.favSub}>
                      {fav.type === "collection" ? "数据库" : "文档"}
                      {fav.updatedAt ? ` · ${formatRelativeTimeZh(fav.updatedAt)}` : ""}
                    </span>
                  </div>
                </a>
              );
            })}
          </div>
        </section>
      )}

      {/* 待办与治理概览 */}
      <section className={styles.section} data-testid="home-governance">
        <div className={styles.sectionHeader}>
          <h2 className={styles.sectionTitle}>待办与治理概览</h2>
        </div>
        <div className={styles.govGrid}>
          <div className={styles.govCard}>
            <div className={styles.govTop}>
              <span className={styles.govLabel}>
                {spaceCount > 1 ? "收件箱待审 · 全部空间" : "收件箱待审"}
              </span>
              <span
                className={styles.govValue}
                data-accent={inboxTotal > 0 ? "true" : undefined}
              >
                {inboxTotal}
              </span>
            </div>
            <p className={styles.govHint}>
              {inboxTotal > 0
                ? `${spaceCount > 1 ? "全工作空间共有" : "当前有"} ${inboxTotal} 条 Agent 提案或待复核条目等待处理`
                : "暂无待审提案，工作区运转顺畅"}
            </p>
            <button
              type="button"
              className={styles.govLinkBtn}
              data-testid="home-open-inbox-proposals"
              onClick={() => onOpenInbox("proposals")}
            >
              进入收件箱 →
            </button>
          </div>

          <div className={styles.govCard}>
            <div className={styles.govTop}>
              <span className={styles.govLabel}>
                {spaceCount > 1 ? "过期知识提醒 · 全部空间" : "过期知识提醒"}
              </span>
              <span
                className={styles.govValue}
                data-warn={inboxStaleCount > 0 ? "true" : undefined}
              >
                {inboxStaleCount}
              </span>
            </div>
            <p className={styles.govHint}>
              {inboxStaleCount > 0
                ? `${spaceCount > 1 ? "全工作空间有 " : ""}${inboxStaleCount} 篇已验证知识到达复盘周期`
                : "所有已验证文档均在有效期内"}
            </p>
            <button
              type="button"
              className={styles.govLinkBtn}
              data-testid="home-open-inbox-stale"
              onClick={() => onOpenInbox("stale")}
            >
              查看复盘清单 →
            </button>
          </div>

          <div className={styles.govCard}>
            <div className={styles.govTop}>
              <span className={styles.govLabel}>空间知识资产</span>
              <span className={styles.govValue}>{visibleNodes.length}</span>
            </div>
            <p className={styles.govHint}>
              {stats.docs} 篇文档 · {stats.collections} 个数据库 · {stats.verified} 篇已验证
            </p>
            <button
              type="button"
              className={styles.govLinkBtn}
              onClick={onOpenSearch}
            >
              检索全部内容 →
            </button>
          </div>
        </div>
      </section>

      <AllPagesModal
        open={allPagesOpen}
        nodes={visibleNodes}
        spaceName={spaceName}
        onClose={() => setAllPagesOpen(false)}
        onOpenNode={onOpenNode}
      />
    </div>
  );
}
