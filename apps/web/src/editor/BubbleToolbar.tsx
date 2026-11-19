import { isTextSelection } from "@tiptap/core";
import { BubbleMenu } from "@tiptap/react/menus";
import type { Editor } from "@tiptap/react";
import styles from "./BubbleToolbar.module.css";

interface Props {
  editor: Editor;
  /** 点击链接按钮：打开行内链接对话框。选区由调用方保留 */
  onLinkClick: () => void;
}

/**
 * 选中文字时浮出的格式工具条。
 *
 * Tiptap 的 BubbleMenu 只在「非空文本选区」时出现，空选区和块选区都不弹，
 * 正好和我们的块多选操作条互不冲突。按钮用 onMouseDown + preventDefault
 * 而不是 onClick：点击会让编辑器先失焦、选区被改写，格式命令就落空了。
 */
export function BubbleToolbar({ editor, onLinkClick }: Props) {
  const run = (fn: () => void) => (e: React.MouseEvent) => {
    e.preventDefault();
    fn();
  };

  return (
    <BubbleMenu
      editor={editor}
      options={{ placement: "top", offset: 8 }}
      shouldShow={({ state, from, to }) =>
        isTextSelection(state.selection) &&
        !state.selection.empty &&
        state.doc.textBetween(from, to).length > 0 &&
        !editor.isActive("codeBlock")
      }
      className={styles.toolbar}
    >
      <button
        type="button"
        className={styles.btn}
        data-active={editor.isActive("bold")}
        onMouseDown={run(() => editor.chain().focus().toggleBold().run())}
        title="加粗 Ctrl+B"
        aria-label="加粗"
      >
        <strong>B</strong>
      </button>
      <button
        type="button"
        className={styles.btn}
        data-active={editor.isActive("italic")}
        onMouseDown={run(() => editor.chain().focus().toggleItalic().run())}
        title="斜体 Ctrl+I"
        aria-label="斜体"
      >
        <em>I</em>
      </button>
      <button
        type="button"
        className={styles.btn}
        data-active={editor.isActive("code")}
        onMouseDown={run(() => editor.chain().focus().toggleCode().run())}
        title="行内代码"
        aria-label="行内代码"
      >
        <code>{"</>"}</code>
      </button>
      <span className={styles.divider} aria-hidden />
      <button
        type="button"
        className={styles.btn}
        data-active={editor.isActive("link")}
        onMouseDown={run(onLinkClick)}
        title="插入链接 Ctrl+K"
        aria-label="插入链接"
      >
        <LinkIcon />
      </button>
    </BubbleMenu>
  );
}

function LinkIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
      <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
    </svg>
  );
}
