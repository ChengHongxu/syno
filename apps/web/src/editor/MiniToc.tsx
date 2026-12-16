import { memo, useEffect, useState } from "react";
import type { Editor } from "@tiptap/core";
import {
  scrollToEditorHeading,
  useActiveHeadingKey,
  type EditorHeadingItem,
} from "./headings.ts";
import styles from "./MiniToc.module.css";

interface Props {
  editor: Editor;
  bodyRef: React.RefObject<HTMLElement | null>;
  headings: EditorHeadingItem[];
}

const TOC_BLOCK = '[data-type="toc"]';

function useInlineTocVisibility(editor: Editor) {
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    if (editor.isDestroyed || typeof IntersectionObserver === "undefined") return;
    const root = editor.view.dom;
    const blocks = new Map<Element, boolean>();
    const updateVisibility = () => setVisible([...blocks.values()].some(Boolean));
    // The viewport observer clips intersections to the canvas scroll container.
    const intersections = new IntersectionObserver((entries) => {
      for (const { target, isIntersecting } of entries) {
        if (blocks.has(target)) blocks.set(target, isIntersecting);
      }
      updateVisibility();
    });

    const sync = () => {
      for (const block of blocks.keys()) {
        if (root.contains(block)) continue;
        blocks.delete(block);
        intersections.unobserve(block);
      }
      for (const block of root.querySelectorAll(TOC_BLOCK)) {
        if (blocks.has(block)) continue;
        blocks.set(block, false);
        intersections.observe(block);
      }
      updateVisibility();
    };
    sync();
    const mutations = new MutationObserver((records) => {
      // React node views can mount after the editor emits its update event.
      const containsTocBlock = (node: Node) => node instanceof Element &&
        (node.matches(TOC_BLOCK) || node.querySelector(TOC_BLOCK));
      if (records.some(({ addedNodes, removedNodes }) =>
        [...addedNodes, ...removedNodes].some(containsTocBlock))) sync();
    });
    mutations.observe(root, { childList: true, subtree: true });

    return () => {
      mutations.disconnect();
      intersections.disconnect();
    };
  }, [editor]);

  return visible;
}

function MiniTocInner({ editor, bodyRef, headings }: Props) {
  const activeKey = useActiveHeadingKey(editor, headings, bodyRef);
  const inlineTocVisible = useInlineTocVisibility(editor);
  const [expanded, setExpanded] = useState(false);
  useEffect(() => { if (inlineTocVisible) setExpanded(false); }, [inlineTocVisible]);

  if (headings.length < 2) return null;

  return (
    <aside
      className={styles.root}
      data-testid="mini-toc"
      data-expanded={expanded ? "true" : undefined}
      data-suppressed={inlineTocVisible || undefined}
      inert={inlineTocVisible}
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
                aria-current={h.key === activeKey ? "location" : undefined}
                data-testid="mini-toc-item"
                onClick={() => scrollToEditorHeading(editor, bodyRef.current, h)}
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
