import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { callOp } from "../../lib/api.ts";
import styles from "./RelationPicker.module.css";

interface TargetRecord {
  id: string;
  title: string;
}

export function normalizeRelationArray(raw: unknown): string[] {
  if (typeof raw === "string") {
    return [...new Set(raw.split(",").map((s) => s.trim()).filter(Boolean))];
  }
  if (Array.isArray(raw)) {
    return [...new Set(raw.filter((x): x is string => typeof x === "string").map((s) => s.trim()).filter(Boolean))];
  }
  return [];
}

export function RelationPicker({
  label,
  targetCollectionId,
  value,
  relationTitles,
  placeholder = "",
  token,
  onChange,
}: {
  label: string;
  targetCollectionId?: string;
  value: unknown;
  relationTitles?: Record<string, string>;
  placeholder?: string;
  token: string;
  onChange: (next: string[] | string | null) => unknown;
}) {
  const selectedIds = useMemo(() => normalizeRelationArray(value), [value]);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [candidates, setCandidates] = useState<TargetRecord[]>([]);
  const [loading, setLoading] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number }>({ top: 0, left: 0 });
  const btnRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open || !targetCollectionId) return;
    let cancelled = false;
    setLoading(true);
    callOp<{ rows: Array<{ id: string; title: string }> }>(
      "collection.query",
      { collectionId: targetCollectionId, limit: 100 },
      token,
    )
      .then((res) => {
        if (!cancelled) {
          setCandidates(res.rows.map((r) => ({ id: r.id, title: r.title || "未命名记录" })));
        }
      })
      .catch(() => {
        if (!cancelled) setCandidates([]);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, targetCollectionId, token]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node | null;
      if (t && (popRef.current?.contains(t) || btnRef.current?.contains(t))) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        setOpen(false);
      }
    };
    document.addEventListener("pointerdown", onDown, true);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("pointerdown", onDown, true);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [open]);

  const titleById = useMemo(() => {
    const map = new Map<string, string>();
    if (relationTitles) {
      for (const [k, v] of Object.entries(relationTitles)) map.set(k, v);
    }
    for (const c of candidates) map.set(c.id, c.title);
    return map;
  }, [relationTitles, candidates]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return candidates;
    return candidates.filter((c) => c.title.toLowerCase().includes(q) || c.id.toLowerCase().includes(q));
  }, [candidates, query]);

  function openPicker() {
    if (!btnRef.current) return;
    const rect = btnRef.current.getBoundingClientRect();
    const left = Math.max(12, Math.min(rect.left, window.innerWidth - 292));
    const top = rect.bottom + 4 + 280 > window.innerHeight ? Math.max(12, rect.top - 260) : rect.bottom + 4;
    setPos({ top, left });
    setQuery("");
    setOpen(true);
  }

  function toggle(id: string) {
    const exists = selectedIds.includes(id);
    const next = exists ? selectedIds.filter((x) => x !== id) : [...selectedIds, id];
    if (next.length === 0) void onChange(null);
    else if (next.length === 1) void onChange(next[0]!);
    else void onChange(next);
  }

  return (
    <div className={styles.wrap}>
      <button
        ref={btnRef}
        type="button"
        className={styles.trigger}
        onClick={openPicker}
        aria-label={label}
        aria-haspopup="listbox"
        aria-expanded={open}
      >
        {selectedIds.length === 0 ? (
          placeholder ? <span className={styles.placeholder}>{placeholder}</span> : null
        ) : (
          selectedIds.map((id) => (
            <span key={id} className={styles.chip} title={id}>
              <span className={styles.chipArrow} aria-hidden>↗</span>
              <span>{titleById.get(id) ?? id.slice(-8)}</span>
            </span>
          ))
        )}
      </button>
      {open &&
        createPortal(
          <div
            ref={popRef}
            className={styles.popover}
            style={{ top: pos.top, left: pos.left }}
            role="dialog"
            aria-label={`选择「${label}」关联记录`}
          >
            <input
              className={styles.searchInput}
              placeholder="搜索目标数据库记录…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              autoFocus
            />
            <div className={styles.list} role="listbox" aria-multiselectable="true" aria-label={label}>
              {!targetCollectionId ? (
                <div className={styles.empty}>请先在列设置中填写目标数据库 ID</div>
              ) : loading ? (
                <div className={styles.empty}>正在加载关联记录…</div>
              ) : filtered.length === 0 ? (
                <div className={styles.empty}>没有匹配的记录</div>
              ) : (
                filtered.map((item) => {
                  const checked = selectedIds.includes(item.id);
                  return (
                    <button
                      key={item.id}
                      type="button"
                      role="option"
                      aria-selected={checked}
                      data-checked={checked || undefined}
                      className={styles.option}
                      onClick={() => toggle(item.id)}
                    >
                      <span className={styles.optTitle}>{item.title}</span>
                      {checked && <span className={styles.checkMark}>✓</span>}
                    </button>
                  );
                })
              )}
            </div>
            <div className={styles.footer}>
              <span className={styles.countHint}>已选 {selectedIds.length} 条</span>
              {selectedIds.length > 0 && (
                <button type="button" className={styles.clearBtn} onClick={() => void onChange(null)}>
                  清空关联
                </button>
              )}
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
}
