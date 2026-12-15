import { Badge, Button, EmptyState, IconButton, Tabs } from "@syno/ui";
import { useCallback, useEffect, useState } from "react";
import { BoltIcon, CommentIcon, HistoryIcon, LinkIcon, TocIcon, XIcon } from "../components/icons.tsx";
import { scrollToEditorHeading, type EditorHeadingItem } from "../editor/headings.ts";
import { callOp } from "../lib/api.ts";
import { UNTITLED_PAGE_LABEL } from "../lib/domain-labels.ts";
import AuditPanel from "./AuditPanel.tsx";
import CommentsDrawer, { type CommentsDrawerProps } from "./CommentsDrawer.tsx";
import { DocumentPanel } from "./DocumentPanel.tsx";
import styles from "./DocumentInspector.module.css";

export type InspectorTab = "outline" | "backlinks" | "comments" | "activity" | "history";
export type InspectorHeading = EditorHeadingItem;

type InspectorComments = Omit<CommentsDrawerProps, "token" | "nodeId" | "nodeTitle" | "narrow" | "onClose" | "embedded" | "active">;

export interface DocumentInspectorProps {
  token: string;
  nodeId: string | null;
  nodeTitle: string | null;
  narrow?: boolean;
  tab: InspectorTab;
  onTabChange: (tab: InspectorTab) => void;
  onClose: () => void;
  headings?: readonly InspectorHeading[];
  editorRoot?: HTMLElement | null;
  onSelectHeading?: (heading: InspectorHeading) => void;
  onSelectNode?: (nodeId: string) => void;
  comments: InspectorComments;
  /** Open RevisionHistoryDrawer through the shell's existing panel controller. */
  onOpenHistory: (revisionId?: string) => void;
}

const TAB_DEFINITIONS = [
  { value: "outline", label: "大纲", Icon: TocIcon },
  { value: "backlinks", label: "反链", Icon: LinkIcon },
  { value: "comments", label: "评论", Icon: CommentIcon },
  { value: "activity", label: "动态", Icon: BoltIcon },
  { value: "history", label: "历史", Icon: HistoryIcon },
] as const;

export default function DocumentInspector(props: DocumentInspectorProps) {
  // Switching pages discards page-specific drafts, requests and counts together.
  return <InspectorPanel key={props.nodeId} {...props} />;
}

function InspectorPanel({
  token, nodeId, nodeTitle, narrow = false, tab, onTabChange, onClose,
  headings, editorRoot, onSelectHeading, onSelectNode, comments, onOpenHistory,
}: DocumentInspectorProps) {
  const [openCount, setOpenCount] = useState(0);
  const [visitedTabs, setVisitedTabs] = useState(() => new Set([tab]));
  if (!visitedTabs.has(tab)) setVisitedTabs(new Set(visitedTabs).add(tab));
  const { onOpenCountChange } = comments;
  const handleOpenCountChange = useCallback((count: number) => {
    setOpenCount(count);
    onOpenCountChange?.(count);
  }, [onOpenCountChange]);

  const page = { token, nodeId, nodeTitle };
  const panels = {
    outline: tab === "outline" && <Outline nodeId={nodeId} headings={headings} editorRoot={editorRoot} onSelectHeading={onSelectHeading} />,
    backlinks: visitedTabs.has("backlinks") && <AuditPanel {...page} embeddedTab="backlinks" onSelectNode={onSelectNode} />,
    comments: <CommentsDrawer {...comments} {...page} narrow={narrow} onClose={onClose} embedded
      active={tab === "comments"} onOpenCountChange={handleOpenCountChange} />,
    activity: visitedTabs.has("activity") && <AuditPanel {...page} embeddedTab="activity" />,
    history: visitedTabs.has("history") && <History token={token} nodeId={nodeId} onOpenHistory={onOpenHistory} />,
  };

  return (
    <DocumentPanel narrow={narrow} onClose={onClose} aria-label="文档面板"
      data-testid="document-inspector" className={styles.panel} data-narrow={narrow || undefined}>
      <header className={styles.header}>
        <h2>{nodeId ? (nodeTitle || UNTITLED_PAGE_LABEL) : "文档面板"}</h2>
        <IconButton type="button" onClick={onClose} title="关闭文档面板" aria-label="关闭文档面板">
          <XIcon size={16} />
        </IconButton>
      </header>
      <Tabs<InspectorTab> aria-label="文档面板视图" value={tab} onChange={onTabChange} options={
        TAB_DEFINITIONS.map(({ value, label, Icon }) => ({
          value,
          label: <>
            <Icon size={16} />
            <span className={styles.tabLabel}>
              {label}
              {value === "comments" && <Badge title={`${openCount} 条未解决评论`}>{openCount}</Badge>}
            </span>
          </>,
          content: panels[value],
        }))
      } />
    </DocumentPanel>
  );
}

const EDITOR_SELECTOR = '[data-testid="editor-wrap"] .tiptap, [data-testid="record-full-editor"] .tiptap';
const HEADING_SELECTOR = "h1, h2, h3";

function Outline({ nodeId, headings, editorRoot, onSelectHeading }: Pick<
  DocumentInspectorProps, "nodeId" | "headings" | "editorRoot" | "onSelectHeading"
>) {
  const [extracted, setExtracted] = useState<InspectorHeading[]>([]);

  useEffect(() => {
    if (!nodeId || headings) return;
    const scope = editorRoot ?? document.querySelector("main") ?? document.body;
    let root: HTMLElement | null = null;
    const refresh = (records?: MutationRecord[]) => {
      const nextRoot = editorRoot ?? scope.querySelector<HTMLElement>(EDITOR_SELECTOR);
      if (records && root === nextRoot && !records.some(({ target }) => root?.contains(target))) return;
      root = nextRoot;
      const next = Array.from(root?.querySelectorAll<HTMLElement>(HEADING_SELECTOR) ?? []).flatMap((el, pos) => {
        const text = el.textContent?.trim();
        if (!text || (root?.matches(".tiptap") && el.closest(".tiptap") !== root)) return [];
        const blockId = el.dataset.blockId ?? null;
        const level = el.tagName === "H1" ? 1 : el.tagName === "H2" ? 2 : 3;
        return [{ key: blockId ?? `heading-${pos}`, blockId, level, text, pos } satisfies InspectorHeading];
      });
      setExtracted((prev) => prev.length === next.length && prev.every((item, index) => {
        const heading = next[index];
        return item.key === heading?.key && item.level === heading.level && item.text === heading.text && item.pos === heading.pos;
      }) ? prev : next);
    };
    refresh();
    const observer = new MutationObserver(refresh);
    observer.observe(scope, { childList: true, subtree: true, characterData: true });
    return () => observer.disconnect();
  }, [editorRoot, headings, nodeId]);

  if (!nodeId) return <EmptyState>请先打开一篇文档。</EmptyState>;
  const items = headings ?? extracted;
  if (!items.length) return <EmptyState>在正文添加一级、二级或三级标题，即可在这里查看大纲。</EmptyState>;

  return (
    <nav className={styles.scroll} aria-label="文档大纲">
      <ol className={styles.outlineList}>
        {items.map((heading) => (
          <li key={heading.key}>
            <button type="button" className={styles.heading} data-level={heading.level} title={heading.text}
              onClick={() => {
                if (onSelectHeading) return onSelectHeading(heading);
                const root = editorRoot ?? document.querySelector<HTMLElement>(EDITOR_SELECTOR);
                if (headings) return scrollToEditorHeading(null, root, heading);
                const target = root?.querySelectorAll<HTMLElement>(HEADING_SELECTOR)[heading.pos];
                const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
                target?.scrollIntoView({ behavior: reduceMotion ? "instant" : "smooth", block: "start" });
              }}>
              {heading.text}
            </button>
          </li>
        ))}
      </ol>
    </nav>
  );
}

interface RevisionListItem {
  id: string;
  authorName: string | null;
  reason: string;
  createdAt: string;
}

const REVISION_REASON = new Map([
  ["manual", "手动快照"], ["pre_restore", "恢复前备份"], ["restore", "已恢复"],
]);
const revisionTime = new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium", timeStyle: "short" });

function History({ token, nodeId, onOpenHistory }: Pick<DocumentInspectorProps, "token" | "nodeId" | "onOpenHistory">) {
  const [revisions, setRevisions] = useState<RevisionListItem[] | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!nodeId) return;
    let cancelled = false;
    setRevisions(null);
    setFailed(false);
    callOp<{ revisions: RevisionListItem[] }>("node.listRevisions", { nodeId, limit: 50 }, token)
      .then(({ revisions }) => { if (!cancelled) setRevisions(revisions); })
      .catch(() => { if (!cancelled) setFailed(true); });
    return () => { cancelled = true; };
  }, [token, nodeId]);

  if (!nodeId) return <EmptyState>请先打开一篇文档。</EmptyState>;
  return (
    <div className={styles.history}>
      <div className={styles.historyActions}>
        <Button type="button" size="sm" variant="secondary" onClick={() => onOpenHistory()}>
          全屏版本对比
        </Button>
      </div>
      <div className={styles.scroll}>
        {failed ? <EmptyState>历史版本加载失败。</EmptyState>
          : !revisions ? <EmptyState>正在加载历史版本…</EmptyState>
          : revisions.length === 0 ? <EmptyState>暂无历史快照，可在全屏版本对比中保存快照。</EmptyState>
          : (
            <ol className={styles.versionList} aria-label="版本列表">
              {revisions.map((revision, index) => {
                const time = new Date(revision.createdAt);
                return (
                  <li key={revision.id}>
                    <button type="button" className={styles.version} onClick={() => onOpenHistory(revision.id)}>
                      <span className={styles.versionHeading}>
                        <span>v{revisions.length - index}</span>
                        <Badge>{REVISION_REASON.get(revision.reason) ?? "自动备份"}</Badge>
                      </span>
                      <span className={styles.versionMeta}>
                        <span>{revision.authorName || "系统"}</span>
                        <time dateTime={revision.createdAt}>{Number.isNaN(time.getTime()) ? revision.createdAt : revisionTime.format(time)}</time>
                      </span>
                    </button>
                  </li>
                );
              })}
            </ol>
          )}
      </div>
    </div>
  );
}
