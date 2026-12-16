import { EmptyState } from "@syno/ui";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { callOp, invalidateOpCache } from "../lib/api.ts";
import { LoadingSkeleton } from "../components/LoadingSkeleton.tsx";
import { getOpQuery, type QuerySnapshot } from "../state/queryStore.ts";
import { HistoryIcon, XIcon } from "../components/icons.tsx";
import styles from "./RevisionHistoryDrawer.module.css";

interface RevisionSummary {
  id: string;
  title: string;
  authorId: string | null;
  authorName: string | null;
  reason: string;
  createdAt: string;
  blockCount: number;
  previewText: string;
}

type RevisionList = { revisions: RevisionSummary[] };
const emptyRevisions: RevisionSummary[] = [];
const idleSnapshot = { loading: false };
const idleSubscribe = () => () => {};
const getIdleSnapshot = () => idleSnapshot;

interface InlineSpan {
  type?: string;
  text?: string;
  latex?: string;
  href?: string;
  title?: string;
  label?: string;
  styles?: {
    bold?: boolean;
    italic?: boolean;
    strike?: boolean;
    underline?: boolean;
    code?: boolean;
  };
  marks?: Array<string | { type: string; attrs?: Record<string, unknown> }>;
}

interface PreviewBlock {
  id: string;
  type: string;
  content?: InlineSpan[];
  props?: Record<string, unknown>;
  children?: string[];
}

interface PreviewBlockTree {
  root?: string[];
  blocks?: Record<string, PreviewBlock>;
}

interface RevisionDetail {
  id: string;
  nodeId: string;
  title: string;
  doc: PreviewBlockTree | null;
  props: Record<string, unknown>;
  authorId: string | null;
  authorName: string | null;
  reason: string;
  createdAt: string;
}

export interface RevisionHistoryDrawerProps {
  narrow: boolean;
  token: string;
  nodeId: string | null;
  nodeTitle: string | null;
  initialRevisionId?: string;
  onRestored: (node: { id: string; title: string; updatedAt?: string }) => void;
  onClose: () => void;
}

type FilterMode = "all" | "manual" | "auto";

const FILTER_OPTIONS: ReadonlyArray<{ id: FilterMode; label: string }> = [
  { id: "all", label: "全部" },
  { id: "manual", label: "手动快照" },
  { id: "auto", label: "自动备份" },
];

const REASON_PILL_LABELS: Record<string, string> = {
  auto: "自动",
  manual: "手动",
  pre_restore: "备份",
  restore: "已恢复",
};

function formatTimelineTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const now = new Date();
  const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startYesterday = startToday - 86_400_000;
  const ts = d.getTime();
  const pad = (n: number) => String(n).padStart(2, "0");
  const hhmm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  if (ts >= startToday) return `今天 ${hhmm}`;
  if (ts >= startYesterday) return `昨天 ${hhmm}`;
  if (d.getFullYear() === now.getFullYear()) {
    return `${d.getMonth() + 1}月${d.getDate()}日 ${hhmm}`;
  }
  return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${hhmm}`;
}

function formatFullDateTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function blockPlainText(block: PreviewBlock): string {
  if (!Array.isArray(block.content)) return "";
  return block.content
    .map((span) => {
      if (typeof span?.text === "string") return span.text;
      if (span?.type === "inlineMath" && typeof span.latex === "string") return `$${span.latex}$`;
      if (typeof span?.title === "string") return span.title;
      if (typeof span?.label === "string") return span.label;
      return "";
    })
    .join("");
}

function blockSignature(block: PreviewBlock): string {
  const text = blockPlainText(block);
  const p = block.props ?? {};
  const sigProps = [
    p["level"],
    p["checked"],
    p["latex"],
    p["summary"],
    p["title"],
    p["url"],
    p["src"],
    p["name"],
    p["language"],
    p["icon"],
  ]
    .map((v) => (v == null ? "" : String(v)))
    .join("|");
  return `${block.type}::${text}::${sigProps}`;
}

type ListParentKind = "root" | "bullet" | "ordered" | "task";

function isBulletListContainer(type: string): boolean {
  return type === "bulletList" || type === "bullet_list";
}

function isOrderedListContainer(type: string): boolean {
  return type === "orderedList" || type === "ordered_list";
}

function isTaskListContainer(type: string): boolean {
  return (
    type === "taskList" ||
    type === "task_list" ||
    type === "checkList" ||
    type === "check_list" ||
    type === "todoList" ||
    type === "todo_list"
  );
}

function isListItemType(type: string): boolean {
  return type === "listItem" || type === "list_item";
}

function isFlatOrderedItem(type: string): boolean {
  return (
    type === "numberedListItem" ||
    type === "numbered_list_item" ||
    type === "ordered"
  );
}

function isFlatBulletItem(type: string): boolean {
  return (
    type === "bulletedListItem" ||
    type === "bullet_list_item" ||
    type === "bullet"
  );
}

function isTodoItemType(type: string): boolean {
  return (
    type === "taskItem" ||
    type === "task_item" ||
    type === "todo" ||
    type === "checkListItem" ||
    type === "check_list_item" ||
    type === "todoListItem" ||
    type === "todo_list_item"
  );
}

function isContainerOnlyBlock(block: PreviewBlock): boolean {
  const { type } = block;
  if (
    type === "columnList" ||
    type === "column" ||
    isBulletListContainer(type) ||
    isOrderedListContainer(type) ||
    isTaskListContainer(type)
  ) {
    return true;
  }
  if (isListItemType(type) && !blockPlainText(block) && (block.children?.length ?? 0) > 0) {
    return true;
  }
  return false;
}

function computeChangedBlockIds(
  current: PreviewBlockTree | null,
  baseline: PreviewBlockTree | null,
): Set<string> {
  const changed = new Set<string>();
  const curBlocks = current?.blocks;
  if (!curBlocks) return changed;
  const baseBlocks = baseline?.blocks;
  if (!baseBlocks) return changed;

  // 统计基准版本中「ID 不再存在」的块签名池，避免 ID 重生成时全部误报
  const unmatchedBaseSigs = new Map<string, number>();
  for (const [id, blk] of Object.entries(baseBlocks)) {
    if (isContainerOnlyBlock(blk)) continue;
    if (!(id in curBlocks)) {
      const sig = blockSignature(blk);
      unmatchedBaseSigs.set(sig, (unmatchedBaseSigs.get(sig) ?? 0) + 1);
    }
  }

  for (const [id, blk] of Object.entries(curBlocks)) {
    if (isContainerOnlyBlock(blk)) continue;
    const sig = blockSignature(blk);
    const prev = baseBlocks[id];
    if (prev) {
      if (blockSignature(prev) !== sig) {
        changed.add(id);
      }
    } else {
      const remaining = unmatchedBaseSigs.get(sig) ?? 0;
      if (remaining > 0) {
        unmatchedBaseSigs.set(sig, remaining - 1);
      } else {
        changed.add(id);
      }
    }
  }
  return changed;
}

function renderInlineSpans(spans: InlineSpan[] | undefined): ReactNode {
  if (!Array.isArray(spans) || spans.length === 0) return null;
  const nodes = spans
    .map((span, idx) => {
      if (span?.type === "hardBreak") {
        return <br key={idx} />;
      }
      if (span?.type === "inlineMath" && typeof span.latex === "string") {
        return (
          <code key={idx} className={styles.inlineCode}>
            ${span.latex}$
          </code>
        );
      }
      if (span?.type === "mention") {
        const label = typeof span.label === "string" && span.label.trim() ? span.label.trim() : "未命名页面";
        return (
          <span key={idx} className="mention">
            @{label}
          </span>
        );
      }
      const rawText =
        typeof span?.text === "string"
          ? span.text
          : typeof span?.title === "string"
            ? span.title
            : typeof span?.label === "string"
              ? span.label
              : "";
      if (!rawText) return null;

      const marks = span.marks ?? [];
      const markTypes = new Set(marks.map((m) => (typeof m === "string" ? m : m.type)));
      const linkMark = marks.find(
        (m): m is { type: string; attrs?: Record<string, unknown> } =>
          typeof m !== "string" && m.type === "link",
      );
      const isCode = Boolean(span.styles?.code) || markTypes.has("code");
      const isBold = Boolean(span.styles?.bold) || markTypes.has("bold") || markTypes.has("strong");
      const isItalic = Boolean(span.styles?.italic) || markTypes.has("italic") || markTypes.has("em");
      const isStrike = Boolean(span.styles?.strike) || markTypes.has("strike");
      const isUnderline = Boolean(span.styles?.underline) || markTypes.has("underline");
      const href =
        typeof span.href === "string"
          ? span.href
          : typeof linkMark?.attrs?.["href"] === "string"
            ? String(linkMark.attrs["href"])
            : null;

      let node: ReactNode = rawText;
      if (isCode) node = <code className={styles.inlineCode}>{node}</code>;
      if (isBold) node = <strong>{node}</strong>;
      if (isItalic) node = <em>{node}</em>;
      if (isStrike) node = <span className={styles.inlineStrike}>{node}</span>;
      if (isUnderline) node = <span className={styles.inlineUnderline}>{node}</span>;
      if (href) {
        node = (
          <span className={styles.inlineLink} title={href}>
            {node}
          </span>
        );
      }
      return <span key={idx}>{node}</span>;
    })
    .filter((node) => node !== null);
  return nodes.length > 0 ? nodes : null;
}

function renderBlockList(
  tree: PreviewBlockTree,
  ids: string[],
  changedIds: Set<string> | null,
  depth: number,
  parentKind: ListParentKind = "root",
): ReactNode {
  if (depth > 12 || ids.length === 0) return null;
  let orderedCounter = 0;

  return ids.map((blockId) => {
    const b = tree.blocks?.[blockId];
    if (!b) return null;

    if (isFlatOrderedItem(b.type)) {
      orderedCounter += 1;
    } else {
      orderedCounter = 0;
    }

    const num = orderedCounter;
    const isHighlighted = Boolean(changedIds && changedIds.has(blockId));
    const rich = renderInlineSpans(b.content);
    const plain = blockPlainText(b);
    const hasOwnContent = rich !== null || plain.length > 0;
    const childIds = Array.isArray(b.children) ? b.children : [];

    if (isBulletListContainer(b.type)) {
      const items =
        childIds.length > 0 ? renderBlockList(tree, childIds, changedIds, depth + 1, "bullet") : null;
      return (
        <ul key={blockId} className={styles.prevUl}>
          {hasOwnContent && (
            <li className={styles.prevLi}>
              <p className={styles.prevP}>{rich ?? plain}</p>
            </li>
          )}
          {items}
        </ul>
      );
    }

    if (isOrderedListContainer(b.type)) {
      const rawStart = Number(b.props?.["start"] ?? 1);
      const start = Number.isFinite(rawStart) && rawStart > 1 ? Math.floor(rawStart) : undefined;
      const items =
        childIds.length > 0 ? renderBlockList(tree, childIds, changedIds, depth + 1, "ordered") : null;
      return (
        <ol key={blockId} className={styles.prevOl} start={start}>
          {hasOwnContent && (
            <li className={styles.prevLi}>
              <p className={styles.prevP}>{rich ?? plain}</p>
            </li>
          )}
          {items}
        </ol>
      );
    }

    if (isTaskListContainer(b.type)) {
      const items =
        childIds.length > 0 ? renderBlockList(tree, childIds, changedIds, depth + 1, "task") : null;
      return (
        <ul key={blockId} className={styles.prevTaskList}>
          {items}
        </ul>
      );
    }

    const childNodes =
      childIds.length > 0 ? renderBlockList(tree, childIds, changedIds, depth + 1, "root") : null;

    if (isListItemType(b.type)) {
      const liNode = (
        <li
          key={blockId}
          className={isHighlighted ? `${styles.prevLi} ${styles.blockChanged}` : styles.prevLi}
          data-diff-changed={isHighlighted ? "true" : undefined}
        >
          {hasOwnContent && <p className={styles.prevP}>{rich ?? plain}</p>}
          {childNodes}
          {!hasOwnContent && !childNodes && <p className={styles.prevP}>{" "}</p>}
        </li>
      );
      if (parentKind === "bullet" || parentKind === "ordered") {
        return liNode;
      }
      return (
        <ul key={blockId} className={styles.prevUl}>
          {liNode}
        </ul>
      );
    }

    if (isTodoItemType(b.type)) {
      const checked = b.props?.["checked"] === true || b.props?.["checked"] === "true";
      const itemClass = isHighlighted
        ? `${styles.prevTaskItem} ${styles.blockChanged}`
        : styles.prevTaskItem;
      const inner = (
        <>
          <span
            className={checked ? `${styles.prevTodoBox} ${styles.prevTodoChecked}` : styles.prevTodoBox}
            aria-hidden="true"
          >
            {checked && (
              <svg width="10" height="10" viewBox="0 0 12 12" fill="none">
                <path
                  d="M2.5 6.2L5 8.7L9.5 3.5"
                  stroke="currentColor"
                  strokeWidth="1.8"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            )}
          </span>
          <div className={styles.prevTaskContent}>
            {hasOwnContent && (
              <p className={checked ? `${styles.prevP} ${styles.prevTodoDone}` : styles.prevP}>
                {rich ?? plain}
              </p>
            )}
            {childNodes}
            {!hasOwnContent && !childNodes && <p className={styles.prevP}>{" "}</p>}
          </div>
        </>
      );

      if (parentKind === "task") {
        return (
          <li
            key={blockId}
            className={itemClass}
            data-checked={checked ? "true" : "false"}
            data-diff-changed={isHighlighted ? "true" : undefined}
          >
            {inner}
          </li>
        );
      }

      return (
        <div
          key={blockId}
          className={itemClass}
          data-checked={checked ? "true" : "false"}
          data-diff-changed={isHighlighted ? "true" : undefined}
        >
          {inner}
        </div>
      );
    }

    const wrap = (inner: ReactNode) => {
      if (parentKind === "bullet" || parentKind === "ordered") {
        return (
          <li
            key={blockId}
            className={isHighlighted ? `${styles.prevLi} ${styles.blockChanged}` : styles.prevLi}
            data-diff-changed={isHighlighted ? "true" : undefined}
          >
            {inner}
          </li>
        );
      }
      return (
        <div
          key={blockId}
          className={isHighlighted ? `${styles.blockFrame} ${styles.blockChanged}` : styles.blockFrame}
          data-diff-changed={isHighlighted ? "true" : undefined}
        >
          {inner}
        </div>
      );
    };

    if (b.type === "heading") {
      const level = Number(b.props?.["level"] ?? 1);
      const cls = level === 1 ? styles.prevH1 : level === 2 ? styles.prevH2 : styles.prevH3;
      return wrap(<div className={cls}>{rich ?? (plain || "（空标题）")}</div>);
    }

    if (b.type === "paragraph") {
      return wrap(
        <>
          <p className={styles.prevP}>{rich ?? (plain || " ")}</p>
          {childNodes && <div className={styles.prevNested}>{childNodes}</div>}
        </>,
      );
    }

    if (isFlatBulletItem(b.type)) {
      return wrap(
        <div className={styles.prevListItem}>
          <span className={styles.prevBullet} aria-hidden="true">•</span>
          <div className={styles.prevListContent}>
            {hasOwnContent && <p className={styles.prevP}>{rich ?? plain}</p>}
            {childNodes}
            {!hasOwnContent && !childNodes && <p className={styles.prevP}>{" "}</p>}
          </div>
        </div>,
      );
    }

    if (isFlatOrderedItem(b.type)) {
      return wrap(
        <div className={styles.prevListItem}>
          <span className={styles.prevNumber} aria-hidden="true">{num}.</span>
          <div className={styles.prevListContent}>
            {hasOwnContent && <p className={styles.prevP}>{rich ?? plain}</p>}
            {childNodes}
            {!hasOwnContent && !childNodes && <p className={styles.prevP}>{" "}</p>}
          </div>
        </div>,
      );
    }

    if (b.type === "quote" || b.type === "blockquote") {
      return wrap(
        <blockquote className={styles.prevQuote}>
          {rich ?? plain}
          {childNodes}
        </blockquote>,
      );
    }

    if (b.type === "code" || b.type === "codeBlock") {
      const lang = typeof b.props?.["language"] === "string" ? b.props["language"] : "";
      return wrap(
        <div className={styles.prevCodeWrap}>
          {lang && <div className={styles.prevCodeLang}>{lang}</div>}
          <pre className={styles.prevCode} data-scroll-x="true">{plain}</pre>
        </div>,
      );
    }

    if (b.type === "callout") {
      const icon = typeof b.props?.["icon"] === "string" && b.props["icon"].trim() ? b.props["icon"] : "💡";
      return wrap(
        <div className={styles.prevCallout}>
          <span className={styles.prevCalloutIcon} aria-hidden="true">{icon}</span>
          <div className={styles.prevCalloutBody}>
            {(rich || plain) && <p className={styles.prevP}>{rich ?? plain}</p>}
            {childNodes}
          </div>
        </div>,
      );
    }

    if (b.type === "toggle") {
      const summary =
        typeof b.props?.["summary"] === "string" && b.props["summary"].trim()
          ? b.props["summary"]
          : plain || "折叠块";
      return wrap(
        <div className={styles.prevToggle}>
          <div className={styles.prevToggleHead}>
            <span className={styles.prevToggleCaret} aria-hidden="true">▼</span>
            <span>{summary}</span>
          </div>
          {childNodes && <div className={styles.prevToggleChildren}>{childNodes}</div>}
        </div>,
      );
    }

    if (b.type === "divider" || b.type === "horizontalRule") {
      return wrap(<hr className={styles.prevHr} />);
    }

    if (b.type === "columnList") {
      return (
        <div key={blockId} className={styles.prevCols}>
          {childIds.map((cid) => (
            <div key={cid} className={styles.prevCol}>
              {renderBlockList(tree, [cid], changedIds, depth + 1)}
            </div>
          ))}
        </div>
      );
    }

    if (b.type === "column") {
      return <div key={blockId}>{childNodes}</div>;
    }

    if (b.type === "image") {
      const src =
        typeof b.props?.["url"] === "string"
          ? b.props["url"]
          : typeof b.props?.["src"] === "string"
            ? b.props["src"]
            : "";
      const caption = typeof b.props?.["caption"] === "string" ? b.props["caption"] : "";
      if (src) {
        return wrap(<img className={styles.prevImage} src={src} alt={caption || "图片预览"} />);
      }
      return wrap(<div className={styles.prevCard}>图片：{caption || "未命名图片"}</div>);
    }

    if (b.type === "mathBlock") {
      return wrap(
        <div className={styles.prevMath}>
          {String(b.props?.["latex"] ?? "") || "（空公式）"}
        </div>,
      );
    }

    if (b.type === "bookmark") {
      return wrap(
        <div className={styles.prevCard}>
          书签：{String(b.props?.["title"] || b.props?.["url"] || "未命名书签")}
        </div>,
      );
    }

    if (b.type === "fileBlock") {
      return wrap(
        <div className={styles.prevCard}>
          附件：{String(b.props?.["name"] || b.props?.["fileId"] || "未命名附件")}
        </div>,
      );
    }

    if (b.type === "subpage") {
      return wrap(
        <div className={styles.prevCard}>
          子页面：{String(b.props?.["title"] || "未命名子页面")}
        </div>,
      );
    }

    return wrap(
      <div>
        {(rich || plain) && <p className={styles.prevP}>{rich ?? plain}</p>}
        {childNodes && <div className={styles.prevNested}>{childNodes}</div>}
      </div>,
    );
  });
}

/**
 * 全屏页面历史版本视图：
 * 左侧时间轴筛选与快照列表 + 右侧 720px 文档预览画布、块级变更对比与两步内联恢复。
 */
export default function RevisionHistoryDrawer(props: RevisionHistoryDrawerProps) {
  return <RevisionHistory key={props.nodeId} {...props} />;
}

function RevisionHistory({
  narrow,
  token,
  nodeId,
  nodeTitle,
  initialRevisionId,
  onRestored,
  onClose,
}: RevisionHistoryDrawerProps) {
  const listQuery = nodeId ? getOpQuery<RevisionList>("node.listRevisions", { nodeId, limit: 50 }, token) : undefined;
  const { data: revisionData, error: listError, loading: listLoading } = useSyncExternalStore<QuerySnapshot<RevisionList>>(
    listQuery?.subscribe ?? idleSubscribe, listQuery?.getSnapshot ?? getIdleSnapshot,
  );
  const revisions = revisionData?.revisions ?? emptyRevisions;
  const [filter, setFilter] = useState<FilterMode>("all");
  const [railOpen, setRailOpen] = useState(true);
  const [selectedId, setSelectedId] = useState<string | null>(initialRevisionId ?? null);
  const [preview, setPreview] = useState<{ id: string; detail: RevisionDetail | null } | null>(null);
  const [compareDetail, setCompareDetail] = useState<RevisionDetail | null>(null);
  const [highlightDiff, setHighlightDiff] = useState(false);
  const [diffCursor, setDiffCursor] = useState(0);
  const [labelDraft, setLabelDraft] = useState("");
  const [creating, setCreating] = useState(false);
  const [confirmRestore, setConfirmRestore] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [actionBanner, setBanner] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const banner = listError && actionBanner?.kind !== "err" ? {
    kind: "err", text: listError instanceof Error ? listError.message : "加载历史版本失败",
  } : actionBanner;

  const overlayRef = useRef<HTMLDivElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const previouslyFocusedRef = useRef<HTMLElement | null>(null);
  const canvasRef = useRef<HTMLDivElement | null>(null);
  const itemRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const detailCacheRef = useRef<Map<string, RevisionDetail>>(new Map());
  const cachedDetail = selectedId ? detailCacheRef.current.get(selectedId) : undefined;
  const detail = preview && preview.id === selectedId ? preview.detail : cachedDetail;
  const loadingDetail = Boolean(selectedId && !cachedDetail && preview?.id !== selectedId);

  // 全屏模态对话框焦点管理：打开时记录触发焦点并聚焦关闭按钮、循环捕获 Tab，关闭时归还焦点
  useEffect(() => {
    const previouslyFocused = document.activeElement as HTMLElement | null;
    previouslyFocusedRef.current = previouslyFocused;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";

    (closeBtnRef.current ?? overlayRef.current)?.focus();

    const getFocusables = (): HTMLElement[] => {
      const root = overlayRef.current;
      if (!root) return [];
      return Array.from(
        root.querySelectorAll<HTMLElement>(
          'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
        ),
      ).filter((el) => el.offsetParent !== null || el === document.activeElement);
    };

    const handleTabTrap = (e: KeyboardEvent) => {
      if (e.key !== "Tab") return;
      const items = getFocusables();
      if (items.length === 0) {
        e.preventDefault();
        return;
      }
      const first = items[0]!;
      const last = items[items.length - 1]!;
      const active = document.activeElement;
      const inside = overlayRef.current?.contains(active as Node) ?? false;

      if (!inside || active === overlayRef.current) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
        return;
      }
      if (e.shiftKey && active === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && active === last) {
        e.preventDefault();
        first.focus();
      }
    };

    document.addEventListener("keydown", handleTabTrap);
    return () => {
      document.removeEventListener("keydown", handleTabTrap);
      document.body.style.overflow = previousOverflow;
      const prev = previouslyFocusedRef.current;
      const active = document.activeElement;
      const shouldRestore =
        !active ||
        active === document.body ||
        Boolean(overlayRef.current?.contains(active));
      if (shouldRestore && prev && prev.isConnected && prev !== document.body) {
        prev.focus();
      }
    };
  }, []);

  const fetchRevisionDetail = useCallback(
    async (revId: string): Promise<RevisionDetail | null> => {
      if (!nodeId) return null;
      const cached = detailCacheRef.current.get(revId);
      if (cached) return cached;
      const res = await callOp<{ revision: RevisionDetail }>(
        "node.getRevision",
        { nodeId, revisionId: revId },
        token,
      );
      detailCacheRef.current.set(revId, res.revision);
      return res.revision;
    },
    [nodeId, token],
  );

  useEffect(() => {
    setBanner(null);
    setConfirmRestore(false);
    setSelectedId(initialRevisionId ?? null);
  }, [initialRevisionId]);

  // 固定每个版本的序号 vN（按时间顺序，最早为 v1）
  const versionNumberMap = useMemo(() => {
    const map = new Map<string, number>();
    const total = revisions.length;
    revisions.forEach((r, idx) => {
      map.set(r.id, total - idx);
    });
    return map;
  }, [revisions]);

  const filteredRevisions = useMemo(() => {
    if (filter === "manual") return revisions.filter((r) => r.reason === "manual");
    if (filter === "auto") return revisions.filter((r) => r.reason !== "manual");
    return revisions;
  }, [revisions, filter]);

  // 筛选切换后若当前选中项不可见，自动切到筛选列表第一项
  useEffect(() => {
    if (listLoading) return;
    if (revisionData && revisions.length === 0) setSelectedId(null);
    if (filteredRevisions.length === 0) return;
    if (!selectedId || !filteredRevisions.some((r) => r.id === selectedId)) {
      setSelectedId(filteredRevisions[0]!.id);
    }
  }, [filteredRevisions, listLoading, revisionData, revisions.length, selectedId]);

  // 计算对比基准版本：优先与上一版本对比；若当前是最早版本，则与最新版本对比
  const compareTargetId = useMemo(() => {
    if (!selectedId || revisions.length < 2) return null;
    const idx = revisions.findIndex((r) => r.id === selectedId);
    if (idx < 0) return null;
    if (idx + 1 < revisions.length) return revisions[idx + 1]!.id;
    return revisions[0]!.id !== selectedId ? revisions[0]!.id : null;
  }, [revisions, selectedId]);

  // 加载当前选中版本详情
  useEffect(() => {
    if (!nodeId || !selectedId) return;
    let cancelled = false;
    setConfirmRestore(false);
    setDiffCursor(0);
    fetchRevisionDetail(selectedId)
      .then((rev) => {
        if (!cancelled) setPreview({ id: selectedId, detail: rev });
      })
      .catch((err) => {
        if (!cancelled) {
          setPreview({ id: selectedId, detail: null });
          setBanner({
            kind: "err",
            text: err instanceof Error ? err.message : "读取版本详情失败",
          });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [nodeId, selectedId, fetchRevisionDetail]);

  // 开启「高亮变更」时加载对比基准版本
  useEffect(() => {
    if (!highlightDiff || !compareTargetId) {
      setCompareDetail(null);
      return;
    }
    let cancelled = false;
    fetchRevisionDetail(compareTargetId)
      .then((rev) => {
        if (!cancelled) setCompareDetail(rev);
      })
      .catch(() => {
        if (!cancelled) setCompareDetail(null);
      });
    return () => {
      cancelled = true;
    };
  }, [highlightDiff, compareTargetId, fetchRevisionDetail]);

  // 键盘导航：Escape 关闭，ArrowUp / ArrowDown 切换版本
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (confirmRestore) {
          setConfirmRestore(false);
        } else {
          onClose();
        }
        return;
      }

      const activeTag = (document.activeElement as HTMLElement | null)?.tagName;
      if (activeTag === "INPUT" || activeTag === "TEXTAREA") return;

      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        if (filteredRevisions.length === 0) return;
        e.preventDefault();
        const curIdx = filteredRevisions.findIndex((r) => r.id === selectedId);
        const nextIdx =
          e.key === "ArrowDown"
            ? Math.min(filteredRevisions.length - 1, curIdx < 0 ? 0 : curIdx + 1)
            : Math.max(0, curIdx < 0 ? 0 : curIdx - 1);
        const target = filteredRevisions[nextIdx];
        if (target && target.id !== selectedId) {
          setSelectedId(target.id);
          itemRefs.current.get(target.id)?.scrollIntoView({ block: "nearest" });
        }
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [confirmRestore, filteredRevisions, onClose, selectedId]);

  const handleCreateSnapshot = async () => {
    if (!nodeId || creating) return;
    setCreating(true);
    setBanner(null);
    try {
      const trimmed = labelDraft.trim();
      const res = await callOp<{ revision: RevisionSummary }>(
        "node.createRevision",
        {
          nodeId,
          ...(trimmed ? { label: trimmed } : {}),
        },
        token,
      );
      setLabelDraft("");
      setBanner({ kind: "ok", text: "已保存当前版本快照" });
      setSelectedId(res.revision.id);
    } catch (err) {
      setBanner({
        kind: "err",
        text: err instanceof Error ? err.message : "保存快照失败",
      });
    } finally {
      setCreating(false);
    }
  };

  const handleRestore = async () => {
    if (!nodeId || !selectedId || restoring) return;
    setRestoring(true);
    setBanner(null);
    try {
      const res = await callOp<{
        node: { id: string; title: string; updatedAt?: string };
        restoreRevisionId: string;
      }>(
        "node.restoreRevision",
        { nodeId, revisionId: selectedId },
        token,
      );
      setConfirmRestore(false);
      setBanner({ kind: "ok", text: "已恢复到所选版本，并保留恢复前备份" });
      // callOp 已按写入响应失效版本列表和反链，这里补上动态和边列表。
      invalidateOpCache(token, ["change.list", "node.edges"]);
      onRestored(res.node);
      setSelectedId(res.restoreRevisionId);
    } catch (err) {
      setBanner({
        kind: "err",
        text: err instanceof Error ? err.message : "恢复历史版本失败",
      });
    } finally {
      setRestoring(false);
    }
  };

  const changedBlockIds = useMemo(() => {
    if (!highlightDiff || !detail || !compareDetail) return null;
    return computeChangedBlockIds(detail.doc, compareDetail.doc);
  }, [highlightDiff, detail, compareDetail]);

  const titleChanged = Boolean(
    highlightDiff && detail && compareDetail && (detail.title || "") !== (compareDetail.title || ""),
  );

  const totalChanges = (changedBlockIds?.size ?? 0) + (titleChanged ? 1 : 0);

  const jumpToDiff = (direction: -1 | 1) => {
    const container = canvasRef.current;
    if (!container || totalChanges === 0) return;
    const nodes = container.querySelectorAll<HTMLElement>('[data-diff-changed="true"]');
    if (nodes.length === 0) return;
    const next = (diffCursor + direction + nodes.length) % nodes.length;
    setDiffCursor(next);
    nodes[next]?.scrollIntoView({ behavior: "smooth", block: "center" });
  };

  const selectedVersionNum = selectedId ? versionNumberMap.get(selectedId) : undefined;
  const isLatestSelected = Boolean(selectedId && revisions[0]?.id === selectedId);
  const customLabel =
    detail && typeof detail.props?.["_revisionLabel"] === "string"
      ? detail.props["_revisionLabel"]
      : "";

  const overlay = (
    <div
      ref={overlayRef}
      tabIndex={-1}
      role="dialog"
      aria-modal="true"
      aria-label="页面历史版本"
      data-testid="revision-history-drawer"
      data-narrow={narrow ? "true" : undefined}
      className={styles.overlay}
    >
      {/* 左侧时间轴轨道 */}
      {railOpen && (
        <aside className={styles.rail} aria-label="历史版本列表">
          <div className={styles.railHeader}>
            <div className={styles.railTitleGroup}>
              <span className={styles.railIcon} aria-hidden="true">
                <HistoryIcon size={16} />
              </span>
              <span className={styles.railPageTitle} title={nodeTitle || "版本历史"}>
                {nodeTitle || "版本历史"}
              </span>
            </div>
            <button
              type="button"
              className={styles.railCollapseBtn}
              onClick={() => setRailOpen(false)}
              title="收起时间轴"
              aria-label="收起时间轴"
            >
              <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <path
                  d="M10 3.5L5.5 8L10 12.5"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </button>
          </div>

          <div className={styles.railControls}>
            <div className={styles.filterGroup} role="group" aria-label="版本筛选">
              {FILTER_OPTIONS.map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  className={styles.filterPill}
                  aria-pressed={filter === opt.id}
                  onClick={() => setFilter(opt.id)}
                >
                  {opt.label}
                </button>
              ))}
            </div>

            {nodeId && (
              <form
                className={styles.createForm}
                onSubmit={(e) => {
                  e.preventDefault();
                  void handleCreateSnapshot();
                }}
              >
                <input
                  type="text"
                  className={styles.labelInput}
                  data-testid="revision-label-input"
                  value={labelDraft}
                  onChange={(e) => setLabelDraft(e.target.value)}
                  placeholder="快照备注（可选）"
                  aria-label="版本快照备注"
                />
                <button
                  type="submit"
                  className={styles.createBtn}
                  data-testid="revision-create-btn"
                  disabled={creating}
                >
                  {creating ? "保存中…" : "保存快照"}
                </button>
              </form>
            )}
          </div>

          <div className={styles.listWrap} data-testid="revision-list">
            {!nodeId ? (
              <div className={styles.railEmpty}>请先打开一篇文档。</div>
            ) : !revisionData ? (
              !listError && <LoadingSkeleton label="正在加载历史版本…" />
            ) : revisions.length === 0 ? (
              <div className={styles.railEmpty}>
                暂无历史快照，点击上方「保存快照」即可留档。
              </div>
            ) : filteredRevisions.length === 0 ? (
              <div className={styles.railEmpty}>当前筛选下暂无版本记录。</div>
            ) : (
              <ul className={styles.revisionList}>
                {filteredRevisions.map((rev) => {
                  const isSelected = rev.id === selectedId;
                  const verNum = versionNumberMap.get(rev.id) ?? 1;
                  const isLatest = revisions[0]?.id === rev.id;
                  const reasonLabel = REASON_PILL_LABELS[rev.reason] ?? "自动";
                  const pillCls =
                    rev.reason === "manual"
                      ? `${styles.reasonPill} ${styles.reasonManual}`
                      : rev.reason === "restore"
                        ? `${styles.reasonPill} ${styles.reasonRestore}`
                        : styles.reasonPill;

                  return (
                    <li key={rev.id} className={styles.revisionRow} data-testid="revision-item">
                      <button
                        ref={(el) => {
                          if (el) itemRefs.current.set(rev.id, el);
                          else itemRefs.current.delete(rev.id);
                        }}
                        type="button"
                        className={styles.revItem}
                        data-control-kind="card"
                        data-revision-id={rev.id}
                        data-reason={rev.reason}
                        data-active={isSelected ? "true" : undefined}
                        title={`${formatFullDateTime(rev.createdAt)} · ${rev.authorName || "系统"} · ${rev.blockCount} 个块`}
                        onClick={() => setSelectedId(rev.id)}
                      >
                        <div className={styles.revTop}>
                          <span className={styles.revTime}>
                            {formatTimelineTime(rev.createdAt)}
                          </span>
                          <span className={styles.revBadges}>
                            <span className={styles.verPill}>v{verNum}</span>
                            <span className={pillCls}>{reasonLabel}</span>
                          </span>
                        </div>
                        <div className={styles.revBottom}>
                          <span
                            className={
                              rev.reason === "manual"
                                ? styles.authorDot
                                : `${styles.authorDot} ${styles.authorDotAuto}`
                            }
                            aria-hidden="true"
                          />
                          <span className={styles.revAuthor}>{rev.authorName || "系统"}</span>
                          {isLatest && <span className={styles.currentTag}>当前</span>}
                        </div>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </aside>
      )}

      {/* 右侧全宽文档画布 */}
      <div className={styles.main} data-testid="revision-preview">
        <header className={styles.toolbar}>
          <div className={styles.toolbarLeft}>
            {!railOpen && (
              <button
                type="button"
                className={styles.railToggleBtn}
                onClick={() => setRailOpen(true)}
                aria-label="展开时间轴"
              >
                <HistoryIcon size={16} />
                <span>版本列表</span>
              </button>
            )}
            <div className={styles.versionMeta}>
              {detail && selectedVersionNum ? (
                <>
                  <span className={styles.versionMetaPrimary}>
                    v{selectedVersionNum} · {formatFullDateTime(detail.createdAt)}
                  </span>
                  <span className={styles.versionMetaMuted}>
                    · {detail.authorName || "系统"}
                  </span>
                  {isLatestSelected && <span className={styles.currentBadge}>当前版本</span>}
                </>
              ) : (
                <span className={styles.versionMetaMuted}>
                  {nodeTitle || "页面历史版本"}
                </span>
              )}
            </div>
          </div>

          <div className={styles.toolbarRight}>
            <button
              type="button"
              className={styles.diffToggleBtn}
              aria-pressed={highlightDiff}
              disabled={!detail || !compareTargetId}
              title={compareTargetId ? "与相邻版本对比并高亮变更块" : "至少需要两个版本才可对比变更"}
              onClick={() => {
                setHighlightDiff((v) => !v);
                setDiffCursor(0);
              }}
            >
              <span>高亮变更</span>
              {highlightDiff && compareDetail && (
                <span className={styles.diffCountPill}>{totalChanges}</span>
              )}
            </button>

            {detail && !confirmRestore && (
              <button
                type="button"
                className={styles.restoreBtn}
                data-testid="revision-restore-btn"
                onClick={() => setConfirmRestore(true)}
              >
                恢复此版本
              </button>
            )}

            {detail && confirmRestore && (
              <div className={styles.confirmInline} role="group" aria-label="确认恢复版本">
                <span
                  className={styles.confirmHint}
                  title="当前正文会自动保存为「恢复前备份」"
                >
                  恢复前将自动备份当前正文
                </span>
                <button
                  type="button"
                  className={styles.cancelBtn}
                  disabled={restoring}
                  onClick={() => setConfirmRestore(false)}
                >
                  取消
                </button>
                <button
                  type="button"
                  className={styles.confirmBtn}
                  data-testid="revision-restore-confirm"
                  disabled={restoring}
                  onClick={() => void handleRestore()}
                >
                  {restoring ? "恢复中…" : "确认恢复"}
                </button>
              </div>
            )}

            <button
              ref={closeBtnRef}
              type="button"
              className={styles.closeBtn}
              onClick={onClose}
              title="关闭页面历史"
              aria-label="关闭页面历史"
            >
              <XIcon size={16} />
            </button>
          </div>
        </header>

        {banner && (
          <div
            className={banner.kind === "ok" ? styles.bannerOk : styles.bannerErr}
            role={banner.kind === "err" ? "alert" : "status"}
          >
            {banner.text}
          </div>
        )}

        <div ref={canvasRef} className={styles.canvasScroll}>
          {!nodeId ? (
            <div className={styles.canvasState}>
              <EmptyState>请先打开一篇文档。</EmptyState>
            </div>
          ) : loadingDetail ? (
            <div className={styles.canvasState}><LoadingSkeleton variant="lines" label="正在加载版本预览…" /></div>
          ) : !detail ? (
            <div className={styles.canvasState}>
              <EmptyState>在左侧选择任意历史版本以预览完整内容。</EmptyState>
            </div>
          ) : (
            <article className={styles.canvasSheet}>
              <div
                className={
                  titleChanged
                    ? `${styles.docTitleWrap} ${styles.docTitleChanged}`
                    : styles.docTitleWrap
                }
                data-diff-changed={titleChanged ? "true" : undefined}
              >
                <h1 className={styles.docTitle}>{detail.title || "无标题"}</h1>
                {customLabel && (
                  <div className={styles.snapshotNote}>快照备注：{customLabel}</div>
                )}
              </div>

              <div className={styles.previewBody} data-testid="revision-preview-body">
                {detail.doc && Array.isArray(detail.doc.root) && detail.doc.root.length > 0 ? (
                  renderBlockList(detail.doc, detail.doc.root, changedBlockIds, 0)
                ) : (
                  <EmptyState>该版本正文为空。</EmptyState>
                )}
              </div>
            </article>
          )}

          {highlightDiff && compareDetail && totalChanges > 0 && (
            <div className={styles.diffFloatBar} role="status" aria-live="polite">
              <span className={styles.diffFloatText}>
                {Math.min(diffCursor + 1, totalChanges)}/{totalChanges} 项更改
              </span>
              <button
                type="button"
                className={styles.diffNavBtn}
                aria-label="上一处变更"
                onClick={() => jumpToDiff(-1)}
              >
                <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
                  <path
                    d="M3 7.5L6 4.5L9 7.5"
                    stroke="currentColor"
                    strokeWidth="1.4"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
              </button>
              <button
                type="button"
                className={styles.diffNavBtn}
                aria-label="下一处变更"
                onClick={() => jumpToDiff(1)}
              >
                <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
                  <path
                    d="M3 4.5L6 7.5L9 4.5"
                    stroke="currentColor"
                    strokeWidth="1.4"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );

  return typeof document !== "undefined" ? createPortal(overlay, document.body) : overlay;
}
