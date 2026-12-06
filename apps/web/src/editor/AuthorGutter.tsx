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
import { lazy, Suspense, useEffect, useRef, useState, type RefObject } from "react";
import type { Editor } from "@tiptap/core";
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

export function AuthorGutter({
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
  const runsRef = useRef(runs);
  runsRef.current = runs;

  useEffect(() => {
    setActivePopover(null);
  }, [editor]);

  useEffect(() => {
    const container = containerRef.current;
    if (!editor || editor.isDestroyed || !container || !selfId) {
      lastSig.current = "";
      setRuns([]);
      return;
    }
    const dom = editor.view.dom as HTMLElement;
    let raf = 0;
    let debounceTimer: number | null = null;

    const measure = () => {
      raf = 0;
      if (editor.isDestroyed) return;
      const base = container.getBoundingClientRect();
      const next: AuthorGutterRun[] = [];
      let open: {
        author: string;
        pending: boolean;
        provenance: ProvenanceInfo | null;
        provKey: string;
        key: string;
        blockIds: string[];
        top: number;
        bottom: number;
      } | null = null;
      const flush = () => {
        if (!open) return;
        next.push({
          key: open.key,
          author: open.author,
          pending: open.pending,
          provenance: open.provenance,
          blockIds: open.blockIds,
          top: open.top - base.top,
          height: Math.max(0, open.bottom - open.top),
        });
        open = null;
      };

      editor.state.doc.forEach((node, offset) => {
        const author = inkOwner(node);
        const provenance = extractProvenance(node.attrs[BLOCK_PROVENANCE]);
        const hasExternalAuthor = Boolean(author && author !== selfId);
        // 空作者且无外部引用，或本人无外部引用的块不占边注；自带来源依据时仍标出以支持溯源查看与编辑
        if (!hasExternalAuthor && !provenance) {
          flush();
          return;
        }
        const el = editor.view.nodeDOM(offset);
        if (!(el instanceof HTMLElement)) {
          flush();
          return;
        }
        const runAuthor = author || selfId;
        const rect = el.getBoundingClientRect();
        const pending = hasExternalAuthor && (node.attrs[BLOCK_LAST_EDIT] as string | null) === runAuthor;
        const pKey = provSig(provenance);
        const id = (node.attrs.blockId as string | null) ?? null;
        if (open && open.author === runAuthor && open.pending === pending && open.provKey === pKey) {
          open.bottom = rect.bottom;
          if (id) open.blockIds.push(id);
          return;
        }
        flush();
        open = {
          author: runAuthor,
          pending,
          provenance,
          provKey: pKey,
          key: id ?? `${runAuthor}-${next.length}`,
          blockIds: id ? [id] : [],
          top: rect.top,
          bottom: rect.bottom,
        };
      });
      flush();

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

    measure();
    // 字体加载、窗口缩放、侧栏开合都会改行高，块位置随之变化；
    // ResizeObserver 与 editor update 监听只在 editor/container 切换时挂载一次，避免每次按键重建。
    const ro = new ResizeObserver(schedule);
    ro.observe(dom);
    ro.observe(container);
    editor.on("update", scheduleDebounced);
    container.addEventListener("syno:edit-block-provenance", onEditBlockProvenance);
    window.addEventListener("resize", schedule);
    return () => {
      ro.disconnect();
      editor.off("update", scheduleDebounced);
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
