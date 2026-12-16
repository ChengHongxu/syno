import { MAX_TAGS, parseTagQuery, resolveTagColor, tagColorStyle } from "../../lib/tags.ts";
import { useWorkspaceTags } from "../../lib/useWorkspaceTags.ts";
import { formatMemorySource, type MemoryItem } from "../../proposals/memory-inbox.ts";
import { Button, EmptyState, ModalShell } from "@syno/ui";
import { Fragment, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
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
import {
  buildLocalSearchIndex,
  groupRecentEdits,
  mergeSearchHits,
  searchLocalTitles,
  type FilterMode,
  type Hit,
  type PaletteNodeInfo,
} from "./local-search.ts";
import styles from "./SearchPalette.module.css";

export type { FilterMode, PaletteNodeInfo } from "./local-search.ts";

const EPISTEMIC_BADGE_LABEL: Partial<Record<NonNullable<Hit["epistemicTier"]>, string>> = {
  verified: "已验证",
  reviewed: "已复核",
  agent_unreviewed: "Agent 草稿",
  stale: "已过期",
};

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
  defaultTags?: string[];
}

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
  return "hit:" + row.hit.nodeId;
}

interface RemoteSearch {
  token: string;
  query: string;
  filters: { spaceId?: string; tags?: string[]; tagMatch?: "all" };
  mode: FilterMode;
  verifiedOnly: boolean;
  hasSearch: boolean;
}

interface RemoteResults {
  request: RemoteSearch;
  pending: number;
  hits?: Hit[];
  memories?: MemoryItem[];
  engine?: string;
  error?: string;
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
  const { tags: workspaceTags, colors } = useWorkspaceTags(open ? token : null);
  const [filterMode, setFilterMode] = useState<FilterMode>(initialFilterMode);
  const [selectedSpaceId, setSelectedSpaceId] = useState<string | null>(null);
  const [verifiedOnly, setVerifiedOnly] = useState(false);
  const [recentResponse, setRecentResponse] = useState<{ token: string; nodes: PaletteNodeInfo[] }>();
  const [remote, setRemote] = useState<RemoteResults>();
  const [activeKey, setActiveKey] = useState<string | null>(null);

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
      setFilterMode(initialFilterMode);
      setSelectedSpaceId(null);
      setVerifiedOnly(false);
      if (typeof window !== "undefined") {
        setCanShowPreview(window.innerWidth >= 840);
        setPreviewEnabled(window.innerWidth >= 960);
      }
    }
  }

  const inputRef = useRef<HTMLInputElement>(null);
  const clearFiltersRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const filterBarRef = useRef<HTMLDivElement>(null);
  const listId = useId();
  const keyboardNavigation = useRef(false);
  const cacheAccess = getCacheAccess(token);
  const previewCache = useMemo(() => new Map<string, PreviewCacheEntry>(), [token, authEpoch]);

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
    keyboardNavigation.current = false;
    const frame = window.requestAnimationFrame(() => inputRef.current?.focus());
    return () => window.cancelAnimationFrame(frame);
  }, [open, openSeq, initialFilterMode]);

  useEffect(() => {
    if (!open || nodes.length) return;
    let cancelled = false;
    void callOp<{ nodes: PaletteNodeInfo[] }>(
      "node.list",
      { limit: 50, sortBy: "updatedAt", excludeTypes: ["record"] },
      token,
    ).then((result) => {
      if (!cancelled) setRecentResponse({ token, nodes: result.nodes });
    }, () => {
      if (!cancelled) setRecentResponse(undefined);
    });
    return () => { cancelled = true; };
  }, [open, token, nodes.length]);

  const rawTrimmed = query.trim();
  const isCommandPrefix = rawTrimmed.startsWith(">");
  const effectiveMode = isCommandPrefix ? "commands" : filterMode;
  const parsed = useMemo(() => parseTagQuery(rawTrimmed), [rawTrimmed]);
  const effectiveQuery = effectiveMode === "commands"
    ? (isCommandPrefix ? rawTrimmed.slice(1).trim() : rawTrimmed)
    : parsed.text;
  const activeTags = useMemo(() => [...new Set([...parsed.tags, ...selectedTags])], [parsed.tags, selectedTags]);
  const hasSearch = Boolean(effectiveQuery || activeTags.length);
  const hasFilters = effectiveMode !== "commands" && (selectedSpaceId || activeTags.length || verifiedOnly || effectiveMode === "title");
  const spaceScope = selectedSpaceId ? spaceNameMap.get(selectedSpaceId) ?? "所选空间" : "全部空间";
  const searchScope = [spaceScope, effectiveMode === "title" ? "仅标题" : "全文", ...(verifiedOnly ? ["已验证"] : [])].join(" · ");
  const tooManyTags = effectiveMode !== "commands" && activeTags.length > MAX_TAGS;
  const localNodes = !nodes.length && recentResponse?.token === token ? recentResponse.nodes : nodes;
  const nodeMap = useMemo(() => new Map(localNodes.map((node) => [node.id, node])), [localNodes]);
  const index = useMemo(() => buildLocalSearchIndex(localNodes, spaces), [localNodes, spaces]);
  const tags = useMemo(() => [...new Set([...workspaceTags.map(({ tag }) => tag), ...index.tags, ...activeTags])],
    [workspaceTags, index, activeTags]);
  const filters = useMemo(() => ({ mode: effectiveMode, spaceId: selectedSpaceId, tags: activeTags, verifiedOnly }),
    [effectiveMode, selectedSpaceId, activeTags, verifiedOnly]);
  const localHits = useMemo(() => open && !tooManyTags ? searchLocalTitles(index, effectiveQuery, filters) : [],
    [open, tooManyTags, index, effectiveQuery, filters]);
  const recents = useMemo(() => open && !hasSearch ? groupRecentEdits(index, filters, new Date()) : [],
    [open, openSeq, hasSearch, index, filters]);

  const request = useMemo<RemoteSearch | null>(() => {
    if (!open || tooManyTags || effectiveMode === "commands" || (!hasSearch && effectiveMode === "title")) return null;
    return {
      token,
      query: effectiveQuery,
      mode: effectiveMode,
      verifiedOnly,
      hasSearch,
      filters: {
        ...(selectedSpaceId ? { spaceId: selectedSpaceId } : {}),
        ...(activeTags.length ? { tags: activeTags, tagMatch: "all" } : {}),
      },
    };
  }, [open, openSeq, token, tooManyTags, effectiveQuery, effectiveMode, hasSearch, activeTags, selectedSpaceId, verifiedOnly]);
  const currentRemote = remote?.request === request ? remote : undefined;
  const remoteHits = currentRemote?.hits;
  const loading = request !== null && currentRemote?.pending !== 0;
  const error = tooManyTags ? `最多可按 ${MAX_TAGS} 个标签筛选` : currentRemote?.error;
  const searchEngine = effectiveQuery && currentRemote?.engine;

  useEffect(() => {
    if (!request) return;
    let cancelled = false;
    const { query, mode, filters, token, verifiedOnly, hasSearch } = request;
    const pending = Number(hasSearch) + Number(mode === "all");
    const searchRequest = request;
    function publish(patch: Pick<RemoteResults, "hits" | "memories" | "engine" | "error">) {
      if (cancelled) return;
      setRemote((previous) => {
        const current = previous?.request === searchRequest ? previous : { request: searchRequest, pending };
        return {
          ...current,
          ...patch,
          pending: current.pending - 1,
          error: [current.error, patch.error].filter(Boolean).join("，"),
        };
      });
    }
    const timer = window.setTimeout(() => {
      if (hasSearch) void callOp<{ hits: Hit[]; engine?: string }>("search", {
        query: query.slice(0, 200),
        limit: 14,
        mode: mode === "title" ? "keyword" : "hybrid",
        ...filters,
        ...(verifiedOnly ? { minTrustTier: "verified" as const } : {}),
      }, token).then(publish, () => publish({ error: "文档检索失败" }));

      if (mode === "all") void callOp<{ memories: MemoryItem[] }>("memory.list", {
        status: "active", limit: 8, ...filters,
        ...(query ? { query: query.slice(0, 200) } : {}),
      }, token).then(publish, () => publish({ error: "记忆检索失败" }));
    }, 180);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [request]);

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

    for (const { label, hits } of recents) {
      for (const hit of hits) out.push({ kind: "hit", group: label, hit });
    }
    const { titles, bodies } = mergeSearchHits(localHits, remoteHits ?? [], effectiveMode);
    for (const hit of titles) {
      out.push({ kind: "hit", group: effectiveQuery ? "标题命中" : "标签匹配", hit });
    }
    if (effectiveMode === "all") {
      if (!activeTags.length && hasSearch) addCommands(matchedCommands);
      for (const hit of bodies) out.push({ kind: "hit", group: "正文命中", hit });
      for (const memory of currentRemote?.memories ?? []) out.push({ kind: "memory", group: MEMORY_GROUP, memory });
      if (!hasSearch) addCommands(matchedCommands);
    }
    return out;
  }, [effectiveMode, effectiveQuery, hasSearch, recents, localHits, remoteHits, currentRemote?.memories, activeTags.length, matchedCommands]);

  const showClearFilters = rows.length === 0 && !loading && hasFilters;
  const active = Math.max(0, rows.findIndex((row) => rowKey(row) === activeKey));
  const activeRow = rows[active] ?? null;
  const activeRowKey = activeRow && rowKey(activeRow);
  useEffect(() => {
    if (activeKey !== activeRowKey) setActiveKey(activeRowKey);
  }, [activeKey, activeRowKey]);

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
      return next;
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
    clearTagFilters();
  }

  function closeFilterPopover() {
    const filterBar = filterBarRef.current;
    if (!filterBar) return false;
    const popover = filterBar.querySelector<HTMLElement>("[popover]:popover-open");
    if (!popover) return false;
    popover.hidePopover();
    filterBar.querySelector<HTMLButtonElement>(`button[popovertarget="${CSS.escape(popover.id)}"]`)?.focus({ preventScroll: true });
    return true;
  }

  function onKeyDown(e: React.KeyboardEvent) {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    const target = e.target as HTMLElement | null;
    const isInput = target === inputRef.current;

    if (e.key === "Escape") {
      if (closeFilterPopover()) e.preventDefault();
      return;
    }
    if (isInput && e.altKey && e.key === "ArrowDown") {
      e.preventDefault();
      filterBarRef.current?.querySelector<HTMLButtonElement>('[aria-selected="true"]')?.focus();
      return;
    }
    if (e.key === "Tab" && isInput) {
      e.preventDefault();
      cycleFilterMode(e.shiftKey ? -1 : 1);
      return;
    }
    if (!isInput && target !== clearFiltersRef.current) return;

    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      keyboardNavigation.current = true;
      const delta = e.key === "ArrowDown" ? 1 : -1;
      if (rows.length > 0) setActiveKey(rowKey(rows[(active + delta + rows.length) % rows.length]!));
      else if (delta === 1 && isInput) clearFiltersRef.current?.focus();
      else if (delta === -1 && !isInput) inputRef.current?.focus();
    } else if (e.key === "Enter" && isInput && activeRow) {
      e.preventDefault();
      executeRow(activeRow);
    }
  }

  function selectHoveredRow(key: string) {
    keyboardNavigation.current = false;
    setActiveKey(key);
  }

  useEffect(() => {
    const list = listRef.current;
    if (!list) return;
    if (active === 0) list.scrollTop = 0;
    else list.querySelector<HTMLElement>('[data-active="true"]')?.scrollIntoView({ block: "nearest" });
  }, [active, activeRowKey]);

  useLayoutEffect(() => {
    if (!remoteHits || !keyboardNavigation.current) return;
    listRef.current?.querySelector<HTMLElement>('[data-active="true"]')?.scrollIntoView({ block: "nearest" });
  }, [remoteHits]);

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
      onClose={() => {
        if (!closeFilterPopover()) onClose();
      }}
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
            onChange={(e) => {
              setQuery(e.target.value);
              setActiveKey(null);
            }}
            placeholder="搜索文档、块、命令…"
            role="combobox"
            aria-label="搜索或输入命令"
            aria-autocomplete="list"
            aria-expanded={rows.length > 0}
            aria-controls={listId}
            aria-activedescendant={activeRowKey ? `${listId}-${activeRowKey}` : undefined}
            aria-keyshortcuts="Alt+ArrowDown"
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
                setActiveKey(null);
                inputRef.current?.focus();
              }}
            >
              <ClearIcon />
            </button>
          )}
          <kbd className={styles.esc}>{formatShortcut("Esc")}</kbd>
        </div>

        <div className={styles.filterBar} ref={filterBarRef}>
          <div
            className={styles.modeTabs}
            data-testid="search-filter-chips"
            role="tablist"
            aria-label="检索范围"
            onKeyDown={(event) => {
              if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
              event.preventDefault();
              const next = cycleFilterMode(event.key === "ArrowRight" ? 1 : -1);
              event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')[FILTER_MODES.indexOf(next)]?.focus();
            }}
          >
            {([
              ["all", "全部"],
              ["title", "仅标题"],
              ["commands", "快捷命令"],
            ] as const).map(([key, label]) => (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={effectiveMode === key}
                tabIndex={effectiveMode === key ? 0 : -1}
                className={styles.filterButton}
                data-testid={`search-chip-${key}`}
                onClick={() => {
                  if (isCommandPrefix && key !== "commands") setQuery(effectiveQuery);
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
              {spaces && spaces.length > 1 && (
                <FilterPopover label="按空间筛选" value={spaceScope} testId="search-filter-space">
                  {[{ id: null, name: "全部空间" }, ...spaces].map(({ id, name }) => (
                    <button
                      type="button"
                      key={id ?? "all"}
                      className={styles.filterOption}
                      aria-pressed={selectedSpaceId === id}
                      onClick={(event) => {
                        event.currentTarget.closest<HTMLElement>("[popover]")?.hidePopover();
                        setSelectedSpaceId(id);
                        inputRef.current?.focus();
                      }}
                    >
                      {name}
                    </button>
                  ))}
                </FilterPopover>
              )}
              {tags.length > 0 && (
                <div className={styles.tagControl}>
                  <FilterPopover label="按标签筛选" value="# 标签" count={activeTags.length} testId="search-filter-tags">
                    {tags.map((tag) => {
                      const color = resolveTagColor(tag, colors);
                      return <label key={tag} className={styles.filterOption}>
                        <input
                          type="checkbox"
                          checked={activeTags.includes(tag)}
                          disabled={parsed.tags.includes(tag) || (!activeTags.includes(tag) && activeTags.length >= MAX_TAGS)}
                          onChange={(event) => {
                            const checked = event.target.checked;
                            setSelectedTags((current) => checked ? [...current, tag] : current.filter((value) => value !== tag));
                          }}
                        />
                        <span className={styles.tagChip} data-color={color} style={tagColorStyle(color)}>#{tag}</span>
                      </label>;
                    })}
                  </FilterPopover>
                  {activeTags.length > 0 && (
                    <button
                      type="button"
                      className={`${styles.filterButton} ${styles.clearTags}`}
                      aria-label="清除标签"
                      title={activeTags.map((tag) => `#${tag}`).join("、")}
                      onClick={clearTagFilters}
                    >
                      <ClearIcon />
                    </button>
                  )}
                </div>
              )}
              <button
                type="button"
                className={`${styles.filterButton} ${styles.verifiedButton}`}
                aria-label="仅看已验证"
                aria-pressed={verifiedOnly}
                data-testid="search-chip-verified"
                onClick={() => {
                  setVerifiedOnly((v) => !v);
                  inputRef.current?.focus();
                }}
              >
                已验证
              </button>
            </>
          )}

          {canShowPreview && (
            <button
              type="button"
              className={`${styles.filterButton} ${styles.previewToggleBtn}`}
              aria-label="预览"
              title="预览"
              aria-pressed={previewEnabled}
              data-testid="search-preview-toggle"
              onClick={() => {
                setPreviewEnabled((v) => !v);
                inputRef.current?.focus();
              }}
            >
              <SplitPaneIcon />
            </button>
          )}
        </div>

        {/* 双栏主体：左侧结果列表 + 右侧 300px 预览 */}
        <div className={styles.mainBody}>
          <div
            ref={listRef}
            id={listId}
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
            ) : rows.length === 0 && (loading ? (
              <Skeleton label="正在补充搜索结果" results />
            ) : !error && (
              <EmptyState>
                {effectiveMode === "commands"
                  ? "没有匹配的快捷命令"
                  : hasSearch ? "没有匹配的结果" : "输入关键词搜索全文，或点击「快捷命令」执行操作"}
              </EmptyState>
            ))}
            {rows.map((row, i) => {
                const prevGroup = i > 0 ? rows[i - 1]?.group : null;
                const showGroup = row.group !== prevGroup;
                const key = rowKey(row);
                const id = `${listId}-${key}`;
                return (
                  <Fragment key={key}>
                    {showGroup && <p className={styles.groupLabel} role="presentation">{row.group}</p>}
                    {row.kind === "command" ? (
                      <button
                        type="button"
                        role="option"
                        id={id}
                        tabIndex={-1}
                        aria-selected={i === active}
                        className={styles.hit}
                        data-control-kind="card"
                        data-active={String(i === active)}
                        data-testid={`palette-command-${row.command.id}`}
                        onMouseMove={() => selectHoveredRow(key)}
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
                      <button type="button" role="option" id={id} tabIndex={-1} aria-selected={i === active} className={styles.hit}
                        data-control-kind="card" data-active={String(i === active)}
                        onMouseMove={() => selectHoveredRow(key)} onClick={() => executeRow(row)}>
                        <span className={styles.hitTitleText}>
                          {highlight(row.memory.content.replace(/\s+/g, " ").slice(0, 110), terms)}
                        </span>
                        {row.memory.tags.length > 0 && <span className={styles.hitSnippet}>{row.memory.tags.map((tag) => "#" + tag).join(" ")}</span>}
                      </button>
                    ) : (
                      <ResultRow
                        id={id}
                        hit={row.hit}
                        icon={readPageIcon(nodeMap.get(row.hit.nodeId)?.props)}
                        nodeType={nodeMap.get(row.hit.nodeId)?.type}
                        breadcrumb={buildBreadcrumb(row.hit.nodeId, row.hit.spaceId)}
                        terms={terms}
                        active={i === active}
                        onHover={() => selectHoveredRow(key)}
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
                        ) : activePreviewEntry ? (
                          <p className={styles.previewMuted}>
                            {collection ? "暂无记录，打开后可新建" : "暂无法读取记录预览。"}
                          </p>
                        ) : <Skeleton label="正在加载记录预览" />}
                      </>
                    ) : activePreviewEntry?.lines.length ? (
                      <div className={styles.previewBlocks}>
                        {activePreviewEntry.lines.map((line, idx) => (
                          <p key={idx} className={styles.previewParagraph}>
                            {highlight(line, terms)}
                          </p>
                        ))}
                      </div>
                    ) : !activePreviewEntry ? <Skeleton label="正在加载页面预览" /> : !hasMatchContext && (
                      <p className={styles.previewMuted}>
                        {activePreviewEntry.status === "error"
                          ? "暂无法读取正文预览，按回车直接打开页面。"
                          : "此页面暂无正文预览内容。"}
                      </p>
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
          <span className={styles.footerItem} title="Alt+↓ 聚焦筛选栏">
            <kbd className={styles.footerKbd}>Tab</kbd>
            <span>切换范围</span>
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

function FilterPopover({ label, value, count, testId, children }: {
  label: string;
  value: string;
  count?: number;
  testId: string;
  children: React.ReactNode;
}) {
  const id = useId();
  return (
    <>
      <button
        type="button"
        className={`${styles.filterButton} ${styles.filterTrigger}`}
        popoverTarget={id}
        aria-label={count ? `${label}，已选 ${count} 个` : `${label}，${value}`}
        data-testid={testId}
      >
        <span className={styles.filterValue}>{value}</span>
        {Boolean(count) && <span className={styles.tagCount}>{count}</span>}
        <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden>
          <path d="m4 6 4 4 4-4" />
        </svg>
      </button>
      <div id={id} popover="auto" tabIndex={-1} className={styles.filterPopover} role="group" aria-label={label}>
        {children}
      </div>
    </>
  );
}

function Skeleton({ label, results = false }: { label: string; results?: boolean }) {
  return (
    <div className={results ? `${styles.skeleton} ${styles.skeletonResults}` : styles.skeleton} role="status" aria-label={label}>
      <span aria-hidden />
      <span aria-hidden />
      <span aria-hidden />
    </div>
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

function ResultRow({
  id,
  hit,
  icon,
  nodeType,
  breadcrumb,
  terms,
  active,
  onHover,
  onPick,
}: {
  id: string;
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
      id={id}
      tabIndex={-1}
      aria-selected={active}
      className={styles.hit}
      data-control-kind="card"
      data-active={String(active)}
      data-hit-node-id={hit.nodeId}
      onMouseMove={onHover}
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
          <span className={styles.hitTitleText}>{highlight(hit.title.trim() ? hit.title : "无标题", terms)}</span>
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
