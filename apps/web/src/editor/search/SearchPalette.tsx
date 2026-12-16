import { TagFilters } from "../../components/TagFilters.tsx";
import { MAX_TAGS, parseTagQuery } from "../../lib/tags.ts";
import { useWorkspaceTags } from "../../lib/useWorkspaceTags.ts";
import { formatMemorySource, type MemoryItem } from "../../proposals/memory-inbox.ts";
import { Button, EmptyState, ModalShell, SpaceFilterControl } from "@syno/ui";
import { Fragment, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { authEpoch, callOp, getCacheAccess } from "../../lib/api.ts";
import { getCachedDocMeta } from "../../lib/doc-cache.ts";
import { getCachedOp } from "../../lib/idb-cache.ts";
import {
  formatRelativeTimeZh,
  readPageIcon,
} from "../../lib/page-identity.ts";
import { formatShortcut } from "../../lib/shortcuts.ts";
import { ShortcutHint } from "../../components/ShortcutHint.tsx";
import type { CommandId } from "../../lib/commands.ts";
import { FileDocIcon, TableIcon } from "../../components/icons.tsx";
import type { Field } from "../collection/RecordPeek.tsx";
import { buildCollectionPreview, collectionPreviewFields } from "./collection-preview.ts";
import {
  formatSearchBreadcrumb,
  isDuplicatePreviewHeading,
  isDuplicatePreviewSnippet,
  tokenizeSearchHighlight,
} from "./search-preview.ts";
import styles from "./SearchPalette.module.css";

type EpistemicTier = "verified" | "reviewed" | "human_draft" | "agent_unreviewed" | "stale";

const EPISTEMIC_BADGE_LABEL: Partial<Record<EpistemicTier, string>> = {
  verified: "已验证",
  reviewed: "已复核",
  agent_unreviewed: "Agent 草稿",
  stale: "已过期",
};

interface Hit {
  nodeId: string;
  title: string;
  spaceId: string;
  updatedAt: string;
  snippet: string;
  blockId?: string | null;
  /** 服务端给出的命中位置：标题优先展示，正文命中打标 */
  matchIn?: "title" | "body";
  /** 混合检索命中来源 */
  matchSource?: "keyword" | "semantic" | "hybrid";
  /** 知识可信层级 */
  epistemicTier?: EpistemicTier;
  reviewState?: string;
  staleReason?: string | null;
  /** 命中的 H1/H2 章节路径 */
  matchedHeadingPath?: string | null;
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
  group?: string;
  commandId?: CommandId;
  icon: React.ReactNode;
  keywords: string;
  run: () => void;
}

export interface PaletteSpaceInfo {
  id: string;
  name: string;
}

export type FilterMode = "all" | "title" | "commands";

const MEMORY_GROUP = "记忆（已生效）";
const memoryDate = new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium" });

const FILTER_MODES: readonly FilterMode[] = ["all", "title", "commands"];

type PaletteRow =
  | { kind: "hit"; group: string; hit: Hit }
  | { kind: "memory"; group: string; memory: MemoryItem }
  | { kind: "command"; group: string; command: PaletteCommand };

function rowKey(row: PaletteRow): string {
  if (row.kind === "command") return "cmd:" + row.command.id;
  if (row.kind === "memory") return "memory:" + row.memory.memoryId;
  return "hit:" + row.hit.nodeId + ":" + (row.hit.blockId ?? "t");
}

interface PreviewCacheEntry {
  openSeq?: number;
  status: "loaded" | "error";
  title: string;
  updatedAt: string;
  lines: string[];
  collection?: ReturnType<typeof buildCollectionPreview>;
}

interface Props {
  open: boolean;
  initialFilterMode?: FilterMode;
  openSeq?: number;
  token: string;
  spaceName: string;
  spaces?: Array<PaletteSpaceInfo>;
  nodes: PaletteNodeInfo[];
  commands: PaletteCommand[];
  onClose: () => void;
  onPickMemory: (memoryId: string) => void;
  onPick: (nodeId: string, blockId?: string | null) => void;
}

/**
 * ⌘K 命令与全局检索面板（对齐 Notion 双栏预览体验，兼作 ⌘P 快速切页）。
 *
 * - 支持页面全文/标题检索与按空间过滤（ACL 在服务端过滤），结果展示线性图标/Emoji、上级路径与相对时间
 * - 桌面宽屏默认开启右侧 300px 文档预览栏，优先展示缓存和命中摘要
 * - 键盘 ↑↓ 选择、Enter 打开、Tab 切换筛选、Esc 关闭
 */
export default function SearchPalette({
  open,
  initialFilterMode = "all",
  openSeq = 0,
  token,
  spaceName,
  spaces,
  nodes,
  commands,
  onClose,
  onPick,
  onPickMemory,
}: Props) {
  const [query, setQuery] = useState("");
  const [selectedTags, setSelectedTags] = useState<string[]>([]);
  const [memories, setMemories] = useState<MemoryItem[]>([]);
  const { tags: workspaceTags } = useWorkspaceTags(open ? token : null, 10, openSeq);
  const [filterMode, setFilterMode] = useState<FilterMode>(initialFilterMode);
  const [selectedSpaceId, setSelectedSpaceId] = useState<string | null>(null);
  const [verifiedOnly, setVerifiedOnly] = useState(false);
  const [filterDisclosure, setFilterDisclosure] = useState<{ scope: string; expanded: boolean } | null>(null);
  const [hits, setHits] = useState<Hit[]>([]);
  const [searchEngine, setSearchEngine] = useState<string | null>(null);
  const [allRecents, setAllRecents] = useState<Hit[]>([]);
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // 桌面端预览栏状态（>= 840px 可切换，>= 960px 默认开启）
  const [canShowPreview, setCanShowPreview] = useState(() =>
    typeof window !== "undefined" ? window.innerWidth >= 840 : false,
  );
  const [previewEnabled, setPreviewEnabled] = useState(() =>
    typeof window !== "undefined" ? window.innerWidth >= 960 : false,
  );
  const [, setPreviewTick] = useState(0);
  const [opening, setOpening] = useState({ open, openSeq, initialFilterMode });

  // 开启新一轮检索时在提交前重置，避免预览请求读到上一轮的结果和选中项。
  if (open !== opening.open || openSeq !== opening.openSeq || initialFilterMode !== opening.initialFilterMode) {
    setOpening({ open, openSeq, initialFilterMode });
    setActiveKey(null);
    if (open) {
      setQuery("");
      setSelectedTags([]);
      setMemories([]);
      setFilterMode(initialFilterMode);
      setSelectedSpaceId(null);
      setVerifiedOnly(false);
      setFilterDisclosure(null);
      setHits([]);
      setSearchEngine(null);
      setLoading(false);
      setError(null);
      if (typeof window !== "undefined") {
        setCanShowPreview(window.innerWidth >= 840);
        setPreviewEnabled(window.innerWidth >= 960);
      }
    }
  }

  const inputRef = useRef<HTMLInputElement>(null);
  const clearFiltersRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const secondaryFiltersId = useId();
  const keyboardNavigation = useRef(false);
  const cacheAccess = getCacheAccess(token);
  const previewCache = useMemo(() => new Map<string, PreviewCacheEntry>(), [token, authEpoch]);

  const nodeMap = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);
  const spaceNameMap = useMemo(
    () => new Map((spaces ?? []).map((s) => [s.id, s.name])),
    [spaces],
  );

  // 监听视口宽度以控制桌面双栏预览
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(min-width: 840px)");
    const sync = () => setCanShowPreview(mq.matches);
    sync();
    mq.addEventListener("change", sync);
    return () => mq.removeEventListener("change", sync);
  }, []);

  useEffect(() => {
    if (!open) return;
    const frame = window.requestAnimationFrame(() => inputRef.current?.focus());
    return () => window.cancelAnimationFrame(frame);
  }, [open, openSeq, initialFilterMode]);

  // 节点列表已在内存中时，首帧即可选中最近编辑的文档。
  const localRecents = useMemo(() => nodes.length > 0 ? [...nodes]
    .filter((n) => n.type !== "record")
    .sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""))
    .slice(0, 12)
    .map((n) => ({
      nodeId: n.id,
      title: n.title,
      spaceId: n.spaceId ?? "",
      updatedAt: n.updatedAt ?? "",
      snippet: "",
      matchIn: "title" as const,
    })) : null, [nodes]);

  useEffect(() => {
    if (!open || localRecents) return;
    let cancelled = false;
    callOp<{ nodes: { id: string; title: string; spaceId: string; updatedAt: string }[] }>(
      "node.list",
      { limit: 12 },
      token,
    )
      .then((d) => {
        if (cancelled) return;
        setAllRecents(
          [...d.nodes]
            .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
            .slice(0, 12)
            .map((n) => ({
              nodeId: n.id,
              title: n.title,
              spaceId: n.spaceId,
              updatedAt: n.updatedAt,
              snippet: "",
              matchIn: "title" as const,
            })),
        );
      })
      .catch(() => {
        if (!cancelled) setAllRecents([]);
      });
    return () => { cancelled = true; };
  }, [open, token, localRecents]);

  const rawTrimmed = query.trim();
  const isCommandPrefix = rawTrimmed.startsWith(">");
  const effectiveMode: FilterMode = isCommandPrefix ? "commands" : filterMode;
  const parsed = useMemo(() => parseTagQuery(rawTrimmed), [rawTrimmed]);
  const effectiveQuery = effectiveMode === "commands" ? (isCommandPrefix ? rawTrimmed.slice(1).trim() : rawTrimmed) : parsed.text;
  const activeTags = useMemo(() => [...new Set([...parsed.tags, ...selectedTags])], [parsed.tags, selectedTags]);
  const hasSearch = Boolean(effectiveQuery || activeTags.length);
  const secondaryFilterCount = Number(Boolean(selectedSpaceId)) + activeTags.length;
  const secondaryFilterScope = JSON.stringify([selectedSpaceId, activeTags]);
  // A manual toggle lasts until the active space or tags change.
  const filtersExpanded = filterDisclosure?.scope === secondaryFilterScope
    ? filterDisclosure.expanded
    : secondaryFilterCount > 0;
  if (filterDisclosure && filterDisclosure.scope !== secondaryFilterScope) setFilterDisclosure(null);
  const showSecondaryFilters = effectiveMode !== "commands" && filtersExpanded;

  const hasFilters = effectiveMode !== "commands" && (secondaryFilterCount > 0 || verifiedOnly || effectiveMode === "title");
  const spaceScope = selectedSpaceId ? spaceNameMap.get(selectedSpaceId) ?? "所选空间" : "全部空间";
  const searchScope = [spaceScope, effectiveMode === "title" ? "仅标题" : "全文", ...(verifiedOnly ? ["已验证"] : [])].join(" · ");

  const recents = useMemo(() => {
    const recentHits = localRecents ?? allRecents;
    const filtered = selectedSpaceId
      ? recentHits.filter((h) => h.spaceId === selectedSpaceId)
      : recentHits;
    return filtered.slice(0, 6);
  }, [allRecents, localRecents, selectedSpaceId]);

  // 检索（防抖，支持按空间过滤）
  useEffect(() => {
    if (!open) return;
    setActiveKey(null);
    setHits([]);
    setMemories([]);
    setSearchEngine(null);
    setError(null);
    if (effectiveMode === "commands" || (!hasSearch && effectiveMode === "title")) {
      setLoading(false);
      return;
    }

    if (activeTags.length > MAX_TAGS) {
      setError("最多可按 50 个标签筛选");
      setLoading(false);
      return;
    }

    setLoading(true);
    let cancelled = false;
    const timer = window.setTimeout(() => {
      const filters = {
        ...(selectedSpaceId ? { spaceId: selectedSpaceId } : {}),
        ...(activeTags.length ? { tags: activeTags, tagMatch: "all" as const } : {}),
      };
      let pending = Number(hasSearch) + Number(effectiveMode === "all");
      const settle = () => {
        if (!cancelled && --pending === 0) setLoading(false);
      };
      const fail = (message: string) => {
        if (!cancelled) setError((current) => current ? current + "，" + message : message);
      };

      if (hasSearch) void callOp<{ hits: Hit[]; engine?: string }>(
        "search",
        {
          query: effectiveQuery.slice(0, 200),
          limit: 14,
          mode: effectiveMode === "title" ? "keyword" : "hybrid",
          ...filters,
          ...(verifiedOnly ? { minTrustTier: "verified" as const } : {}),
        },
        token,
      ).then(({ hits, engine }) => {
        if (cancelled) return;
        setHits(hits);
        setSearchEngine(effectiveQuery ? engine ?? null : null);
      }, () => fail("文档检索失败")).finally(settle);

      if (effectiveMode === "all") void callOp<{ memories: MemoryItem[] }>("memory.list", {
        status: "active", limit: 8, ...filters,
        ...(effectiveQuery ? { query: effectiveQuery.slice(0, 200) } : {}),
      }, token).then(({ memories }) => {
        if (!cancelled) setMemories(memories);
      }, () => fail("记忆检索失败")).finally(settle);
    }, 180);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [effectiveQuery, effectiveMode, hasSearch, activeTags, selectedSpaceId, verifiedOnly, open, token]);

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

  const terms = useMemo(() => tokenizeSearchHighlight(effectiveQuery), [effectiveQuery]);

  const rows = useMemo<PaletteRow[]>(() => {
    const out: PaletteRow[] = [];
    const addCommands = (items: PaletteCommand[]) => {
      for (const command of items) {
        out.push({ kind: "command", group: command.group ?? "快捷命令", command });
      }
    };

    if (effectiveMode === "commands") {
      addCommands(matchedCommands);
      return out;
    }

    if (!hasSearch) {
      for (const h of recents) out.push({ kind: "hit", group: "最近编辑", hit: h });
    }

    const ordered = orderHits(hits).filter((h) =>
      effectiveMode === "title" ? h.matchIn !== "body" : true,
    );
    for (const h of ordered) {
      out.push({
        kind: "hit",
        group: !effectiveQuery ? "标签匹配" : h.matchIn === "body" ? "正文命中" : "标题命中",
        hit: h,
      });
    }

    if (effectiveMode === "all") {
      for (const memory of memories) out.push({ kind: "memory", group: MEMORY_GROUP, memory });
      if (!activeTags.length) addCommands(matchedCommands);
    }

    return out;
  }, [effectiveMode, effectiveQuery, hasSearch, recents, hits, memories, activeTags.length, matchedCommands]);

  const showClearFilters = rows.length === 0 && !loading && hasFilters;
  const active = Math.max(0, rows.findIndex((row) => rowKey(row) === activeKey));
  const activeRow = rows[active] ?? null;
  useEffect(() => {
    if (activeRow && (activeRow.kind === "memory" || (hasSearch && activeRow.kind === "hit"))) {
      const key = rowKey(activeRow);
      if (key !== activeKey) setActiveKey(key);
    }
  }, [activeKey, activeRow, hasSearch]);

  const previewActive = canShowPreview && previewEnabled;
  const activeHitNodeId = activeRow?.kind === "hit" ? activeRow.hit.nodeId : null;
  const activeHitFallbackTitle = activeRow?.kind === "hit" ? activeRow.hit.title : "";
  const activeNode = activeHitNodeId ? nodeMap.get(activeHitNodeId) : undefined;
  const cachedMeta = open && previewActive && activeHitNodeId && cacheAccess
    ? getCachedDocMeta(activeHitNodeId)
    : null;
  const targetUpdatedAt = latestUpdatedAt(
    activeRow?.kind === "hit" ? activeRow.hit.updatedAt : undefined,
    activeNode?.updatedAt,
    cachedMeta?.updatedAt,
  );
  const isCollection = activeNode?.type === "collection";
  const previewKey = activeHitNodeId &&
    JSON.stringify([activeHitNodeId, isCollection, targetUpdatedAt]);

  useEffect(() => {
    if (!open || !previewActive || !activeHitNodeId || !previewKey) return;
    const key = previewKey;
    const cached = previewCache.get(key);
    if (cached?.openSeq === openSeq) return;

    let cancelled = false;
    const request = { nodeId: activeHitNodeId, includeDoc: true };
    const fallback = { title: activeHitFallbackTitle, updatedAt: targetUpdatedAt, lines: [], openSeq };
    function show(entry: PreviewCacheEntry) {
      if (cancelled || cacheAccess?.signal.aborted) return;
      previewCache.delete(key);
      previewCache.set(key, entry);
      if (previewCache.size > 24) {
        const oldest = previewCache.keys().next().value;
        if (oldest) previewCache.delete(oldest);
      }
      setPreviewTick((t) => t + 1);
    }

    // 复用按账户隔离的离线正文缓存，同时发起实时校验。实时结果优先。
    if (!isCollection && !cached?.lines.length && cacheAccess) {
      void getCachedOp<unknown>(cacheAccess, "node.get", request).then((raw) => {
        if (!raw || previewCache.get(key)?.openSeq === openSeq) return;
        const preview = extractPreviewFromNodeGet(raw, fallback.title);
        if (preview.lines.length > 0 && preview.updatedAt && preview.updatedAt === targetUpdatedAt) {
          show({ ...preview, status: "loaded" });
        }
      });
    }

    const load = async () => {
      try {
        if (isCollection) {
          const result = await callOp<Parameters<typeof buildCollectionPreview>[0]>(
            "collection.query", { collectionId: activeHitNodeId, limit: 5 }, token,
          );
          show({ ...fallback, status: "loaded", collection: buildCollectionPreview(result) });
        } else {
          const raw = await callOp<unknown>("node.get", request, token);
          const targetTime = Date.parse(targetUpdatedAt);
          let preview = extractPreviewFromNodeGet(raw, fallback.title);
          // 在途去重和离线回退都可能返回旧版本。联网时只补拉一次。
          if (Date.parse(preview.updatedAt) < targetTime && !cancelled && globalThis.navigator?.onLine !== false) {
            const fresh = await callOp<unknown>("node.get", request, token, { fresh: true });
            preview = extractPreviewFromNodeGet(fresh, fallback.title);
          }
          show(Date.parse(preview.updatedAt) < targetTime
            ? { ...fallback, status: "error" }
            : { ...preview, openSeq, status: "loaded" });
        }
      } catch {
        show({ ...fallback, status: "error" });
      }
    };
    const timer = active > 0 && keyboardNavigation.current
      ? window.setTimeout(() => void load(), 75)
      : undefined;
    if (timer === undefined) void load();

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [
    open, openSeq, previewActive, activeHitNodeId, activeHitFallbackTitle,
    targetUpdatedAt, isCollection, previewKey, previewCache, cacheAccess, token,
  ]);

  const executeRow = useCallback(
    (row: PaletteRow) => {
      if (row.kind === "command") {
        onClose();
        row.command.run();
        return;
      }
      if (row.kind === "memory") onPickMemory(row.memory.memoryId);
      else onPick(row.hit.nodeId, row.hit.blockId ?? null);
      onClose();
    },
    [onPick, onPickMemory, onClose],
  );

  const cycleFilterMode = useCallback(
    (delta: 1 | -1) => {
      const idx = FILTER_MODES.indexOf(effectiveMode);
      const next = FILTER_MODES[(idx + delta + FILTER_MODES.length) % FILTER_MODES.length]!;
      if (isCommandPrefix && next !== "commands") {
        setQuery(effectiveQuery);
      }
      setFilterMode(next);
    },
    [effectiveMode, isCommandPrefix, effectiveQuery],
  );

  function clearTagFilters() {
    setSelectedTags([]);
    if (parsed.tags.length) setQuery(parsed.text);
    inputRef.current?.focus();
  }

  function clearFilters() {
    setFilterMode("all");
    setSelectedSpaceId(null);
    setVerifiedOnly(false);
    setFilterDisclosure(null);
    clearTagFilters();
  }

  function onKeyDown(e: React.KeyboardEvent) {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    const target = e.target as HTMLElement | null;
    const isInput = target === inputRef.current;

    if (e.key === "Tab" && isInput) {
      e.preventDefault();
      cycleFilterMode(e.shiftKey ? -1 : 1);
      return;
    }

    if (e.key === "ArrowDown") {
      e.preventDefault();
      keyboardNavigation.current = true;
      if (rows.length > 0) setActiveKey(rowKey(rows[(active + 1) % rows.length]!));
      else if (isInput) clearFiltersRef.current?.focus();
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      keyboardNavigation.current = true;
      if (rows.length > 0) setActiveKey(rowKey(rows[(active - 1 + rows.length) % rows.length]!));
      else if (target === clearFiltersRef.current) inputRef.current?.focus();
    } else if (e.key === "Enter" && isInput) {
      if (activeRow) {
        e.preventDefault();
        executeRow(activeRow);
      }
    }
  }

  function selectHoveredRow(index: number) {
    keyboardNavigation.current = false;
    setActiveKey(rowKey(rows[index]!));
  }

  // 键盘导航时把当前选中项滚进可视区
  useEffect(() => {
    const activeEl = listRef.current?.querySelector<HTMLElement>('[data-active="true"]');
    activeEl?.scrollIntoView({ block: "nearest" });
  }, [active, activeRow]);

  const buildBreadcrumb = useCallback(
    (nodeId: string, hitSpaceId?: string): string => {
      const node = nodeMap.get(nodeId);
      const resolvedSpace =
        (hitSpaceId && spaceNameMap.get(hitSpaceId)) ||
        (node?.spaceId && spaceNameMap.get(node.spaceId)) ||
        spaceName;
      if (!node) return resolvedSpace;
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
      return formatSearchBreadcrumb([resolvedSpace, ...parts]);
    },
    [nodeMap, spaceNameMap, spaceName],
  );

  if (!open) return null;

  const cachedPreview = previewKey ? previewCache.get(previewKey) : undefined;
  const hasCurrentPreview = cachedPreview?.openSeq === openSeq;
  const activePreviewEntry = hasCurrentPreview || (
    !isCollection && cachedPreview?.updatedAt === targetUpdatedAt && cachedPreview.lines.length > 0
  ) ? cachedPreview : undefined;
  const collection = activePreviewEntry?.collection;
  const schemaFields = (activeNode?.props?.schema as { fields?: Field[] } | undefined)?.fields;
  const previewFields = collection?.fields ?? (isCollection && Array.isArray(schemaFields)
    ? collectionPreviewFields(schemaFields)
    : undefined);
  const currentMeta = latestUpdatedAt(cachedMeta?.updatedAt) === targetUpdatedAt ? cachedMeta : null;
  const activeIcon = readPageIcon(activeNode?.props ?? currentMeta?.props);
  const previewTitle = activePreviewEntry?.title || currentMeta?.title || activeHitFallbackTitle || "无标题";
  const previewUpdatedAt = activePreviewEntry?.updatedAt || targetUpdatedAt;
  const matchSnippet = activeRow?.kind === "hit" ? activeRow.hit.snippet?.trim() : "";
  const previewLines = activePreviewEntry?.lines;
  const snippet = isDuplicatePreviewSnippet(matchSnippet, previewLines) ? "" : matchSnippet;
  const rawHeadingPath = activeRow?.kind === "hit" ? activeRow.hit.matchedHeadingPath?.trim() : "";
  const headingPath = !snippet && isDuplicatePreviewHeading(rawHeadingPath, previewLines) ? "" : rawHeadingPath;
  const hasMatchContext = !isCollection && Boolean(snippet || headingPath);

  return (
    <ModalShell
      open
      onClose={onClose}
      showCloseButton={false}
      className={previewActive ? `${styles.panel} ${styles.panelWide}` : styles.panel}
      aria-label="命令面板与全局检索"
    >
      <div
        className={styles.content}
        data-testid="search-palette"
        onKeyDown={onKeyDown}
      >
        {/* 52px 无边框搜索输入栏 */}
        <div className={styles.inputRow}>
          <span className={styles.searchIconWrap} aria-hidden>
            <SearchIcon />
          </span>
          <input
            id="search-palette-input"
            name="searchQuery"
            ref={inputRef}
            className={styles.input}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索文档、块、命令…"
            aria-label="搜索或输入命令"
            data-testid="search-palette-input"
            data-focus-ring="none"
            spellCheck={false}
          />
          {query && (
            <button
              type="button"
              className={styles.clearBtn}
              aria-label="清空搜索词"
              onClick={() => {
                setQuery("");
                inputRef.current?.focus();
              }}
            >
              <ClearIcon />
            </button>
          )}
          <kbd className={styles.esc}>{formatShortcut("Esc")}</kbd>
        </div>

        {/* 筛选条：检索模式、筛选和预览开关 */}
        <div className={styles.filterBar}>
          <div className={styles.filterLeft}>
            <div
              className={styles.chipGroup}
              data-testid="search-filter-chips"
              role="tablist"
              aria-label="检索范围"
            >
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

            {effectiveMode !== "commands" && (
              <>
                <span className={styles.filterDivider} aria-hidden />
                <button
                  type="button"
                  className={styles.verifiedChip}
                  aria-pressed={verifiedOnly}
                  data-active={verifiedOnly ? "true" : undefined}
                  data-testid="search-chip-verified"
                  onClick={() => {
                    setVerifiedOnly((v) => !v);
                    inputRef.current?.focus();
                  }}
                >
                  仅看已验证
                </button>
                {Boolean(spaces?.length || workspaceTags.length || secondaryFilterCount) && (
                  <button
                    type="button"
                    className={styles.filterToggleBtn}
                    aria-expanded={showSecondaryFilters}
                    aria-controls={secondaryFiltersId}
                    onClick={(event) => {
                      setFilterDisclosure({ scope: secondaryFilterScope, expanded: !showSecondaryFilters });
                      if (event.detail > 0) inputRef.current?.focus();
                    }}
                  >
                    筛选{secondaryFilterCount > 0 && ` (${secondaryFilterCount})`}
                  </button>
                )}
              </>
            )}
          </div>

          {canShowPreview && (
            <button
              type="button"
              className={styles.previewToggleBtn}
              aria-pressed={previewEnabled}
              data-testid="search-preview-toggle"
              onClick={() => {
                setPreviewEnabled((v) => !v);
                inputRef.current?.focus();
              }}
            >
              <SplitPaneIcon />
              <span>预览</span>
            </button>
          )}
        </div>

        {hasFilters && (
          <p className={styles.filterSummary} title={searchScope}>
            {searchScope}{activeTags.length > 0 && ` · ${activeTags.length} 个标签`}
          </p>
        )}

        <div id={secondaryFiltersId} className={styles.secondaryFilters} hidden={!showSecondaryFilters}>
          {showSecondaryFilters && (
            <>
              {spaces && spaces.length > 0 && (
                <div className={styles.spaceFilters}>
                  <SpaceFilterControl spaces={spaces} value={selectedSpaceId} onChange={(spaceId) => {
                    setSelectedSpaceId(spaceId);
                    inputRef.current?.focus();
                  }} />
                </div>
              )}
              {(workspaceTags.length > 0 || activeTags.length > 0) && (
                <div className={styles.tagBar}>
                  <TagFilters tags={workspaceTags.map(({ tag }) => tag)} selected={selectedTags} activeTags={activeTags} persistentTags={parsed.tags}
                    onChange={(next) => { setSelectedTags(next); inputRef.current?.focus(); }}
                    onReset={clearTagFilters} />
                </div>
              )}
            </>
          )}
        </div>

        {/* 双栏主体：左侧结果列表 + 右侧 300px 预览 */}
        <div className={styles.mainBody}>
          <div
            ref={listRef}
            className={styles.results}
            role={rows.length > 0 ? "listbox" : undefined}
            aria-label={rows.length > 0 ? "检索与命令结果" : undefined}
          >
            {error && <p className={styles.hint} role="status">{error}</p>}
            {showClearFilters ? (
              <EmptyState className={styles.filteredEmpty}>
                {!error && <span>没有匹配的结果</span>}
                <p className={styles.emptyFilterScope}>
                  当前筛选：{searchScope}{activeTags.map((tag) => ` · #${tag}`)}
                </p>
                <Button type="button" size="sm" variant="ghost" ref={clearFiltersRef} onClick={clearFilters}>清除筛选</Button>
              </EmptyState>
            ) : (!error || loading) && rows.length === 0 && (
              <EmptyState>
                {loading
                  ? "检索中…"
                  : effectiveMode === "commands"
                    ? "没有匹配的快捷命令"
                    : !hasSearch
                      ? "输入关键词搜索全文，或点击「快捷命令」执行操作"
                      : "没有匹配的结果"}
              </EmptyState>
            )}
            {rows.map((row, i) => {
                const prevGroup = i > 0 ? rows[i - 1]?.group : null;
                const showGroup = row.group !== prevGroup;
                return (
                  <Fragment key={rowKey(row)}>
                    {showGroup && <p className={styles.groupLabel}>{row.group}</p>}
                    {row.kind === "command" ? (
                      <button
                        type="button"
                        role="option"
                        aria-selected={i === active}
                        className={styles.hit}
                        data-control-kind="card"
                        data-active={String(i === active)}
                        data-testid={`palette-command-${row.command.id}`}
                        onMouseEnter={() => selectHoveredRow(i)}
                        onClick={() => executeRow(row)}
                      >
                        <span className={styles.hitHeader}>
                          <span className={styles.rowIcon} aria-hidden>
                            {row.command.icon}
                          </span>
                          <span className={styles.hitTitleGroup}>
                            <span className={styles.hitTitleText}>
                              {highlight(row.command.label, terms)}
                            </span>
                          </span>
                          {row.command.commandId
                            ? <ShortcutHint commandId={row.command.commandId} />
                            : <span className={styles.cmdHint}>{row.command.hint}</span>}
                        </span>
                      </button>
                    ) : row.kind === "memory" ? (
                      <button type="button" role="option" aria-selected={i === active} className={styles.hit}
                        data-control-kind="card" data-active={String(i === active)}
                        onMouseEnter={() => selectHoveredRow(i)} onClick={() => executeRow(row)}>
                        <span className={styles.hitTitleText}>
                          {highlight(row.memory.content.replace(/\s+/g, " ").slice(0, 110), terms)}
                        </span>
                        {row.memory.tags.length > 0 && <span className={styles.hitSnippet}>{row.memory.tags.map((tag) => "#" + tag).join(" ")}</span>}
                      </button>
                    ) : (
                      <ResultRow
                        hit={row.hit}
                        icon={readPageIcon(nodeMap.get(row.hit.nodeId)?.props)}
                        nodeType={nodeMap.get(row.hit.nodeId)?.type}
                        breadcrumb={buildBreadcrumb(row.hit.nodeId, row.hit.spaceId)}
                        terms={terms}
                        active={i === active}
                        onHover={() => selectHoveredRow(i)}
                        onPick={() => executeRow(row)}
                      />
                    )}
                  </Fragment>
                );
              })}
          </div>

          {previewActive && (
            <aside className={styles.previewPane} aria-label="选中项预览" data-testid="search-preview-pane">
              <div className={styles.previewContent}>
                {!activeRow ? (
                  <p className={styles.previewMuted}>选择左侧结果以预览页面内容或命令说明。</p>
                ) : activeRow.kind === "command" ? (
                  <div className={styles.previewCommandCard}>
                    <span className={styles.previewCommandIcon} aria-hidden>
                      {activeRow.command.icon}
                    </span>
                    <h3 className={styles.previewTitle}>{activeRow.command.label}</h3>
                    <p className={styles.previewCommandHint}>{activeRow.command.hint}</p>
                  </div>
                ) : activeRow.kind === "memory" ? (
                  <>
                    <h3 className={styles.previewTitle}>{MEMORY_GROUP}</h3>
                    <p className={styles.memoryContent}>{highlight(activeRow.memory.content, terms)}</p>
                    {activeRow.memory.tags.length > 0 && (
                      <p className={styles.previewMuted}>{activeRow.memory.tags.map((tag) => "#" + tag).join(" ")}</p>
                    )}
                    <p className={styles.previewMuted}>
                      有效期 {memoryDate.format(new Date(activeRow.memory.validFrom))} 至 {activeRow.memory.validTo
                        ? memoryDate.format(new Date(activeRow.memory.validTo)) : "长期"}
                    </p>
                    <section aria-label="来源出处">
                      <h4 className={styles.previewMuted}>来源出处</h4>
                      <ul>
                        {activeRow.memory.sourceRefs.map((ref) => (
                          <li key={ref} title={ref}>{formatMemorySource(ref, (id) => nodeMap.get(id)?.title).label}</li>
                        ))}
                      </ul>
                    </section>
                  </>
                ) : (
                  <>
                    <div className={styles.previewBreadcrumb}>
                      {buildBreadcrumb(activeRow.hit.nodeId, activeRow.hit.spaceId)}
                    </div>
                    <div className={styles.previewTitleRow}>
                      <span className={styles.previewDocIcon} aria-hidden>
                        {activeIcon || (isCollection ? <TableIcon size={20} /> : <FileDocIcon size={20} />)}
                      </span>
                      <h3 className={styles.previewTitle}>
                        {previewTitle}
                      </h3>
                    </div>

                    {(previewUpdatedAt || activeRow.hit.epistemicTier) && (
                      <div className={styles.previewMetaRow}>
                        {previewUpdatedAt && (
                          <span className={styles.previewMeta}>
                            最近编辑 ·{" "}
                            {formatRelativeTimeZh(previewUpdatedAt)}
                          </span>
                        )}
                        {activeRow.hit.epistemicTier && EPISTEMIC_BADGE_LABEL[activeRow.hit.epistemicTier] && (
                          <span
                            className={styles.epistemicBadge}
                            data-tier={activeRow.hit.epistemicTier}
                          >
                            {EPISTEMIC_BADGE_LABEL[activeRow.hit.epistemicTier]}
                          </span>
                        )}
                      </div>
                    )}

                    {activeRow.hit.staleReason && (
                      <p className={styles.previewStaleNotice}>
                        过期说明：{activeRow.hit.staleReason}
                      </p>
                    )}

                    {hasMatchContext && (
                      <div className={styles.previewSnippetCard}>
                        <span className={styles.previewSnippetLabel}>
                          {headingPath ? highlight(headingPath, terms) : "命中片段"}
                        </span>
                        {snippet && <p className={styles.previewSnippetText}>{highlight(snippet, terms)}</p>}
                      </div>
                    )}

                    {isCollection ? (
                      <>
                        {previewFields && previewFields.tags.length > 0 && (
                          <ul className={styles.previewFields} aria-label="数据库字段">
                            {previewFields.tags.map(({ id, label }) => <li key={id} title={label}>{label}</li>)}
                            {previewFields.remaining > 0 && <li>+{previewFields.remaining}</li>}
                          </ul>
                        )}
                        {collection && collection.records.length > 0 ? (
                          <ul className={styles.previewRecords} aria-label="记录预览">
                            {collection.records.map(({ id, title, summary }) => (
                              <li key={id}>
                                <span title={title}>{title}</span>
                                {summary && <small title={summary}>{summary}</small>}
                              </li>
                            ))}
                          </ul>
                        ) : (
                          <p className={styles.previewMuted}>
                            {collection ? "暂无记录，打开后可新建"
                              : activePreviewEntry?.status === "error" ? "暂无法读取记录预览。"
                              : "正在加载记录预览…"}
                          </p>
                        )}
                      </>
                    ) : activePreviewEntry?.lines.length ? (
                      <div className={styles.previewBlocks}>
                        {activePreviewEntry.lines.map((line, idx) => (
                          <p key={idx} className={styles.previewParagraph}>
                            {highlight(line, terms)}
                          </p>
                        ))}
                      </div>
                    ) : !hasMatchContext ? (
                      <p className={styles.previewMuted}>
                        {!activePreviewEntry ? "正在加载页面预览…"
                          : activePreviewEntry.status === "error"
                          ? "暂无法读取正文预览，按回车直接打开页面。"
                          : "此页面暂无正文预览内容。"}
                      </p>
                    ) : null}

                    {hasMatchContext && !activePreviewEntry && (
                      <p className={styles.previewPending} role="status">正在补充正文…</p>
                    )}

                  </>
                )}
              </div>
              {activeRow && (
                <footer className={styles.previewFooter}>
                  <button type="button" className={styles.previewOpenBtn} onClick={() => executeRow(activeRow)}>
                    <span>{activeRow.kind === "command" ? "执行命令" : activeRow.kind === "memory" ? "在收件箱打开" : isCollection ? "打开数据库" : "打开页面"}</span>
                    <kbd className={styles.footerKbd}>{formatShortcut("Enter")}</kbd>
                  </button>
                </footer>
              )}
            </aside>
          )}
        </div>

        {/* 底部 36px 跨平台快捷键提示栏 */}
        <footer className={styles.footerBar} aria-label="快捷键提示">
          <span className={styles.footerItem}>
            <kbd className={styles.footerKbd}>↑↓</kbd>
            <span>选择</span>
          </span>
          <span className={styles.footerDot} aria-hidden>·</span>
          <span className={styles.footerItem}>
            <kbd className={styles.footerKbd}>{formatShortcut("Enter")}</kbd>
            <span>打开</span>
          </span>
          <span className={styles.footerDot} aria-hidden>·</span>
          <span className={styles.footerItem}>
            <kbd className={styles.footerKbd}>Tab</kbd>
            <span>切换筛选</span>
          </span>
          <span className={styles.footerDot} aria-hidden>·</span>
          <span className={styles.footerItem}>
            <kbd className={styles.footerKbd}>{formatShortcut("Esc")}</kbd>
            <span>关闭</span>
          </span>
          {searchEngine && (
            <span className={styles.footerEngine} data-testid="search-engine-indicator">
              {searchEngine === "bm25+vector-rrf" || searchEngine === "trgm+vector-rrf"
                ? "混合语义检索 (RRF)"
                : searchEngine === "bm25"
                  ? "BM25 检索"
                  : searchEngine === "vector"
                    ? "语义检索"
                    : "关键词检索"}
            </span>
          )}
        </footer>
      </div>
    </ModalShell>
  );
}

function SearchIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden>
      <circle cx="11" cy="11" r="7" />
      <line x1="16.5" y1="16.5" x2="21" y2="21" />
    </svg>
  );
}

function ClearIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden>
      <line x1="4" y1="4" x2="12" y2="12" />
      <line x1="12" y1="4" x2="4" y2="12" />
    </svg>
  );
}

function SplitPaneIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <rect x="2" y="2.5" width="12" height="11" rx="1.5" />
      <line x1="9.5" y1="2.5" x2="9.5" y2="13.5" />
    </svg>
  );
}

function asRecord(val: unknown): Record<string, unknown> | null {
  return val && typeof val === "object" && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null;
}

function tryParseJson(val: unknown): unknown {
  if (typeof val !== "string") return val;
  const trimmed = val.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return val;
  try {
    return JSON.parse(trimmed);
  } catch {
    return val;
  }
}

function collectInlineText(node: unknown): string {
  if (typeof node === "string") return node;
  if (Array.isArray(node)) return node.map(collectInlineText).join("");
  const rec = asRecord(node);
  if (!rec) return "";
  if (typeof rec.text === "string") return rec.text;
  if (rec.type === "hardBreak") return " ";
  if (Array.isArray(rec.content)) {
    return rec.content.map(collectInlineText).join("");
  }
  if (typeof rec.label === "string") return rec.label;
  return "";
}

function collectProseMirrorLines(doc: unknown, out: string[], limit: number) {
  if (out.length >= limit) return;
  const parsed = tryParseJson(doc);
  if (Array.isArray(parsed)) {
    for (const item of parsed) {
      collectProseMirrorLines(item, out, limit);
      if (out.length >= limit) break;
    }
    return;
  }
  const rec = asRecord(parsed);
  if (!rec) return;

  const containerTypes = new Set([
    "doc",
    "bulletList",
    "orderedList",
    "taskList",
    "listItem",
    "taskItem",
    "blockquote",
    "callout",
    "toggle",
    "table",
    "tableRow",
    "tableCell",
  ]);
  const nodeType = typeof rec.type === "string" ? rec.type : "";
  if (containerTypes.has(nodeType) && Array.isArray(rec.content)) {
    for (const child of rec.content) {
      collectProseMirrorLines(child, out, limit);
      if (out.length >= limit) break;
    }
    return;
  }

  const text = collectInlineText(rec).replace(/\s+/g, " ").trim();
  if (text) out.push(text);
}

function latestUpdatedAt(...values: unknown[]): string {
  let latest = -Infinity;
  for (const value of values) {
    if (typeof value !== "string") continue;
    const time = Date.parse(value);
    if (time > latest) latest = time;
  }
  return Number.isFinite(latest) ? new Date(latest).toISOString() : "";
}

/** 从 node.get 返回值中提取前 5 段纯文本预览（兼容块数组、ProseMirror JSON 与 Markdown 文本） */
function extractPreviewFromNodeGet(
  raw: unknown,
  fallbackTitle: string,
): { title: string; updatedAt: string; lines: string[] } {
  const root = asRecord(raw);
  const nodeObj = asRecord(root?.node) ?? root;
  const title =
    (typeof nodeObj?.title === "string" && nodeObj.title) ||
    (typeof root?.title === "string" && root.title) ||
    fallbackTitle;
  const updatedAt = latestUpdatedAt(nodeObj?.updatedAt) || latestUpdatedAt(root?.updatedAt);

  const rawLines: string[] = [];
  const MAX_LINES = 6;

  // 1. 尝试块数组（blocks / docBlocks）
  const blockArrays = [root?.blocks, root?.docBlocks, nodeObj?.blocks, nodeObj?.docBlocks];
  for (const arr of blockArrays) {
    if (!Array.isArray(arr) || rawLines.length >= MAX_LINES) continue;
    for (const item of arr) {
      if (rawLines.length >= MAX_LINES) break;
      const b = asRecord(item);
      if (!b) continue;
      const direct =
        (typeof b.plainText === "string" && b.plainText) ||
        (typeof b.preview === "string" && b.preview) ||
        (typeof b.text === "string" && b.text) ||
        (typeof b.markdown === "string" && b.markdown) ||
        "";
      const text = (direct || collectInlineText(b.content) || collectInlineText(b.props))
        .replace(/\s+/g, " ")
        .trim();
      if (text) rawLines.push(text);
    }
  }

  // 2. 尝试 node.get 块树（无纯文本投影的缓存）及 ProseMirror JSON 文档
  if (rawLines.length === 0) {
    const tree = asRecord(root?.doc);
    const blocks = asRecord(tree?.blocks);
    if (!root?.text && blocks && Array.isArray(tree?.root)) {
      const seen = new Set<string>();
      const visit = (ids: unknown[]) => {
        for (const id of ids) {
          if (rawLines.length >= MAX_LINES) return;
          if (typeof id !== "string" || seen.has(id)) continue;
          seen.add(id);
          const block = asRecord(blocks[id]);
          const text = collectInlineText(block?.content).replace(/\s+/g, " ").trim();
          if (text) rawLines.push(text);
          if (Array.isArray(block?.children)) visit(block.children);
        }
      };
      visit(tree.root);
    }
  }
  if (rawLines.length === 0) {
    const pmCandidates = [
      root?.doc,
      root?.content,
      root?.docJson,
      root?.document,
      nodeObj?.doc,
      nodeObj?.content,
      nodeObj?.docJson,
      nodeObj?.document,
    ];
    for (const candidate of pmCandidates) {
      if (!candidate || rawLines.length >= MAX_LINES) continue;
      collectProseMirrorLines(candidate, rawLines, MAX_LINES);
      if (rawLines.length > 0) break;
    }
  }

  // 3. 尝试纯文本 / Markdown 字符串
  if (rawLines.length === 0) {
    const textCandidates = [
      root?.markdown,
      root?.plainText,
      root?.text,
      root?.body,
      nodeObj?.markdown,
      nodeObj?.plainText,
      nodeObj?.body,
    ];
    for (const candidate of textCandidates) {
      if (typeof candidate !== "string" || !candidate.trim()) continue;
      const split = candidate
        .split(/\r?\n/)
        .map((line) => line.replace(/^#{1,6}\s+|^[-*+]\s+|^>\s+/, "").trim())
        .filter(Boolean);
      rawLines.push(...split.slice(0, MAX_LINES));
      break;
    }
  }

  const lines: string[] = [];
  for (const line of rawLines) {
    if (lines.length === 0 && line === title) continue;
    const clipped = line.length > 140 ? `${line.slice(0, 140)}…` : line;
    if (lines.at(-1) !== clipped) lines.push(clipped);
    if (lines.length >= 5) break;
  }

  return { title, updatedAt, lines };
}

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
    out.push(
      <mark key={i} className={styles.mark}>
        {text.slice(from, to)}
      </mark>,
    );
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
      data-control-kind="card"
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
        <span className={styles.hitTitleGroup}>
          <span className={styles.hitTitleText}>{highlight(hit.title || "无标题", terms)}</span>
          {breadcrumb && <span className={styles.hitBreadcrumb}>— {breadcrumb}</span>}
        </span>
        {hit.epistemicTier && EPISTEMIC_BADGE_LABEL[hit.epistemicTier] && (
          <span
            className={styles.epistemicBadge}
            data-tier={hit.epistemicTier}
            data-testid={`search-epistemic-${hit.epistemicTier}`}
            title={
              hit.epistemicTier === "stale" && hit.staleReason
                ? hit.staleReason
                : undefined
            }
          >
            {EPISTEMIC_BADGE_LABEL[hit.epistemicTier]}
          </span>
        )}
        {hit.matchSource === "semantic" && (
          <span className={styles.semanticBadge} data-testid="search-semantic-badge">
            语义
          </span>
        )}
        {hit.matchSource === "hybrid" && (
          <span className={styles.semanticBadge} data-testid="search-hybrid-badge">
            混合
          </span>
        )}
        {hit.matchIn === "body" && <span className={styles.badge}>正文</span>}
        {relTime && <span className={styles.hitTime}>{relTime}</span>}
      </span>
      {hit.matchedHeadingPath && (
        <span className={styles.hitHeadingPath} data-testid="search-heading-path">
          § {hit.matchedHeadingPath}
        </span>
      )}
      {hit.snippet && <span className={styles.hitSnippet}>{highlight(hit.snippet, terms)}</span>}
    </button>
  );
}
