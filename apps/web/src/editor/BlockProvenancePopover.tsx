import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { AuthorGutterRun, ProvenanceInfo } from "./provenanceTypes.ts";
import styles from "./BlockProvenancePopover.module.css";

export interface BlockProvenancePopoverProps {
  run: AuthorGutterRun;
  authorName: string;
  isAgent: boolean;
  readOnly?: boolean;
  anchorRect: { top: number; left: number; bottom: number; right: number };
  initialEditMode?: boolean;
  onMarkReviewed: (blockIds: string[]) => void;
  onUpdateProvenance: (blockIds: string[], next: ProvenanceInfo | null) => void;
  onClose: () => void;
}

function isHttpUrl(raw: string): boolean {
  return /^https?:\/\/\S+$/i.test(raw.trim());
}

export function BlockProvenancePopover({
  run,
  authorName,
  isAgent,
  readOnly = false,
  anchorRect,
  initialEditMode = false,
  onMarkReviewed,
  onUpdateProvenance,
  onClose,
}: BlockProvenancePopoverProps) {
  const popRef = useRef<HTMLDivElement | null>(null);
  const [editing, setEditing] = useState(initialEditMode);
  const [sourceDraft, setSourceDraft] = useState(run.provenance?.source ?? "");
  const [rationaleDraft, setRationaleDraft] = useState(run.provenance?.rationale ?? "");
  const [pos, setPos] = useState(() => ({
    top: Math.max(12, anchorRect.top),
    left: anchorRect.right + 10,
  }));

  useEffect(() => {
    setEditing(initialEditMode);
    setSourceDraft(run.provenance?.source ?? "");
    setRationaleDraft(run.provenance?.rationale ?? "");
  }, [run.key, run.provenance?.source, run.provenance?.rationale, initialEditMode]);

  useLayoutEffect(() => {
    const el = popRef.current;
    if (!el) return;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const w = el.offsetWidth || 320;
    const h = el.offsetHeight || 180;
    let left = anchorRect.right + 10;
    if (left + w > vw - 12) {
      left = Math.max(12, vw - w - 12);
    }
    let top = anchorRect.top - 4;
    if (top + h > vh - 12) {
      top = Math.max(12, vh - h - 12);
    }
    setPos({ top: Math.max(12, top), left });
  }, [anchorRect, editing]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    const onPointerDown = (e: PointerEvent) => {
      const el = popRef.current;
      if (el && e.target instanceof Node && !el.contains(e.target)) {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("pointerdown", onPointerDown, true);
    };
  }, [onClose]);

  const handleSaveProvenance = (e: React.FormEvent) => {
    e.preventDefault();
    const s = sourceDraft.trim();
    const r = rationaleDraft.trim();
    const t = run.provenance?.tool?.trim() || "";
    const next: ProvenanceInfo | null = s || r || t
      ? {
          ...(s ? { source: s } : {}),
          ...(t ? { tool: t } : {}),
          ...(r ? { rationale: r } : {}),
        }
      : null;
    onUpdateProvenance(run.blockIds, next);
    setEditing(false);
    onClose();
  };

  const handleClearProvenance = () => {
    onUpdateProvenance(run.blockIds, null);
    setEditing(false);
    onClose();
  };

  return createPortal(
    <div
      ref={popRef}
      className={styles.popover}
      style={{ top: pos.top, left: pos.left }}
      role="dialog"
      aria-label="块来源与复核信息"
      data-testid="block-provenance-popover"
    >
      <div className={styles.header}>
        <div className={styles.authorRow}>
          {isAgent && <span className={styles.agentDot} aria-hidden />}
          <span className={styles.authorName}>{authorName}</span>
          <span className={styles.badge} data-state={run.pending ? "pending" : "verified"}>
            {isAgent ? "Agent" : "成员"} · {run.pending ? "待人类复核" : "已复核"}
          </span>
        </div>
        <button
          type="button"
          className={styles.closeBtn}
          aria-label="关闭"
          onClick={onClose}
        >
          ×
        </button>
      </div>

      {!editing && (
        <div className={styles.section}>
          {run.provenance ? (
            <>
              {run.provenance.source && (
                <div className={styles.fieldRow}>
                  <span className={styles.fieldLabel}>来源</span>
                  {isHttpUrl(run.provenance.source) ? (
                    <a
                      href={run.provenance.source}
                      target="_blank"
                      rel="noopener noreferrer"
                      className={styles.sourceLink}
                    >
                      {run.provenance.source}
                    </a>
                  ) : (
                    <span className={styles.sourceText}>{run.provenance.source}</span>
                  )}
                </div>
              )}
              {run.provenance.tool && (
                <div className={styles.fieldRow}>
                  <span className={styles.fieldLabel}>工具</span>
                  <span className={styles.toolTag}>{run.provenance.tool}</span>
                </div>
              )}
              {run.provenance.rationale && (
                <div className={styles.fieldRow}>
                  <span className={styles.fieldLabel}>修改依据</span>
                  <span className={styles.fieldValue}>{run.provenance.rationale}</span>
                </div>
              )}
            </>
          ) : (
            <p className={styles.emptyNote}>
              尚未记录外部来源或引用依据。可在此补充来源链接或复核说明。
            </p>
          )}
        </div>
      )}

      {editing && !readOnly && (
        <form className={styles.form} onSubmit={handleSaveProvenance}>
          <label className={styles.fieldRow}>
            <span className={styles.fieldLabel}>来源 / URL</span>
            <input
              type="text"
              className={styles.input}
              placeholder="例如 https://... 或 session / 文档引用"
              value={sourceDraft}
              onChange={(e) => setSourceDraft(e.target.value)}
              autoFocus
            />
          </label>
          <label className={styles.fieldRow}>
            <span className={styles.fieldLabel}>依据说明</span>
            <textarea
              className={styles.textarea}
              placeholder="简述为什么这么写或引用的核心结论"
              value={rationaleDraft}
              onChange={(e) => setRationaleDraft(e.target.value)}
            />
          </label>
          <div className={styles.actions}>
            <button type="submit" className={styles.primaryBtn}>
              保存来源
            </button>
            <button
              type="button"
              className={styles.ghostBtn}
              onClick={() => setEditing(false)}
            >
              取消
            </button>
            {run.provenance && (
              <button
                type="button"
                className={styles.dangerGhostBtn}
                onClick={handleClearProvenance}
              >
                清空
              </button>
            )}
          </div>
        </form>
      )}

      {!editing && !readOnly && (
        <div className={styles.actions}>
          {run.pending && (
            <button
              type="button"
              className={styles.primaryBtn}
              data-testid="mark-block-reviewed"
              onClick={() => {
                onMarkReviewed(run.blockIds);
                onClose();
              }}
            >
              标记已复核
            </button>
          )}
          <button
            type="button"
            className={styles.ghostBtn}
            data-testid="edit-block-provenance-btn"
            onClick={() => setEditing(true)}
          >
            {run.provenance ? "编辑来源依据" : "补充来源依据"}
          </button>
        </div>
      )}
    </div>,
    document.body,
  );
}
