import { useState, useEffect, useRef } from "react";
import type { Editor } from "@tiptap/react";
import styles from "./LinkDialog.module.css";

interface Props {
  editor: Editor;
  onClose: () => void;
}

/**
 * 行内链接对话框。
 *
 * 在选区位置弹出：编辑现有链接 href，或给选区挂一个新链接。
 * 输入为空时提交等同于移除链接。
 * Escape 关闭不改变状态；Enter 提交。
 */
export function LinkDialog({ editor, onClose }: Props) {
  const inputRef = useRef<HTMLInputElement>(null);
  const existing = editor.isActive("link") ? (editor.getAttributes("link").href as string ?? "") : "";
  const [url, setUrl] = useState(existing);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  const apply = () => {
    const trimmed = url.trim();
    if (trimmed) {
      editor.chain().focus().setLink({ href: trimmed }).run();
    } else {
      editor.chain().focus().unsetMark("link").run();
    }
    onClose();
  };

  const remove = () => {
    editor.chain().focus().unsetMark("link").run();
    onClose();
  };

  return (
    <div
      className={styles.overlay}
      onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div className={styles.dialog} role="dialog" aria-modal aria-label="插入链接">
        <label className={styles.label} htmlFor="link-input">链接地址</label>
        <input
          ref={inputRef}
          id="link-input"
          className={styles.input}
          type="url"
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") { e.preventDefault(); apply(); }
            if (e.key === "Escape") { e.preventDefault(); onClose(); }
          }}
          placeholder="https://"
        />
        <div className={styles.actions}>
          {existing && (
            <button type="button" className={styles.btnRemove} onClick={remove}>
              移除链接
            </button>
          )}
          <button type="button" className={styles.btnCancel} onClick={onClose}>取消</button>
          <button type="button" className={styles.btnApply} onClick={apply}>确认</button>
        </div>
      </div>
    </div>
  );
}
