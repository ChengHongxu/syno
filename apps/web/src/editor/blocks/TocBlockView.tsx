import { useEffect, useState } from "react";
import { NodeViewWrapper, type NodeViewProps } from "@tiptap/react";
import {
  extractEditorHeadings,
  scrollToEditorHeading,
  type EditorHeadingItem,
} from "../headings.ts";
import styles from "./TocBlockView.module.css";

export function TocBlockView({ editor, selected }: NodeViewProps) {
  const [headings, setHeadings] = useState<EditorHeadingItem[]>(() =>
    extractEditorHeadings(editor),
  );

  useEffect(() => {
    const sync = () => setHeadings(extractEditorHeadings(editor));
    sync();
    editor.on("update", sync);
    return () => {
      editor.off("update", sync);
    };
  }, [editor]);

  const handleJump = (item: EditorHeadingItem) => {
    const bodyEl = editor.view.dom.parentElement;
    scrollToEditorHeading(editor, bodyEl, item);
  };

  return (
    <NodeViewWrapper
      as="div"
      data-type="toc"
      data-testid="toc-block"
      data-selected={selected ? "true" : undefined}
      className={styles.tocBlock}
      contentEditable={false}
    >
      <div className={styles.header}>
        <span className={styles.label}>目录</span>
        {headings.length > 0 && <span className={styles.count}>{headings.length} 节</span>}
      </div>
      {headings.length === 0 ? (
        <p className={styles.empty}>添加标题后将在此自动生成目录</p>
      ) : (
        <nav className={styles.list} aria-label="文档目录">
          {headings.map((h) => (
            <button
              key={h.key}
              type="button"
              className={styles.link}
              data-level={h.level}
              data-testid="toc-block-item"
              onClick={() => handleJump(h)}
            >
              {h.text}
            </button>
          ))}
        </nav>
      )}
    </NodeViewWrapper>
  );
}
