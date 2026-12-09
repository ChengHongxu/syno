import { useEffect, useRef, useState } from "react";
import type { Editor } from "@tiptap/core";
import {
  clearFindState,
  getFindReplaceState,
  replaceAllMatches,
  replaceCurrentMatch,
  setFindCaseSensitive,
  setFindQuery,
  stepFindMatch,
} from "./find-replace.ts";
import styles from "./FindReplaceBar.module.css";

export interface FindReplaceBarProps {
  editor: Editor;
  readOnly: boolean;
  embedded?: boolean;
  initialQuery?: string;
  showReplaceInitial?: boolean;
  focusSeq: number;
  onClose: () => void;
}

export function FindReplaceBar({
  editor,
  readOnly,
  embedded = false,
  initialQuery = "",
  showReplaceInitial = false,
  focusSeq,
  onClose,
}: FindReplaceBarProps) {
  const [query, setQuery] = useState(initialQuery);
  const [replacement, setReplacement] = useState("");
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [replaceOpen, setReplaceOpen] = useState(!readOnly && showReplaceInitial);
  const [counts, setCounts] = useState(() => {
    const st = getFindReplaceState(editor.state);
    return { active: st.activeIndex, total: st.matches.length };
  });
  const [replacedNotice, setReplacedNotice] = useState<string | null>(null);
  const findInputRef = useRef<HTMLInputElement>(null);
  const replaceInputRef = useRef<HTMLInputElement>(null);
  const noticeTimerRef = useRef<number | undefined>(undefined);

  // 每次重新按 ⌘F / ⌘H 时聚焦并全选查找框；若带新选中文本则同步预填
  useEffect(() => {
    if (initialQuery) {
      setQuery(initialQuery);
      if (!editor.isDestroyed) {
        setFindQuery(editor.view, initialQuery, caseSensitive);
      }
    }
    if (!readOnly && showReplaceInitial) {
      setReplaceOpen(true);
    }
    window.requestAnimationFrame(() => {
      findInputRef.current?.focus();
      findInputRef.current?.select();
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusSeq]);

  // 监听编辑器事务以实时同步命中数（包括协作远端改动与手动编辑）
  useEffect(() => {
    if (editor.isDestroyed) return;
    const sync = () => {
      if (editor.isDestroyed) return;
      const st = getFindReplaceState(editor.state);
      setCounts((prev) =>
        prev.active === st.activeIndex && prev.total === st.matches.length
          ? prev
          : { active: st.activeIndex, total: st.matches.length },
      );
    };
    sync();
    editor.on("transaction", sync);
    return () => {
      editor.off("transaction", sync);
    };
  }, [editor]);

  // 卸载时清理全部查找高亮装饰
  useEffect(() => {
    return () => {
      window.clearTimeout(noticeTimerRef.current);
      if (!editor.isDestroyed) {
        clearFindState(editor.view);
      }
    };
  }, [editor]);

  const handleClose = () => {
    if (!editor.isDestroyed) {
      clearFindState(editor.view);
      window.requestAnimationFrame(() => {
        if (!editor.isDestroyed) editor.commands.focus();
      });
    }
    onClose();
  };

  const handleQueryChange = (next: string) => {
    setQuery(next);
    setReplacedNotice(null);
    if (!editor.isDestroyed) {
      setFindQuery(editor.view, next, caseSensitive);
    }
  };

  const handleToggleCase = () => {
    const next = !caseSensitive;
    setCaseSensitive(next);
    if (!editor.isDestroyed) {
      setFindCaseSensitive(editor.view, next);
    }
  };

  const handleStep = (delta: 1 | -1) => {
    if (editor.isDestroyed || counts.total === 0) return;
    stepFindMatch(editor.view, delta);
  };

  const flashNotice = (msg: string) => {
    setReplacedNotice(msg);
    window.clearTimeout(noticeTimerRef.current);
    noticeTimerRef.current = window.setTimeout(() => setReplacedNotice(null), 2400);
  };

  const handleReplaceOne = () => {
    if (readOnly || editor.isDestroyed || counts.total === 0) return;
    if (replaceCurrentMatch(editor.view, replacement)) {
      flashNotice("已替换 1 处");
    }
  };

  const handleReplaceAll = () => {
    if (readOnly || editor.isDestroyed || counts.total === 0) return;
    const count = replaceAllMatches(editor.view, replacement);
    if (count > 0) {
      flashNotice(`已替换 ${count} 处`);
    }
  };

  const counterText = !query
    ? ""
    : counts.total === 0
      ? "无匹配"
      : `${counts.active + 1} / ${counts.total}`;

  return (
    <div
      className={styles.bar}
      data-embedded={embedded ? "true" : undefined}
      data-testid="find-replace-bar"
      role="search"
      aria-label="文档内查找与替换"
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          handleClose();
        }
      }}
    >
      <div className={styles.row}>
        {!readOnly && (
          <button
            type="button"
            className={styles.iconBtn}
            aria-label={replaceOpen ? "收起替换" : "展开替换"}
            aria-expanded={replaceOpen}
            title={replaceOpen ? "收起替换" : "展开替换"}
            data-testid="find-toggle-replace"
            onClick={() => {
              setReplaceOpen((prev) => {
                const next = !prev;
                if (next) {
                  window.requestAnimationFrame(() => replaceInputRef.current?.focus());
                }
                return next;
              });
            }}
          >
            <svg
              width="14"
              height="14"
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.6"
              strokeLinecap="round"
              strokeLinejoin="round"
              className={styles.chevron}
              data-open={replaceOpen ? "true" : undefined}
              aria-hidden="true"
            >
              <path d="M6 4l4 4-4 4" />
            </svg>
          </button>
        )}

        <div className={styles.inputGroup}>
          <input
            ref={findInputRef}
            type="text"
            className={styles.input}
            value={query}
            placeholder="在文档中查找…"
            aria-label="查找内容"
            data-testid="find-input"
            onChange={(e) => handleQueryChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                e.preventDefault();
                handleStep(e.shiftKey ? -1 : 1);
              }
            }}
          />
          {counterText && (
            <span
              className={styles.counter}
              data-empty={counts.total === 0 ? "true" : undefined}
              data-testid="find-match-counter"
              aria-live="polite"
            >
              {counterText}
            </span>
          )}
        </div>

        <button
          type="button"
          className={styles.caseBtn}
          aria-pressed={caseSensitive}
          aria-label="区分大小写"
          title="区分大小写"
          data-active={caseSensitive ? "true" : undefined}
          data-testid="find-case-toggle"
          onClick={handleToggleCase}
        >
          Aa
        </button>

        <button
          type="button"
          className={styles.iconBtn}
          disabled={counts.total === 0}
          aria-label="上一处匹配"
          title="上一处 (Shift+Enter)"
          data-testid="find-prev-btn"
          onClick={() => handleStep(-1)}
        >
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M4 10l4-4 4 4" />
          </svg>
        </button>

        <button
          type="button"
          className={styles.iconBtn}
          disabled={counts.total === 0}
          aria-label="下一处匹配"
          title="下一处 (Enter)"
          data-testid="find-next-btn"
          onClick={() => handleStep(1)}
        >
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M4 6l4 4 4-4" />
          </svg>
        </button>

        <button
          type="button"
          className={styles.iconBtn}
          aria-label="关闭查找栏"
          title="关闭 (Esc)"
          data-testid="find-close-btn"
          onClick={handleClose}
        >
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
            <path d="M4.5 4.5l7 7M11.5 4.5l-7 7" />
          </svg>
        </button>
      </div>

      {!readOnly && replaceOpen && (
        <div className={styles.replaceRow}>
          <div className={styles.replaceSpacer} aria-hidden="true" />
          <input
            ref={replaceInputRef}
            type="text"
            className={styles.replaceInput}
            value={replacement}
            placeholder="替换为…"
            aria-label="替换为"
            data-testid="replace-input"
            onChange={(e) => setReplacement(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                e.preventDefault();
                handleReplaceOne();
              }
            }}
          />
          <button
            type="button"
            className={styles.actionBtn}
            disabled={counts.total === 0}
            data-testid="replace-one-btn"
            onClick={handleReplaceOne}
          >
            替换
          </button>
          <button
            type="button"
            className={styles.actionBtn}
            disabled={counts.total === 0}
            data-testid="replace-all-btn"
            onClick={handleReplaceAll}
          >
            全部替换
          </button>
        </div>
      )}

      {replacedNotice && (
        <div className={styles.notice} role="status" aria-live="polite">
          {replacedNotice}
        </div>
      )}
    </div>
  );
}

export default FindReplaceBar;
