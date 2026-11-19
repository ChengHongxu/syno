/**
 * 块级引用与同步嵌入选择器：`((` 或斜杠菜单「块引用 / 同步嵌入块」打开。
 *
 * 支持两种插入模式（顶部一键切换或 Shift+Enter 快捷嵌入）：
 * - ref：插入行内块引用链接 `[((摘录))](/p/<nodeId>#<blockId>)`
 * - embed：插入跨文档同步嵌入块 `embedBlock`（源块修改即刻同步）
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { callOp } from "../../lib/api.ts";
import type { BlockInsertMode } from "./NodeLink.tsx";
import styles from "./PagePicker.module.css";

export interface BlockHit {
  nodeId: string;
  nodeTitle: string;
  spaceId: string;
  blockId: string;
  blockType: string;
  snippet: string;
}

export function BlockPicker({
  token,
  spaceId,
  defaultMode = "ref",
  onPick,
  onClose,
}: {
  token: string;
  spaceId: string | null;
  defaultMode?: BlockInsertMode;
  onPick: (hit: BlockHit, mode: BlockInsertMode) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const [mode, setMode] = useState<BlockInsertMode>(defaultMode);
  const [hits, setHits] = useState<BlockHit[]>([]);
  const [loading, setLoading] = useState(true);
  const [selected, setSelected] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const seq = useRef(0);

  useEffect(() => {
    setMode(defaultMode);
  }, [defaultMode]);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  useEffect(() => {
    const mine = ++seq.current;
    setLoading(true);
    const delay = query.trim() ? 140 : 0;
    const t = setTimeout(() => {
      callOp<{ blocks: BlockHit[] }>(
        "block.search",
        {
          query: query.trim(),
          ...(spaceId ? { spaceId } : {}),
          limit: 24,
        },
        token,
      )
        .then((data) => {
          if (mine !== seq.current) return;
          setHits(data.blocks);
          setSelected(0);
          setError(null);
        })
        .catch((e: unknown) => {
          if (mine !== seq.current) return;
          setError(e instanceof Error ? e.message : "检索块失败");
        })
        .finally(() => {
          if (mine === seq.current) setLoading(false);
        });
    }, delay);
    return () => clearTimeout(t);
  }, [query, spaceId, token]);

  const choose = useCallback(
    (hit: BlockHit | undefined, overrideMode?: BlockInsertMode) => {
      if (!hit) return;
      onPick(hit, overrideMode ?? mode);
    },
    [mode, onPick],
  );

  function onKeyDown(e: React.KeyboardEvent) {
    if (e.key === "Escape") {
      e.preventDefault();
      onClose();
      return;
    }
    if (e.key === "Tab") {
      e.preventDefault();
      setMode((m) => (m === "ref" ? "embed" : "ref"));
      return;
    }
    if (hits.length === 0) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setSelected((s) => (s + 1) % hits.length);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setSelected((s) => (s - 1 + hits.length) % hits.length);
    } else if (e.key === "Enter") {
      e.preventDefault();
      choose(hits[selected], e.shiftKey ? "embed" : mode);
    }
  }

  return (
    <div
      className={styles.picker}
      role="dialog"
      aria-label="插入块引用"
      onKeyDown={onKeyDown}
    >
      <div className={styles.modeBar} role="tablist" aria-label="块引用插入方式">
        <button
          type="button"
          role="tab"
          aria-selected={mode === "ref"}
          className={styles.modeTab}
          data-active={mode === "ref" || undefined}
          onClick={() => {
            setMode("ref");
            inputRef.current?.focus();
          }}
        >
          行内块引用 (( ))
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={mode === "embed"}
          className={styles.modeTab}
          data-active={mode === "embed" || undefined}
          onClick={() => {
            setMode("embed");
            inputRef.current?.focus();
          }}
        >
          同步嵌入块
        </button>
      </div>
      <input
        ref={inputRef}
        className={styles.input}
        placeholder="搜索块正文、页面标题或块 ID…"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        aria-label="搜索块内容"
      />
      <div className={styles.results} role="listbox" aria-label="可引用的块列表">
        {error && <p className={styles.hint}>{error}</p>}
        {!error && !loading && hits.length === 0 && (
          <p className={styles.hint}>没有找到匹配的块内容</p>
        )}
        {hits.map((h, i) => (
          <button
            key={`${h.nodeId}:${h.blockId}`}
            type="button"
            role="option"
            aria-selected={i === selected}
            className={`${styles.item} ${i === selected ? styles.selected : ""}`}
            onMouseDown={(e) => e.preventDefault()}
            onMouseEnter={() => setSelected(i)}
            onClick={() => choose(h)}
          >
            <span className={styles.metaRow}>
              <span className={styles.title}>{h.nodeTitle || "未命名页面"}</span>
              <span className={styles.blockTag}>#{h.blockId.slice(-6)}</span>
            </span>
            <span className={styles.snippet}>{h.snippet}</span>
          </button>
        ))}
      </div>
      <div className={styles.footer}>
        <span>↑↓ 选择</span>
        <span>Tab 切换模式</span>
        <span>↵ {mode === "embed" ? "嵌入块" : "插入块引用"}</span>
        <span>⇧↵ 直接嵌入</span>
      </div>
    </div>
  );
}
