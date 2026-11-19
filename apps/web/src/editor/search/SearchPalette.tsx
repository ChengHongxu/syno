import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { callOp } from "../../lib/api.ts";
import {
  formatRelativeTimeZh,
  readPageIcon,
} from "../../lib/page-identity.ts";
import { FileDocIcon, TableIcon } from "../../components/icons.tsx";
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

export interface PaletteNodeInfo {
  id: string;
  title: string;
  type?: string;
  spaceId?: string;
  parentId?: string | null;
  props?: Record<string, unknown>;
  updatedAt?: string;
}

export interface PaletteCommand {
  id: string;
  label: string;
  hint: string;
  icon: string;
  keywords: string;
  run: () => void;
}

type FilterMode = "all" | "title" | "commands";

type PaletteRow =
  | { kind: "hit"; group: string; hit: Hit }
  | { kind: "command"; group: string; command: PaletteCommand };

interface Props {
  open: boolean;
  token: string;
  spaceName: string;
  nodes: PaletteNodeInfo[];
  commands: PaletteCommand[];
  onClose: () => void;
  onPick: (nodeId: string, blockId?: string | null) => void;
}

/**
 * ⌘K 命令与全局检索面板。
 *
 * - 支持页面全文/标题检索（ACL 在服务端过滤），结果展示自定义 Emoji 图标、父路径面包屑与相对更新时间
 * - 支持「全部 / 仅标题 / 快捷命令」筛选，以及输入 `>` 或中文关键词触发真实可执行快捷命令
 * - 键盘 ↑↓ 导航、Enter 执行/打开、Esc 关闭
 */
export default function SearchPalette({
  open,
  token,
  spaceName,
  nodes,
  commands,
  onClose,
  onPick,
}: Props) {
  const [query, setQuery] = useState("");
  const [filterMode, setFilterMode] = useState<FilterMode>("all");
  const [hits, setHits] = useState<Hit[]>([]);
  const [recents, setRecents] = useState<Hit[]>([]);
  const [active, setActive] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const seq = useRef(0);

  const nodeMap = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);

  // 打开时聚焦并清空；回填最近编辑文档
  useEffect(() => {
    if (!open) return;
    setQuery("");
    setFilterMode("all");
    setHits([]);
    setActive(0);
    setError(null);
    window.requestAnimationFrame(() => inputRef.current?.focus());

    if (nodes.length > 0) {
      const sorted = [...nodes]
        .filter((n) => n.type !== "record")
        .sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""))
        .slice(0, 6)
        .map((n) => ({
          nodeId: n.id,
          title: n.title,
          spaceId: n.spaceId ?? "",
          updatedAt: n.updatedAt ?? "",
          snippet: "",
          matchIn: "title" as const,
        }));
      setRecents(sorted);
      return;
    }

    callOp<{ nodes: { id: string; title: string; spaceId: string; updatedAt: string }[] }>(
      "node.list",
      { limit: 8 },
      token,
    )
      .then((d) =>
        setRecents(
          [...d.nodes]
            .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
            .slice(0, 6)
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
  }, [open, token, nodes]);

  const rawTrimmed = query.trim();
  const isCommandPrefix = rawTrimmed.startsWith(">");
  const effectiveMode: FilterMode = isCommandPrefix ? "commands" : filterMode;
  const effectiveQuery = isCommandPrefix ? rawTrimmed.slice(1).trim() : rawTrimmed;

  // 检索（防抖 + 序号防乱序）
  useEffect(() => {
    if (!open) return;
    if (effectiveMode === "commands" || effectiveQuery === "") {
      setHits([]);
      setLoading(false);
      return;
    }

    setLoading(true);
    const timer = window.setTimeout(() => {
      const mine = ++seq.current;
      callOp<{ hits: Hit[] }>("search", { query: effectiveQuery, limit: 14 }, token)
        .then((data) => {
          if (mine !== seq.current) return;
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

    return () => window.clearTimeout(timer);
  }, [effectiveQuery, effectiveMode, open, token]);

  const matchedCommands = useMemo(() => {
    const q = effectiveQuery.toLowerCase();
    if (!q) return commands;
    return commands.filter(
      (cmd) =>
        cmd.label.toLowerCase().includes(q) ||
        cmd.hint.toLowerCase().includes(q) ||
        cmd.keywords.toLowerCase().includes(q),
    );
  }, [commands, effectiveQuery]);

  const terms = useMemo(() => tokenize(effectiveQuery), [effectiveQuery]);

  const rows = useMemo<PaletteRow[]>(() => {
    const out: PaletteRow[] = [];

    if (effectiveMode === "commands") {
      for (const cmd of matchedCommands) {
        out.push({ kind: "command", group: "快捷命令", command: cmd });
      }
      return out;
    }

    if (effectiveQuery === "") {
      for (const h of recents) {
        out.push({ kind: "hit", group: "最近编辑", hit: h });
      }
      if (effectiveMode === "all") {
        for (const cmd of commands) {
          out.push({ kind: "command", group: "快捷命令", command: cmd });
        }
      }
      return out;
    }

    const ordered = orderHits(hits).filter((h) =>
      effectiveMode === "title" ? h.matchIn !== "body" : true,
    );
    for (const h of ordered) {
      out.push({
        kind: "hit",
        group: h.matchIn === "body" ? "正文命中" : "标题命中",
        hit: h,
      });
    }

    if (effectiveMode === "all" && matchedCommands.length > 0) {
      for (const cmd of matchedCommands) {
        out.push({ kind: "command", group: "快捷命令", command: cmd });
      }
    }

    return out;
  }, [effectiveMode, effectiveQuery, recents, hits, commands, matchedCommands]);

  useEffect(() => {
    setActive(0);
  }, [rows.length, effectiveQuery, effectiveMode]);

  const executeRow = useCallback(
    (row: PaletteRow) => {
      if (row.kind === "command") {
        onClose();
        row.command.run();
        return;
      }
      onPick(row.hit.nodeId, row.hit.blockId ?? null);
      onClose();
    },
    [onPick, onClose],
  );

  // Esc 挂在 document 上：焦点落到结果项时同样可靠关闭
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
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (rows.length > 0) setActive((i) => (i + 1) % rows.length);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (rows.length > 0) setActive((i) => (i - 1 + rows.length) % rows.length);
    } else if (e.key === "Enter") {
      const target = rows[active];
      if (target) {
        e.preventDefault();
        executeRow(target);
      }
    }
  }

  // 键盘导航时把当前选中项滚进可视区
  useEffect(() => {
    const activeEl = listRef.current?.querySelector<HTMLElement>('[data-active="true"]');
    activeEl?.scrollIntoView({ block: "nearest" });
  }, [active]);

  const buildBreadcrumb = useCallback(
    (nodeId: string): string => {
      const node = nodeMap.get(nodeId);
      if (!node) return spaceName;
      const parts: string[] = [];
      let parentId = node.parentId ?? null;
      const seen = new Set<string>([nodeId]);
      while (parentId && !seen.has(parentId) && parts.length < 3) {
        seen.add(parentId);
        const parent = nodeMap.get(parentId);
        if (!parent) break;
        parts.unshift(parent.title || "无标题");
        parentId = parent.parentId ?? null;
      }
      return [spaceName, ...parts].join(" / ");
    },
    [nodeMap, spaceName],
  );

  if (!open) return null;

  return (
    <div
      className={styles.backdrop}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className={styles.panel}
        role="dialog"
        aria-modal="true"
        aria-label="命令面板与全局检索"
        data-testid="search-palette"
        onKeyDown={onKeyDown}
      >
        <div className={styles.inputRow}>
          <SearchIcon />
          <input
            ref={inputRef}
            className={styles.input}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索页面、正文，或输入 > 运行快捷命令…"
            aria-label="搜索或输入命令"
            data-testid="search-palette-input"
            spellCheck={false}
          />
          <kbd className={styles.esc}>ESC</kbd>
        </div>

        <div className={styles.filterBar} data-testid="search-filter-chips" role="tablist" aria-label="检索范围">
          {(
            [
              ["all", "全部"],
              ["title", "仅标题"],
              ["commands", "快捷命令"],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={effectiveMode === key}
              className={styles.filterChip}
              data-active={effectiveMode === key ? "true" : undefined}
              data-testid={`search-chip-${key}`}
              onClick={() => {
                if (isCommandPrefix && key !== "commands") {
                  setQuery(effectiveQuery);
                }
                setFilterMode(key);
                inputRef.current?.focus();
              }}
            >
              {label}
            </button>
          ))}
        </div>

        <div ref={listRef} className={styles.results} role="listbox" aria-label="检索与命令结果">
          {error ? (
            <p className={styles.hint}>{error}</p>
          ) : rows.length === 0 ? (
            <p className={styles.hint}>
              {loading
                ? "检索中…"
                : effectiveMode === "commands"
                  ? "没有匹配的快捷命令"
                  : effectiveQuery === ""
                    ? "输入关键词搜索全文，或点击「快捷命令」执行操作"
                    : "没有匹配的文档"}
            </p>
          ) : (
            rows.map((row, i) => {
              const prevGroup = i > 0 ? rows[i - 1]?.group : null;
              const showGroup = row.group !== prevGroup;
              const key =
                row.kind === "command"
                  ? `cmd:${row.command.id}`
                  : `hit:${row.hit.nodeId}:${row.hit.blockId ?? "t"}`;
              return (
                <Fragment key={key}>
                  {showGroup && <p className={styles.groupLabel}>{row.group}</p>}
                  {row.kind === "command" ? (
                    <button
                      type="button"
                      role="option"
                      aria-selected={i === active}
                      className={styles.hit}
                      data-active={String(i === active)}
                      data-testid={`palette-command-${row.command.id}`}
                      onMouseEnter={() => setActive(i)}
                      onClick={() => executeRow(row)}
                    >
                      <span className={styles.hitHeader}>
                        <span className={styles.rowIcon} aria-hidden>{row.command.icon}</span>
                        <span className={styles.hitTitleText}>
                          {highlight(row.command.label, terms)}
                        </span>
                        <span className={styles.cmdHint}>{row.command.hint}</span>
                      </span>
                    </button>
                  ) : (
                    <ResultRow
                      hit={row.hit}
                      icon={readPageIcon(nodeMap.get(row.hit.nodeId)?.props)}
                      nodeType={nodeMap.get(row.hit.nodeId)?.type}
                      breadcrumb={buildBreadcrumb(row.hit.nodeId)}
                      terms={terms}
                      active={i === active}
                      onHover={() => setActive(i)}
                      onPick={() => executeRow(row)}
                    />
                  )}
                </Fragment>
              );
            })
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

/** 把命中词包成 <mark>（暖黄中性高亮，不用 Agent 色） */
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
    out.push(<mark key={i} className={styles.mark}>{text.slice(from, to)}</mark>);
    at = to;
  });
  if (at < text.length) out.push(text.slice(at));
  return out;
}

function orderHits(hits: Hit[]): Hit[] {
  return [...hits].sort((a, b) => Number(a.matchIn === "body") - Number(b.matchIn === "body"));
}

function ResultRow({
  hit,
  icon,
  nodeType,
  breadcrumb,
  terms,
  active,
  onHover,
  onPick,
}: {
  hit: Hit;
  icon: string | null;
  nodeType?: string;
  breadcrumb: string;
  terms: string[];
  active: boolean;
  onHover: () => void;
  onPick: () => void;
}) {
  const relTime = formatRelativeTimeZh(hit.updatedAt);
  return (
    <button
      type="button"
      role="option"
      aria-selected={active}
      className={styles.hit}
      data-active={String(active)}
      data-hit-node-id={hit.nodeId}
      onMouseEnter={onHover}
      onClick={onPick}
    >
      <span className={styles.hitHeader}>
        <span className={styles.rowIcon} aria-hidden>
          {icon ? (
            icon
          ) : nodeType === "collection" ? (
            <TableIcon size={16} />
          ) : (
            <FileDocIcon size={16} />
          )}
        </span>
        <span className={styles.hitTitleText}>{highlight(hit.title || "无标题", terms)}</span>
        {hit.matchIn === "body" && <span className={styles.badge}>正文</span>}
        {relTime && <span className={styles.hitTime}>{relTime}</span>}
      </span>
      <span className={styles.hitMeta}>
        <span className={styles.hitBreadcrumb}>{breadcrumb}</span>
      </span>
      {hit.snippet && <span className={styles.hitSnippet}>{highlight(hit.snippet, terms)}</span>}
    </button>
  );
}
