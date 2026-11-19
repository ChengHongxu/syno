/**
 * 页面选择器：`[[` 或斜杠菜单「页面引用」打开，检索文档标题并插入链接，
 * 同时支持一键新建页面并引用，或插入虚线「未创建页」待建双链。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { callOp } from "../../lib/api.ts";
import styles from "./PagePicker.module.css";

interface Hit {
  nodeId: string;
  title: string;
  spaceId: string;
  snippet: string;
  blockId: string | null;
}

type PickerOption =
  | { kind: "hit"; hit: Hit }
  | { kind: "create-now"; title: string }
  | { kind: "uncreated-link"; title: string };

export function PagePicker({
  token,
  spaceId,
  range: _range,
  onPick,
  onPickUncreated,
  onCreatedNode,
  onClose,
  dialogRef,
}: {
  token: string;
  range: { from: number; to: number };
  spaceId: string | null;
  onPick: (node: { id: string; title: string }) => void;
  onPickUncreated?: (title: string) => void;
  onCreatedNode?: () => void;
  onClose: () => void;
  dialogRef?: React.Ref<HTMLDivElement>;
}) {
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<Hit[]>([]);
  const [recentHits, setRecentHits] = useState<Hit[]>([]);
  const [loading, setLoading] = useState(false);
  const [creating, setCreating] = useState(false);
  const [selected, setSelected] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const seq = useRef(0);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  // 打开时预载最近文档，无需先输入就能直接上下键选择
  useEffect(() => {
    let cancelled = false;
    callOp<{ nodes: Array<{ id: string; title: string; spaceId: string; type: string }> }>(
      "node.list",
      { ...(spaceId ? { spaceId } : {}), limit: 30 },
      token,
    )
      .then((res) => {
        if (cancelled) return;
        const docs = res.nodes
          .filter((n) => n.type === "doc")
          .slice(0, 10)
          .map((n) => ({
            nodeId: n.id,
            title: n.title || "未命名页面",
            spaceId: n.spaceId,
            snippet: "",
            blockId: null,
          }));
        setRecentHits(docs);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [spaceId, token]);

  useEffect(() => {
    const q = query.trim();
    if (!q) {
      setHits([]);
      setSelected(0);
      setLoading(false);
      return;
    }
    const mine = ++seq.current;
    setLoading(true);
    const t = setTimeout(() => {
      callOp<{ hits: Hit[] }>("search", { query: q, limit: 20 }, token)
        .then((data) => {
          if (mine !== seq.current) return;
          const seen = new Set<string>();
          const deduped: Hit[] = [];
          for (const h of data.hits) {
            if (seen.has(h.nodeId)) continue;
            seen.add(h.nodeId);
            deduped.push(h);
          }
          deduped.sort((a, b) => {
            const aMine = a.spaceId === spaceId ? 0 : 1;
            const bMine = b.spaceId === spaceId ? 0 : 1;
            return aMine - bMine;
          });
          setHits(deduped);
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
    }, 150);
    return () => clearTimeout(t);
  }, [query, token, spaceId]);

  const options = useMemo<PickerOption[]>(() => {
    const q = query.trim();
    const base = (q ? hits : recentHits).map<PickerOption>((hit) => ({ kind: "hit", hit }));
    if (!q) return base;
    const exactExists = hits.some((h) => h.title.trim().toLowerCase() === q.toLowerCase());
    if (!exactExists) {
      base.push({ kind: "create-now", title: q });
      if (onPickUncreated) {
        base.push({ kind: "uncreated-link", title: q });
      }
    }
    return base;
  }, [query, hits, recentHits, onPickUncreated]);

  const executeOption = useCallback(
    async (opt: PickerOption | undefined) => {
      if (!opt || creating) return;
      if (opt.kind === "hit") {
        onPick({ id: opt.hit.nodeId, title: opt.hit.title });
        return;
      }
      if (opt.kind === "uncreated-link") {
        onPickUncreated?.(opt.title);
        return;
      }
      setCreating(true);
      try {
        const created = await callOp<{ node: { id: string; title: string } }>(
          "node.create",
          {
            ...(spaceId ? { spaceId } : {}),
            type: "doc",
            title: opt.title,
          },
          token,
        );
        onCreatedNode?.();
        onPick({ id: created.node.id, title: created.node.title || opt.title });
      } catch (e) {
        setError(e instanceof Error ? e.message : "创建页面失败");
      } finally {
        setCreating(false);
      }
    },
    [creating, onPick, onPickUncreated, onCreatedNode, spaceId, token],
  );

  function onKeyDown(e: React.KeyboardEvent) {
    if (e.key === "Escape") {
      e.preventDefault();
      onClose();
      return;
    }
    if (options.length === 0) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setSelected((s) => (s + 1) % options.length);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setSelected((s) => (s - 1 + options.length) % options.length);
    } else if (e.key === "Enter") {
      e.preventDefault();
      void executeOption(options[selected]);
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
        placeholder="搜索现有页面，或输入新标题直接创建…"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        aria-label="搜索页面"
      />
      <div className={styles.results} role="listbox" aria-label="搜索结果">
        {error && <p className={styles.hint}>{error}</p>}
        {!error && !query.trim() && options.length === 0 && (
          <p className={styles.hint}>输入标题关键词检索或直接新建页面。</p>
        )}
        {options.map((opt, i) => {
          const active = i === selected;
          if (opt.kind === "hit") {
            const h = opt.hit;
            return (
              <button
                key={`hit-${h.nodeId}-${h.blockId ?? i}`}
                type="button"
                role="option"
                aria-selected={active}
                className={`${styles.item} ${active ? styles.selected : ""}`}
                onMouseDown={(e) => e.preventDefault()}
                onMouseEnter={() => setSelected(i)}
                onClick={() => void executeOption(opt)}
              >
                <span className={styles.title}>{h.title || "未命名页面"}</span>
                {h.snippet && <span className={styles.snippet}>{h.snippet}</span>}
              </button>
            );
          }
          if (opt.kind === "create-now") {
            return (
              <button
                key={`create-${opt.title}`}
                type="button"
                role="option"
                aria-selected={active}
                disabled={creating}
                className={`${styles.item} ${active ? styles.selected : ""}`}
                onMouseDown={(e) => e.preventDefault()}
                onMouseEnter={() => setSelected(i)}
                onClick={() => void executeOption(opt)}
              >
                <span className={styles.title}>
                  {creating ? `正在新建「${opt.title}」…` : `+ 新建页面「${opt.title}」并引用`}
                </span>
                <span className={styles.snippet}>在当前空间立即创建空白文档并建立双向链接</span>
              </button>
            );
          }
          return (
            <button
              key={`uncreated-${opt.title}`}
              type="button"
              role="option"
              aria-selected={active}
              className={`${styles.item} ${active ? styles.selected : ""}`}
              onMouseDown={(e) => e.preventDefault()}
              onMouseEnter={() => setSelected(i)}
              onClick={() => void executeOption(opt)}
            >
              <span className={styles.title}>◌ 插入未创建页「{opt.title}」</span>
              <span className={styles.snippet}>保留虚线待建双链，日后点击该链接时自动创建目标页面</span>
            </button>
          );
        })}
      </div>
      <div className={styles.footer}>
        <span>↑↓ 选择</span>
        <span>↵ 插入或新建</span>
        <span>esc 取消</span>
      </div>
    </div>
  );
}

export type { Hit as PagePickerHit };
