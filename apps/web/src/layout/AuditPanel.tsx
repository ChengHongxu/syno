import { useEffect, useMemo, useState } from "react";
import { callOp } from "../lib/api.ts";
import { formatReviewState, UNTITLED_PAGE_LABEL } from "../lib/domain-labels.ts";
import { formatRelativeTimeZh } from "../lib/page-identity.ts";
import { DocumentPanel } from "./DocumentPanel.tsx";
import { aggregateInspectorActivity, type InspectorActivity } from "./inspector-activity.ts";
import styles from "./AuditPanel.module.css";

interface PrincipalView {
  id: string;
  kind: "human" | "agent" | "service";
  displayName: string;
}

interface ChangeView {
  id: string;
  op: string;
  principalId: string;
  nodeId: string | null;
  payload: Record<string, unknown>;
  createdAt: string;
}

interface BacklinkItem {
  sourceNodeId: string;
  title: string;
  blockId: string;
  kind?: "references" | "block_ref" | "embeds" | "uncreated" | "rel_field";
  targetBlockId?: string | null;
  fieldName?: string | null;
  sourceType?: string;
  sourceParentId?: string | null;
  snippet: string;
  spaceId: string;
  updatedAt: string;
}

interface EdgeItem {
  direction: "incoming" | "outgoing";
  kind: string;
  counterpartNodeId: string | null;
  counterpartTitle: string;
  snippet: string;
}

export interface AuditPanelProps {
  token: string;
  nodeId: string | null;
  nodeTitle: string | null;
  narrow?: boolean;
  onClose?: () => void;
  onOpenHistory?: () => void;
  onSelectNode?: (nodeId: string) => void;
  embeddedTab?: "activity" | "backlinks";
}

type TabId = "updates" | "backlinks";

const TABS: ReadonlyArray<{ id: TabId; label: string }> = [
  { id: "updates", label: "动态" },
  { id: "backlinks", label: "反链" },
];

const NOOP = () => {};

/** 完整 op 映射表：确保面板中永不暴露英文内部 op 键名 */
const OP_LABEL: Record<string, string> = {
  "node.create": "创建了页面",
  "node.updateTitle": "修改了页面标题",
  "node.updateBody": "编辑了页面正文",
  "node.setBlocks": "编辑了页面正文",
  "node.patchBlocks": "编辑了页面正文",
  "node.updateProps": "更新了页面属性或设置",
  "node.setReviewState": "更新了验证状态",
  "node.move": "移动了页面位置",
  "node.delete": "删除了页面",
  "node.restore": "恢复了页面",
  "node.createRevision": "保存了版本快照",
  "node.restoreRevision": "恢复了历史版本",
  "node.archive": "归档了页面",
  "node.duplicate": "复制了页面",
  "block.insert": "新增了内容块",
  "block.update": "修改了内容块",
  "block.delete": "删除了内容块",
  "block.move": "调整了内容块顺序",
  "grant.create": "授予了访问权限",
  "grant.update": "调整了访问权限",
  "grant.revoke": "撤销了访问权限",
  "blockAcl.upsert": "设置了块级权限",
  "blockAcl.remove": "移除了块级权限",
  "share.create": "开启了公开分享",
  "share.update": "更新了分享设置",
  "share.revoke": "关闭了公开分享",
  "proposal.create": "提交了修改提案",
  "proposal.approve": "批准了修改提案",
  "proposal.reject": "驳回了修改提案",
  "proposal.apply": "应用了修改提案",
  "comment.create": "发表了评论",
  "comment.reply": "回复了评论",
  "comment.resolve": "解决了评论",
  "comment.reopen": "重新打开了评论",
  "comment.delete": "删除了评论",
  "record.create": "新建了数据记录",
  "record.update": "更新了数据记录",
  "record.delete": "删除了数据记录",
  "collection.create": "创建了数据表",
  "collection.updateSchema": "更新了字段定义",
  "file.upload": "上传了附件",
  "file.delete": "删除了附件",
  "space.create": "创建了空间",
  "space.update": "更新了空间设置",
  "oauth.authorize": "完成了应用授权",
  "webhook.create": "创建了事件订阅",
  "webhook.update": "更新了事件订阅",
  "webhook.delete": "删除了事件订阅",
  "session.undo": "撤销了最近操作",
};

const LEGACY_REVIEW_STATE_LABEL = new Map([
  ["in_review", "审阅中"],
  ["review", "审阅中"],
  ["approved", "已批准"],
  ["published", "已发布"],
  ["archived", "已归档"],
  ["rejected", "已退回"],
]);

const PROPERTY_LABELS = new Map([
  ["pageStyle", "页面样式"],
  ["icon", "图标"],
  ["cover", "封面"],
  ["favorite", "收藏"],
  ["tags", "标签"],
  ["sensitivity", "敏感级别"],
]);

function formatNaturalDiff(payload: Record<string, unknown>): string | null {
  const diff = payload["diff"] as
    | { added?: unknown[]; removed?: unknown[]; changed?: unknown[] }
    | undefined;
  if (!diff || typeof diff !== "object") return null;
  const added = Array.isArray(diff.added) ? diff.added.length : 0;
  const changed = Array.isArray(diff.changed) ? diff.changed.length : 0;
  const removed = Array.isArray(diff.removed) ? diff.removed.length : 0;
  if (added === 0 && changed === 0 && removed === 0) return null;

  if (added === 0 && removed === 0 && changed > 0) {
    return `修改了 ${changed} 处内容`;
  }
  if (changed === 0 && removed === 0 && added > 0) {
    return `新增了 ${added} 个内容块`;
  }
  if (added === 0 && changed === 0 && removed > 0) {
    return `删除了 ${removed} 个内容块`;
  }

  const parts: string[] = [];
  if (added > 0) parts.push(`新增 ${added} 个块`);
  if (changed > 0) parts.push(`修改 ${changed} 处`);
  if (removed > 0) parts.push(`删除 ${removed} 个块`);
  return parts.join("、");
}

function describeChange(change: ChangeView): { summary: string; detail: string | null } {
  const fallbackAction = OP_LABEL[change.op] ?? "更新了页面";
  const payload = change.payload ?? {};
  const diffPhrase = formatNaturalDiff(payload);

  if (
    (change.op === "node.setBlocks" ||
      change.op === "node.patchBlocks" ||
      change.op === "node.updateBody") &&
    diffPhrase
  ) {
    return { summary: diffPhrase, detail: null };
  }

  if (change.op === "node.updateTitle") {
    const nextTitle = typeof payload["title"] === "string" ? payload["title"].trim() : "";
    return {
      summary: fallbackAction,
      detail: nextTitle ? `标题更新为「${nextTitle}」` : null,
    };
  }

  if (change.op === "node.createRevision") {
    const label = typeof payload["label"] === "string" ? payload["label"].trim() : "";
    return {
      summary: fallbackAction,
      detail: label ? `快照备注：${label}` : null,
    };
  }

  if (change.op === "node.setReviewState") {
    const rawState = [payload["after"], payload["state"], payload["reviewState"]].find(
      (value): value is string => typeof value === "string" && value.length > 0,
    );
    const stateLabel = rawState && (LEGACY_REVIEW_STATE_LABEL.get(rawState) ?? formatReviewState(rawState).label);
    return {
      summary: stateLabel ? `将验证状态设为「${stateLabel}」` : fallbackAction,
      detail: null,
    };
  }

  if (change.op === "node.updateProps" && payload["patch"] && typeof payload["patch"] === "object") {
    const keys = Object.keys(payload["patch"]);
    const detail = keys.length > 0 ? keys.map((key) => PROPERTY_LABELS.get(key) ?? key).join("、") : diffPhrase;
    return { summary: fallbackAction, detail };
  }

  return {
    summary: fallbackAction,
    detail: diffPhrase,
  };
}

function getDateBucket(iso: string, startToday: number, startYesterday: number): "今天" | "昨天" | "更早" {
  const ts = new Date(iso).getTime();
  if (Number.isNaN(ts)) return "更早";
  if (ts >= startToday) return "今天";
  if (ts >= startYesterday) return "昨天";
  return "更早";
}

function formatEntryTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  if (Date.now() - d.getTime() < 3_600_000) return formatRelativeTimeZh(iso);
  const pad = (n: number) => String(n).padStart(2, "0");
  const hhmm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const now = new Date();
  const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startYesterday = startToday - 86_400_000;
  if (d.getTime() >= startToday) return `今天 ${hhmm}`;
  if (d.getTime() >= startYesterday) return `昨天 ${hhmm}`;
  if (d.getFullYear() === now.getFullYear()) {
    return `${d.getMonth() + 1}月${d.getDate()}日 ${hhmm}`;
  }
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`;
}

const activityRangeTime = new Intl.DateTimeFormat("zh-CN", {
  month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
});

function backlinkKindLabel(kind?: string, targetBlockId?: string | null, fieldName?: string | null): string {
  switch (kind) {
    case "block_ref":
      return targetBlockId ? `块引用 #${targetBlockId.slice(-6)}` : "块引用";
    case "embeds":
      return "同步嵌入";
    case "rel_field":
      return fieldName ? `数据库关联 · ${fieldName}` : "数据库关联";
    case "uncreated":
      return "待建已绑定";
    default:
      return "页面双链";
  }
}

/**
 * 右侧页面动态与反链面板：
 * 提供按日期分组的中文变更动态（可一键跳转全屏版本历史）以及实时反链/出链关系。
 */
export default function AuditPanel({
  token,
  nodeId,
  nodeTitle,
  narrow,
  onClose,
  onOpenHistory,
  onSelectNode,
  embeddedTab,
}: AuditPanelProps) {
  const [tab, setTab] = useState<TabId>("updates");
  const selectedTab = embeddedTab === "activity" ? "updates" : embeddedTab ?? tab;
  const needsChanges = embeddedTab !== "backlinks";
  const needsLinks = embeddedTab !== "activity";
  const hasNode = Boolean(nodeId);
  const [changes, setChanges] = useState<ChangeView[] | null>(null);
  const [principals, setPrincipals] = useState<Map<string, PrincipalView>>(new Map());
  const [changesFailed, setChangesFailed] = useState(false);

  const [backlinks, setBacklinks] = useState<BacklinkItem[] | null>(null);
  const [edges, setEdges] = useState<EdgeItem[]>([]);
  const [linksFailed, setLinksFailed] = useState(false);

  useEffect(() => {
    setPrincipals(new Map());
    if (!needsChanges || !hasNode) return;
    let cancelled = false;
    callOp<{ principals: PrincipalView[] }>("principal.list", {}, token)
      .then((data) => {
        if (!cancelled) setPrincipals(new Map(data.principals.map((p) => [p.id, p])));
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [needsChanges, token, hasNode]);

  useEffect(() => {
    setChanges(null);
    setChangesFailed(false);
    if (!needsChanges || !nodeId) return;
    let cancelled = false;
    callOp<{ changes: ChangeView[] }>("change.list", { nodeId, limit: 50 }, token)
      .then((data) => {
        if (!cancelled) setChanges(data.changes);
      })
      .catch(() => {
        if (!cancelled) setChangesFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [needsChanges, nodeId, token]);

  useEffect(() => {
    setBacklinks(null);
    setEdges([]);
    setLinksFailed(false);
    if (!needsLinks || !nodeId) return;
    let cancelled = false;
    Promise.all([
      callOp<{ backlinks: BacklinkItem[] }>("node.backlinks", { nodeId, limit: 30 }, token),
      callOp<{ edges: EdgeItem[] }>("node.edges", { nodeId, limit: 50 }, token).catch(() => ({
        edges: [] as EdgeItem[],
      })),
    ])
      .then(([backData, edgeData]) => {
        if (cancelled) return;
        setBacklinks(backData.backlinks);
        setEdges(edgeData.edges);
      })
      .catch(() => {
        if (!cancelled) setLinksFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [needsLinks, nodeId, token]);

  const outgoingLinked = useMemo(() => {
    const seen = new Set<string>();
    const list: EdgeItem[] = [];
    for (const edge of edges) {
      if (edge.direction !== "outgoing" || !edge.counterpartNodeId) continue;
      const key = `${edge.counterpartNodeId}:${edge.kind}`;
      if (seen.has(key)) continue;
      seen.add(key);
      list.push(edge);
    }
    return list;
  }, [edges]);

  const outgoingUncreated = useMemo(
    () => edges.filter((e) => e.direction === "outgoing" && e.kind === "uncreated" && !e.counterpartNodeId),
    [edges],
  );

  const totalLinksCount = (backlinks?.length ?? 0) + outgoingLinked.length + outgoingUncreated.length;

  const body = (
    <div className={styles.body} role={embeddedTab ? undefined : "tabpanel"}>
      {selectedTab === "updates" ? (
        <UpdatesList
          changes={changes}
          principals={principals}
          nodeId={nodeId}
          nodeTitle={nodeTitle}
          failed={changesFailed}
          onOpenHistory={onOpenHistory}
        />
      ) : (
        <BacklinksTab
          nodeId={nodeId}
          backlinks={backlinks}
          outgoingLinked={outgoingLinked}
          outgoingUncreated={outgoingUncreated}
          failed={linksFailed}
          onSelectNode={onSelectNode}
        />
      )}
    </div>
  );

  if (embeddedTab) return body;

  return (
    <DocumentPanel
      narrow={Boolean(narrow)}
      aria-label="页面动态"
      data-testid="audit-drawer"
      onClose={onClose ?? NOOP}
      className={styles.panel}
      data-narrow={narrow ? "true" : undefined}
    >
      <header className={styles.header}>
        <h2 className={styles.headerTitle}>页面动态</h2>
        <button
          type="button"
          className={styles.closeBtn}
          aria-label="关闭页面动态"
          title="关闭页面动态"
          onClick={() => onClose?.()}
        >
          »
        </button>
      </header>

      <div className={styles.tabs} role="tablist" aria-label="页面动态视图">
        {TABS.map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            aria-selected={tab === t.id}
            className={styles.tab}
            onClick={() => setTab(t.id)}
          >
            <span>{t.label}</span>
            {t.id === "backlinks" && totalLinksCount > 0 && (
              <span className={styles.tabCount}>{totalLinksCount}</span>
            )}
          </button>
        ))}
      </div>

      {body}
    </DocumentPanel>
  );
}

function UpdatesList({
  changes,
  principals,
  nodeId,
  nodeTitle,
  failed,
  onOpenHistory,
}: {
  changes: ChangeView[] | null;
  principals: Map<string, PrincipalView>;
  nodeId: string | null;
  nodeTitle: string | null;
  failed: boolean;
  onOpenHistory?: () => void;
}) {
  const groups = useMemo(() => {
    if (!changes?.length) return [];
    const now = new Date();
    const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const startYesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1).getTime();
    const sections: { label: string; key: string; items: InspectorActivity<ChangeView>[] }[] = [];
    for (const item of aggregateInspectorActivity(changes)) {
      const first = item.kind === "group" ? item.entries[0] : item.entry;
      const label = getDateBucket(first.createdAt, startToday, startYesterday);
      const section = sections.at(-1);
      if (section?.label === label) section.items.push(item);
      else sections.push({ label, key: first.id, items: [item] });
    }
    return sections;
  }, [changes]);

  if (!nodeId) return <Empty text="未选中文档。" />;
  if (failed) return <Empty text="页面动态加载失败。" />;
  if (changes === null) return <Empty text="正在加载页面动态…" />;
  if (changes.length === 0) {
    return <Empty text={`「${nodeTitle || UNTITLED_PAGE_LABEL}」还没有变更动态。`} />;
  }

  return (
    <div>
      {groups.map((group) => (
        <section key={group.key} className={styles.groupSection} aria-label={group.label}>
          <h3 className={styles.groupHeading}>{group.label}</h3>
          <ul className={styles.list}>
            {group.items.map((item) => {
              const c = item.kind === "group" ? item.entries[0] : item.entry;
              const who = principals.get(c.principalId);
              const isAgent = who?.kind === "agent";
              const name = who?.displayName ?? "成员";
              const { summary, detail } = item.kind === "group"
                ? { summary: `更新了 ${item.entries.length} 次页面属性或设置`, detail: null }
                : describeChange(c);
              const timeStr = item.kind === "group"
                ? activityRangeTime.formatRange(new Date(item.startedAt), new Date(item.endedAt))
                : formatEntryTime(c.createdAt);

              const content = (
                <>
                  <span
                    className={styles.avatar}
                    data-agent={isAgent ? "true" : undefined}
                    aria-hidden="true"
                  >
                    {isAgent ? "AI" : name.slice(0, 1)}
                  </span>
                  <span className={styles.meta}>
                    <span className={styles.summaryRow}>
                      <span className={styles.summaryText}>
                        <span className={styles.who}>{name}</span>
                        <span>{summary}</span>
                      </span>
                      {onOpenHistory && item.kind === "entry" && (
                        <span className={styles.historyHint}>
                          <svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                            <circle cx="8" cy="8" r="6" stroke="currentColor" strokeWidth="1.4" />
                            <path
                              d="M8 4.8V8.2L10.4 9.6"
                              stroke="currentColor"
                              strokeWidth="1.4"
                              strokeLinecap="round"
                              strokeLinejoin="round"
                            />
                          </svg>
                          <span>查看历史</span>
                        </span>
                      )}
                    </span>
                    <span className={styles.time}>{timeStr}</span>
                    {detail && <span className={styles.detailNote}>{detail}</span>}
                  </span>
                </>
              );

              if (item.kind === "group") {
                return (
                  <li key={c.id} className={styles.listRow}>
                    <details>
                      <summary className={`${styles.entryBtn} ${styles.groupToggle}`}>{content}</summary>
                      <ul className={styles.groupDetails}>
                        {item.entries.map((entry) => {
                          const { summary: action, detail: note } = describeChange(entry);
                          return (
                            <li key={entry.id}>
                              <span>{note || action}</span>
                              <time dateTime={entry.createdAt}>{activityRangeTime.format(new Date(entry.createdAt))}</time>
                            </li>
                          );
                        })}
                      </ul>
                      {onOpenHistory && (
                        <button type="button" className={styles.groupHistory} onClick={onOpenHistory}>查看历史</button>
                      )}
                    </details>
                  </li>
                );
              }

              return (
                <li key={c.id} className={styles.listRow}>
                  {onOpenHistory ? (
                    <button
                      type="button"
                      className={styles.entryBtn}
                      onClick={() => onOpenHistory()}
                    >
                      {content}
                    </button>
                  ) : (
                    <div className={styles.entryCard}>{content}</div>
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      ))}
    </div>
  );
}

function BacklinksTab({
  nodeId,
  backlinks,
  outgoingLinked,
  outgoingUncreated,
  failed,
  onSelectNode,
}: {
  nodeId: string | null;
  backlinks: BacklinkItem[] | null;
  outgoingLinked: EdgeItem[];
  outgoingUncreated: EdgeItem[];
  failed: boolean;
  onSelectNode?: (nodeId: string) => void;
}) {
  if (!nodeId) return <Empty text="未选中文档。" />;
  if (failed) return <Empty text="反链关系加载失败。" />;
  if (backlinks === null) return <Empty text="正在加载反链关系…" />;

  if (backlinks.length === 0 && outgoingLinked.length === 0 && outgoingUncreated.length === 0) {
    return <Empty text="暂无其他页面引用此文档" />;
  }

  return (
    <div>
      {backlinks.length > 0 && (
        <section className={styles.linkSection} aria-label="反向引用">
          <div className={styles.linkSectionHead}>
            <h3 className={styles.linkSectionTitle}>引用此文档的页面</h3>
            <span className={styles.linkSectionCount}>{backlinks.length}</span>
          </div>
          <ul className={styles.linkList}>
            {backlinks.map((item, idx) => (
              <li key={`${item.sourceNodeId}:${item.blockId}:${item.kind ?? "ref"}:${idx}`}>
                <button
                  type="button"
                  className={styles.linkItemBtn}
                  onClick={() => onSelectNode?.(item.sourceNodeId)}
                >
                  <span className={styles.linkTopRow}>
                    <span className={styles.linkTitle}>{item.title || UNTITLED_PAGE_LABEL}</span>
                    <span className={styles.linkKindPill} data-kind={item.kind ?? "references"}>
                      {backlinkKindLabel(item.kind, item.targetBlockId, item.fieldName)}
                    </span>
                  </span>
                  {item.snippet && <p className={styles.linkSnippet}>{item.snippet}</p>}
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}

      {outgoingLinked.length > 0 && (
        <section className={styles.linkSection} aria-label="出链页面">
          <div className={styles.linkSectionHead}>
            <h3 className={styles.linkSectionTitle}>本文链接的页面</h3>
            <span className={styles.linkSectionCount}>{outgoingLinked.length}</span>
          </div>
          <ul className={styles.linkList}>
            {outgoingLinked.map((edge, idx) => (
              <li key={`out-${edge.counterpartNodeId}-${edge.kind}-${idx}`}>
                <button
                  type="button"
                  className={styles.linkItemBtn}
                  onClick={() => {
                    if (edge.counterpartNodeId) onSelectNode?.(edge.counterpartNodeId);
                  }}
                >
                  <span className={styles.linkTopRow}>
                    <span className={styles.linkTitle}>
                      {edge.counterpartTitle || UNTITLED_PAGE_LABEL}
                    </span>
                    <span className={styles.linkKindPill} data-kind={edge.kind}>
                      {backlinkKindLabel(edge.kind)}
                    </span>
                  </span>
                  {edge.snippet && <p className={styles.linkSnippet}>{edge.snippet}</p>}
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}

      {outgoingUncreated.length > 0 && (
        <section className={styles.linkSection} aria-label="待创建引用">
          <div className={styles.linkSectionHead}>
            <h3 className={styles.linkSectionTitle}>待创建页面引用</h3>
            <span className={styles.linkSectionCount}>{outgoingUncreated.length}</span>
          </div>
          <ul className={styles.linkList}>
            {outgoingUncreated.map((edge, idx) => (
              <li key={`uncreated-${edge.counterpartTitle}-${idx}`} className={styles.linkItemStatic}>
                <span className={styles.linkTopRow}>
                  <span className={styles.uncreatedTitle}>{edge.counterpartTitle || UNTITLED_PAGE_LABEL}</span>
                  <span className={styles.linkKindPill}>待创建</span>
                </span>
                <span className={styles.uncreatedHint}>点击正文中的虚线链接即可创建</span>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}

function Empty({ text }: { text: string }) {
  return <p className={styles.empty}>{text}</p>;
}
