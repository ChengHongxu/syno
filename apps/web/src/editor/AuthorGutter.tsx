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
import { BLOCK_AUTHOR } from "@syno/editor";
import styles from "./AuthorGutter.module.css";

export interface GutterAuthor {
  name: string;
  agent: boolean;
}

interface Run {
  /** 段首块的 blockId：位置变了但块没变时，React 不会重建节点 */
  key: string;
  author: string;
  top: number;
  height: number;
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

    const measure = () => {
      raf = 0;
      const base = container.getBoundingClientRect();
      const next: Run[] = [];
      let open: { author: string; key: string; top: number; bottom: number } | null = null;
      const flush = () => {
        if (!open) return;
        next.push({
          key: open.key,
          author: open.author,
          top: open.top - base.top,
          height: Math.max(0, open.bottom - open.top),
        });
        open = null;
      };

      editor.state.doc.forEach((node, offset) => {
        const author = (node.attrs[BLOCK_AUTHOR] as string | null) ?? null;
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
        if (open && open.author === author) {
          open.bottom = rect.bottom;
          return;
        }
        flush();
        const id = (node.attrs.blockId as string | null) ?? null;
        open = { author, key: id ?? `${author}-${next.length}`, top: rect.top, bottom: rect.bottom };
      });
      flush();

      const sig = next.map((r) => `${r.key}:${Math.round(r.top)}:${Math.round(r.height)}`).join("|");
      if (sig === lastSig.current) return;
      lastSig.current = sig;
      setRuns(next);
    };

    const schedule = () => {
      if (raf) return;
      raf = requestAnimationFrame(measure);
    };

    measure();
    // 字体加载、窗口缩放、侧栏开合都会改行高，块位置随之变化
    const ro = new ResizeObserver(schedule);
    ro.observe(dom);
    ro.observe(container);
    window.addEventListener("resize", schedule);
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", schedule);
      if (raf) cancelAnimationFrame(raf);
    };
  }, [editor, containerRef, version, selfId]);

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
            style={{ top: run.top, height: run.height }}
            role="img"
            aria-label={label}
          >
            <span className={styles.chip} title={label}>
              {initial(name)}
            </span>
            <span className={styles.rail} />
          </div>
        );
      })}
    </div>
  );
}

/** 圆牌只有一个字：中文取首字，拉丁名取首字母并大写 */
function initial(name: string): string {
  const first = Array.from(name.trim())[0] ?? "?";
  return /[a-z]/i.test(first) ? first.toUpperCase() : first;
}
