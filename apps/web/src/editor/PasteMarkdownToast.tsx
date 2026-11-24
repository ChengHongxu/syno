import { useEffect, useRef } from "react";
import type { MarkdownPasteEvent } from "@syno/editor";
import styles from "./PasteMarkdownToast.module.css";

export interface PasteMarkdownToastProps {
  event: MarkdownPasteEvent | null;
  onDismiss: () => void;
}

const AUTO_DISMISS_MS = 6000;

/**
 * 画布底角轻量粘贴回退提示条（D-R2）。
 * 自动按 Markdown 渲染后浮现 6 秒，允许用户一键回退为纯文本或代码块，不阻塞继续编辑。
 */
export function PasteMarkdownToast({ event, onDismiss }: PasteMarkdownToastProps) {
  const dismissRef = useRef(onDismiss);
  dismissRef.current = onDismiss;

  useEffect(() => {
    if (!event) return;
    const timer = window.setTimeout(() => {
      dismissRef.current();
    }, AUTO_DISMISS_MS);
    return () => {
      window.clearTimeout(timer);
    };
  }, [event]);

  if (!event) return null;

  const handleRevertPlainText = () => {
    event.revertToPlainText();
    onDismiss();
  };

  const handleRevertCodeBlock = () => {
    event.revertToCodeBlock();
    onDismiss();
  };

  return (
    <div
      className={styles.toast}
      role="status"
      aria-live="polite"
      data-testid="paste-markdown-toast"
    >
      <span className={styles.message}>已按 Markdown 粘贴</span>
      <span className={styles.divider} aria-hidden="true" />
      <div className={styles.actions}>
        <button
          type="button"
          className={styles.actionBtn}
          onClick={handleRevertPlainText}
        >
          转为纯文本
        </button>
        <button
          type="button"
          className={styles.actionBtn}
          onClick={handleRevertCodeBlock}
        >
          转为代码块
        </button>
      </div>
      <button
        type="button"
        className={styles.closeBtn}
        onClick={onDismiss}
        aria-label="关闭提示"
        title="关闭提示"
      >
        ×
      </button>
    </div>
  );
}
