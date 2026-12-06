/**
 * 作者边注。
 *
 * 正文左侧本来留了 64px，但 AuthorTrace 插件只给块加了一条内嵌边线 ——
 * 那条线挤在文字里，段落一长就看见半截，也说不清「这是谁写的」。
 * 这里把「谁写的」搬到边注：同一作者连续的块合成一段竖标，段首一枚缩写圆牌，
 * 悬停给出名字与身份。
 *
 * 只标别人的块。本人写的整篇都是自己，标了等于没标。
 *
 * 定位以 `.body` 为基准（`position: relative`）。滚动发生在更外层，
 * 竖标跟着 .body 一起走，不需要监听 scroll；只有换行/改宽度时才重测。
 */
import { useEffect, useRef, useState, type RefObject } from "react";
import type { Editor } from "@tiptap/core";
import { BLOCK_LAST_EDIT, BLOCK_PROVENANCE, inkOwner } from "@syno/editor";
import styles from "./AuthorGutter.module.css";

export interface GutterAuthor {
  name: string;
  agent: boolean;
}

interface ProvenanceInfo {
  source?: string;
  tool?: string;
  rationale?: string;
}

interface Run {
  /** 段首块的 blockId：位置变了但块没变时，React 不会重建节点 */
  key: string;
  /** 当前墨迹的主人：lastEdit 优先，旧数据退回 author */
  author: string;
  /** Agent 改过、人类还没再碰過：竖线外侧加 wash（未干的墨） */
  pending: boolean;
  /** 可选块级来源/工具/依据（Agent 写入时自动记录） */
  provenance: ProvenanceInfo | null;
  top: number;
  height: number;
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
}

export function AuthorGutter({ editor, containerRef, version, selfId, authors }: Props) {
  const [runs, setRuns] = useState<Run[]>([]);
  // 每次按键都会走到这里，位置没实质变化就不 setState
  const lastSig = useRef("");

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
      const next: Run[] = [];
      let open: {
        author: string;
        pending: boolean;
        provenance: ProvenanceInfo | null;
        provKey: string;
        key: string;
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
          top: open.top - base.top,
          height: Math.max(0, open.bottom - open.top),
        });
        open = null;
      };

      editor.state.doc.forEach((node, offset) => {
        const author = inkOwner(node);
        // 空作者表示沿用上一块，自成一类：既不画，也把前后两段同作者的块断开，
        // 否则一段竖标会跨过一整个来路不明的段落
        if (!author || author === selfId) {
          flush();
          return;
        }
        const el = editor.view.nodeDOM(offset);
        if (!(el instanceof HTMLElement)) {
          flush();
          return;
        }
        const rect = el.getBoundingClientRect();
        const pending = (node.attrs[BLOCK_LAST_EDIT] as string | null) === author;
        const provenance = extractProvenance(node.attrs[BLOCK_PROVENANCE]);
        const pKey = provSig(provenance);
        if (open && open.author === author && open.pending === pending && open.provKey === pKey) {
          open.bottom = rect.bottom;
          return;
        }
        flush();
        const id = (node.attrs.blockId as string | null) ?? null;
        open = {
          author,
          pending,
          provenance,
          provKey: pKey,
          key: id ?? `${author}-${next.length}`,
          top: rect.top,
          bottom: rect.bottom,
        };
      });
      flush();

      const sig = next
        .map((r) => `${r.key}:${Math.round(r.top)}:${Math.round(r.height)}:${r.pending ? 1 : 0}:${provSig(r.provenance)}`)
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

    measure();
    // 字体加载、窗口缩放、侧栏开合都会改行高，块位置随之变化；
    // ResizeObserver 与 editor update 监听只在 editor/container 切换时挂载一次，避免每次按键重建。
    const ro = new ResizeObserver(schedule);
    ro.observe(dom);
    ro.observe(container);
    editor.on("update", scheduleDebounced);
    window.addEventListener("resize", schedule);
    return () => {
      ro.disconnect();
      editor.off("update", scheduleDebounced);
      window.removeEventListener("resize", schedule);
      if (debounceTimer !== null) window.clearTimeout(debounceTimer);
      if (raf) cancelAnimationFrame(raf);
    };
  }, [editor, containerRef, selfId]);

  void version;

  if (runs.length === 0) return null;

  return (
    <div className={styles.gutter}>
      {runs.map((run) => {
        const who = authors.get(run.author);
        const agent = who?.agent ?? false;
        const name = who?.name || run.author.slice(-6);
        const label = agent ? `${name}（Agent 编辑）` : `${name}（编辑）`;
        return (
          <div
            key={run.key}
            className={styles.mark}
            data-agent={agent ? "true" : "false"}
            data-pending={run.pending ? "true" : "false"}
            style={{ top: run.top, height: run.height }}
          >
            <span className={styles.chip} role="img" aria-label={label} tabIndex={0}>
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
            </span>
            <span className={styles.rail} />
          </div>
        );
      })}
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
