import { useEffect, useState } from "react";
import { callOp } from "../lib/api.ts";
import styles from "./AgentUndoToast.module.css";

export interface AgentUndoBanner {
  editorName: string;
  editorId: string;
  changeId: string | null;
  sessionId: string | null;
  touchedBlocks: number;
  rationale: string | null;
  seq: number;
}

interface Props {
  banner: AgentUndoBanner;
  token: string;
  readOnly?: boolean;
  onJumpToChange: () => void;
  onDismiss: () => void;
}

const AUTO_DISMISS_MS = 8000;

export function AgentUndoToast({
  banner,
  token,
  readOnly = false,
  onJumpToChange,
  onDismiss,
}: Props) {
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [paused, setPaused] = useState(false);

  useEffect(() => {
    setBusy(false);
    setDone(false);
    setError(null);
  }, [banner.seq]);

  useEffect(() => {
    if (paused || busy || done) return;
    const timer = window.setTimeout(() => {
      onDismiss();
    }, AUTO_DISMISS_MS);
    return () => window.clearTimeout(timer);
  }, [paused, busy, done, banner.seq, onDismiss]);

  useEffect(() => {
    if (!done) return;
    const timer = window.setTimeout(() => {
      onDismiss();
    }, 1600);
    return () => window.clearTimeout(timer);
  }, [done, onDismiss]);

  const canUndo = !readOnly && Boolean(banner.changeId || banner.sessionId);

  const handleUndo = async () => {
    if (!canUndo || busy || done) return;
    setBusy(true);
    setError(null);
    try {
      if (banner.changeId) {
        await callOp("change.undo", { changeId: banner.changeId }, token);
      } else if (banner.sessionId) {
        await callOp("session.undo", { sessionId: banner.sessionId }, token);
      }
      setDone(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : "撤销失败");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className={styles.toast}
      role="status"
      aria-live="polite"
      data-testid="agent-undo-toast"
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
      onFocusCapture={() => setPaused(true)}
      onBlurCapture={() => setPaused(false)}
    >
      <span className={styles.dot} aria-hidden />
      <div className={styles.body}>
        <span className={styles.headline}>
          {done
            ? `已撤销 ${banner.editorName} 的修改`
            : banner.touchedBlocks > 0
              ? `${banner.editorName} 刚修改了 ${banner.touchedBlocks} 个块`
              : `${banner.editorName} 刚更新了这篇文档`}
        </span>
        {banner.rationale && !done && (
          <span className={styles.rationale} title={banner.rationale}>
            依据：{banner.rationale}
          </span>
        )}
        {error && <span className={styles.errorText}>{error}</span>}
      </div>
      {!done && (
        <div className={styles.actions}>
          <button
            type="button"
            className={styles.btn}
            onClick={onJumpToChange}
          >
            查看变更
          </button>
          {canUndo && (
            <button
              type="button"
              className={styles.undoBtn}
              disabled={busy}
              data-testid="agent-undo-toast-undo"
              onClick={() => void handleUndo()}
            >
              {busy ? "撤销中…" : "一键撤销"}
            </button>
          )}
        </div>
      )}
      <button
        type="button"
        className={styles.closeBtn}
        aria-label="关闭提示"
        onClick={onDismiss}
      >
        ×
      </button>
    </div>
  );
}
