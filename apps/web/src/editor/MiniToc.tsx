import { useEffect, useRef, useState } from "react";
import type { Editor } from "@tiptap/core";
import {
  findHeadingElement,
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

export default function MiniToc({ editor, bodyRef, headings }: Props) {
  const [activeKey, setActiveKey] = useState<string>(() => headings[0]?.key ?? "");
  const [expanded, setExpanded] = useState(false);
  const rafRef = useRef<number | null>(null);

  useEffect(() => {
    if (headings.length === 0) return;
    if (!headings.some((h) => h.key === activeKey)) {
      setActiveKey(headings[0]!.key);
    }
  }, [headings, activeKey]);

  useEffect(() => {
    const bodyEl = bodyRef.current;
    if (!bodyEl || headings.length < 2) return;
    const scroller = findScrollContainer(bodyEl);
    if (!scroller) return;

    const computeActive = () => {
      rafRef.current = null;
      const scrollerTop = scroller.getBoundingClientRect().top;
      const threshold = scrollerTop + 120;
      let current = headings[0]!.key;
      for (const h of headings) {
        const el = findHeadingElement(editor, bodyEl, h);
        if (!el) continue;
        const rect = el.getBoundingClientRect();
        if (rect.top <= threshold) {
          current = h.key;
        } else {
          break;
        }
      }
      setActiveKey(current);
    };

    const onScroll = () => {
      if (rafRef.current !== null) return;
      rafRef.current = window.requestAnimationFrame(computeActive);
    };

    computeActive();
    scroller.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      scroller.removeEventListener("scroll", onScroll);
      if (rafRef.current !== null) window.cancelAnimationFrame(rafRef.current);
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
