import { memo, useEffect, useId, useState } from "react";
import { NodeViewWrapper, type NodeViewProps } from "@tiptap/react";
import {
  extractEditorHeadings,
  scrollToEditorHeading,
  useActiveHeadingKey,
  type EditorHeadingItem,
} from "../headings.ts";
import styles from "./TocBlockView.module.css";

function headingsEqual(a: readonly EditorHeadingItem[], b: readonly EditorHeadingItem[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    if (
      x.key !== y.key ||
      x.level !== y.level ||
      x.text !== y.text ||
      x.blockId !== y.blockId ||
      (x.blockId === null && x.pos !== y.pos)
    ) {
      return false;
    }
  }
  return true;
}

export const TocBlockView = memo(function TocBlockView({ editor, selected }: NodeViewProps) {
  const listId = useId();
  const [collapsed, setCollapsed] = useState(() =>
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(max-width: 640px)").matches,
  );
  const [headings, setHeadings] = useState<EditorHeadingItem[]>(() =>
    extractEditorHeadings(editor),
  );

  const [activeKey, setActiveKey] = useActiveHeadingKey(editor, headings, undefined, !collapsed);

  useEffect(() => {
    let timer: number | null = null;
    const sync = () => {
      timer = null;
      const next = extractEditorHeadings(editor);
      setHeadings((prev) => (headingsEqual(prev, next) ? prev : next));
    };
    const schedule = () => {
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(sync, 200);
    };
    sync();
    editor.on("update", schedule);
    return () => {
      editor.off("update", schedule);
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [editor]);

  const handleJump = (item: EditorHeadingItem) => {
    const bodyEl = editor.view.dom.parentElement;
    if (scrollToEditorHeading(editor, bodyEl, item)) setActiveKey(item.key);
  };

  return (
    <NodeViewWrapper
      as="div"
      data-type="toc"
      data-testid="toc-block"
      data-selected={selected ? "true" : undefined}
      data-collapsed={collapsed ? "true" : undefined}
      className={styles.tocBlock}
      contentEditable={false}
    >
      <div className={styles.header}>
        <button
          type="button"
          className={styles.toggleBtn}
          aria-expanded={!collapsed}
          aria-controls={listId}
          title={collapsed ? "展开目录" : "收起目录"}
          data-testid="toc-block-toggle"
          onClick={() => setCollapsed((v) => !v)}
        >
          <span className={styles.headerLeft}>
            <ChevronIcon
              className={styles.chevron}
              data-collapsed={collapsed ? "true" : undefined}
            />
            <span className={styles.label}>目录</span>
            {headings.length > 0 && <span className={styles.count}>{headings.length} 节</span>}
          </span>
          <span className={styles.toggleText}>{collapsed ? "展开" : "收起"}</span>
        </button>
      </div>
      {!collapsed &&
        (headings.length === 0 ? (
          <p id={listId} className={styles.empty}>
            添加标题后将在此自动生成目录
          </p>
        ) : (
          <nav id={listId} className={styles.list} aria-label="文档目录">
            {headings.map((h) => (
              <button
                key={h.key}
                type="button"
                className={styles.link}
                data-level={h.level}
                data-active={h.key === activeKey ? "true" : undefined}
                aria-current={h.key === activeKey ? "location" : undefined}
                data-testid="toc-block-item"
                onClick={() => handleJump(h)}
              >
                {h.text}
              </button>
            ))}
          </nav>
        ))}
    </NodeViewWrapper>
  );
});

function ChevronIcon(props: React.SVGProps<SVGSVGElement>) {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
      {...props}
    >
      <polyline points="6 9 12 15 18 9" />
    </svg>
  );
}
