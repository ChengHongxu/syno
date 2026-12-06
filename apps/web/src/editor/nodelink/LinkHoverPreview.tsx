/**
 * 内部链接悬停预览卡片：鼠标悬停在 `/p/<nodeId>`、`/p/<nodeId>#<blockId>`、
 * `/p/_uncreated` 链接或 `@页面` 提及上时，免跳转即时展示目标页面标题、块摘录或待建页面说明，
 * 并支持直接点击卡片或底部入口打开目标。
 */
import { useEffect, useRef, useState } from "react";
import { nodeRefBlockTarget, nodeRefHref, uncreatedRefTitle } from "./node-ref.ts";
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

function resolvePreviewTrigger(target: EventTarget | null): { el: HTMLElement; href: string } | null {
  const node = target as HTMLElement | null;
  if (!node) return null;
  const anchor = node.closest<HTMLAnchorElement>('a[href^="/p/"]');
  if (anchor) {
    const href = anchor.getAttribute("href") ?? "";
    if (href.startsWith("/p/")) return { el: anchor, href };
  }
  const mention = node.closest<HTMLElement>(".mention[data-id]");
  const mentionId = mention?.getAttribute("data-id")?.trim();
  if (mention && mentionId) {
    return { el: mention, href: nodeRefHref(mentionId) };
  }
  return null;
}

export function LinkHoverPreview({
  containerRef,
  token,
  onOpenHref,
}: {
  containerRef: React.RefObject<HTMLElement | null>;
  token: string;
  onOpenHref?: (href: string) => void;
}) {
  const [hover, setHover] = useState<HoverState | null>(null);
  const [title, setTitle] = useState("");
  const [excerpt, setExcerpt] = useState("");
  const [loading, setLoading] = useState(false);
  const showTimer = useRef<number | null>(null);
  const hideTimer = useRef<number | null>(null);
  const hoverElRef = useRef<HTMLElement | null>(null);
  const hoverRef = useRef<HoverState | null>(null);
  hoverRef.current = hover;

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

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const closeHover = () => {
      hoverElRef.current = null;
      setHover(null);
    };

    const onMouseOver = (e: MouseEvent) => {
      const trigger = resolvePreviewTrigger(e.target);
      if (!trigger) return;

      if (hideTimer.current) {
        window.clearTimeout(hideTimer.current);
        hideTimer.current = null;
      }
      if (hoverRef.current?.href === trigger.href && hoverElRef.current === trigger.el) return;
      if (showTimer.current) window.clearTimeout(showTimer.current);

      showTimer.current = window.setTimeout(() => {
        const rect = trigger.el.getBoundingClientRect();
        const left = Math.max(12, Math.min(rect.left, window.innerWidth - 356));
        const top = rect.bottom + 8 + 180 > window.innerHeight ? Math.max(12, rect.top - 140) : rect.bottom + 6;
        const uncreated = uncreatedRefTitle(trigger.href);
        const parsed = nodeRefBlockTarget(trigger.href);
        if (!uncreated && !parsed) return;
        hoverElRef.current = trigger.el;
        setHover({
          href: trigger.href,
          left,
          top,
          uncreatedTitle: uncreated,
          nodeId: parsed?.nodeId ?? null,
          blockId: parsed?.blockId ?? null,
        });
      }, 160);
    };

    const onMouseOut = (e: MouseEvent) => {
      const trigger = resolvePreviewTrigger(e.target);
      if (!trigger) return;
      if (e.relatedTarget instanceof Node && trigger.el.contains(e.relatedTarget)) return;
      if (showTimer.current) {
        window.clearTimeout(showTimer.current);
        showTimer.current = null;
      }
      hideTimer.current = window.setTimeout(() => {
        closeHover();
      }, 180);
    };

    const onContainerClick = (e: MouseEvent) => {
      if (!resolvePreviewTrigger(e.target)) return;
      clearTimers();
      closeHover();
    };

    const onScrollOrKey = () => {
      clearTimers();
      closeHover();
    };

    el.addEventListener("mouseover", onMouseOver);
    el.addEventListener("mouseout", onMouseOut);
    el.addEventListener("click", onContainerClick, true);
    window.addEventListener("scroll", onScrollOrKey, true);
    window.addEventListener("keydown", onScrollOrKey);
    return () => {
      clearTimers();
      el.removeEventListener("mouseover", onMouseOver);
      el.removeEventListener("mouseout", onMouseOut);
      el.removeEventListener("click", onContainerClick, true);
      window.removeEventListener("scroll", onScrollOrKey, true);
      window.removeEventListener("keydown", onScrollOrKey);
    };
  }, [containerRef]);

  useEffect(() => {
    if (!hover || hover.uncreatedTitle || !hover.nodeId) {
      setTitle("");
      setExcerpt("");
      setLoading(false);
      return;
    }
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

  const keepOpen = () => {
    if (hideTimer.current) {
      window.clearTimeout(hideTimer.current);
      hideTimer.current = null;
    }
  };

  const handleOpen = () => {
    if (!onOpenHref) return;
    if (window.getSelection()?.toString()) return;
    const href = hover.href;
    clearTimers();
    setHover(null);
    onOpenHref(href);
  };

  if (hover.uncreatedTitle) {
    return (
      <div
        className={styles.hoverPop}
        role="dialog"
        aria-label="链接悬停预览"
        data-clickable={onOpenHref ? "true" : undefined}
        style={{ left: hover.left, top: hover.top }}
        onMouseEnter={keepOpen}
        onMouseLeave={() => setHover(null)}
        onClick={handleOpen}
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
        <button
          type="button"
          className={styles.hoverFoot}
          onClick={(e) => {
            e.stopPropagation();
            handleOpen();
          }}
        >
          点击立即创建并打开 ↗
        </button>
      </div>
    );
  }

  return (
    <div
      className={styles.hoverPop}
      role="dialog"
      aria-label="链接悬停预览"
      data-clickable={onOpenHref ? "true" : undefined}
      style={{ left: hover.left, top: hover.top }}
      onMouseEnter={keepOpen}
      onMouseLeave={() => setHover(null)}
      onClick={handleOpen}
    >
      <div className={styles.hoverTop}>
        <span className={styles.hoverBadge}>
          {hover.blockId ? `块级引用 · #${hover.blockId.slice(-6)}` : "页面预览"}
        </span>
      </div>
      <div className={styles.hoverTitle}>{loading ? "正在加载预览…" : title}</div>
      {!loading && <div className={styles.hoverExcerpt}>{excerpt}</div>}
      <button
        type="button"
        className={styles.hoverFoot}
        onClick={(e) => {
          e.stopPropagation();
          handleOpen();
        }}
      >
        点击打开{hover.blockId ? "并定位到该块" : "页面"} ↗
      </button>
    </div>
  );
}
