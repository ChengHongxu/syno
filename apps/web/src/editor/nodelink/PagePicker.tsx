/**
 * 页面选择器：`[[` 或斜杠菜单「页面引用」打开，检索文档标题并插入链接。
 *
 * 为什么不用 Suggestion 插件：
 * 触发区间要支持「斜杠菜单打开」这种没有输入查询态的场景，
 * 而 Suggestion 依赖字符区间存活。用一个常驻的 command-palette 式弹窗，
 * 两种入口都能调用，也更容易把光标位置在打开期间固定住。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { callOp } from "../../lib/api.ts";
import styles from "./PagePicker.module.css";

interface Hit {
  nodeId: string;
  title: string;
  spaceId: string;
  snippet: string;
  /** 命中标题时为 null；只用来给列表做去重 key */
  blockId: string | null;
}

export function PagePicker({
  token,
  spaceId,
  range,
  onPick,
  onClose,
  dialogRef,
}: {
  token: string;
  /** 插入替换的区间，由打开方捕获并保持不变 */
  range: { from: number; to: number };
  /** 优先展示同一空间的页面，其余排在后面 */
  spaceId: string | null;
  onPick: (node: { id: string; title: string }) => void;
  onClose: () => void;
  dialogRef?: React.Ref<HTMLDivElement>;
}) {
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<Hit[]>([]);
  const [loading, setLoading] = useState(false);
  const [selected, setSelected] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const seq = useRef(0);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  useEffect(() => {
    const q = query.trim();
    if (!q) {
      setHits([]);
      setLoading(false);
      return;
    }
    const mine = ++seq.current;
    setLoading(true);
    const t = setTimeout(() => {
      callOp<{ hits: Hit[] }>("search", { query: q, limit: 20 }, token)
        .then((data) => {
          if (mine !== seq.current) return; // 慢响应不能覆盖新查询
          const sorted = [...data.hits].sort((a, b) => {
            const aMine = a.spaceId === spaceId ? 0 : 1;
            const bMine = b.spaceId === spaceId ? 0 : 1;
            return aMine - bMine;
          });
          setHits(sorted);
          setSelected(0);
          setError(null);
        })
        .catch((e: unknown) => {
          if (mine !== seq.current) return;
          setError(e instanceof Error ? e.message : "检索失败");
        })
        .finally(() => {
          if (mine === seq.current) setLoading(false);
        });
    }, 160);
    return () => clearTimeout(t);
  }, [query, token, spaceId]);

  const choose = useCallback(
    (hit: Hit | undefined) => {
      if (!hit) return;
      onPick({ id: hit.nodeId, title: hit.title });
    },
    [onPick],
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
      setSelected((s) => (s + 1) % hits.length);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setSelected((s) => (s - 1 + hits.length) % hits.length);
    } else if (e.key === "Enter") {
      e.preventDefault();
      choose(hits[selected]);
    }
  }

  return (
    <div
      ref={dialogRef}
      className={styles.picker}
      role="dialog"
      aria-label="插入页面引用"
      onKeyDown={onKeyDown}
    >
      <input
        ref={inputRef}
        className={styles.input}
        placeholder="搜索要引用的页面…"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        aria-label="搜索页面"
      />
      <div className={styles.results} role="listbox" aria-label="搜索结果">
        {error && <p className={styles.hint}>{error}</p>}
        {!error && !query.trim() && (
          <p className={styles.hint}>输入标题关键词。被引用的页面会在它的「反向链接」里显示这篇文档。</p>
        )}
        {!error && query.trim() && !loading && hits.length === 0 && (
          <p className={styles.hint}>没有找到匹配的页面</p>
        )}
        {hits.map((h, i) => (
          <button
            key={`${h.nodeId}-${h.blockId ?? i}`}
            role="option"
            aria-selected={i === selected}
            className={`${styles.item} ${i === selected ? styles.selected : ""}`}
            onMouseEnter={() => setSelected(i)}
            onClick={() => choose(h)}
          >
            <span className={styles.title}>{h.title || "未命名页面"}</span>
            {h.snippet && <span className={styles.snippet}>{h.snippet}</span>}
          </button>
        ))}
      </div>
      <div className={styles.footer}>
        <span>↑↓ 选择</span>
        <span>↵ 插入</span>
        <span>esc 取消</span>
      </div>
    </div>
  );
}

export type { Hit as PagePickerHit };
