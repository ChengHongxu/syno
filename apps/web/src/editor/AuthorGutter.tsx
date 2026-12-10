/**
 * 作者边注。
 *
 * 正文左侧本来留了 64px，但 AuthorTrace 插件只给块加了一条内嵌边线 ——
 * 那条线挤在文字里，段落一长就看见半截，也说不清「这是谁写的」。
 * 这里把「谁写的」搬到边注：同一作者连续的块合成一段竖标，段首一枚缩写圆牌，
 * 悬停给出名字与身份；点击圆牌可在弹层内查看/编辑来源依据，并一键「标记已复核」。
 *
 * 只标别人的块（以及显式带有来源依据的本人块）。
 *
 * 定位以 `.body` 为基准（`position: relative`）。滚动发生在更外层，
 * 竖标跟着 .body 一起走，不需要监听 scroll；只有换行/改宽度时才重测。
 */
import { lazy, memo, Suspense, useEffect, useRef, useState, type RefObject } from "react";
import type { Editor } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import { BLOCK_LAST_EDIT, BLOCK_PROVENANCE, inkOwner } from "@syno/editor";
import type { AuthorGutterRun, ProvenanceInfo } from "./provenanceTypes.ts";
import styles from "./AuthorGutter.module.css";

const BlockProvenancePopover = lazy(() =>
  import("./BlockProvenancePopover.tsx").then((m) => ({ default: m.BlockProvenancePopover })),
);

export interface GutterAuthor {
  name: string;
  agent: boolean;
}

function extractProvenance(raw: unknown): ProvenanceInfo | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const source = typeof obj.source === "string" && obj.source.trim() ? obj.source.trim() : undefined;
  const tool = typeof obj.tool === "string" && obj.tool.trim() ? obj.tool.trim() : undefined;
  const rationale = typeof obj.rationale === "string" && obj.rationale.trim() ? obj.rationale.trim() : undefined;
  if (!source && !tool && !rationale) return null;
  return { source, tool, rationale };
}

function provSig(p: ProvenanceInfo | null): string {
  if (!p) return "";
  return `${p.source ?? ""}/${p.tool ?? ""}/${p.rationale ?? ""}`;
}

function findScrollParent(el: HTMLElement): HTMLElement | null {
  let cur = el.parentElement;
  while (cur) {
    const oy = window.getComputedStyle(cur).overflowY;
    if (oy === "auto" || oy === "scroll" || oy === "overlay") return cur;
    cur = cur.parentElement;
  }
  return null;
}

const LARGE_DOC_BLOCK_THRESHOLD = 80;
const VIEWPORT_OVERSCAN_PX = 600;
const VIEWPORT_POS_MARGIN = 256;

interface LogicalBlock {
  offset: number;
  end: number;
}

interface LogicalRun {
  key: string;
  author: string;
  pending: boolean;
  provenance: ProvenanceInfo | null;
  provKey: string;
  blockIds: string[];
  blocks: LogicalBlock[];
}

interface Props {
  editor: Editor | null;
  containerRef: RefObject<HTMLDivElement | null>;
  /** 正文版号（每次 editor update 递增），用来触发重测 */
  version: number;
  /** 当前主体。为空时不画任何东西 */
  selfId: string;
  authors: ReadonlyMap<string, GutterAuthor>;
  readOnly?: boolean;
  onMarkReviewed?: (blockIds: string[]) => void;
  onUpdateProvenance?: (blockIds: string[], next: ProvenanceInfo | null) => void;
}

interface ActivePopover {
  runKey: string;
  fallbackRun: AuthorGutterRun;
  anchorRect: { top: number; left: number; bottom: number; right: number };
  initialEditMode: boolean;
}

const logicalRunsCache = new WeakMap<PMNode, { selfId: string; runs: LogicalRun[] }>();

function getLogicalRuns(doc: PMNode, selfId: string): LogicalRun[] {
  const cached = logicalRunsCache.get(doc);
  if (cached && cached.selfId === selfId) return cached.runs;

  // 纯遍历 ProseMirror AST：完全不触碰 DOM 几何，零强制布局；结果按不可变 PMNode 缓存，滚动期间 O(1) 命中
  const logicalRuns: LogicalRun[] = [];
  let open: LogicalRun | null = null;
  const flushLogical = () => {
    if (!open) return;
    logicalRuns.push(open);
    open = null;
  };

  doc.forEach((node, offset) => {
    const author = inkOwner(node);
    const provenance = extractProvenance(node.attrs[BLOCK_PROVENANCE]);
    const hasExternalAuthor = Boolean(author && author !== selfId);
    // 空作者且无外部引用，或本人无外部引用的块不占边注；自带来源依据时仍标出以支持溯源查看与编辑
    if (!hasExternalAuthor && !provenance) {
      flushLogical();
      return;
    }
    const runAuthor = author || selfId;
    const pending = hasExternalAuthor && (node.attrs[BLOCK_LAST_EDIT] as string | null) === runAuthor;
    const pKey = provSig(provenance);
    const id = (node.attrs.blockId as string | null) ?? null;
    const blockSpan: LogicalBlock = { offset, end: offset + node.nodeSize };
    if (open && open.author === runAuthor && open.pending === pending && open.provKey === pKey) {
      open.blocks.push(blockSpan);
      if (id) open.blockIds.push(id);
      return;
    }
    flushLogical();
    open = {
      key: id ?? `${runAuthor}-${logicalRuns.length}`,
      author: runAuthor,
      pending,
      provenance,
      provKey: pKey,
      blockIds: id ? [id] : [],
      blocks: [blockSpan],
    };
  });
  flushLogical();

  logicalRunsCache.set(doc, { selfId, runs: logicalRuns });
  return logicalRuns;
}

function AuthorGutterInner({
  editor,
  containerRef,
  version,
  selfId,
  authors,
  readOnly = false,
  onMarkReviewed,
  onUpdateProvenance,
}: Props) {
  const [runs, setRuns] = useState<AuthorGutterRun[]>([]);
  const [activePopover, setActivePopover] = useState<ActivePopover | null>(null);
  // 每次按键都会走到这里，位置没实质变化就不 setState
  const lastSig = useRef("");
  const hasCandidatesRef = useRef(false);
  const runsRef = useRef(runs);
  runsRef.current = runs;

  useEffect(() => {
    setActivePopover(null);
  }, [editor]);

  useEffect(() => {
    const container = containerRef.current;
    if (!editor || editor.isDestroyed || !container || !selfId) {
      lastSig.current = "";
      hasCandidatesRef.current = false;
      setRuns([]);
      return;
    }
    const dom = editor.view.dom as HTMLElement;
    const scrollParent = findScrollParent(container);
    const scrollTarget: HTMLElement | Window = scrollParent ?? window;
    let raf = 0;
    let debounceTimer: number | null = null;

    const measure = () => {
      raf = 0;
      if (editor.isDestroyed) return;

      const logicalRuns = getLogicalRuns(editor.state.doc, selfId);

      hasCandidatesRef.current = logicalRuns.length > 0;
      if (logicalRuns.length === 0) {
        if (lastSig.current !== "") {
          lastSig.current = "";
          setRuns([]);
        }
        return;
      }

      const base = container.getBoundingClientRect();
      let minPos = 0;
      let maxPos = editor.state.doc.content.size;
      let windowActive = false;

      // 千块长文档只测量可视窗口 ±600px 范围内的块，避免对屏幕外块调用 getBoundingClientRect() 破坏 content-visibility: auto
      if (editor.state.doc.childCount > LARGE_DOC_BLOCK_THRESHOLD && base.height > 0 && base.width > 0) {
        const spRect = scrollParent ? scrollParent.getBoundingClientRect() : null;
        const viewTop = spRect ? spRect.top : 0;
        const viewBottom = spRect ? spRect.bottom : window.innerHeight;
        const bandTop = viewTop - VIEWPORT_OVERSCAN_PX;
        const bandBottom = viewBottom + VIEWPORT_OVERSCAN_PX;

        if (base.bottom < bandTop || base.top > bandBottom) {
          if (lastSig.current !== "") {
            lastSig.current = "";
            setRuns([]);
          }
          return;
        }

        const sampleX = base.left + Math.min(80, Math.max(16, base.width / 3));
        const yTop = Math.max(base.top + 4, Math.min(base.bottom - 4, bandTop));
        const yBottom = Math.max(base.top + 4, Math.min(base.bottom - 4, bandBottom));
        const startCoords = editor.view.posAtCoords({ left: sampleX, top: yTop });
        const endCoords = editor.view.posAtCoords({ left: sampleX, top: yBottom });
        if (startCoords || endCoords) {
          windowActive = true;
          minPos = Math.max(0, (startCoords?.pos ?? 0) - VIEWPORT_POS_MARGIN);
          maxPos = Math.min(
            editor.state.doc.content.size,
            (endCoords?.pos ?? editor.state.doc.content.size) + VIEWPORT_POS_MARGIN,
          );
        }
      }

      const next: AuthorGutterRun[] = [];
      for (const run of logicalRuns) {
        let firstBlock = run.blocks[0]!;
        let lastBlock = run.blocks[run.blocks.length - 1]!;
        if (windowActive) {
          const visible = run.blocks.filter((b) => b.end >= minPos && b.offset <= maxPos);
          if (visible.length === 0) continue;
          firstBlock = visible[0]!;
          lastBlock = visible[visible.length - 1]!;
        }
        const firstEl = editor.view.nodeDOM(firstBlock.offset);
        if (!(firstEl instanceof HTMLElement)) continue;
        const lastEl =
          lastBlock.offset === firstBlock.offset ? firstEl : editor.view.nodeDOM(lastBlock.offset);
        if (!(lastEl instanceof HTMLElement)) continue;

        const firstRect = firstEl.getBoundingClientRect();
        const lastRect = lastEl === firstEl ? firstRect : lastEl.getBoundingClientRect();
        if (firstRect.height === 0 && lastRect.height === 0) continue;

        next.push({
          key: run.key,
          author: run.author,
          pending: run.pending,
          provenance: run.provenance,
          blockIds: run.blockIds,
          top: firstRect.top - base.top,
          height: Math.max(0, lastRect.bottom - firstRect.top),
        });
      }

      const sig = next
        .map(
          (r) =>
            `${r.key}:${Math.round(r.top)}:${Math.round(r.height)}:${r.pending ? 1 : 0}:${provSig(r.provenance)}:${r.blockIds.join(",")}`,
        )
        .join("|");
      if (sig === lastSig.current) return;
      lastSig.current = sig;
      setRuns(next);
    };

    const schedule = () => {
      if (raf) return;
      raf = requestAnimationFrame(measure);
    };

    const onScroll = () => {
      if (editor.state.doc.childCount > LARGE_DOC_BLOCK_THRESHOLD && hasCandidatesRef.current) {
        schedule();
      }
    };

    const scheduleDebounced = () => {
      if (debounceTimer !== null) window.clearTimeout(debounceTimer);
      debounceTimer = window.setTimeout(() => {
        debounceTimer = null;
        schedule();
      }, 120);
    };

    const onEditBlockProvenance = (ev: Event) => {
      const detail = (ev as CustomEvent<{ blockId?: string }>).detail;
      const blockId = detail?.blockId;
      if (!blockId || editor.isDestroyed) return;
      const existing = runsRef.current.find((r) => r.blockIds.includes(blockId));
      if (existing) {
        const el = container.querySelector<HTMLElement>(`[data-mark-key="${CSS.escape(existing.key)}"] button`);
        const rect = (el ?? container).getBoundingClientRect();
        setActivePopover({
          runKey: existing.key,
          fallbackRun: existing,
          anchorRect: { top: rect.top, left: rect.left, bottom: rect.bottom, right: rect.right },
          initialEditMode: true,
        });
        return;
      }
      let matchedRun: AuthorGutterRun | null = null;
      editor.state.doc.forEach((node, offset) => {
        if (matchedRun) return;
        if ((node.attrs.blockId as string | null) !== blockId) return;
        const domNode = editor.view.nodeDOM(offset);
        const rect = domNode instanceof HTMLElement ? domNode.getBoundingClientRect() : container.getBoundingClientRect();
        const author = inkOwner(node) || selfId;
        const provenance = extractProvenance(node.attrs[BLOCK_PROVENANCE]);
        matchedRun = {
          key: blockId,
          author,
          pending: author !== selfId && (node.attrs[BLOCK_LAST_EDIT] as string | null) === author,
          provenance,
          blockIds: [blockId],
          top: rect.top - container.getBoundingClientRect().top,
          height: rect.height,
        };
        setActivePopover({
          runKey: blockId,
          fallbackRun: matchedRun,
          anchorRect: {
            top: rect.top,
            left: rect.left,
            bottom: rect.top + 20,
            right: Math.min(rect.left + 20, container.getBoundingClientRect().left + 12),
          },
          initialEditMode: true,
        });
      });
    };

    // 首次测量推迟到 rAF，避免挂载期在 useEffect 中触发同步强制布局
    schedule();
    // 字体加载、窗口缩放、侧栏开合都会改行高，块位置随之变化；
    // ResizeObserver 与 editor update 监听只在 editor/container 切换时挂载一次，避免每次按键重建。
    const ro = new ResizeObserver(schedule);
    ro.observe(dom);
    ro.observe(container);
    editor.on("update", scheduleDebounced);
    scrollTarget.addEventListener("scroll", onScroll, { passive: true });
    container.addEventListener("syno:edit-block-provenance", onEditBlockProvenance);
    window.addEventListener("resize", schedule);
    return () => {
      ro.disconnect();
      editor.off("update", scheduleDebounced);
      scrollTarget.removeEventListener("scroll", onScroll);
      container.removeEventListener("syno:edit-block-provenance", onEditBlockProvenance);
      window.removeEventListener("resize", schedule);
      if (debounceTimer !== null) window.clearTimeout(debounceTimer);
      if (raf) cancelAnimationFrame(raf);
    };
  }, [editor, containerRef, selfId]);

  void version;

  const popoverRun = activePopover
    ? runs.find((r) => r.key === activePopover.runKey) ?? activePopover.fallbackRun
    : null;
  const popoverWho = popoverRun ? authors.get(popoverRun.author) : undefined;
  const popoverAgent = popoverWho?.agent ?? false;
  const popoverName = popoverRun
    ? popoverWho?.name || (popoverRun.author === selfId ? "我" : popoverRun.author.slice(-6))
    : "";

  if (runs.length === 0 && !popoverRun) return null;

  return (
    <div
      className={styles.gutter}
      data-popover-open={popoverRun ? "true" : undefined}
    >
      {runs.map((run) => {
        const who = authors.get(run.author);
        const agent = who?.agent ?? false;
        const isSelfEvidence = run.author === selfId;
        const name = who?.name || (isSelfEvidence ? "我" : run.author.slice(-6));
        const label = agent
          ? `${name}（Agent 编辑，点击查看溯源与复核）`
          : isSelfEvidence
            ? `${name}（附带来源依据，点击编辑）`
            : `${name}（编辑，点击查看）`;
        return (
          <div
            key={run.key}
            className={styles.mark}
            data-mark-key={run.key}
            data-agent={agent ? "true" : "false"}
            data-pending={run.pending ? "true" : "false"}
            data-self-evidence={isSelfEvidence ? "true" : undefined}
            style={{ top: run.top, height: run.height }}
          >
            <button
              type="button"
              className={styles.chip}
              aria-label={label}
              aria-expanded={activePopover?.runKey === run.key}
              onClick={(e) => {
                e.stopPropagation();
                const rect = e.currentTarget.getBoundingClientRect();
                setActivePopover((cur) =>
                  cur?.runKey === run.key
                    ? null
                    : {
                        runKey: run.key,
                        fallbackRun: run,
                        anchorRect: { top: rect.top, left: rect.left, bottom: rect.bottom, right: rect.right },
                        initialEditMode: false,
                      },
                );
              }}
            >
              {agent ? <AgentGlyph /> : initial(name)}
              {/* 悬浮卡：谁、是 Agent 还是人、这块是否还没被人类确认 */}
              <span className={styles.card} role="tooltip">
                <span className={styles.cardName}>
                  {agent && <AgentGlyph />}
                  {name}
                </span>
                <span className={styles.cardMeta}>
                  {agent ? "Agent" : "成员"} ·{" "}
                  {run.pending ? "尚未被人类复核" : "已复核"}
                </span>
                {run.provenance && (
                  <span className={styles.cardProv}>
                    {(run.provenance.source || run.provenance.tool) && (
                      <span className={styles.cardProvLine}>
                        {run.provenance.source ? `来源：${run.provenance.source}` : ""}
                        {run.provenance.source && run.provenance.tool ? " · " : ""}
                        {run.provenance.tool ? `工具：${run.provenance.tool}` : ""}
                      </span>
                    )}
                    {run.provenance.rationale && (
                      <span className={styles.cardRationale}>{run.provenance.rationale}</span>
                    )}
                  </span>
                )}
              </span>
            </button>
            <span className={styles.rail} />
          </div>
        );
      })}
      {activePopover && popoverRun && (
        <Suspense fallback={null}>
          <BlockProvenancePopover
            run={popoverRun}
            authorName={popoverName}
            isAgent={popoverAgent}
            readOnly={readOnly}
            anchorRect={activePopover.anchorRect}
            initialEditMode={activePopover.initialEditMode}
            onMarkReviewed={(ids) => onMarkReviewed?.(ids)}
            onUpdateProvenance={(ids, next) => onUpdateProvenance?.(ids, next)}
            onClose={() => setActivePopover(null)}
          />
        </Suspense>
      )}
    </div>
  );
}

export const AuthorGutter = memo(
  AuthorGutterInner,
  (prev, next) =>
    prev.editor === next.editor &&
    prev.containerRef === next.containerRef &&
    prev.selfId === next.selfId &&
    prev.authors === next.authors &&
    prev.readOnly === next.readOnly &&
    prev.onMarkReviewed === next.onMarkReviewed &&
    prev.onUpdateProvenance === next.onUpdateProvenance,
);

/** Agent 字形：11px 的 SVG（设计 §3.3 明确不用 emoji 当图标） */
function AgentGlyph() {
  return (
    <svg
      className={styles.glyph}
      width="9"
      height="9"
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
    >
      <path
        d="M8 1.5 14 5v6l-6 3.5L2 11V5l6-3.5Z"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinejoin="round"
      />
      <circle cx="8" cy="8" r="1.6" fill="currentColor" />
    </svg>
  );
}

/** 圆牌只有一个字：中文取首字，拉丁名取首字母并大写 */
function initial(name: string): string {
  const first = Array.from(name.trim())[0] ?? "?";
  return /[a-z]/i.test(first) ? first.toUpperCase() : first;
}
