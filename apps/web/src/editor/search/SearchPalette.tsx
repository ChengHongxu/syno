import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { callOp } from "../../lib/api.ts";
import styles from "./SearchPalette.module.css";

interface Hit {
  nodeId: string;
  title: string;
  spaceId: string;
  updatedAt: string;
  snippet: string;
  blockId?: string | null;
  /** 服务端给出的命中位置：标题优先展示，正文命中打标 */
  matchIn?: "title" | "body";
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
  const [recents, setRecents] = useState<Hit[]>([]);
  const [active, setActive] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const seq = useRef(0);

  // 打开时聚焦并清空；关闭时保留输入会让下次打开看到上次的旧结果
  useEffect(() => {
    if (!open) return;
    setQuery("");
    setHits([]);
    setActive(0);
    setError(null);
    inputRef.current?.focus();
    // 空查询时给最近编辑的文档，比「输入关键词」更接近用户想找的东西
    callOp<{ nodes: { id: string; title: string; spaceId: string; updatedAt: string }[] }>(
      "node.list",
      { limit: 8 },
      token,
    )
      .then((d) =>
        setRecents(
          [...d.nodes]
            .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
            .map((n) => ({
              nodeId: n.id,
              title: n.title,
              spaceId: n.spaceId,
              updatedAt: n.updatedAt,
              snippet: "",
              matchIn: "title" as const,
            })),
        ),
      )
      .catch(() => setRecents([]));
  }, [open, token]);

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

  const terms = useMemo(() => tokenize(query), [query]);
  const empty = query.trim() === "";
  // 列表顺序只在这里算一次：键盘上下键、回车、渲染都读 rows。
  // 分组标签只是视觉切分，一旦各自遍历就可能对不上号
  const rows = useMemo(() => (empty ? recents : orderHits(hits)), [empty, recents, hits]);

  useEffect(() => { setActive(0); }, [rows.length, empty]);

  // Esc 挂在 document 上：焦点可能已经落到结果项或页面其他地方，
  // 只监听输入框会让 Esc「时灵时不灵」
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  function onKeyDown(e: React.KeyboardEvent) {
    if (e.key === "Escape") {
      e.preventDefault();
      onClose();
      return;
    }
    if (rows.length === 0) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive((i) => (i + 1) % rows.length);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((i) => (i - 1 + rows.length) % rows.length);
    } else if (e.key === "Enter") {
      e.preventDefault();
      const hit = rows[active] ?? rows[0];
      if (hit) pick(hit);
    }
  }

  // 键盘移动后把选中项滚进视口，否则长列表里光标会跑到视野外
  useEffect(() => {
    const el = listRef.current?.querySelector<HTMLElement>('[data-active="true"]');
    el?.scrollIntoView({ block: "nearest" });
  }, [active, rows]);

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

        <div ref={listRef} className={styles.results} role="listbox" aria-label="检索结果">
          {error ? (
            <p className={styles.hint}>{error}</p>
          ) : rows.length === 0 ? (
            <p className={styles.hint}>
              {empty ? "输入关键词开始检索" : loading ? "检索中…" : "没有匹配的文档"}
            </p>
          ) : (
            <>
              <p className={styles.groupLabel}>
                {empty ? "最近编辑" : rows[0]?.matchIn === "body" ? "正文命中" : "标题命中"}
              </p>
              {rows.map((h, i) => (
                <Fragment key={`${h.nodeId}:${h.blockId ?? "t"}`}>
                  {!empty && i > 0 && h.matchIn === "body" && rows[i - 1]?.matchIn !== "body" && (
                    <p className={styles.groupLabel}>正文命中</p>
                  )}
                  <ResultRow
                    hit={h}
                    terms={terms}
                    active={i === active}
                    onHover={() => setActive(i)}
                    onPick={() => pick(h)}
                  />
                </Fragment>
              ))}
            </>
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

/** 与多词 AND 的切词规则保持一致 */
function tokenize(q: string): string[] {
  const rawParts = q.split(/\s+/).map((t) => t.trim()).filter(Boolean);
  const seg =
    typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
      ? new Intl.Segmenter("zh-CN", { granularity: "word" })
      : null;
  const out: string[] = [];
  for (const part of rawParts) {
    if (seg && part.length > 2 && /[一-鿿]/.test(part)) {
      const words = [...seg.segment(part)]
        .filter((s) => s.isWordLike)
        .map((s) => s.segment.trim())
        .filter(Boolean);
      const multi = words.filter((w) => w.length >= 2 || !/[一-鿿]/.test(w));
      out.push(...(multi.length > 0 ? multi : words));
    } else {
      out.push(part);
    }
  }
  return [...new Set(out)].slice(0, 6);
}

/**
 * 把命中词包成 <mark>。只做字面匹配，且忽略大小写差异之外的一切——
 * 不做分词，中文按子串命中就够用。
 */
function highlight(text: string, terms: string[]): React.ReactNode {
  if (terms.length === 0 || !text) return text;
  const lower = text.toLowerCase();
  const ranges: [number, number][] = [];
  for (const t of terms) {
    const needle = t.toLowerCase();
    let from = 0;
    while (needle && from <= lower.length) {
      const idx = lower.indexOf(needle, from);
      if (idx < 0) break;
      ranges.push([idx, idx + needle.length]);
      from = idx + needle.length;
    }
  }
  if (ranges.length === 0) return text;
  ranges.sort((a, b) => a[0] - b[0]);
  // 合并重叠区间，免得嵌套 <mark>
  const merged: [number, number][] = [];
  for (const r of ranges) {
    const last = merged.at(-1);
    if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]);
    else merged.push([...r] as [number, number]);
  }
  const out: React.ReactNode[] = [];
  let at = 0;
  merged.forEach(([from, to], i) => {
    if (from > at) out.push(text.slice(at, from));
    out.push(<mark key={i}>{text.slice(from, to)}</mark>);
    at = to;
  });
  if (at < text.length) out.push(text.slice(at));
  return out;
}

/**
 * 标题命中排在正文命中前面；组内保持服务端顺序（那里已经按相关度排过）。
 * 服务端的分数本来就是标题 > 正文，这里再排一次是为了不依赖分数细节。
 */
function orderHits(hits: Hit[]): Hit[] {
  return [...hits].sort((a, b) => Number(a.matchIn === "body") - Number(b.matchIn === "body"));
}

function ResultRow({
  hit,
  terms,
  active,
  onHover,
  onPick,
}: {
  hit: Hit;
  terms: string[];
  active: boolean;
  onHover: () => void;
  onPick: () => void;
}) {
  return (
    <button
      role="option"
      aria-selected={active}
      className={styles.hit}
      data-active={String(active)}
      onMouseEnter={onHover}
      onClick={onPick}
    >
      <span className={styles.hitTitle}>
        <span className={styles.hitTitleText}>{highlight(hit.title || "无标题", terms)}</span>
        {hit.matchIn === "body" && <span className={styles.badge}>正文</span>}
      </span>
      {hit.snippet && <span className={styles.hitSnippet}>{highlight(hit.snippet, terms)}</span>}
    </button>
  );
}
