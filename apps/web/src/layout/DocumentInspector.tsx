import { Badge, EmptyState, IconButton, Tabs } from "@syno/ui";
import { useCallback, useEffect, useState } from "react";
import { BoltIcon, CommentIcon, LinkIcon, TocIcon, XIcon } from "../components/icons.tsx";
import { scrollToEditorHeading, type EditorHeadingItem } from "../editor/headings.ts";
import AuditPanel from "./AuditPanel.tsx";
import CommentsDrawer, { type CommentsDrawerProps } from "./CommentsDrawer.tsx";
import { DocumentPanel } from "./DocumentPanel.tsx";
import styles from "./DocumentInspector.module.css";

export type InspectorTab = "outline" | "backlinks" | "comments" | "activity";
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
}

const TAB_DEFINITIONS = [
  { value: "outline", label: "大纲", Icon: TocIcon },
  { value: "backlinks", label: "反链", Icon: LinkIcon },
  { value: "comments", label: "评论", Icon: CommentIcon },
  { value: "activity", label: "动态", Icon: BoltIcon },
] as const;

export default function DocumentInspector(props: DocumentInspectorProps) {
  // Switching pages discards page-specific drafts, requests and counts together.
  return <InspectorPanel key={props.nodeId} {...props} />;
}

function InspectorPanel({
  token, nodeId, nodeTitle, narrow = false, tab, onTabChange, onClose,
  headings, editorRoot, onSelectHeading, onSelectNode, comments,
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
  };

  return (
    <DocumentPanel narrow={narrow} onClose={onClose} aria-label="文档面板"
      data-testid="document-inspector" className={styles.panel} data-narrow={narrow || undefined}>
      <header className={styles.header}>
        <h2>文档面板</h2>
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
