import { memo, useEffect, useState } from "react";
import type { Editor } from "@tiptap/core";
import {
  scrollToEditorHeading,
  type EditorHeadingItem,
} from "./headings.ts";
import styles from "./MiniToc.module.css";

interface Props {
  editor: Editor;
  bodyRef: React.RefObject<HTMLElement | null>;
  headings: EditorHeadingItem[];
}

function findScrollContainer(el: HTMLElement | null): HTMLElement | null {
  let cur = el?.parentElement ?? null;
  while (cur) {
    const style = window.getComputedStyle(cur);
    if (/(auto|scroll)/.test(style.overflowY)) return cur;
    cur = cur.parentElement;
  }
  return null;
}

function resolveHeadingElements(
  editor: Editor,
  bodyEl: HTMLElement,
  headings: readonly EditorHeadingItem[],
): Array<{ index: number; key: string; el: HTMLElement }> {
  let byBlockId: Map<string, HTMLElement> | null = null;
  const getByBlockId = () => {
    if (!byBlockId) {
      byBlockId = new Map<string, HTMLElement>();
      for (const el of bodyEl.querySelectorAll<HTMLElement>("h1[data-block-id], h2[data-block-id], h3[data-block-id]")) {
        const id = el.getAttribute("data-block-id");
        if (id && !byBlockId.has(id)) byBlockId.set(id, el);
      }
    }
    return byBlockId;
  };

  const out: Array<{ index: number; key: string; el: HTMLElement }> = [];
  for (let i = 0; i < headings.length; i++) {
    const h = headings[i]!;
    let el: HTMLElement | null = null;
    if (!editor.isDestroyed) {
      try {
        const dom = editor.view.nodeDOM(h.pos);
        if (dom instanceof HTMLElement && /^H[1-6]$/.test(dom.tagName)) {
          el = dom;
        }
      } catch {
        // pos 已偏移，回退按 blockId 查表
      }
    }
    if (!el && h.blockId) {
      el = getByBlockId().get(h.blockId) ?? null;
    }
    if (el) {
      out.push({ index: i, key: h.key, el });
    }
  }
  return out;
}

function MiniTocInner({ editor, bodyRef, headings }: Props) {
  const [activeKey, setActiveKey] = useState<string>(() => headings[0]?.key ?? "");
  const [expanded, setExpanded] = useState(false);

  useEffect(() => {
    if (headings.length === 0) return;
    if (!headings.some((h) => h.key === activeKey)) {
      setActiveKey(headings[0]!.key);
    }
  }, [headings, activeKey]);

  useEffect(() => {
    const bodyEl = bodyRef.current;
    if (!bodyEl || headings.length < 2) return;
    if (typeof IntersectionObserver === "undefined") return;
    const scroller = findScrollContainer(bodyEl);
    if (!scroller) return;

    const resolved = resolveHeadingElements(editor, bodyEl, headings);
    if (resolved.length === 0) return;

    const elToMeta = new Map<Element, { index: number; key: string }>();
    for (const item of resolved) {
      elToMeta.set(item.el, { index: item.index, key: item.key });
    }

    // rootMargin 顶部内缩 120px：与原 threshold = scrollerTop + 120 语义完全一致，
    // 浏览器原生追踪交叉状态，滚动全程零 querySelector 与零 getBoundingClientRect 强制布局
    const aboveIndices = new Set<number>();
    const visibleIndices = new Set<number>();

    const observerRoot =
      scroller === document.documentElement || scroller === document.body ? null : scroller;

    const observer = new IntersectionObserver(
      (entries) => {
        for (let i = 0; i < entries.length; i++) {
          const entry = entries[i]!;
          const meta = elToMeta.get(entry.target);
          if (!meta) continue;
          const rootTop = entry.rootBounds ? entry.rootBounds.top : 120;
          if (entry.isIntersecting) {
            visibleIndices.add(meta.index);
            aboveIndices.delete(meta.index);
          } else {
            visibleIndices.delete(meta.index);
            if (entry.boundingClientRect.top <= rootTop) {
              aboveIndices.add(meta.index);
            } else {
              aboveIndices.delete(meta.index);
            }
          }
        }

        let nextIdx = 0;
        if (aboveIndices.size > 0) {
          let maxAbove = -1;
          for (const idx of aboveIndices) {
            if (idx > maxAbove) maxAbove = idx;
          }
          nextIdx = maxAbove >= 0 ? maxAbove : 0;
        } else if (visibleIndices.size > 0) {
          let minVisible = Infinity;
          for (const idx of visibleIndices) {
            if (idx < minVisible) minVisible = idx;
          }
          nextIdx = Number.isFinite(minVisible) ? minVisible : 0;
        }

        const nextKey = headings[nextIdx]?.key ?? headings[0]!.key;
        setActiveKey((prev) => (prev === nextKey ? prev : nextKey));
      },
      {
        root: observerRoot,
        rootMargin: "-120px 0px 0px 0px",
        threshold: 0,
      },
    );

    for (const item of resolved) {
      observer.observe(item.el);
    }

    return () => {
      observer.disconnect();
    };
  }, [editor, bodyRef, headings]);

  if (headings.length < 2) return null;

  return (
    <aside
      className={styles.root}
      data-testid="mini-toc"
      data-expanded={expanded ? "true" : undefined}
      aria-label="文档悬浮目录"
      onMouseEnter={() => setExpanded(true)}
      onMouseLeave={() => setExpanded(false)}
      onFocus={() => setExpanded(true)}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          setExpanded(false);
        }
      }}
    >
      <div className={styles.rail} data-testid="mini-toc-rail" aria-hidden={expanded}>
        {headings.map((h) => (
          <span
            key={h.key}
            className={styles.dash}
            data-level={h.level}
            data-active={h.key === activeKey ? "true" : undefined}
          />
        ))}
      </div>

      <div className={styles.card} data-testid="mini-toc-card" role="navigation" aria-label="页面大纲">
        <div className={styles.cardTitle}>目录</div>
        <ul className={styles.list}>
          {headings.map((h) => (
            <li key={h.key}>
              <button
                type="button"
                className={styles.item}
                data-level={h.level}
                data-active={h.key === activeKey ? "true" : undefined}
                data-testid="mini-toc-item"
                onClick={() => {
                  setActiveKey(h.key);
                  scrollToEditorHeading(editor, bodyRef.current, h);
                }}
              >
                <span className={styles.itemText}>{h.text}</span>
              </button>
            </li>
          ))}
        </ul>
      </div>
    </aside>
  );
}

const MiniToc = memo(MiniTocInner);
export default MiniToc;
