import { memo, useState } from "react";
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

function MiniTocInner({ editor, bodyRef, headings }: Props) {
  const [activeKey, setActiveKey] = useActiveHeadingKey(editor, headings, bodyRef);
  const [expanded, setExpanded] = useState(false);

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
                aria-current={h.key === activeKey ? "location" : undefined}
                data-testid="mini-toc-item"
                onClick={() => {
                  if (scrollToEditorHeading(editor, bodyRef.current, h)) setActiveKey(h.key);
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
