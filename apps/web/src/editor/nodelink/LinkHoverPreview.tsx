/**
 * 内部链接悬停预览卡片：鼠标悬停在 `/p/<nodeId>`、`/p/<nodeId>#<blockId>` 或 `/p/_uncreated` 链接上时，
 * 免跳转即时展示目标页面标题、块摘录或待建页面说明。
 */
import { useEffect, useRef, useState } from "react";
import { nodeRefBlockTarget, uncreatedRefTitle } from "./node-ref.ts";
import { fetchNodeDocPreview, renderBlockSubtreeText } from "./EmbedBlockView.tsx";
import styles from "./LinkGraph.module.css";

interface HoverState {
  href: string;
  left: number;
  top: number;
  uncreatedTitle: string | null;
  nodeId: string | null;
  blockId: string | null;
}

export function LinkHoverPreview({
  containerRef,
  token,
}: {
  containerRef: React.RefObject<HTMLElement | null>;
  token: string;
}) {
  const [hover, setHover] = useState<HoverState | null>(null);
  const [title, setTitle] = useState("");
  const [excerpt, setExcerpt] = useState("");
  const [loading, setLoading] = useState(false);
  const showTimer = useRef<number | null>(null);
  const hideTimer = useRef<number | null>(null);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const clearTimers = () => {
      if (showTimer.current) {
        window.clearTimeout(showTimer.current);
        showTimer.current = null;
      }
      if (hideTimer.current) {
        window.clearTimeout(hideTimer.current);
        hideTimer.current = null;
      }
    };

    const onMouseOver = (e: MouseEvent) => {
      const anchor = (e.target as HTMLElement | null)?.closest("a");
      const href = anchor?.getAttribute("href") ?? "";
      if (!anchor || !href.startsWith("/p/")) return;

      if (hideTimer.current) {
        window.clearTimeout(hideTimer.current);
        hideTimer.current = null;
      }
      if (showTimer.current) window.clearTimeout(showTimer.current);

      showTimer.current = window.setTimeout(() => {
        const rect = anchor.getBoundingClientRect();
        const left = Math.max(12, Math.min(rect.left, window.innerWidth - 356));
        const top = rect.bottom + 8 + 180 > window.innerHeight ? Math.max(12, rect.top - 140) : rect.bottom + 6;
        const uncreated = uncreatedRefTitle(href);
        const parsed = nodeRefBlockTarget(href);
        if (!uncreated && !parsed) return;
        setHover({
          href,
          left,
          top,
          uncreatedTitle: uncreated,
          nodeId: parsed?.nodeId ?? null,
          blockId: parsed?.blockId ?? null,
        });
      }, 160);
    };

    const onMouseOut = (e: MouseEvent) => {
      const anchor = (e.target as HTMLElement | null)?.closest("a");
      if (!anchor) return;
      if (showTimer.current) {
        window.clearTimeout(showTimer.current);
        showTimer.current = null;
      }
      hideTimer.current = window.setTimeout(() => {
        setHover(null);
      }, 180);
    };

    const onScrollOrKey = () => {
      clearTimers();
      setHover(null);
    };

    el.addEventListener("mouseover", onMouseOver);
    el.addEventListener("mouseout", onMouseOut);
    window.addEventListener("scroll", onScrollOrKey, true);
    window.addEventListener("keydown", onScrollOrKey);
    return () => {
      clearTimers();
      el.removeEventListener("mouseover", onMouseOver);
      el.removeEventListener("mouseout", onMouseOut);
      window.removeEventListener("scroll", onScrollOrKey, true);
      window.removeEventListener("keydown", onScrollOrKey);
    };
  }, [containerRef]);

  useEffect(() => {
    if (!hover || hover.uncreatedTitle || !hover.nodeId) return;
    let cancelled = false;
    setLoading(true);
    fetchNodeDocPreview(hover.nodeId, token)
      .then((preview) => {
        if (cancelled) return;
        setTitle(preview.title);
        if (hover.blockId) {
          const bText = renderBlockSubtreeText(preview.doc, hover.blockId);
          setExcerpt(bText ?? "目标块不存在或已删除");
        } else {
          const clean = preview.text.trim();
          setExcerpt(clean ? clean.slice(0, 220) : "（空白页面）");
        }
      })
      .catch(() => {
        if (!cancelled) {
          setTitle("无法预览");
          setExcerpt("目标页面已删除或无阅读权限");
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [hover, token]);

  if (!hover) return null;

  if (hover.uncreatedTitle) {
    return (
      <div
        className={styles.hoverPop}
        role="tooltip"
        aria-label="链接悬停预览"
        style={{ left: hover.left, top: hover.top }}
      >
        <div className={styles.hoverTop}>
          <span className={styles.hoverBadge} data-uncreated="true">
            未创建页面
          </span>
        </div>
        <div className={styles.hoverTitle}>{hover.uncreatedTitle}</div>
        <div className={styles.hoverExcerpt}>
          点击该虚线链接将立即在当前空间创建「{hover.uncreatedTitle}」并自动绑定双向链接。
        </div>
      </div>
    );
  }

  return (
    <div
      className={styles.hoverPop}
      role="tooltip"
      aria-label="链接悬停预览"
      style={{ left: hover.left, top: hover.top }}
      onMouseEnter={() => {
        if (hideTimer.current) {
          window.clearTimeout(hideTimer.current);
          hideTimer.current = null;
        }
      }}
      onMouseLeave={() => setHover(null)}
    >
      <div className={styles.hoverTop}>
        <span className={styles.hoverBadge}>
          {hover.blockId ? `块级引用 · #${hover.blockId.slice(-6)}` : "页面预览"}
        </span>
      </div>
      <div className={styles.hoverTitle}>{loading ? "正在加载预览…" : title}</div>
      {!loading && <div className={styles.hoverExcerpt}>{excerpt}</div>}
      <div className={styles.hoverFoot}>点击链接直接打开{hover.blockId ? "并定位到该块" : ""} ↗</div>
    </div>
  );
}
