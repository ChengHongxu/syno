import { useCallback, useEffect, useRef, useState } from "react";
import { callOp } from "../../lib/api.ts";
import styles from "./SearchPalette.module.css";

interface Hit {
  nodeId: string;
  title: string;
  spaceId: string;
  updatedAt: string;
  snippet: string;
}

interface Props {
  open: boolean;
  token: string;
  onClose: () => void;
  onPick: (nodeId: string) => void;
}

/**
 * ⌘K 命令面板（v1：只做检索，不做命令）。
 *
 * 检索走 search 操作，ACL 在服务端先行过滤，前端不做任何权限判断 ——
 * 前端过滤只会在结果里露出「有个你看不到的东西」这种存在性泄漏。
 *
 * 键盘：↑↓ 选择，Enter 打开，Esc 关闭。输入防抖 180ms，
 * 并用请求序号丢弃过期响应，避免快速输入时后发先至的旧结果覆盖新结果。
 */
export default function SearchPalette({ open, token, onClose, onPick }: Props) {
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<Hit[]>([]);
  const [active, setActive] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const seq = useRef(0);

  // 打开时聚焦并清空；关闭时保留输入会让下次打开看到上次的旧结果
  useEffect(() => {
    if (!open) return;
    setQuery("");
    setHits([]);
    setActive(0);
    setError(null);
    inputRef.current?.focus();
  }, [open]);

  // 检索（防抖 + 序号防乱序）
  useEffect(() => {
    if (!open) return;
    const q = query.trim();
    if (q === "") {
      setHits([]);
      setLoading(false);
      return;
    }

    setLoading(true);
    const timer = setTimeout(() => {
      const mine = ++seq.current;
      callOp<{ hits: Hit[] }>("search", { query: q, limit: 12 }, token)
        .then((data) => {
          if (mine !== seq.current) return; // 已有更新的请求
          setHits(data.hits);
          setActive(0);
          setError(null);
        })
        .catch((e: unknown) => {
          if (mine !== seq.current) return;
          setHits([]);
          setError(e instanceof Error ? e.message : "检索失败");
        })
        .finally(() => {
          if (mine === seq.current) setLoading(false);
        });
    }, 180);

    return () => clearTimeout(timer);
  }, [query, open, token]);

  const pick = useCallback(
    (hit: Hit) => {
      onPick(hit.nodeId);
      onClose();
    },
    [onPick, onClose],
  );

  function onKeyDown(e: React.KeyboardEvent) {
    if (e.key === "Escape") {
      e.preventDefault();
      onClose();
      return;
    }
    if (hits.length === 0) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive((i) => (i + 1) % hits.length);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((i) => (i - 1 + hits.length) % hits.length);
    } else if (e.key === "Enter") {
      e.preventDefault();
      const hit = hits[active];
      if (hit) pick(hit);
    }
  }

  if (!open) return null;

  return (
    <div className={styles.backdrop} onPointerDown={onClose} role="presentation">
      <div
        className={styles.panel}
        role="dialog"
        aria-modal="true"
        aria-label="检索文档"
        onPointerDown={(e) => e.stopPropagation()}
      >
        <div className={styles.inputRow}>
          <SearchIcon />
          <input
            ref={inputRef}
            className={styles.input}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={onKeyDown}
            placeholder="检索标题与正文…"
            aria-label="检索关键词"
            spellCheck={false}
            autoComplete="off"
          />
          <kbd className={styles.esc}>Esc</kbd>
        </div>

        <div className={styles.results} role="listbox" aria-label="检索结果">
          {error ? (
            <p className={styles.hint}>{error}</p>
          ) : query.trim() === "" ? (
            <p className={styles.hint}>输入关键词开始检索</p>
          ) : loading && hits.length === 0 ? (
            <p className={styles.hint}>检索中…</p>
          ) : hits.length === 0 ? (
            <p className={styles.hint}>没有匹配的文档</p>
          ) : (
            hits.map((h, i) => (
              <button
                key={h.nodeId}
                role="option"
                aria-selected={i === active}
                className={styles.hit}
                data-active={String(i === active)}
                onMouseEnter={() => setActive(i)}
                onClick={() => pick(h)}
              >
                <span className={styles.hitTitle}>{h.title || "无标题"}</span>
                <span className={styles.hitSnippet}>{h.snippet}</span>
              </button>
            ))
          )}
        </div>
      </div>
    </div>
  );
}

function SearchIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden>
      <circle cx="11" cy="11" r="7" />
      <line x1="16.5" y1="16.5" x2="21" y2="21" />
    </svg>
  );
}
