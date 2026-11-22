import { useEffect, useRef, useState } from "react";
import styles from "./TitleEditor.module.css";
import { callOp } from "../lib/api.ts";

interface Props {
  nodeId: string;
  initialTitle: string;
  token: string;
  onTitleChange?: (title: string) => void;
  /** 沉浸阅读时只读 */
  readOnly?: boolean;
}

/**
 * 文档标题内联编辑。
 * - textarea 自适应高度（field-sizing: content，降级时用 scrollHeight）
 * - blur 时防抖落库，空标题不写（保留占位符体验）
 * - Enter 聚焦到编辑器正文区域
 */
export default function TitleEditor({ nodeId, initialTitle, token, onTitleChange, readOnly = false }: Props) {
  const [title, setTitle] = useState(initialTitle);
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  // nodeId 切换时重置标题
  useEffect(() => { setTitle(initialTitle); }, [nodeId, initialTitle]);

  // 自适应高度降级方案（field-sizing 兼容性不足时）
  function resize() {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }

  function handleChange(e: React.ChangeEvent<HTMLTextAreaElement>) {
    const val = e.target.value.replace(/\n/g, ""); // 标题不允许换行
    setTitle(val);
    onTitleChange?.(val);
    resize();

    // 500ms 防抖落库
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => {
      if (val !== initialTitle) {
        callOp("node.updateTitle", { nodeId, title: val }, token).catch(() => {});
      }
    }, 500);
  }

  function handleKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === "Enter") {
      e.preventDefault();
      // 跳到编辑器正文第一个可聚焦元素
      const canvas = textareaRef.current?.closest("[class*='wrap']");
      const tiptap = canvas?.querySelector(".tiptap") as HTMLElement | null;
      tiptap?.focus();
    }
  }

  // 组件卸载时立即落库（防止切换文档丢失最后一次改动）
  useEffect(() => {
    return () => {
      if (saveTimer.current) {
        clearTimeout(saveTimer.current);
        callOp("node.updateTitle", { nodeId, title }, token).catch(() => {});
      }
    };
    // eslint intentional: only run on unmount
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div className={styles.titleWrap} data-title-editor="true">
      <textarea
        ref={textareaRef}
        className={styles.titleInput}
        data-focus-ring="none"
        value={title}
        onChange={handleChange}
        onKeyDown={handleKeyDown}
        onInput={resize}
        placeholder="无标题"
        readOnly={readOnly}
        rows={1}
        aria-label="文档标题"
        spellCheck={false}
      />
    </div>
  );
}
