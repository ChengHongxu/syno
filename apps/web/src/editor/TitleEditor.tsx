import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import styles from "./TitleEditor.module.css";
import { callOp } from "../lib/api.ts";

const nativeFieldSizing =
  typeof CSS !== "undefined" &&
  typeof CSS.supports === "function" &&
  CSS.supports("field-sizing", "content");

interface Props {
  nodeId: string;
  initialTitle: string;
  /** 外层主动同步版本号（侧栏重命名 / 历史恢复时递增） */
  externalVersion?: number;
  token: string;
  onTitleChange?: (title: string) => void;
  /** 沉浸阅读时只读 */
  readOnly?: boolean;
  /** 新建空白页时自动聚焦标题框 */
  autoFocus?: boolean;
  /** 自动聚焦完成后回调外层清理一次性信号 */
  onAutoFocused?: () => void;
}

/**
 * 文档标题内联编辑。
 * - textarea 自适应高度（field-sizing: content，降级时用 scrollHeight）
 * - 输入后 500ms 防抖落库，blur / 切换文档 / 卸载时立即冲刷未落库改动
 * - 落库失败时行内提示并支持一键重试
 * - Enter 聚焦到编辑器正文区域
 */
export default function TitleEditor({
  nodeId,
  initialTitle,
  externalVersion = 0,
  token,
  onTitleChange,
  readOnly = false,
  autoFocus = false,
  onAutoFocused,
}: Props) {
  const [title, setTitle] = useState(initialTitle);
  const [saveError, setSaveError] = useState<string | null>(null);
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const mountedRef = useRef(true);
  const latestTitleRef = useRef(initialTitle);
  const lastSavedTitleRef = useRef(initialTitle);
  const inFlightTitleRef = useRef<string | null>(null);
  const dirtyRef = useRef(false);
  const nodeIdRef = useRef(nodeId);
  const tokenRef = useRef(token);
  tokenRef.current = token;
  const readOnlyRef = useRef(readOnly);
  readOnlyRef.current = readOnly;
  const focusedRef = useRef(false);
  const prevExternalVersionRef = useRef(externalVersion);
  const saveSeqRef = useRef(0);
  const onAutoFocusedRef = useRef(onAutoFocused);
  onAutoFocusedRef.current = onAutoFocused;

  // 自适应高度降级方案（field-sizing 兼容性不足时）
  const resize = useCallback(() => {
    const el = textareaRef.current;
    if (nativeFieldSizing || !el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }, []);

  // 标题和页面字号变更后，在绘制前测量实际行高。
  useLayoutEffect(resize);

  useEffect(() => {
    const container = textareaRef.current?.parentElement;
    if (nativeFieldSizing || !container) return;
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", resize);
      return () => window.removeEventListener("resize", resize);
    }

    let width: number | undefined;
    const observer = new ResizeObserver(([entry]) => {
      // 只处理宽度变化，避免测量写入高度后再次触发测量。
      if (!entry || entry.contentRect.width === width) return;
      width = entry.contentRect.width;
      resize();
    });
    observer.observe(container);
    return () => observer.disconnect();
  }, [resize]);

  const persistTitle = useCallback((targetNodeId: string, targetTitle: string) => {
    const seq = ++saveSeqRef.current;
    inFlightTitleRef.current = targetTitle;
    callOp("node.updateTitle", { nodeId: targetNodeId, title: targetTitle }, tokenRef.current)
      .then(() => {
        if (!mountedRef.current || nodeIdRef.current !== targetNodeId) return;
        if (inFlightTitleRef.current === targetTitle) {
          inFlightTitleRef.current = null;
        }
        lastSavedTitleRef.current = targetTitle;
        if (latestTitleRef.current === targetTitle) {
          dirtyRef.current = false;
        }
        if (seq === saveSeqRef.current) {
          setSaveError(null);
        }
      })
      .catch(() => {
        if (!mountedRef.current || nodeIdRef.current !== targetNodeId) return;
        if (inFlightTitleRef.current === targetTitle) {
          inFlightTitleRef.current = null;
        }
        if (seq === saveSeqRef.current && latestTitleRef.current === targetTitle) {
          setSaveError("标题保存失败");
        }
      });
  }, []);

  const flushSave = useCallback(() => {
    if (saveTimer.current) {
      clearTimeout(saveTimer.current);
      saveTimer.current = null;
    }
    if (readOnlyRef.current) return;
    const targetNodeId = nodeIdRef.current;
    const targetTitle = latestTitleRef.current;
    if (!dirtyRef.current || targetTitle === lastSavedTitleRef.current) {
      dirtyRef.current = false;
      return;
    }
    if (inFlightTitleRef.current === targetTitle) return;
    persistTitle(targetNodeId, targetTitle);
  }, [persistTitle]);

  // nodeId 切换或外层主动同步标题时刷新状态
  useEffect(() => {
    if (nodeIdRef.current !== nodeId) {
      if (saveTimer.current) {
        clearTimeout(saveTimer.current);
        saveTimer.current = null;
      }
      if (
        !readOnlyRef.current &&
        dirtyRef.current &&
        latestTitleRef.current !== lastSavedTitleRef.current &&
        latestTitleRef.current !== inFlightTitleRef.current
      ) {
        void callOp(
          "node.updateTitle",
          { nodeId: nodeIdRef.current, title: latestTitleRef.current },
          tokenRef.current,
        ).catch(() => {});
      }
      nodeIdRef.current = nodeId;
      latestTitleRef.current = initialTitle;
      lastSavedTitleRef.current = initialTitle;
      inFlightTitleRef.current = null;
      dirtyRef.current = false;
      prevExternalVersionRef.current = externalVersion;
      setTitle(initialTitle);
      setSaveError(null);
      return;
    }

    if (externalVersion !== prevExternalVersionRef.current) {
      prevExternalVersionRef.current = externalVersion;
      if (saveTimer.current) {
        clearTimeout(saveTimer.current);
        saveTimer.current = null;
      }
      latestTitleRef.current = initialTitle;
      lastSavedTitleRef.current = initialTitle;
      inFlightTitleRef.current = null;
      dirtyRef.current = false;
      setTitle(initialTitle);
      setSaveError(null);
      return;
    }

    if (!focusedRef.current && !dirtyRef.current && initialTitle !== latestTitleRef.current) {
      latestTitleRef.current = initialTitle;
      lastSavedTitleRef.current = initialTitle;
      setTitle(initialTitle);
    }
  }, [nodeId, initialTitle, externalVersion]);

  // 新建空白页时自动聚焦标题框
  useEffect(() => {
    if (!autoFocus || readOnlyRef.current) return;
    const raf = window.requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      const len = el.value.length;
      el.setSelectionRange(len, len);
      onAutoFocusedRef.current?.();
    });
    return () => window.cancelAnimationFrame(raf);
  }, [autoFocus, nodeId]);

  function handleChange(e: React.ChangeEvent<HTMLTextAreaElement>) {
    if (readOnlyRef.current) return;
    const val = e.target.value.replace(/\n/g, ""); // 标题不允许换行
    setTitle(val);
    latestTitleRef.current = val;
    setSaveError(null);
    onTitleChange?.(val);

    if (saveTimer.current) {
      clearTimeout(saveTimer.current);
      saveTimer.current = null;
    }

    if (val === lastSavedTitleRef.current) {
      dirtyRef.current = false;
      return;
    }

    dirtyRef.current = true;
    // 500ms 防抖落库
    saveTimer.current = setTimeout(() => {
      saveTimer.current = null;
      flushSave();
    }, 500);
  }

  function handleFocus() {
    focusedRef.current = true;
  }

  function handleBlur() {
    focusedRef.current = false;
    flushSave();
  }

  function handleKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === "Enter") {
      e.preventDefault();
      // 跳到编辑器正文第一个可聚焦元素
      const canvas = textareaRef.current?.closest("[class*='wrap']");
      const tiptap = canvas?.querySelector(".tiptap") as HTMLElement | null;
      tiptap?.focus();
    }
  }

  // 组件卸载时立即落库最新标题（读 ref 而非陈旧闭包，仅当确实存在未落库改动）
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (saveTimer.current) {
        clearTimeout(saveTimer.current);
        saveTimer.current = null;
      }
      if (
        !readOnlyRef.current &&
        dirtyRef.current &&
        latestTitleRef.current !== lastSavedTitleRef.current &&
        latestTitleRef.current !== inFlightTitleRef.current
      ) {
        void callOp(
          "node.updateTitle",
          { nodeId: nodeIdRef.current, title: latestTitleRef.current },
          tokenRef.current,
        ).catch(() => {});
      }
    };
  }, []);

  return (
    <div className={styles.titleWrap} data-title-editor="true">
      <textarea
        id={`doc-title-${nodeId}`}
        name="docTitle"
        ref={textareaRef}
        className={styles.titleInput}
        data-focus-ring="none"
        value={title}
        onChange={handleChange}
        onFocus={handleFocus}
        onBlur={handleBlur}
        onKeyDown={handleKeyDown}
        placeholder="无标题"
        readOnly={readOnly}
        rows={1}
        aria-label="文档标题"
        spellCheck={false}
      />
      {saveError && (
        <div className={styles.saveError} role="alert" data-testid="title-save-error">
          <span>{saveError}</span>
          <button
            type="button"
            className={styles.retryBtn}
            onClick={() => {
              setSaveError(null);
              flushSave();
            }}
          >
            重试
          </button>
        </div>
      )}
    </div>
  );
}
