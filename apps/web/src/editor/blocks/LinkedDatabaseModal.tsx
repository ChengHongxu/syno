import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { callOp } from "../../lib/api.ts";
import { XIcon } from "../../components/icons.tsx";
import styles from "./LinkedDatabaseModal.module.css";

interface CollectionCandidate {
  id: string;
  title: string;
  spaceId?: string;
  updatedAt?: string;
}

interface Props {
  token: string;
  spaceId: string | null;
  onSelect: (collectionId: string) => void;
  onClose: () => void;
}

export default function LinkedDatabaseModal({ token, spaceId, onSelect, onClose }: Props) {
  const [items, setItems] = useState<CollectionCandidate[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);

  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    const all: CollectionCandidate[] = [];
    const loadPage = (after?: { sortKey: string; id: string }): Promise<void> =>
      callOp<{
        nodes: Array<{ id: string; title: string; type: string; spaceId?: string; updatedAt?: string }>;
        nextCursor: { sortKey: string; id: string } | null;
      }>("node.list", { limit: 200, after }, token).then((res) => {
        for (const n of res.nodes) {
          if (n.type === "collection") {
            all.push({ id: n.id, title: n.title || "未命名数据库", spaceId: n.spaceId, updatedAt: n.updatedAt });
          }
        }
        if (res.nextCursor && all.length < 400) return loadPage(res.nextCursor);
      });

    loadPage()
      .then(() => {
        if (cancelled) return;
        // 当前空间的数据库优先展示
        all.sort((a, b) => {
          const aSame = spaceId && a.spaceId === spaceId ? 0 : 1;
          const bSame = spaceId && b.spaceId === spaceId ? 0 : 1;
          if (aSame !== bSame) return aSame - bSame;
          return (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "");
        });
        setItems(all);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : "加载数据库列表失败");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [token, spaceId]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return items;
    return items.filter(
      (item) => item.title.toLowerCase().includes(q) || item.id.toLowerCase().includes(q),
    );
  }, [items, query]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  function handleInputKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (filtered.length > 0) setActiveIndex((i) => (i + 1) % filtered.length);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (filtered.length > 0) setActiveIndex((i) => (i - 1 + filtered.length) % filtered.length);
    } else if (e.key === "Enter") {
      e.preventDefault();
      const target = filtered[activeIndex];
      if (target) onSelect(target.id);
    }
  }

  return createPortal(
    <div
      className={styles.backdrop}
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className={styles.modal}
        role="dialog"
        aria-modal="true"
        aria-label="选择要链接的数据库"
        data-testid="linked-db-modal"
      >
        <div className={styles.header}>
          <div className={styles.titleBlock}>
            <h3 className={styles.title}>链接数据库视图</h3>
            <p className={styles.subtitle}>选择一个已有数据库，在当前文档中嵌入实时同步视图</p>
          </div>
          <button
            type="button"
            className={styles.closeBtn}
            onClick={onClose}
            aria-label="关闭"
            title="关闭（Esc）"
          >
            <XIcon size={16} />
          </button>
        </div>

        <div className={styles.searchWrap}>
          <input
            ref={inputRef}
            type="text"
            className={styles.searchInput}
            placeholder="搜索数据库名称…"
            aria-label="搜索数据库名称"
            data-testid="linked-db-search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={handleInputKeyDown}
          />
        </div>

        <div className={styles.list} role="listbox" aria-label="可用数据库">
          {loading ? (
            <div className={styles.empty}>正在加载数据库列表…</div>
          ) : error ? (
            <div className={styles.error}>{error}</div>
          ) : filtered.length === 0 ? (
            <div className={styles.empty}>
              {items.length === 0 ? "当前工作区暂无已有数据库" : "未找到匹配的数据库"}
            </div>
          ) : (
            filtered.map((item, idx) => (
              <button
                key={item.id}
                type="button"
                role="option"
                aria-selected={idx === activeIndex}
                className={styles.item}
                data-active={idx === activeIndex ? "true" : undefined}
                data-testid={`linked-db-item-${item.id}`}
                onMouseEnter={() => setActiveIndex(idx)}
                onClick={() => onSelect(item.id)}
              >
                <span className={styles.itemIcon} aria-hidden>
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                    <rect x="3" y="4" width="18" height="16" rx="2" />
                    <path d="M3 10h18M9 10v10" />
                  </svg>
                </span>
                <span className={styles.itemMain}>
                  <span className={styles.itemTitle}>{item.title}</span>
                  <span className={styles.itemHint}>链接视图 ↗</span>
                </span>
              </button>
            ))
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
