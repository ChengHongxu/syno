import { useState, useEffect, useCallback, useRef, useMemo, lazy, Suspense } from "react";
import { createPortal } from "react-dom";
import type { ComponentType } from "react";
import type { PointerEvent as ReactPointerEvent } from "react";
import { Button, IconButton, Menu, MenuItem, Tag } from "@syno/ui";
import styles from "./Shell.module.css";
import { authHeaders, callOp, getPrincipalId } from "../lib/api.ts";
import { getCachedDocMeta, putCachedDocMeta, readPageStyle, type DocMeta, type PageStyle } from "../lib/doc-cache.ts";
import { onNetworkChange } from "../lib/offline.ts";
import {
  enqueueOfflineItem,
  flushOfflineQueue,
  getRememberedPrincipalId,
  isLikelyNetworkError,
  listOfflineQueue,
  rememberPrincipalId,
  removeOfflineItem,
  retryConflictItems,
  subscribeOfflineQueue,
  type OfflineQueueItem,
} from "../lib/offline-queue.ts";
import {
  XIcon,
  SunIcon,
  MoonIcon,
  ShareIcon,
  StarIcon,
  LockIcon,
  SettingsIcon,
  CommentIcon,
  TableIcon,
  BoltIcon,
  AgentIcon,
  TrashIcon as LucideTrashIcon,
} from "../components/icons.tsx";
import { formatShortcut } from "../lib/shortcuts.ts";
import type { PendingInlineComment } from "./CommentsDrawer.tsx";
import type { CategoryTab as InboxCategoryTab } from "../proposals/ProposalInbox.tsx";
import type { SettingsTab } from "../settings/WorkspaceSettingsModal.tsx";
import type { ShareAnchorRect, ShareModalInitialTab } from "../share/ShareModal.tsx";
import {
  applyThemePref,
  readThemePref,
  resolveEffectiveTheme,
  subscribeSystemTheme,
  type ThemePref,
} from "../lib/theme.ts";
import { readPageFavorite, readPageIcon } from "../lib/page-identity.ts";
import {
  filterNodesBySpace,
  pickDeleteFallbackNode,
  readStoredSpaceId,
  resolveBreadcrumbSpaceName,
  shouldClearActiveNodeOnSpaceSwitch,
  writeStoredSpaceId,
} from "./space-scope.ts";
import type {
  FilterMode as SearchFilterMode,
  PaletteCommand,
} from "../editor/search/SearchPalette.tsx";
import { CAPTURE_PARAM_KEYS, readCaptureParams, type CaptureDraft } from "../capture/capture-blocks.ts";
import { downloadMarkdown, exportMarkdown, importMarkdown, importVault } from "../lib/doc-io.ts";
import type { BlockIdExport, MarkdownWarning } from "@syno/editor";
import type { PresenceEntry } from "../editor/EditorPane.tsx";
import EditorBoundary from "../editor/EditorBoundary.tsx";
import {
  getLoadedEditorPane,
  loadEditorPane,
  type EditorPaneComponent,
} from "../editor/lazyEditorPane.ts";
import { DEFAULT_COLLECTION_FIELDS } from "../editor/collection/defaultSchema.ts";

/* ── 首屏预算：只有用户点出来才出现的面板一律按需加载 ──
 *
 * 收件箱、Agent 主页、权限矩阵、分享、导入导出、Webhook、快速捕获、检索、
 * 审计抽屉和集合视图都不是登录后第一帧要画的东西。静态 import 会让它们
 * 全部挤进入口 chunk；改成 lazy 后入口只剩外壳本身。
 *
 * 代价是第一次打开要等一个小 chunk —— 所以登录后空闲时统一预取一遍
 * （见 useIdlePanelPrefetch），真正点开时通常已经在浏览器缓存里了。
 * 弹层的 Suspense fallback 用 null：它们本来就是「点了才出现」，空一帧不可见；
 * 集合视图例外，给骨架屏。
 */
function lazyPanel<M, P>(load: () => Promise<M>, pick: (m: M) => ComponentType<P>) {
  let pending: Promise<{ default: ComponentType<P> }> | null = null;
  const preload = () => (pending ??= load().then((m) => ({ default: pick(m) })));
  const Comp = lazy(() => preload().catch((e: unknown) => { pending = null; throw e; }));
  return Object.assign(Comp, { preload });
}

const QuickCapture = lazyPanel(() => import("../capture/QuickCapture.tsx"), (m) => m.default);
const SearchPalette = lazyPanel(() => import("../editor/search/SearchPalette.tsx"), (m) => m.default);
const CollectionPane = lazyPanel(() => import("../editor/collection/CollectionPane.tsx"), (m) => m.default);
const RecordFullPage = lazyPanel(() => import("../editor/collection/RecordFullPage.tsx"), (m) => m.default);
const AuditPanel = lazyPanel(() => import("./AuditPanel.tsx"), (m) => m.default);
const CommentsDrawer = lazyPanel(() => import("./CommentsDrawer.tsx"), (m) => m.default);
const RevisionHistoryDrawer = lazyPanel(() => import("./RevisionHistoryDrawer.tsx"), (m) => m.default);
const ProposalInbox = lazyPanel(() => import("../proposals/ProposalInbox.tsx"), (m) => m.default);
const NodePermissionsModal = lazyPanel(() => import("../permissions/NodePermissionsModal.tsx"), (m) => m.NodePermissionsModal);
const ShareModal = lazyPanel(() => import("../share/ShareModal.tsx"), (m) => m.ShareModal);
const WorkspaceSettingsModal = lazyPanel(() => import("../settings/WorkspaceSettingsModal.tsx"), (m) => m.default);
const HomePane = lazyPanel(() => import("./HomePane.tsx"), (m) => m.default);
const TrashModal = lazyPanel(() => import("./TrashModal.tsx"), (m) => m.default);
const MoveNodeModal = lazyPanel(() => import("./MoveNodeModal.tsx"), (m) => m.default);
const PageOverflowMenu = lazyPanel(() => import("./PageOverflowMenu.tsx"), (m) => m.PageOverflowMenu);
const SinglePageExportModal = lazyPanel(() => import("./SinglePageExportModal.tsx"), (m) => m.SinglePageExportModal);
const WorkspaceAccountMenu = lazyPanel(() => import("./WorkspaceAccountMenu.tsx"), (m) => m.default);
const AgentQuickStartModal = lazyPanel(() => import("../agents/AgentQuickStartModal.tsx"), (m) => m.default);
const AgentTaskDispatchModal = lazyPanel(() => import("../agents/AgentTaskDispatchModal.tsx"), (m) => m.default);

/** 预取顺序 = 被点开的概率：首页、检索、集合、捕获最常用，工作区设置与回收站按需最后预取 */
const PANEL_PRELOADS: Array<() => Promise<unknown>> = [
  HomePane.preload,
  SearchPalette.preload,
  CollectionPane.preload,
  RecordFullPage.preload,
  QuickCapture.preload,
  ProposalInbox.preload,
  AuditPanel.preload,
  CommentsDrawer.preload,
  RevisionHistoryDrawer.preload,
  ShareModal.preload,
  NodePermissionsModal.preload,
  WorkspaceSettingsModal.preload,
  TrashModal.preload,
  MoveNodeModal.preload,
  PageOverflowMenu.preload,
  SinglePageExportModal.preload,
  WorkspaceAccountMenu.preload,
];

/**
 * 空闲时逐个预取面板 chunk。一次只取一个、每个之间再让一次空闲，
 * 不和编辑器 chunk、节点列表请求抢带宽；省流量模式下不预取。
 */
function useIdlePanelPrefetch(): void {
  useEffect(() => {
    const conn = (navigator as unknown as { connection?: { saveData?: boolean } }).connection;
    if (conn?.saveData) return;
    let cancelled = false;
    let i = 0;
    let handle: number | undefined;
    const ric = (window as unknown as { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number }).requestIdleCallback;
    const schedule = (fn: () => void, first: boolean) => {
      handle = ric ? ric(fn, { timeout: first ? 4000 : 2000 }) : window.setTimeout(fn, first ? 1500 : 200);
    };
    const step = () => {
      if (cancelled || i >= PANEL_PRELOADS.length) return;
      const load = PANEL_PRELOADS[i++]!;
      void load().catch(() => {}).finally(() => { if (!cancelled) schedule(step, false); });
    };
    schedule(step, true);
    return () => {
      cancelled = true;
      if (handle === undefined) return;
      if (ric) window.cancelIdleCallback?.(handle);
      else window.clearTimeout(handle);
    };
  }, []);
}

/** 编辑器组件本身；模块还没到手时返回 null，由调用方显示骨架屏 */
function useEditorPaneComponent(): EditorPaneComponent | null {
  const [Comp, setComp] = useState<EditorPaneComponent | null>(() => getLoadedEditorPane());
  useEffect(() => {
    if (Comp) return;
    let cancelled = false;
    // 加载失败保持骨架屏，不把整个外壳拖垮；下一次打开会重试。
    loadEditorPane()
      .then((c) => { if (!cancelled) setComp(() => c); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [Comp]);
  return Comp;
}

/** 空闲时预取编辑器 chunk。浏览器缓存命中后，打开文档不必再等下载与解析 */
function useIdleEditorPrefetch(): void {
  useEffect(() => {
    let cancelled = false;
    let timer: number | undefined;
    const run = () => {
      if (cancelled) return;
      // 失败就当作没预取过：真正打开时 useEditorPaneComponent 会再试一次，
      // 这里吞掉错误，否则会变成未处理的 rejection
      void loadEditorPane().catch(() => {});
    };
    // requestIdleCallback 在 Safari 上缺席，退化成短 timeout：
    // 目的只是「别抢首帧」，不是精确的空闲判定
    const ric = (window as unknown as { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number }).requestIdleCallback;
    if (ric) {
      const handle = ric(run, { timeout: 3000 });
      return () => {
        cancelled = true;
        window.cancelIdleCallback?.(handle);
      };
    }
    timer = window.setTimeout(run, 1200);
    return () => {
      cancelled = true;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, []);
}

interface NavNode {
  id: string;
  spaceId?: string;
  title: string;
  type?: string;
  parentId?: string | null;
  reviewState?: string;
  excerpt?: string;
  props?: Record<string, unknown>;
  updatedAt?: string;
}

/** 将 ISO 时间格式化为中文简洁相对时间（不含「编辑」前缀/后缀，便于顶栏与页脚复用） */
function formatEditedRelative(iso?: string): string {
  if (!iso) return "";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return "刚刚";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour} 小时前`;
  const d = new Date(ts);
  const now = new Date();
  if (d.getFullYear() === now.getFullYear()) {
    return `${d.getMonth() + 1}月${d.getDate()}日`;
  }
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`;
}

function formatEditedFull(iso?: string): string {
  if (!iso) return "";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "";
  return new Date(ts).toLocaleString("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

interface SpaceRow {
  id: string;
  name: string;
}

interface Props {
  token: string;
  onLogout: () => void;
}

/** 顶栏下方的提示：一句结论，必要时附逐条明细和修改建议 */
interface Notice {
  title: string;
  items?: string[];
  hint?: string;
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** 提示里最多列这么多条明细，其余合并成「等 N 项」 */
const NOTICE_ITEMS = 8;

function capItems(items: string[]): string[] {
  if (items.length <= NOTICE_ITEMS) return items;
  return [...items.slice(0, NOTICE_ITEMS), `……等共 ${items.length} 项`];
}

/** 一条降级说明：现象（次数）：样例 —— 怎么改 */
function describeWarning(w: MarkdownWarning): string {
  const count = w.count > 1 ? `（${w.count} 处）` : "";
  const sample = w.sample ? `，如「${w.sample}」` : "";
  return `${w.message}${count}${sample}。${w.hint}`;
}

/** node.list 单页上限。侧栏翻页取全，见 refreshNodes */
const NODE_PAGE = 200;
/** 侧栏渐进披露阈值：超大工作区默认只展开前 15 项根页面 / 子页面 */
const SIDEBAR_ROOT_LIMIT = 15;
const SIDEBAR_CHILD_LIMIT = 15;

/** 从地址栏读取当前打开的节点 ID（支持 ?n=<id> 与 /p/<id> 内部链接） */
function readUrlNodeId(): string | null {
  const q = new URLSearchParams(window.location.search).get("n")?.trim();
  if (q) return q;
  if (window.location.pathname.startsWith("/p/")) {
    const seg = window.location.pathname.slice(3).split("/")[0]?.trim();
    if (seg) return seg;
  }
  return null;
}

/** 将活动节点 ID 同步到地址栏，保证浏览器刷新、前进/后退保持在当前文档或集合 */
function syncUrlNodeId(nodeId: string | null, mode: "push" | "replace" = "push"): void {
  const url = new URL(window.location.href);
  if (url.pathname.startsWith("/p/")) url.pathname = "/";
  if (nodeId) {
    url.searchParams.set("n", nodeId);
  } else {
    url.searchParams.delete("n");
  }
  const next = `${url.pathname}${url.search}${url.hash}`;
  const cur = `${window.location.pathname}${window.location.search}${window.location.hash}`;
  if (next === cur) return;
  if (mode === "replace") window.history.replaceState(null, "", next);
  else window.history.pushState(null, "", next);
}

/** 窄屏断点，与 Shell.module.css 末尾的 @media 一致 */
const NARROW = "(max-width: 1023px)";

function useNarrow(): boolean {
  const [narrow, setNarrow] = useState(() => window.matchMedia(NARROW).matches);
  useEffect(() => {
    const mq = window.matchMedia(NARROW);
    const onChange = () => setNarrow(mq.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);
  return narrow;
}

/** 三栏骨架：Rail + Canvas + Panel（互斥抽屉） */
export default function Shell({ token, onLogout }: Props) {
  const narrow = useNarrow();
  useIdleEditorPrefetch();
  useIdlePanelPrefetch();
  const EditorPaneComponent = useEditorPaneComponent();
  const [railCollapsed, setRailCollapsed] = useState(() => localStorage.getItem("syno.railCollapsed") === "true");
  useEffect(() => { localStorage.setItem("syno.railCollapsed", String(railCollapsed)); }, [railCollapsed]);
  const [createOpen, setCreateOpen] = useState(false);
  const createBtnRef = useRef<HTMLButtonElement>(null);
  const createMenuRef = useRef<HTMLDivElement>(null);
  const [createMenuPos, setCreateMenuPos] = useState<{ top: number; left?: number; right?: number } | null>(null);
  const updateCreateMenuPos = useCallback(() => {
    const rect = createBtnRef.current?.getBoundingClientRect();
    if (!rect) return;
    const top = Math.round(rect.bottom + 4);
    if (rect.right >= 160) {
      setCreateMenuPos({ top, right: Math.max(8, Math.round(window.innerWidth - rect.right)) });
    } else {
      setCreateMenuPos({ top, left: Math.max(8, Math.round(rect.left)) });
    }
  }, []);
  // S-06：侧栏宽可拖 270–600，键盘步进 10px，记在 localStorage
  const [railWidth, setRailWidth] = useState<number>(() => {
    const saved = Number(localStorage.getItem(RAIL_WIDTH_KEY));
    return clampRailWidth(saved);
  });
  // 主题偏好。初值从 localStorage 读；首帧的 data-theme 已由 index.html
  // 的内联脚本设过，这里只负责按钮状态与后续切换
  const [themePref, setThemePref] = useState<ThemePref>(() => readThemePref());
  const themePrefRef = useRef(themePref);
  themePrefRef.current = themePref;
  // 跟随系统时，系统切浅/深色要同步移动浏览器状态栏颜色
  useEffect(() => subscribeSystemTheme(() => themePrefRef.current), []);
  // 快速捕获：null 为关闭；对象是预填的草稿（分享进来的标题/链接）
  const [capture, setCapture] = useState<Partial<CaptureDraft> | null>(null);
  const canvasScrollRef = useRef<HTMLDivElement>(null);
  // 窄屏下侧栏不占列，改成浮层抽屉；折叠成 48px 图标条只在宽屏有意义
  const [drawerOpen, setDrawerOpen] = useState(false);
  const collapsed = railCollapsed && !narrow;
  const [rightPanel, setRightPanel] = useState<"audit" | "comments" | "revisions" | null>(null);
  const panelOpen = rightPanel === "audit" || rightPanel === "comments";
  const [activeCommentId, setActiveCommentId] = useState<string | null>(null);
  const [pendingInlineComment, setPendingInlineComment] = useState<PendingInlineComment | null>(null);
  const [openCommentCount, setOpenCommentCount] = useState(0);
  const [removeCommentSignal, setRemoveCommentSignal] = useState<{ commentId: string; seq: number } | null>(null);
  const [focusCommentSignal, setFocusCommentSignal] = useState<{ commentId: string; blockId: string | null; seq: number } | null>(null);
  const [externalTitle, setExternalTitle] = useState<{ title: string; version: number } | null>(null);
  const [autoFocusNodeId, setAutoFocusNodeId] = useState<string | null>(null);
  // 自增信号：右侧面板打开时通知集合视图关掉自己的 Side Peek（D-25）
  const [peekCloseSignal, setPeekCloseSignal] = useState(0);
  const [activeNode, setActiveNode] = useState<NavNode | null>(null);
  const activeNodeIdRef = useRef<string | null>(null);
  activeNodeIdRef.current = activeNode?.id ?? null;
  const [nodes, setNodes] = useState<NavNode[]>([]);
  const [spaces, setSpaces] = useState<SpaceRow[]>([]);
  const [activeSpaceId, setActiveSpaceId] = useState<string | null>(() => readStoredSpaceId());
  const activeSpaceIdRef = useRef<string | null>(activeSpaceId);
  activeSpaceIdRef.current = activeSpaceId;
  useEffect(() => {
    writeStoredSpaceId(activeSpaceId);
  }, [activeSpaceId]);
  const defaultSpaceId = activeSpaceId ?? spaces[0]?.id ?? null;
  const spaceName = useMemo(
    () => spaces.find((s) => s.id === activeSpaceId)?.name ?? spaces[0]?.name ?? "工作空间",
    [spaces, activeSpaceId],
  );
  const [accountMenuOpen, setAccountMenuOpen] = useState(false);
  const workspaceBtnRef = useRef<HTMLButtonElement>(null);
  const [showAllRootPages, setShowAllRootPages] = useState(false);
  useEffect(() => {
    if (collapsed) {
      setAccountMenuOpen(false);
      setCreateOpen(false);
    }
  }, [collapsed]);

  // 新建菜单（Portal）打开时追踪触发器位置，并处理点外关闭 / Escape 关闭
  useEffect(() => {
    if (!createOpen) return;
    updateCreateMenuPos();
    const handlePointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (createMenuRef.current?.contains(target)) return;
      if (createBtnRef.current?.contains(target)) return;
      setCreateOpen(false);
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setCreateOpen(false);
        createBtnRef.current?.focus();
      }
    };
    window.addEventListener("resize", updateCreateMenuPos);
    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown, true);
    return () => {
      window.removeEventListener("resize", updateCreateMenuPos);
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [createOpen, updateCreateMenuPos]);
  const [creating, setCreating] = useState(false);
  const [duplicating, setDuplicating] = useState(false);
  const [liveTitle, setLiveTitle] = useState<string | null>(null);
  const [wordCount, setWordCount] = useState(0);
  const [copiedLink, setCopiedLink] = useState(false);
  const copyTimerRef = useRef<number | undefined>(undefined);
  const [trashOpen, setTrashOpen] = useState(false);
  const [moveTargetNode, setMoveTargetNode] = useState<NavNode | null>(null);
  const [dragNodeId, setDragNodeId] = useState<string | null>(null);
  const dragNodeIdRef = useRef<string | null>(null);
  const [dropTarget, setDropTarget] = useState<{
    nodeId: string;
    zone: "before" | "inside" | "after";
  } | null>(null);
  const [busy, setBusy] = useState<"export" | "import" | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const vaultInputRef = useRef<HTMLInputElement>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchInitialMode, setSearchInitialMode] = useState<SearchFilterMode>("all");
  const [searchOpenSeq, setSearchOpenSeq] = useState(0);
  const openSearchPalette = useCallback((mode: SearchFilterMode = "all") => {
    setSearchInitialMode(mode);
    setSearchOpenSeq((n) => n + 1);
    setSearchOpen(true);
  }, []);
  const toggleSearchPalette = useCallback(
    (mode: SearchFilterMode) => {
      if (searchOpen && searchInitialMode === mode) {
        setSearchOpen(false);
        return;
      }
      openSearchPalette(mode);
    },
    [searchOpen, searchInitialMode, openSearchPalette],
  );
  // 检索面板第一次打开后才挂载，之后常驻（保留它自己的状态与关闭动画）
  const [searchMounted, setSearchMounted] = useState(false);
  useEffect(() => { if (searchOpen) setSearchMounted(true); }, [searchOpen]);
  const [singleExportOpen, setSingleExportOpen] = useState(false);
  const [singleExporting, setSingleExporting] = useState(false);
  const [reviewBusy, setReviewBusy] = useState(false);
  const [showMenu, setShowMenu] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const moreButton = useRef<HTMLButtonElement>(null);
  const commentsButton = useRef<HTMLButtonElement>(null);
  const editedButton = useRef<HTMLButtonElement>(null);
  const shareBtnRef = useRef<HTMLButtonElement | null>(null);
  const [progress, setProgress] = useState<string | null>(null);
  const [collapsedFolders, setCollapsedFolders] = useState<Set<string>>(new Set());
  // S-08：侧栏行的 ⋯ 菜单（重命名 / 删除），一次只开一个
  const [rowMenu, setRowMenu] = useState<{ nodeId: string; renaming: boolean } | null>(null);
  const [inboxOpen, setInboxOpen] = useState(false);
  const [inboxTabRequest, setInboxTabRequest] = useState<{
    tab: InboxCategoryTab;
    version: number;
  } | null>(null);
  const [inboxTotal, setInboxTotal] = useState(0);
  const [inboxStaleCount, setInboxStaleCount] = useState(0);
  const [verifyDueDays, setVerifyDueDays] = useState(90);
  // N1：管理与数据迁移入口收拢到双栏「工作区设置」弹窗
  const [settingsState, setSettingsState] = useState<{
    open: boolean;
    tab: SettingsTab;
    object: string | null;
    principalId: string | null;
  }>({ open: false, tab: "general", object: null, principalId: null });
  const [nodePermTarget, setNodePermTarget] = useState<{
    nodeId: string;
    tab?: "node" | "blocks";
  } | null>(null);
  const [shareTarget, setShareTarget] = useState<{
    nodeId: string | null;
    spaceId: string;
    tab?: ShareModalInitialTab;
    anchorRect?: ShareAnchorRect | null;
  } | null>(null);
  const [agentQuickStartOpen, setAgentQuickStartOpen] = useState(false);
  const [agentDispatchOpen, setAgentDispatchOpen] = useState(false);
  const [principalId, setPrincipalId] = useState<string>(() => getRememberedPrincipalId());
  const [offlineQueue, setOfflineQueue] = useState<OfflineQueueItem[]>(() =>
    listOfflineQueue(getRememberedPrincipalId()),
  );
  const [syncingQueue, setSyncingQueue] = useState(false);
  const [isOffline, setIsOffline] = useState(!navigator.onLine);
  useEffect(() => onNetworkChange((online) => setIsOffline(!online)), []);
  useEffect(() => {
    let alive = true;
    getPrincipalId(token)
      .then((id) => {
        if (!alive) return;
        rememberPrincipalId(id);
        setPrincipalId(id);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [token]);
  useEffect(() => {
    setOfflineQueue(listOfflineQueue(principalId));
    return subscribeOfflineQueue(() => {
      setOfflineQueue(listOfflineQueue(principalId));
    });
  }, [principalId]);
  const [collabPresence, setCollabPresence] = useState<PresenceEntry[]>([]);
  const [httpPresence, setHttpPresence] = useState<PresenceEntry[]>([]);

  useEffect(() => {
    setCollabPresence([]);
  }, [activeNode?.id]);

  useEffect(() => {
    let alive = true;
    let timer: number | null = null;
    let lastHttpSig = "";

    const poll = () => {
      if (!alive || document.hidden) return;
      fetch("/api/presence", { credentials: "include", headers: authHeaders(token) })
        .then((r) => (r.ok ? r.json() : null))
        .then((d: { entries?: PresenceEntry[] } | null) => {
          if (alive && Array.isArray(d?.entries)) {
            const sig = d.entries
              .map((e) => `${e.principalId}:${e.kind}:${e.displayName}:${e.activity}:${e.op ?? ""}:${e.summary ?? ""}`)
              .sort()
              .join("|");
            if (sig === lastHttpSig) return;
            lastHttpSig = sig;
            setHttpPresence(d.entries);
          }
        })
        .catch(() => {});
    };

    const startTimer = () => {
      if (timer !== null || document.hidden || !alive) return;
      timer = window.setInterval(poll, 4000);
    };

    const stopTimer = () => {
      if (timer === null) return;
      window.clearInterval(timer);
      timer = null;
    };

    const onVisibilityChange = () => {
      if (document.hidden) {
        stopTimer();
      } else {
        void poll();
        startTimer();
      }
    };

    if (!document.hidden) {
      void poll();
      startTimer();
    }
    document.addEventListener("visibilitychange", onVisibilityChange);

    return () => {
      alive = false;
      stopTimer();
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [token]);

  const presence = useMemo(() => {
    const merged = new Map<string, PresenceEntry>();
    for (const p of collabPresence) merged.set(p.principalId, p);
    for (const p of httpPresence) {
      const existing = merged.get(p.principalId);
      if (!existing || p.activity === "editing") {
        merged.set(p.principalId, p);
      }
    }
    return [...merged.values()];
  }, [collabPresence, httpPresence]);
  // 窄屏抽屉侧滑：只认手指；记录起点与目标元素，横向为主才接管
  const swipeRef = useRef<{ kind: "rail" | "panel"; el: HTMLElement; x: number; y: number; claimed: boolean; axis: "x" | "y" } | null>(null);
  // 收尾动画的定时器：手势中途再次按下要先取消，否则上一段会把这一段的样式清掉
  const swipeTimer = useRef<number | null>(null);
  const lastSwipeEnd = useRef(0);

  const refreshSpaces = useCallback(() => {
    return callOp<{ spaces: SpaceRow[] }>("space.list", {}, token)
      .then((data) => {
        setSpaces(data.spaces);
        setActiveSpaceId((prev) => {
          if (prev && data.spaces.some((s) => s.id === prev)) return prev;
          return data.spaces[0]?.id ?? null;
        });
      })
      .catch((e) => setNotice({ title: `加载工作空间失败：${errText(e)}`, hint: "新建和导入需要工作空间，请刷新页面重试" }));
  }, [token]);

  const openInbox = useCallback((tab?: InboxCategoryTab) => {
    setSettingsState((prev) => ({ ...prev, open: false }));
    setAccountMenuOpen(false);
    setCreateOpen(false);
    setDrawerOpen(false);
    if (tab) {
      setInboxTabRequest((prev) => ({ tab, version: (prev?.version ?? 0) + 1 }));
    } else {
      setInboxTabRequest(null);
    }
    setInboxOpen(true);
  }, []);

  useEffect(() => {
    refreshSpaces();
  }, [refreshSpaces]);

  const spaceNameById = useMemo(
    () => Object.fromEntries(spaces.map((s) => [s.id, s.name])),
    [spaces],
  );
  const nodeTitleById = useMemo(
    () => Object.fromEntries(nodes.map((n) => [n.id, n.title || "无标题"])),
    [nodes],
  );

  const refreshNodes = useCallback(() => {
    const all: NavNode[] = [];
    const page = (after?: { sortKey: string; id: string }): Promise<void> =>
      callOp<{ nodes: NavNode[]; nextCursor: { sortKey: string; id: string } | null }>(
        "node.list",
        { limit: NODE_PAGE, after, excludeTypes: ["record"], includeExcerpt: true },
        token,
      ).then((data) => {
        all.push(...data.nodes);
        if (data.nextCursor) return page(data.nextCursor);
        setNodes(all);
      });
    page().catch((e) => setNotice({ title: `加载文档列表失败：${errText(e)}`, hint: "侧栏可能不完整，请刷新页面重试" }));
  }, [token]);

  const refreshInboxCount = useCallback(() => {
    callOp<{ counts: { total: number; stale: number } }>("inbox.summary", {}, token)
      .then((data) => {
        setInboxTotal(data.counts.total);
        setInboxStaleCount(data.counts.stale);
      })
      .catch(() => {});
  }, [token]);

  const offlinePendingItems = useMemo(
    () => offlineQueue.filter((item) => item.status === "pending"),
    [offlineQueue],
  );
  const offlineConflictItems = useMemo(
    () => offlineQueue.filter((item) => item.status === "conflict"),
    [offlineQueue],
  );

  const runOfflineFlush = useCallback(async () => {
    if (isOffline || syncingQueue) return;
    if (listOfflineQueue(principalId).every((item) => item.status !== "pending")) return;
    setSyncingQueue(true);
    try {
      const res = await flushOfflineQueue({ principalId, token, callOpFn: callOp });
      if (res.syncedCount > 0) {
        refreshNodes();
        setNotice({
          title: `已自动同步 ${res.syncedCount} 条离线记录`,
          hint: res.conflictCount > 0 ? `另有 ${res.conflictCount} 条需手动处理` : undefined,
        });
      }
    } finally {
      setSyncingQueue(false);
    }
  }, [isOffline, syncingQueue, principalId, token, refreshNodes]);

  useEffect(() => {
    if (!isOffline && offlinePendingItems.length > 0) {
      void runOfflineFlush();
    }
  }, [isOffline, offlinePendingItems.length, runOfflineFlush]);

  useEffect(() => {
    refreshNodes();
    refreshInboxCount();
  }, [refreshNodes, refreshInboxCount]);

  /**
   * 悬停预取：指针在侧栏某一行停留 80ms（或键盘聚焦到它）就取回这一篇的元信息，
   * 顺带把编辑器 / 集合 chunk 拉起来。从悬停到点击通常有 150–300ms，
   * 正好盖住 node.get 的往返 —— 点开时标题与面包屑直接从缓存画出来。
   *
   * 80ms 的门槛是为了不在鼠标划过整列时打一串请求；同一篇只取一次，
   * 已在缓存里的跳过。事件委托挂在列表上，不给每一行加监听。
   */
  const hoverTimerRef = useRef<number | undefined>(undefined);
  const hoverTargetRef = useRef<string | null>(null);
  const prefetchedRef = useRef<Set<string>>(new Set());
  const cancelNavHoverPrefetch = useCallback(() => {
    if (hoverTimerRef.current !== undefined) window.clearTimeout(hoverTimerRef.current);
    hoverTimerRef.current = undefined;
    hoverTargetRef.current = null;
  }, []);
  const onNavHoverPrefetch = useCallback(
    (e: { target: EventTarget | null }) => {
      const row = (e.target as HTMLElement | null)?.closest?.<HTMLElement>("[data-node-id]");
      const id = row?.dataset.nodeId;
      if (!id || id === hoverTargetRef.current) return;
      cancelNavHoverPrefetch();
      hoverTargetRef.current = id;
      hoverTimerRef.current = window.setTimeout(() => {
        hoverTimerRef.current = undefined;
        const n = nodes.find((x) => x.id === id);
        if (!n) return;
        if (n.type === "collection") {
          void CollectionPane.preload().catch(() => {});
          return;
        }
        if (n.type === "record") {
          void RecordFullPage.preload().catch(() => {});
        }
        void loadEditorPane().catch(() => {});
        if (prefetchedRef.current.has(id) || getCachedDocMeta(id)) return;
        prefetchedRef.current.add(id);
        callOp<{ node: DocMeta }>(
          "node.get",
          { nodeId: id, includeDoc: false },
          token,
        )
          .then((data) => putCachedDocMeta(data.node))
          .catch(() => { prefetchedRef.current.delete(id); });
      }, 80);
    },
    [nodes, token, cancelNavHoverPrefetch],
  );
  useEffect(() => cancelNavHoverPrefetch, [cancelNavHoverPrefetch]);

  /**
   * 预取相邻文档的元信息。
   *
   * 打开一篇之后，按侧栏顺序把前后各两篇的标题与空间取回来。
   * 目的是让「翻下一篇」不必等 node.get 的往返 —— 正文仍然要等协作同步，
   * 但标题、面包屑、页面选择器的空间字段可以立即就位。
   *
   * 只在空闲时做；列表变化或切文档都会重排，取回的结果写进缓存，
   * 打开时 EditorPane 会先按缓存渲染。
   */
  useEffect(() => {
    if (!activeNode || activeNode.type === "collection" || activeNode.type === "record") return;
    const idx = nodes.findIndex((n) => n.id === activeNode.id);
    if (idx < 0) return;
    const around = [nodes[idx - 1], nodes[idx + 1], nodes[idx - 2], nodes[idx + 2]]
      .filter((n): n is NavNode => !!n && n.type !== "collection" && n.type !== "record");

    let cancelled = false;
    const run = () => {
      if (cancelled) return;
      for (const n of around) {
        callOp<{ node: DocMeta }>(
          "node.get",
          { nodeId: n.id, includeDoc: false },
          token,
        )
          .then((data) => { if (!cancelled) putCachedDocMeta(data.node); })
          .catch(() => {});
      }
    };
    const ric = (window as unknown as { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number }).requestIdleCallback;
    if (ric) {
      const h = ric(run, { timeout: 2000 });
      return () => { cancelled = true; window.cancelIdleCallback?.(h); };
    }
    const t = window.setTimeout(run, 800);
    return () => { cancelled = true; window.clearTimeout(t); };
  }, [activeNode, nodes, token]);

  // 窄屏下两个抽屉互斥：同时只开一个，另一个让位
  const toggleRail = useCallback(() => {
    if (!narrow) {
      setRailCollapsed((v) => !v);
      return;
    }
    setDrawerOpen((v) => !v);
    setRightPanel(null);
  }, [narrow]);

  const openRightPanel = useCallback(
    (kind: "audit" | "comments" | "revisions") => {
      setRightPanel((cur) => {
        if (cur === null) setPeekCloseSignal((n) => n + 1);
        return kind;
      });
      if (narrow) setDrawerOpen(false);
    },
    [narrow],
  );

  const toggleRightPanel = useCallback(
    (kind: "audit" | "comments" | "revisions") => {
      setRightPanel((cur) => {
        const next = cur === kind ? null : kind;
        if (next !== null && cur === null) setPeekCloseSignal((n) => n + 1);
        return next;
      });
      if (narrow) setDrawerOpen(false);
    },
    [narrow],
  );

  const togglePanel = useCallback(() => {
    toggleRightPanel("audit");
  }, [toggleRightPanel]);

  // 反过来：集合里点开一条记录的 Side Peek 时收起右侧面板（D-25）
  const onPeekChange = useCallback((open: boolean) => {
    if (open) setRightPanel(null);
  }, []);

  const closeOverlays = useCallback(() => {
    setDrawerOpen(false);
    setRightPanel(null);
    setAccountMenuOpen(false);
    setCreateOpen(false);
  }, []);

  // 切换页面时重置行内评论草稿与外部标题同步状态，并轻拉未解决评论数给顶栏角标
  useEffect(() => {
    setActiveCommentId(null);
    setPendingInlineComment(null);
    setExternalTitle(null);
    setOpenCommentCount(0);
    if (!activeNode) return;
    let cancelled = false;
    callOp<{ comments: Array<{ parentId: string | null; status: string }> }>(
      "comment.list",
      { nodeId: activeNode.id, status: "open" },
      token,
    )
      .then((res) => {
        if (cancelled) return;
        const openRoots = res.comments.filter((c) => c.parentId === null && c.status === "open").length;
        setOpenCommentCount(openRoots);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [activeNode?.id, token]);

  const overlayOpen = narrow && drawerOpen;

  /**
   * 抽屉侧滑关闭。
   *
   * 方向：侧栏只能向左滑；面板在 768px 以上从右滑出、只能向右滑，
   * 到手机宽度变成底部抽屉，只能向下滑。
   *
   * 方向判定放在位移超过 12px 之后再做，而且「非关闭方向」的分量更大时直接放弃 ——
   * 抽屉里全是可滚动列表，一上来就抢手势的话，竖滑翻列表会变成关抽屉。
   */
  function onSwipeStart(e: ReactPointerEvent) {
    if (!narrow || e.pointerType === "mouse") return;
    if (swipeTimer.current !== null) { window.clearTimeout(swipeTimer.current); swipeTimer.current = null; }
    // 按 aria-label 认元素，不用 closest("nav") —— 顶栏的面包屑也是 <nav>，
    // 抽屉开着时点它会把手势挂到错的元素上
    const target = e.target as HTMLElement;
    const rail = drawerOpen ? target.closest('nav[aria-label="工作区导航"]') : null;
    const panel = !rail && panelOpen ? target.closest("aside") : null;
    const el = (rail ?? panel) as HTMLElement | null;
    if (!el) return;
    const kind = rail ? "rail" : "panel";
    // 与 Shell.module.css 的底部抽屉断点一致：767px 及以下面板是底部抽屉。
    // 竖直手势只从抓握条起算 —— 抽屉里是滚动的审计列表，任何地方都能下滑的话，
    // 想往上翻记录会变成关面板。抓握条自带 touch-action: none，手势才留得住
    const sheet =
      kind === "panel" &&
      window.matchMedia("(max-width: 767px)").matches &&
      !!target.closest("[data-grab]");
    swipeRef.current = { kind, el, x: e.clientX, y: e.clientY, claimed: false, axis: sheet ? "y" : "x" };
  }

  function onSwipeMove(e: ReactPointerEvent) {
    const s = swipeRef.current;
    if (!s) return;
    const dx = e.clientX - s.x;
    const dy = e.clientY - s.y;
    const along = s.axis === "y" ? dy : dx;
    const across = s.axis === "y" ? dx : dy;
    if (!s.claimed) {
      if (Math.abs(along) < 12) return;
      if (Math.abs(along) <= Math.abs(across) * 1.2) return;
      // 只有一个关闭方向：侧栏向左、底部抽屉向下、右侧面板向右
      if (s.axis === "y" ? along < 0 : s.kind === "rail" ? along > 0 : along < 0) return;
      s.claimed = true;
      // 只用 CSS 接管：抽屉和它的每个后代都声明对应方向的 pan（见 Shell.module.css）。
      // 运行时改内联样式没用 —— touch-action 在手指按下那一刻就定好了，
      // 之后再改不会撤销浏览器已经认领的滚动
      s.el.style.transition = "none";
    }
    const offset = s.axis === "y" ? Math.max(0, dy) : s.kind === "rail" ? Math.min(0, dx) : Math.max(0, dx);
    s.el.style.transform = s.axis === "y" ? `translateY(${offset}px)` : `translateX(${offset}px)`;
  }

  /**
   * 收尾：要么滑出去关掉，要么弹回原位。
   *
   * 不能「清掉内联 transform 再调 closeOverlays」—— 内联样式一清，元素先按
   * 打开态（transform: none）渲染一帧，然后 CSS 才把它推到关闭位，看着就是
   * 先弹回再消失。所以先自己动画到关闭位，等状态提交后再撤掉内联样式。
   *
   * 底部抽屉不用这套：它在关闭时就被卸载（Shell.tsx 的 panelOpen && <AuditPanel/>），
   * 直接 closeOverlays 即可，卸载本身就是收起
   */
  function onSwipeEnd(e: ReactPointerEvent) {
    const s = swipeRef.current;
    swipeRef.current = null;
    if (!s) return;
    if (!s.claimed) return;
    lastSwipeEnd.current = Date.now();
    // pointercancel 的两个坐标都是 0。拿它算位移会得到一个巨大的「滑了很远」，
    // 于是才拖了 40px 也把抽屉关掉。取消一律按弹回处理
    const cancelled = e.type === "pointercancel";
    const delta = cancelled ? 0 : s.axis === "y" ? e.clientY - s.y : e.clientX - s.x;
    const size = s.axis === "y" ? s.el.offsetHeight || 400 : s.el.offsetWidth || 320;
    const closeDelta = s.axis === "y" ? delta : s.kind === "rail" ? -delta : delta;
    const far = closeDelta > Math.max(56, size * 0.3);

    if (s.axis === "y") {
      if (far) { closeOverlays(); return; }
      s.el.style.transition = "transform 160ms ease-out";
      s.el.style.transform = "translateY(0)";
      swipeTimer.current = window.setTimeout(() => {
        swipeTimer.current = null;
        s.el.style.transition = "";
        s.el.style.transform = "";
      }, 170);
      return;
    }

    const sign = s.kind === "rail" ? -1 : 1;
    s.el.style.transition = "transform 160ms ease-out";
    s.el.style.transform = `translateX(${far ? sign * size : 0}px)`;
    if (!far) {
      swipeTimer.current = window.setTimeout(() => {
        swipeTimer.current = null;
        s.el.style.transition = "";
        s.el.style.transform = "";
      }, 170);
      return;
    }
    closeOverlays();
    // 等 React 把 data-drawer-open 提交下去（此时 CSS 已指向关闭位），
    // 再撤内联样式，位置才接得上
    swipeTimer.current = window.setTimeout(() => {
      swipeTimer.current = null;
      s.el.style.transition = "";
      s.el.style.transform = "";
    }, 170);
  }

  // ⋯ 菜单点外面关闭 / Escape 也关
  useEffect(() => {
    if (!showMenu) return;
    const handler = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setShowMenu(false);
      }
    };
    const keyHandler = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) setShowMenu(false);
    };
    document.addEventListener("mousedown", handler);
    document.addEventListener("keydown", keyHandler);
    return () => {
      document.removeEventListener("mousedown", handler);
      document.removeEventListener("keydown", keyHandler);
    };
  }, [showMenu]);

  // 系统分享面板 / PWA 快捷方式 / ?capture=1 进来：直接弹快速捕获，然后把参数从地址栏抹掉
  useEffect(() => {
    const { open, draft } = readCaptureParams(window.location.search);
    if (!open) return;
    setCapture(draft);
    const url = new URL(window.location.href);
    for (const k of CAPTURE_PARAM_KEYS) url.searchParams.delete(k);
    window.history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
  }, []);

  // ⌥N 快速捕获：用 code 判断，macOS 上 ⌥N 产生的是死键字符
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.altKey && !e.metaKey && !e.ctrlKey && !e.shiftKey && e.code === "KeyN") {
        e.preventDefault();
        setCapture((v) => v ?? {});
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // 切文档时重置字数统计、页面菜单与复制链接反馈
  useEffect(() => {
    setWordCount(0);
    setCopiedLink(false);
    setShowMenu(false);
    setSingleExportOpen(false);
    if (copyTimerRef.current !== undefined) {
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = undefined;
    }
  }, [activeNode?.id]);

  useEffect(() => () => {
    if (copyTimerRef.current !== undefined) window.clearTimeout(copyTimerRef.current);
  }, []);

  // ⌘\ 折叠侧栏 / ⌘K 检索 / ⌘⇧I 面板 / Esc 关闭窄屏抽屉
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key === "Escape" && overlayOpen) {
        closeOverlays();
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key === "\\") {
        e.preventDefault();
        toggleRail();
      }
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "k") {
        e.preventDefault();
        toggleSearchPalette("all");
      }
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "p") {
        e.preventDefault();
        toggleSearchPalette("title");
      }
      if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === "i") {
        e.preventDefault();
        togglePanel();
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [overlayOpen, closeOverlays, toggleRail, togglePanel, toggleSearchPalette]);

  const syncNodeTitle = useCallback(
    (
      nodeId: string,
      nextTitle: string,
      opts?: { updatedAt?: string; pushToEditor?: boolean },
    ) => {
      setNodes((prev) =>
        prev.map((n) =>
          n.id === nodeId
            ? { ...n, title: nextTitle, updatedAt: opts?.updatedAt ?? n.updatedAt }
            : n,
        ),
      );
      setActiveNode((cur) =>
        cur && cur.id === nodeId
          ? { ...cur, title: nextTitle, updatedAt: opts?.updatedAt ?? cur.updatedAt }
          : cur,
      );
      if (activeNodeIdRef.current === nodeId) {
        setLiveTitle(nextTitle);
        if (opts?.pushToEditor) {
          setExternalTitle((prev) => ({
            title: nextTitle,
            version: (prev?.version ?? 0) + 1,
          }));
        }
      }
      const cached = getCachedDocMeta(nodeId);
      if (cached) {
        putCachedDocMeta({
          ...cached,
          title: nextTitle,
          updatedAt: opts?.updatedAt ?? cached.updatedAt,
        });
      }
    },
    [],
  );

  const selectNode = useCallback((node: NavNode, historyMode: "push" | "replace" | "none" = "push") => {
    setActiveNode(node);
    setLiveTitle(null);
    setAutoFocusNodeId((cur) => (cur === node.id ? cur : null));
    setDrawerOpen(false);
    if (node.spaceId && activeSpaceIdRef.current !== node.spaceId) {
      setActiveSpaceId(node.spaceId);
      setShowAllRootPages(false);
    }
    if (historyMode !== "none") syncUrlNodeId(node.id, historyMode);
  }, []);

  const clearActiveNode = useCallback((historyMode: "push" | "replace" | "none" = "push") => {
    setActiveNode(null);
    setLiveTitle(null);
    setAutoFocusNodeId(null);
    if (historyMode !== "none") syncUrlNodeId(null, historyMode);
  }, []);

  const openRef = useRef<((id: string, historyMode?: "push" | "replace" | "none") => void) | null>(null);
  const openById = useCallback(
    (nodeId: string, historyMode: "push" | "replace" | "none" = "push") => {
      const known = nodes.find((n) => n.id === nodeId);
      if (known) {
        selectNode(known, historyMode);
        return;
      }
      callOp<{ node: NavNode & { type: string; parentId: string | null } }>(
        "node.get",
        { nodeId, includeDoc: false },
        token,
      )
        .then((data) => {
          setNodes((prev) => (prev.some((n) => n.id === data.node.id) ? prev : [data.node, ...prev]));
          selectNode(data.node, historyMode);
        })
        .catch((e) => {
          if (historyMode !== "push") clearActiveNode("replace");
          setNotice({ title: `打开文档失败：${errText(e)}`, hint: "文档可能已被删除，或链接里的 ID 有误" });
        });
    },
    [nodes, selectNode, clearActiveNode, token],
  );
  openRef.current = openById;

  // 首屏刷新恢复地址栏中的文档/集合，并响应浏览器前进/后退
  useEffect(() => {
    const initialId = readUrlNodeId();
    if (initialId) {
      openRef.current?.(initialId, "replace");
    }
    const onPopState = () => {
      const id = readUrlNodeId();
      if (!id) {
        clearActiveNode("none");
        return;
      }
      openRef.current?.(id, "none");
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, [token, clearActiveNode]);

  async function createDoc() {
    if (!defaultSpaceId || creating) return;
    const queueOfflineDoc = () => {
      enqueueOfflineItem(principalId, {
        kind: "create_doc",
        spaceId: defaultSpaceId,
        parentId: null,
        title: "离线新建草稿",
      });
      setNotice({
        title: "当前处于离线状态，已加入新建文档队列",
        hint: "恢复网络连接后将自动创建空白页面",
      });
    };
    if (typeof navigator !== "undefined" && !navigator.onLine) {
      queueOfflineDoc();
      return;
    }
    setCreating(true);
    try {
      const data = await callOp<{ node: NavNode }>("node.create", {
        spaceId: defaultSpaceId,
        type: "doc",
        title: "",
      }, token);
      const createdNode: NavNode = {
        ...data.node,
        spaceId: data.node.spaceId ?? defaultSpaceId,
      };
      putCachedDocMeta({
        id: createdNode.id,
        title: createdNode.title,
        spaceId: createdNode.spaceId ?? defaultSpaceId,
        props: createdNode.props,
        updatedAt: createdNode.updatedAt,
      });
      setNodes((prev) =>
        prev.some((n) => n.id === createdNode.id) ? prev : [...prev, createdNode],
      );
      setAutoFocusNodeId(createdNode.id);
      selectNode(createdNode, "push");
      refreshNodes();
    } catch (e) {
      if (isLikelyNetworkError(e)) {
        queueOfflineDoc();
      } else {
        setNotice({ title: `新建文档失败：${errText(e)}` });
      }
    } finally {
      setCreating(false);
    }
  }

  /**
   * 新建集合（D-24）：先建 collection 节点，再写入初始字段定义。
   * 两步而不是一步：node.create 不收 schema，集合必须有合法的
   * props.schema 才能 query，否则打开就报「集合缺少合法的字段定义」。
   * 第二步失败时把集合删掉，避免侧栏留下一个点不开的空节点。
   */
  async function createCollection() {
    if (!defaultSpaceId || creating) return;
    setCreating(true);
    try {
      const data = await callOp<{ node: NavNode }>("node.create", {
        spaceId: defaultSpaceId,
        type: "collection",
        title: "",
        // schema 必须随节点创建写入：collection.updateSchema 要求集合
        // 已有合法 schema，先建后补会拒绝
        props: { schema: { fields: DEFAULT_COLLECTION_FIELDS } },
      }, token);
      refreshNodes();
      selectNode(data.node, "push");
    } catch (e) {
      setNotice({ title: `新建数据库失败：${errText(e)}` });
    } finally {
      setCreating(false);
    }
  }

  async function exportDoc(blockIds: BlockIdExport, includeSubpages = false) {
    if (!activeNode || busy || singleExporting) return;
    setBusy("export");
    setSingleExporting(true);
    try {
      const root = await exportMarkdown(activeNode.id, token, blockIds);
      const rootTitle = liveTitle ?? activeNode.title ?? root.title;
      const descendants =
        includeSubpages && activeHasChildren
          ? collectDescendantDocs(nodes, activeNode.id, activeNodeRecord?.spaceId)
          : [];
      if (descendants.length > 0) {
        const rootHeading = `# ${rootTitle || "无标题"}`;
        const sections: string[] = [
          root.markdown.trim() ? `${rootHeading}\n\n${root.markdown}` : rootHeading,
        ];
        for (const { node: child, depth } of descendants) {
          const childRes = await exportMarkdown(child.id, token, blockIds);
          const hashes = "#".repeat(Math.min(6, depth + 1));
          const childTitle = childRes.title || child.title || "无标题";
          sections.push(
            childRes.markdown.trim()
              ? `${hashes} ${childTitle}\n\n${childRes.markdown}`
              : `${hashes} ${childTitle}`,
          );
        }
        downloadMarkdown(rootTitle, sections.join("\n\n---\n\n"));
      } else {
        downloadMarkdown(rootTitle, root.markdown);
      }
      setSingleExportOpen(false);
    } catch (e) {
      setNotice({ title: `导出失败：${errText(e)}` });
    } finally {
      setSingleExporting(false);
      setBusy(null);
    }
  }

  async function onPickFile(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file || !defaultSpaceId || busy) return;

    setBusy("import");
    try {
      const { node, warnings } = await importMarkdown(file, defaultSpaceId, token);
      refreshNodes();
      selectNode({ ...node, spaceId: defaultSpaceId });
      setNotice(
        warnings.length > 0
          ? {
              title: `已导入「${node.title || file.name}」，但有 ${warnings.length} 类写法没能完整转换`,
              items: capItems(warnings.map(describeWarning)),
            }
          : null,
      );
    } catch (err) {
      setNotice({ title: `导入「${file.name}」失败：${errText(err)}` });
    } finally {
      setBusy(null);
    }
  }

  async function onPickVault(e: React.ChangeEvent<HTMLInputElement>) {
    const files = Array.from(e.target.files ?? []);
    e.target.value = "";
    if (files.length === 0 || !defaultSpaceId || busy) return;

    setBusy("import");
    setNotice(null);
    try {
      const result = await importVault(files, defaultSpaceId, token, (done, total) => {
        setProgress(`导入中 ${done}/${total}`);
      });
      refreshNodes();
      const first = result.imported[0];
      if (first) selectNode({ id: first.id, title: first.title, type: "doc", spaceId: defaultSpaceId });

      const parts = [`导入 ${result.imported.length} 篇`];
      if (result.skipped.length > 0) parts.push(`跳过 ${result.skipped.length} 个`);
      if (result.warned.length > 0) parts.push(`${result.warned.length} 篇有写法没能完整转换`);
      const items = [
        ...result.skipped.map((s) => `跳过 ${s.path}：${s.reason}`),
        ...result.warned.map((w) => `${w.path}：${w.warnings.map((x) => x.message + (x.count > 1 ? `（${x.count} 处）` : "")).join("；")}`),
      ];
      setNotice({
        title: parts.join("，"),
        items: items.length > 0 ? capItems(items) : undefined,
        hint: result.warned.length > 0 ? "单独导入某篇可以看到每类问题的修改建议" : undefined,
      });
    } catch (err) {
      setNotice({ title: `导入失败：${errText(err)}` });
    } finally {
      setProgress(null);
      setBusy(null);
    }
  }

  async function createChild(parent: NavNode) {
    if (creating) return;
    setCreating(true);
    try {
      const data = await callOp<{ node: NavNode }>("node.create", {
        parentId: parent.id,
        type: "doc",
        title: "",
      }, token);
      const createdNode: NavNode = {
        ...data.node,
        parentId: data.node.parentId ?? parent.id,
        spaceId: data.node.spaceId ?? parent.spaceId ?? defaultSpaceId ?? undefined,
      };
      if (createdNode.spaceId) {
        putCachedDocMeta({
          id: createdNode.id,
          title: createdNode.title,
          spaceId: createdNode.spaceId,
          props: createdNode.props,
          updatedAt: createdNode.updatedAt,
        });
      }
      setNodes((prev) =>
        prev.some((n) => n.id === createdNode.id) ? prev : [...prev, createdNode],
      );
      setCollapsedFolders((prev) => {
        if (!prev.has(parent.id)) return prev;
        const next = new Set(prev);
        next.delete(parent.id);
        return next;
      });
      setAutoFocusNodeId(createdNode.id);
      selectNode(createdNode, "push");
      refreshNodes();
    } catch (e) {
      setNotice({ title: `新建子页面失败：${errText(e)}` });
    } finally {
      setCreating(false);
    }
  }

  async function renameNode(node: NavNode, title: string) {
    try {
      await callOp("node.updateTitle", { nodeId: node.id, title }, token);
      syncNodeTitle(node.id, title, { pushToEditor: true });
    } catch (e) {
      setNotice({ title: `重命名失败：${errText(e)}` });
    }
  }

  async function deleteNode(node: NavNode) {
    try {
      const res = await callOp<{ deletedIds: string[] }>("node.delete", { nodeId: node.id }, token);
      const deletedSet = new Set(res.deletedIds);
      if (activeNode && deletedSet.has(activeNode.id)) {
        // 自动切至同空间邻近节点或本空间首页，不误跳到其他空间
        const fallback = pickDeleteFallbackNode(nodes, deletedSet, node);
        if (fallback) selectNode(fallback, "replace");
        else clearActiveNode("replace");
      }
      setNodes((prev) => prev.filter((n) => !deletedSet.has(n.id)));
      refreshNodes();
      setNotice({
        title: `已将「${node.title || "无标题"}」移至回收站`,
        hint: "可随时从侧栏底部「回收站」还原或彻底删除",
      });
    } catch (e) {
      setNotice({ title: `移至回收站失败：${errText(e)}` });
    }
  }

  const moveNode = useCallback(
    async (
      nodeId: string,
      opts: {
        parentId?: string | null;
        spaceId?: string;
        beforeId?: string | null;
        afterId?: string | null;
      },
    ) => {
      try {
        const res = await callOp<{ node: NavNode }>(
          "node.move",
          { nodeId, ...opts },
          token,
        );
        if (opts.parentId) {
          setCollapsedFolders((prev) => {
            if (!prev.has(opts.parentId!)) return prev;
            const next = new Set(prev);
            next.delete(opts.parentId!);
            return next;
          });
        }
        setActiveNode((cur) =>
          cur && cur.id === nodeId
            ? {
                ...cur,
                parentId: res.node.parentId ?? null,
                spaceId: res.node.spaceId ?? cur.spaceId,
                updatedAt: res.node.updatedAt ?? cur.updatedAt,
              }
            : cur,
        );
        refreshNodes();
      } catch (e) {
        setNotice({ title: `移动页面失败：${errText(e)}` });
      }
    },
    [token, refreshNodes],
  );

  const sidebarNodes = useMemo(
    () => filterNodesBySpace(nodes, defaultSpaceId),
    [nodes, defaultSpaceId],
  );

  const tree = useMemo(() => buildTree(sidebarNodes), [sidebarNodes]);

  const sidebarFocusId =
    activeNode?.type === "record"
      ? (activeNode.parentId ?? activeNode.id)
      : (activeNode?.id ?? null);

  const { visibleRootTree, hiddenRootCount } = useMemo(() => {
    if (showAllRootPages || tree.length <= SIDEBAR_ROOT_LIMIT) {
      return { visibleRootTree: tree, hiddenRootCount: 0 };
    }
    const head = tree.slice(0, SIDEBAR_ROOT_LIMIT);
    const activeOutside = sidebarFocusId
      ? tree.slice(SIDEBAR_ROOT_LIMIT).find((entry) => treeEntryContains(entry, sidebarFocusId))
      : undefined;
    const visible = activeOutside ? [...head, activeOutside] : head;
    return {
      visibleRootTree: visible,
      hiddenRootCount: Math.max(0, tree.length - visible.length),
    };
  }, [tree, showAllRootPages, sidebarFocusId]);

  const docTitle = liveTitle ?? activeNode?.title ?? "";

  // 同步浏览器标签页标题：首页显示「首页 — 同知 Syno」，节点页显示「<标题> — 同知 Syno」
  useEffect(() => {
    if (!activeNode) {
      document.title = "首页 — 同知 Syno";
      return;
    }
    const title = docTitle.trim() || "无标题";
    document.title = `${title} — 同知 Syno`;
  }, [activeNode, docTitle]);

  const currentReviewState = useMemo(() => {
    if (!activeNode) return "draft";
    return nodes.find((n) => n.id === activeNode.id)?.reviewState ?? activeNode.reviewState ?? "draft";
  }, [activeNode, nodes]);

  async function updateReviewState(next: "draft" | "verified" | "stale") {
    if (!activeNode || reviewBusy) return;
    setReviewBusy(true);
    const reviewDueAt =
      next === "verified"
        ? new Date(Date.now() + verifyDueDays * 86_400_000).toISOString()
        : undefined;
    try {
      await callOp(
        "node.setReviewState",
        { nodeId: activeNode.id, reviewState: next, reviewDueAt },
        token,
      );
      setActiveNode((prev) => (prev && prev.id === activeNode.id ? { ...prev, reviewState: next } : prev));
      refreshNodes();
      refreshInboxCount();
    } catch (e) {
      setNotice({ title: `设置审阅状态失败：${errText(e)}` });
    } finally {
      setReviewBusy(false);
    }
  }

  // 当前活动节点最新的元信息（优先 activeNode 乐观更新，补齐 nodes 中的字段）
  const activeNodeRecord = useMemo(() => {
    if (!activeNode) return null;
    const fromList = nodes.find((n) => n.id === activeNode.id);
    if (!fromList) return activeNode;
    return {
      ...fromList,
      ...activeNode,
      props: activeNode.props ?? fromList.props,
      updatedAt: activeNode.updatedAt ?? fromList.updatedAt,
    };
  }, [activeNode, nodes]);

  const activePageStyle = useMemo<PageStyle>(
    () => readPageStyle(activeNodeRecord?.props),
    [activeNodeRecord?.props],
  );

  const updateNodeProps = useCallback(
    async (nodeId: string, patch: Record<string, unknown>) => {
      const target =
        (activeNode?.id === nodeId ? activeNodeRecord : null) ??
        nodes.find((n) => n.id === nodeId) ??
        null;
      const prevProps = target?.props ?? {};
      const optimisticProps: Record<string, unknown> = { ...prevProps };
      for (const [k, v] of Object.entries(patch)) {
        if (v === null) delete optimisticProps[k];
        else optimisticProps[k] = v;
      }

      const applyNodePatch = (props: Record<string, unknown>, updatedAt?: string) => {
        setActiveNode((cur) =>
          cur && cur.id === nodeId
            ? { ...cur, props, updatedAt: updatedAt ?? cur.updatedAt }
            : cur,
        );
        setNodes((prev) =>
          prev.map((n) =>
            n.id === nodeId
              ? { ...n, props, updatedAt: updatedAt ?? n.updatedAt }
              : n,
          ),
        );
        const cached = getCachedDocMeta(nodeId);
        if (cached) {
          putCachedDocMeta({ ...cached, props, updatedAt: updatedAt ?? cached.updatedAt });
        }
      };

      applyNodePatch(optimisticProps);
      try {
        const res = await callOp<{ node: NavNode }>(
          "node.updateProps",
          { nodeId, props: patch },
          token,
        );
        applyNodePatch(res.node.props ?? optimisticProps, res.node.updatedAt);
      } catch (e) {
        applyNodePatch(prevProps);
        setNotice({ title: `保存页面属性失败：${errText(e)}` });
      }
    },
    [activeNode?.id, activeNodeRecord, nodes, token],
  );

  const isFavorite = Boolean(activeNodeRecord && readPageFavorite(activeNodeRecord.props));

  const favoriteNodes = useMemo(
    () => sidebarNodes.filter((n) => readPageFavorite(n.props)),
    [sidebarNodes],
  );

  const breadcrumbSpaceName = useMemo(
    () => resolveBreadcrumbSpaceName(activeNodeRecord?.spaceId, defaultSpaceId, spaces),
    [activeNodeRecord?.spaceId, defaultSpaceId, spaces],
  );

  const switchSpace = useCallback(
    (spaceId: string) => {
      const prevSpaceId = activeSpaceIdRef.current ?? spaces[0]?.id ?? null;
      setActiveSpaceId(spaceId);
      if (prevSpaceId === spaceId) return;
      setShowAllRootPages(false);
      setRowMenu(null);
      setInboxOpen(false);
      if (shouldClearActiveNodeOnSpaceSwitch(activeNodeRecord, spaceId)) {
        clearActiveNode("push");
      }
    },
    [spaces, activeNodeRecord, clearActiveNode],
  );

  const handleCreateSpace = useCallback(
    async (name: string) => {
      const trimmed = name.trim();
      if (!trimmed) return;
      const created = await callOp<{ space: { id: string; name: string } }>(
        "space.create",
        { name: trimmed },
        token,
      );
      setSpaces((prev) =>
        prev.some((s) => s.id === created.space.id) ? prev : [...prev, created.space],
      );
      setActiveSpaceId(created.space.id);
      setShowAllRootPages(false);
      setRowMenu(null);
      setInboxOpen(false);
      setAccountMenuOpen(false);
      if (activeNodeIdRef.current) {
        clearActiveNode("push");
      }
      await refreshSpaces();
      setNotice({ title: `已创建空间「${created.space.name}」` });
    },
    [token, refreshSpaces, clearActiveNode],
  );

  const toggleFavorite = useCallback(
    (targetNodeId?: string) => {
      const id = targetNodeId ?? activeNode?.id;
      if (!id) return;
      const target =
        (activeNode?.id === id ? activeNodeRecord : null) ??
        nodes.find((n) => n.id === id);
      const currentlyFav = readPageFavorite(target?.props);
      void updateNodeProps(id, { favorite: currentlyFav ? null : true });
    },
    [activeNode?.id, activeNodeRecord, nodes, updateNodeProps],
  );

  const copyPageLink = useCallback(
    async (targetNodeId?: string) => {
      const id = targetNodeId ?? activeNode?.id;
      if (!id) return;
      const url = new URL(window.location.href);
      url.pathname = "/";
      url.searchParams.set("n", id);
      const text = url.toString();
      try {
        let copied = false;
        if (navigator.clipboard?.writeText) {
          try {
            await navigator.clipboard.writeText(text);
            copied = true;
          } catch {
            copied = false;
          }
        }
        if (!copied) {
          const ta = document.createElement("textarea");
          ta.value = text;
          ta.style.position = "fixed";
          ta.style.opacity = "0";
          document.body.appendChild(ta);
          ta.select();
          document.execCommand("copy");
          document.body.removeChild(ta);
        }
        if (!targetNodeId || targetNodeId === activeNode?.id) {
          setCopiedLink(true);
          if (copyTimerRef.current !== undefined) window.clearTimeout(copyTimerRef.current);
          copyTimerRef.current = window.setTimeout(() => {
            setCopiedLink(false);
            copyTimerRef.current = undefined;
          }, 1800);
        }
        if (targetNodeId) {
          setNotice({ title: "已复制页面链接到剪贴板" });
        }
      } catch (e) {
        setNotice({ title: `复制链接失败：${errText(e)}` });
      }
    },
    [activeNode?.id],
  );

  const updatePageStyle = useCallback(
    async (patch: Partial<PageStyle>) => {
      if (!activeNode || activeNode.type === "collection") return;
      const prevStyle = readPageStyle(activeNodeRecord?.props);
      const nextStyle: PageStyle = {
        font: patch.font !== undefined ? patch.font : (prevStyle.font ?? "sans"),
        smallText: patch.smallText !== undefined ? patch.smallText : Boolean(prevStyle.smallText),
        fullWidth: patch.fullWidth !== undefined ? patch.fullWidth : Boolean(prevStyle.fullWidth),
        locked: patch.locked !== undefined ? patch.locked : Boolean(prevStyle.locked),
      };
      await updateNodeProps(activeNode.id, { pageStyle: nextStyle });
    },
    [activeNode, activeNodeRecord?.props, updateNodeProps],
  );

  const duplicateNodeById = useCallback(
    async (nodeId: string) => {
      if (duplicating) return;
      setDuplicating(true);
      setShowMenu(false);
      try {
        const res = await callOp<{ node: NavNode }>(
          "node.duplicate",
          { nodeId },
          token,
        );
        refreshNodes();
        selectNode(res.node, "push");
      } catch (e) {
        setNotice({ title: `创建副本失败：${errText(e)}` });
      } finally {
        setDuplicating(false);
      }
    },
    [duplicating, token, refreshNodes, selectNode],
  );

  const duplicateActiveNode = useCallback(async () => {
    if (!activeNode) return;
    await duplicateNodeById(activeNode.id);
  }, [activeNode, duplicateNodeById]);

  const handleEditorMetaLoaded = useCallback((meta: DocMeta) => {
    if (
      meta.spaceId &&
      activeNodeIdRef.current === meta.id &&
      activeSpaceIdRef.current !== meta.spaceId
    ) {
      setActiveSpaceId(meta.spaceId);
    }
    setActiveNode((cur) =>
      cur && cur.id === meta.id
        ? {
            ...cur,
            title: meta.title,
            spaceId: meta.spaceId,
            props: meta.props ?? cur.props,
            updatedAt: meta.updatedAt ?? cur.updatedAt,
          }
        : cur,
    );
    setNodes((prev) =>
      prev.map((n) =>
        n.id === meta.id
          ? {
              ...n,
              title: meta.title,
              props: meta.props ?? n.props,
              updatedAt: meta.updatedAt ?? n.updatedAt,
            }
          : n,
      ),
    );
  }, []);

  const handleEditorSaved = useCallback(() => {
    const nowIso = new Date().toISOString();
    setActiveNode((cur) => (cur ? { ...cur, updatedAt: nowIso } : cur));
  }, []);

  const editedRelative = formatEditedRelative(activeNodeRecord?.updatedAt);
  const editedFull = formatEditedFull(activeNodeRecord?.updatedAt);
  const activeHasChildren = activeNode ? nodes.some((n) => n.parentId === activeNode.id) : false;

  const parent = nodes.find((node) => node.id === activeNode?.parentId);

  const paletteCommands = useMemo<PaletteCommand[]>(() => {
    const effectiveTheme = resolveEffectiveTheme(themePref);
    const list: PaletteCommand[] = [
      {
        id: "new-doc",
        label: "新建文档",
        hint: "在当前空间创建空白页",
        icon: <PalettePlusIcon />,
        keywords: "new doc page xinjian 新建 文档 页面",
        run: () => { void createDoc(); },
      },
      {
        id: "new-collection",
        label: "新建数据库",
        hint: "创建多视图数据库",
        icon: <TableIcon size={16} />,
        keywords: "new database collection table shujuku 新建 数据库 集合",
        run: () => { void createCollection(); },
      },
      {
        id: "toggle-theme",
        label: "切换深色 / 浅色主题",
        hint: effectiveTheme === "dark" ? "当前：深色 → 切换浅色" : "当前：浅色 → 切换深色",
        icon: effectiveTheme === "dark" ? <SunIcon size={16} /> : <MoonIcon size={16} />,
        keywords: "theme dark light zhuti 主题 深色 浅色 暗色 亮色",
        run: () => {
          const next: ThemePref = effectiveTheme === "dark" ? "light" : "dark";
          setThemePref(next);
          applyThemePref(next);
        },
      },
      {
        id: "open-settings",
        label: "打开工作区设置",
        hint: "成员、Agent、权限与导入导出",
        icon: <SettingsIcon size={16} />,
        keywords: "settings workspace shezhi 设置 工作区",
        run: () => {
          setInboxOpen(false);
          setTrashOpen(false);
          setSettingsState({
            open: true,
            tab: "general",
            object: activeNode ? `node:${activeNode.id}` : null,
            principalId: null,
          });
        },
      },
      {
        id: "connect-agent",
        label: "3 分钟接入 Agent",
        hint: "创建 Agent、签发 PAT 并复制 MCP 配置",
        icon: <AgentIcon size={16} />,
        keywords: "agent mcp connect claude cursor onboarding jieru 接入 智能体 助手",
        run: () => {
          setAgentQuickStartOpen(true);
        },
      },
      {
        id: "dispatch-agent-task",
        label: "向 Agent 派发任务…",
        hint: activeNode ? `针对「${activeNode.title || "当前页"}」发起协作` : "向已启用 Agent 发送可审计任务指令",
        icon: <AgentIcon size={16} />,
        keywords: "agent task dispatch mention paifa 派发 任务 委托 助手 智能体",
        run: () => {
          setAgentDispatchOpen(true);
        },
      },
      {
        id: "open-trash",
        label: "打开回收站",
        hint: "还原或彻底删除已删除页面",
        icon: <LucideTrashIcon size={16} />,
        keywords: "trash bin huishouzhan 回收站 删除 还原",
        run: () => {
          setTrashOpen(true);
        },
      },
    ];

    if (activeNode && activeNode.type !== "collection") {
      list.push({
        id: "toggle-full-width",
        label: "切换全宽页面",
        hint: activePageStyle.fullWidth ? "恢复标准阅读宽度" : "展开为全宽画布",
        icon: <FullWidthIcon />,
        keywords: "fullwidth width quankuan 全宽 宽屏 排版",
        run: () => {
          void updatePageStyle({ fullWidth: !activePageStyle.fullWidth });
        },
      });
    }

    list.push({
      id: "go-home",
      label: "返回首页",
      hint: "打开工作台首页概览",
      icon: <PaletteHomeIcon />,
      keywords: "home dashboard shouye 首页 工作台",
      run: () => {
        clearActiveNode("push");
      },
    });

    return list;
  }, [
    themePref,
    activeNode,
    activePageStyle.fullWidth,
    updatePageStyle,
    clearActiveNode,
    defaultSpaceId,
    creating,
  ]);

  return (
    <div
      className={styles.shell}
      style={collapsed ? undefined : { ["--rail-w" as string]: `${railWidth}px` }}
      data-rail-collapsed={String(collapsed)}
      data-drawer-open={String(narrow && drawerOpen)}
      onPointerDown={onSwipeStart}
      onPointerMove={onSwipeMove}
      onPointerUp={onSwipeEnd}
      onPointerCancel={onSwipeEnd}
      onClickCapture={(e) => {
        // 侧滑结束时手指落点常常就在某个导航项上，浏览器随后会补一个 click。
        // 那一下不该选中它，否则滑一下抽屉还会跳一篇文档
        if (Date.now() - lastSwipeEnd.current < 300) {
          e.preventDefault();
          e.stopPropagation();
        }
      }}
    >
      {/* ── Rail ── */}
      <nav className={styles.rail} aria-label="工作区导航">
        {!collapsed && !narrow && (
          <div
            className={styles.railHandle}
            role="separator"
            aria-orientation="vertical"
            aria-label="调整侧栏宽度"
            aria-valuemin={RAIL_WIDTH_MIN}
            aria-valuemax={RAIL_WIDTH_MAX}
            aria-valuenow={railWidth}
            tabIndex={0}
            onPointerDown={(e) => {
              const startX = e.clientX;
              const startW = railWidth;
              const handle = e.currentTarget;
              handle.setPointerCapture(e.pointerId);
              handle.dataset.dragging = "true";
              const move = (ev: PointerEvent) => setRailWidth(clampRailWidth(startW + ev.clientX - startX));
              const up = (ev: PointerEvent) => {
                handle.dataset.dragging = "false";
                handle.removeEventListener("pointermove", move);
                handle.removeEventListener("pointerup", up);
                localStorage.setItem(RAIL_WIDTH_KEY, String(clampRailWidth(startW + ev.clientX - startX)));
              };
              e.currentTarget.addEventListener("pointermove", move);
              e.currentTarget.addEventListener("pointerup", up);
            }}
            onKeyDown={(e) => {
              const step = e.key === "ArrowRight" ? 10 : e.key === "ArrowLeft" ? -10 : 0;
              if (!step) return;
              e.preventDefault();
              setRailWidth((w) => {
                const next = clampRailWidth(w + step);
                localStorage.setItem(RAIL_WIDTH_KEY, String(next));
                return next;
              });
            }}
          />
        )}
        <div className={styles.railTop}>
          {!collapsed && (
            <button
              ref={workspaceBtnRef}
              type="button"
              className={styles.workspaceBtn}
              data-testid="sidebar-workspace-menu"
              aria-haspopup="menu"
              aria-expanded={accountMenuOpen}
              aria-label="工作区与账号菜单"
              onClick={() => {
                setCreateOpen(false);
                setAccountMenuOpen((v) => !v);
              }}
            >
              <span className={styles.workspaceBadge} aria-hidden="true">
                {(spaceName.trim()[0] || "S").toUpperCase()}
              </span>
              <span className={styles.workspaceName}>{spaceName}</span>
              <svg
                className={styles.workspaceChevron}
                width="12"
                height="12"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <polyline points="6 9 12 15 18 9" />
              </svg>
            </button>
          )}
          {!collapsed && (
            <div className={styles.createWrap}>
              <IconButton
                ref={createBtnRef}
                size="sm"
                aria-label="新建或捕获"
                aria-haspopup="menu"
                aria-expanded={createOpen}
                data-testid="sidebar-create-trigger"
                onClick={() => {
                  setAccountMenuOpen(false);
                  if (!createOpen) updateCreateMenuPos();
                  setCreateOpen((open) => !open);
                }}
              >
                <PlusIcon />
              </IconButton>
            </div>
          )}
          <button
            type="button"
            className={styles.collapseBtn}
            onClick={toggleRail}
            title={
              narrow
                ? `关闭侧栏 (${formatShortcut("Esc")})`
                : collapsed
                  ? `展开侧栏 (${formatShortcut("Mod+\\")})`
                  : `折叠侧栏 (${formatShortcut("Mod+\\")})`
            }
            aria-expanded={!collapsed}
          >
            <CollapseIcon collapsed={collapsed} />
          </button>
        </div>

        {!collapsed && (
          <button
            className={styles.searchBox}
            onClick={() => openSearchPalette("all")}
            title={`检索 (${formatShortcut("Mod+K")})`}
          >
            <SearchIcon />
            <span>搜索文档、块、命令…</span>
            <kbd>{formatShortcut("Mod+K")}</kbd>
          </button>
        )}

        <div className={styles.navTree}>
          {collapsed && (
            <>
              <div className={styles.navSection} data-testid="sidebar-collapsed-actions">
                <button
                  type="button"
                  className={styles.navItem}
                  data-testid="sidebar-collapsed-search"
                  aria-label="搜索文档、块、命令"
                  title={`搜索 (${formatShortcut("Mod+K")})`}
                  onClick={() => openSearchPalette("all")}
                >
                  <SearchIcon />
                </button>
                <button
                  type="button"
                  className={styles.navItem}
                  data-testid="sidebar-collapsed-create"
                  aria-label="新建空白文档"
                  title="新建空白文档"
                  disabled={creating || !defaultSpaceId}
                  onClick={() => void createDoc()}
                >
                  <PlusIcon />
                </button>
                <button
                  type="button"
                  className={styles.navItem}
                  data-testid="sidebar-collapsed-capture"
                  aria-label="快速捕获"
                  title={`快速捕获 (${formatShortcut("Alt+N")})`}
                  onClick={() => setCapture({})}
                >
                  <BoltIcon size={16} />
                </button>
              </div>
              <div className={styles.collapsedDivider} role="separator" />
            </>
          )}

            <div className={styles.navSection} data-testid="sidebar-top-nav">
              <button
                className={styles.navItem}
                aria-selected={!activeNode && !inboxOpen}
                data-testid="sidebar-home"
                aria-label="首页"
                title="首页"
                onClick={() => {
                  setInboxOpen(false);
                  setInboxTabRequest(null);
                  clearActiveNode("push");
                  setDrawerOpen(false);
                }}
              >
                <HomeIcon />
                {!collapsed && <span className={styles.navText}>首页</span>}
              </button>
              <button
                className={styles.navItem}
                aria-selected={inboxOpen}
                data-testid="sidebar-inbox"
                aria-label={
                  spaces.length > 1
                    ? `全局收件箱（全部空间），${inboxTotal} 条待处理`
                    : `收件箱，${inboxTotal} 条待处理`
                }
                title={
                  spaces.length > 1
                    ? `全局收件箱（跨全部空间汇总），${inboxTotal} 条待处理`
                    : `收件箱，${inboxTotal} 条待处理`
                }
                onClick={() => openInbox()}
              >
                <InboxIcon />
                {!collapsed && <span className={styles.navText}>收件箱</span>}
                {!collapsed && spaces.length > 1 && (
                  <span className={styles.navScopeHint} data-testid="sidebar-inbox-scope">全部</span>
                )}
                {!collapsed && inboxTotal > 0 && <Tag color="red" size="sm">{inboxTotal}</Tag>}
                {collapsed && inboxTotal > 0 && <span className={styles.collapsedInboxDot} aria-hidden="true" />}
              </button>
            </div>

          {!collapsed && favoriteNodes.length > 0 && (
            <div className={styles.navSection} data-testid="sidebar-favorites">
              <p className={styles.navLabel}>收藏夹</p>
              <ul className={styles.navList} aria-label="收藏夹">
                {favoriteNodes.map((fav) => {
                  const favIcon = readPageIcon(fav.props);
                  return (
                    <li
                      key={fav.id}
                      className={styles.navItem}
                      aria-selected={activeNode?.id === fav.id}
                      onClick={() => openById(fav.id)}
                      tabIndex={0}
                      onKeyDown={(e) => e.key === "Enter" && openById(fav.id)}
                      title={fav.title || "无标题"}
                      data-fav-node-id={fav.id}
                    >
                      {favIcon ? (
                        <span className={styles.navEmoji} aria-hidden>{favIcon}</span>
                      ) : fav.type === "collection" ? (
                        <CollectionIcon className={styles.navIcon} />
                      ) : (
                        <DocIcon className={styles.navIcon} />
                      )}
                      <span className={styles.navText}>{fav.title || "无标题"}</span>
                      <button
                        type="button"
                        className={styles.rowAction}
                        aria-label={`取消收藏「${fav.title || "无标题"}」`}
                        title="取消收藏"
                        data-testid="fav-unstar-btn"
                        onClick={(e) => {
                          e.stopPropagation();
                          toggleFavorite(fav.id);
                        }}
                      >
                        <StarIcon filled size={16} className={styles.favStarIcon} />
                      </button>
                    </li>
                  );
                })}
              </ul>
            </div>
          )}

          {!collapsed && (
          <div className={styles.navSection} style={{ flex: 1 }}>
            <div className={styles.navLabelRow}>
              <p className={styles.navLabel}>空间</p>
              <button
                type="button"
                className={styles.navLabelAction}
                aria-label="在当前空间新建空白文档"
                title="新建空白文档"
                data-testid="space-create-doc-btn"
                disabled={creating || !defaultSpaceId}
                onClick={() => void createDoc()}
              >
                <PlusIcon />
              </button>
            </div>
            <ul
              className={styles.navList}
              role="listbox"
              aria-label="文档列表"
              onPointerOver={onNavHoverPrefetch}
              onPointerLeave={cancelNavHoverPrefetch}
              onFocus={onNavHoverPrefetch}
            >
              {tree.length === 0 ? (
                !collapsed && <li className={styles.navEmpty}>暂无文档</li>
              ) : (
                visibleRootTree.map((entry) => (
                  <TreeRow
                    key={entry.node.id}
                    entry={entry}
                    depth={0}
                    collapsed={collapsed}
                    collapsedFolders={collapsedFolders}
                    activeId={activeNode?.id ?? null}
                    sidebarFocusId={sidebarFocusId}
                    allNodes={nodes}
                    dragNodeId={dragNodeId}
                    dragNodeIdRef={dragNodeIdRef}
                    dropTarget={dropTarget}
                    onDragStartNode={(id) => {
                      dragNodeIdRef.current = id;
                      setDragNodeId(id);
                      setRowMenu(null);
                    }}
                    onDragOverNode={(targetId, zone) => {
                      setDropTarget((prev) =>
                        prev?.nodeId === targetId && prev.zone === zone
                          ? prev
                          : { nodeId: targetId, zone },
                      );
                    }}
                    onDragLeaveNode={(targetId) => {
                      setDropTarget((prev) => (prev?.nodeId === targetId ? null : prev));
                    }}
                    onDropNode={(draggedId, targetNode, zone) => {
                      dragNodeIdRef.current = null;
                      setDragNodeId(null);
                      setDropTarget(null);
                      if (draggedId === targetNode.id || isDescendant(nodes, draggedId, targetNode.id)) {
                        return;
                      }
                      if (zone === "inside") {
                        void moveNode(draggedId, {
                          parentId: targetNode.id,
                          spaceId: targetNode.spaceId,
                        });
                      } else if (zone === "before") {
                        void moveNode(draggedId, {
                          parentId: targetNode.parentId ?? null,
                          spaceId: targetNode.spaceId,
                          beforeId: targetNode.id,
                        });
                      } else {
                        void moveNode(draggedId, {
                          parentId: targetNode.parentId ?? null,
                          spaceId: targetNode.spaceId,
                          afterId: targetNode.id,
                        });
                      }
                    }}
                    onDragEndNode={() => {
                      dragNodeIdRef.current = null;
                      setDragNodeId(null);
                      setDropTarget(null);
                    }}
                    onToggle={(id) =>
                      setCollapsedFolders((prev) => {
                        const next = new Set(prev);
                        if (next.has(id)) next.delete(id);
                        else next.add(id);
                        return next;
                      })
                    }
                    onSelect={(n) => openById(n.id)}
                    onCreateChild={(n) => void createChild(n)}
                    onToggleFavorite={(n) => toggleFavorite(n.id)}
                    onCopyLink={(n) => void copyPageLink(n.id)}
                    onDuplicate={(n) => void duplicateNodeById(n.id)}
                    onMoveModal={(n) => setMoveTargetNode(n)}
                    onDelete={(n) => void deleteNode(n)}
                    onRename={(n, title) => void renameNode(n, title)}
                    rowMenu={rowMenu}
                    onRowMenu={setRowMenu}
                  />
                ))
              )}
            </ul>
            {(hiddenRootCount > 0 || (showAllRootPages && tree.length > SIDEBAR_ROOT_LIMIT)) && (
              <button
                type="button"
                className={styles.treeMoreBtn}
                data-testid="sidebar-root-toggle"
                onClick={() => setShowAllRootPages((v) => !v)}
              >
                <MoreIcon />
                <span>{showAllRootPages ? "收起列表" : `展开其余 ${hiddenRootCount} 项`}</span>
              </button>
            )}
          </div>
          )}
        </div>

        {!collapsed && (() => {
          const agents = presence.filter((p) => p.kind === "agent");
          const editing = agents.filter((p) => p.activity === "editing");
          if (agents.length === 0) return null;
          const primary = editing[0] ?? agents[0]!;
          const label =
            agents.length === 1 || editing.length > 0
              ? primary.summary
                ? `${primary.displayName} · ${primary.summary}`
                : editing.length > 0
                  ? `${primary.displayName}…`
                  : primary.displayName
              : `${agents.length} 个 Agent`;
          const title = agents
            .map((a) => `${a.displayName}（${a.summary || (a.activity === "editing" ? "正在写入" : "正在查看")}）`)
            .join("、");
          return (
            <div className={styles.agentStatus} title={title}>
              <span className={styles.agentDot} aria-hidden />
              <span className={styles.agentLabel}>{label}</span>
              <span className={styles.agentCount}>
                {editing.length > 0 ? "写入中" : "在线"}
              </span>
            </div>
          );
        })()}

        <div className={styles.railFooter}>
          <button
            type="button"
            className={styles.settingsEntryBtn}
            data-testid="sidebar-trash"
            onClick={() => {
              setTrashOpen(true);
              setDrawerOpen(false);
            }}
            title="回收站"
            aria-label="回收站"
          >
            <LucideTrashIcon size={16} className={styles.footerIcon} />
            {!collapsed && <span className={styles.navText}>回收站</span>}
          </button>
        </div>
      </nav>

      {/* ── Main ── */}
      <div className={styles.main} data-panel-open={String(panelOpen)}>
        <div className={styles.canvas}>
          <header className={styles.topbar}>
            {narrow && (
              <button
                className={styles.iconBtn}
                onClick={toggleRail}
                title={`打开侧栏 (${formatShortcut("Mod+\\")})`}
                aria-label="打开侧栏"
                aria-expanded={drawerOpen}
              >
                <MenuIcon />
              </button>
            )}
            <nav className={styles.breadcrumb} aria-label="当前位置">
              <button className={styles.breadcrumbItem} onClick={() => parent ? openById(parent.id) : clearActiveNode("push")}>
                {parent ? parent.title || "无标题" : breadcrumbSpaceName}
              </button>
              {activeNode && (
                <>
                  <span className={styles.breadcrumbSep} aria-hidden>/</span>
                  <span className={`${styles.breadcrumbItem} ${styles.breadcrumbCurrent}`} title={currentReviewState === "verified" ? "已验证知识：Agent 修改将强制进入人工审批（L3）" : undefined} data-testid="breadcrumb-current">
                    {docTitle || "无标题"}
                  </span>
                  {currentReviewState === "stale" && (
                    <span
                      className={styles.staleBadge}
                      title="已过期知识：已进入收件箱「过期知识」分栏等待人工复盘确认"
                    >
                      已过期
                    </span>
                  )}
                  {activeNode.type !== "collection" && activePageStyle.locked && (
                    <span
                      className={styles.lockedBadge}
                      data-testid="topbar-locked-badge"
                      title="页面已锁定，防止误编辑"
                    >
                      <LockIcon size={16} className={styles.lockedBadgeIcon} />
                      <span>已锁定</span>
                    </span>
                  )}
                </>
              )}
            </nav>
            <span className={styles.spacer} />
            {activeNode && activeNode.type !== "collection" && activeNode.type !== "record" && <span className={styles.statusAnchor} aria-hidden />}

            <input
              id="syno-import-md-input"
              name="importMarkdownFile"
              ref={fileInputRef}
              type="file"
              accept=".md,.markdown,.txt,text/markdown,text/plain"
              onChange={onPickFile}
              hidden
            />
            <input
              id="syno-import-vault-input"
              name="importVaultFile"
              ref={vaultInputRef}
              type="file"
              multiple
              {...({ webkitdirectory: "", directory: "" } as Record<string, string>)}
              onChange={onPickVault}
              hidden
            />
            {activeNode && editedRelative && (
              <button
                ref={editedButton}
                type="button"
                className={styles.topbarEditedBtn}
                data-testid="topbar-edited-time"
                data-active={rightPanel === "audit" ? "true" : undefined}
                aria-pressed={rightPanel === "audit"}
                aria-label="查看页面动态"
                title={editedFull || undefined}
                onClick={togglePanel}
              >
                上次编辑 {editedRelative}
              </button>
            )}
            {activeNode && defaultSpaceId && (
              <Button variant="ghost"
                type="button"
                className={styles.topbarActionBtn}
                ref={shareBtnRef}
                onClick={() => {
                  const rect = shareBtnRef.current?.getBoundingClientRect();
                  setShareTarget({
                    nodeId: activeNode.id,
                    spaceId: activeNode.spaceId ?? defaultSpaceId,
                    tab: "share",
                    anchorRect: rect
                      ? { top: rect.top, right: rect.right, bottom: rect.bottom, left: rect.left }
                      : null,
                  });
                }}
                title="公开分享当前页面或整个空间，管理密码、有效期与访客评论"
                aria-label="公开分享"
              >
                <ShareIcon />
                <span>分享</span>
              </Button>
            )}
            {activeNode && (
              <Button variant="ghost"
                type="button"
                className={styles.topbarActionBtn}
                data-active={rightPanel === "comments" ? "true" : undefined}
                aria-pressed={rightPanel === "comments"}
                ref={commentsButton}
                onClick={() => toggleRightPanel("comments")}
                title="查看或发表评论"
                aria-label={`评论，${openCommentCount} 条未解决`}
                data-testid="topbar-comments-btn"
              >
                <CommentIcon />
                <span className={styles.topbarBadge} data-testid="topbar-comments-badge">{openCommentCount}</span>
              </Button>
            )}
            {activeNode && (
              <IconButton
                type="button"
                className={styles.topbarIconBtn}
                data-active={isFavorite ? "true" : undefined}
                data-favorite={isFavorite ? "true" : "false"}
                aria-pressed={isFavorite}
                onClick={() => toggleFavorite()}
                title={isFavorite ? "取消收藏" : "收藏页面"}
                aria-label={isFavorite ? "取消收藏" : "收藏页面"}
                data-testid="topbar-favorite-btn"
              >
                <StarIcon filled={isFavorite} />
              </IconButton>
            )}
            {activeNode && (
            <div className={styles.menuWrap} ref={menuRef}>
              <IconButton
                className={styles.menuBtn}
                ref={moreButton}
                onClick={() => setShowMenu((v) => !v)}
                aria-haspopup="menu"
                aria-expanded={showMenu}
                title="更多操作"
                aria-label="更多操作"
                data-testid="topbar-more-btn"
              >
                <MoreIcon />
              </IconButton>
              {showMenu && (
                <Suspense fallback={null}>
                  <PageOverflowMenu
                    open={showMenu}
                    onClose={() => setShowMenu(false)}
                    isCollection={activeNode.type === "collection"}
                    font={activePageStyle.font ?? "sans"}
                    onSetFont={(font) => void updatePageStyle({ font })}
                    smallText={Boolean(activePageStyle.smallText)}
                    onToggleSmallText={() => void updatePageStyle({ smallText: !activePageStyle.smallText })}
                    fullWidth={Boolean(activePageStyle.fullWidth)}
                    onToggleFullWidth={() => void updatePageStyle({ fullWidth: !activePageStyle.fullWidth })}
                    locked={Boolean(activePageStyle.locked)}
                    onToggleLocked={() => void updatePageStyle({ locked: !activePageStyle.locked })}
                    reviewState={currentReviewState}
                    verifyDueDays={verifyDueDays}
                    onChangeVerifyDueDays={setVerifyDueDays}
                    onMarkVerified={() => void updateReviewState("verified")}
                    onClearVerified={() => void updateReviewState("draft")}
                    onMarkStale={() => void updateReviewState("stale")}
                    reviewBusy={reviewBusy || busy !== null}
                    copiedLink={copiedLink}
                    duplicating={duplicating}
                    importDisabled={!defaultSpaceId || busy !== null}
                    exportDisabled={!activeNode || busy !== null || singleExporting}
                    auditActive={rightPanel === "audit"}
                    historyActive={rightPanel === "revisions"}
                    onCopyLink={() => void copyPageLink()}
                    onDuplicate={() => void duplicateActiveNode()}
                    onMove={() => setMoveTargetNode(activeNode)}
                    onTrash={() => void deleteNode(activeNode)}
                    onOpenBlockAcl={() => setNodePermTarget({ nodeId: activeNode.id, tab: "blocks" })}
                    onOpenPermissions={() => {
                      setInboxOpen(false);
                      setSettingsState({
                        open: true,
                        tab: "permissions",
                        object: `node:${activeNode.id}`,
                        principalId: null,
                      });
                    }}
                    onOpenAudit={() => togglePanel()}
                    onOpenHistory={() => openRightPanel("revisions")}
                    onImportMarkdown={() => fileInputRef.current?.click()}
                    onOpenExport={() => {
                      setShowMenu(false);
                      setSingleExportOpen(true);
                    }}
                    wordCount={activeNode.type === "collection" ? null : wordCount}
                    editedRelative={editedRelative || null}
                    editedFull={editedFull || null}
                  />
                </Suspense>
              )}
            </div>
            )}
          </header>

          {progress && (
            <div className={styles.notice} role="status" aria-live="polite">
              <span>{progress}</span>
            </div>
          )}
          {(isOffline || offlinePendingItems.length > 0 || offlineConflictItems.length > 0) && (
            <div
              className={styles.offlineBanner}
              data-mode={
                isOffline
                  ? "offline"
                  : offlineConflictItems.length > 0
                    ? "conflict"
                    : "pending"
              }
              data-testid="offline-queue-banner"
              role="status"
              aria-live="assertive"
            >
              <div className={styles.offlineBannerRow}>
                <WifiOffIcon />
                <span className={styles.offlineBannerText}>
                  {isOffline
                    ? offlinePendingItems.length > 0
                      ? `离线中 — 已缓存内容可正常阅读 · 待同步 ${offlinePendingItems.length} 条本地队列`
                      : "离线中 — 已缓存的内容可正常阅读，新建/快速捕获将写入本地队列"
                    : offlineConflictItems.length > 0
                      ? `有 ${offlineConflictItems.length} 条离线队列同步失败，请重试或丢弃`
                      : syncingQueue
                        ? `正在同步 ${offlinePendingItems.length} 条离线队列…`
                        : `发现 ${offlinePendingItems.length} 条待同步离线记录`}
                </span>
                {!isOffline && offlinePendingItems.length > 0 && (
                  <button
                    type="button"
                    className={styles.offlineActionBtn}
                    disabled={syncingQueue}
                    data-testid="offline-queue-sync-btn"
                    onClick={() => void runOfflineFlush()}
                  >
                    {syncingQueue ? "同步中…" : "立即同步"}
                  </button>
                )}
                {!isOffline && offlineConflictItems.length > 0 && (
                  <button
                    type="button"
                    className={styles.offlineActionBtn}
                    disabled={syncingQueue}
                    data-testid="offline-queue-retry-btn"
                    onClick={() => {
                      retryConflictItems(principalId);
                      void runOfflineFlush();
                    }}
                  >
                    全部重试
                  </button>
                )}
              </div>
              {offlineConflictItems.length > 0 && (
                <ul className={styles.offlineConflictList}>
                  {offlineConflictItems.map((item) => (
                    <li key={item.id} className={styles.offlineConflictRow}>
                      <span className={styles.offlineConflictText}>
                        {item.kind === "capture"
                          ? `速记「${item.text.slice(0, 24)}」`
                          : `新建文档「${item.title || "未命名"}」`}
                        {item.lastError ? `：${item.lastError}` : ""}
                      </span>
                      <button
                        type="button"
                        className={styles.offlineDiscardBtn}
                        onClick={() => removeOfflineItem(principalId, item.id)}
                      >
                        丢弃
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
          {notice && (
            <div className={styles.notice} role="status">
              <div className={styles.noticeBody}>
                <div>{notice.title}</div>
                {notice.items && (
                  <ul className={styles.noticeItems}>
                    {notice.items.map((item, i) => <li key={i}>{item}</li>)}
                  </ul>
                )}
                {notice.hint && <div className={styles.noticeHint}>{notice.hint}</div>}
              </div>
              <button className={styles.noticeClose} onClick={() => setNotice(null)} aria-label="关闭提示" type="button"><XIcon size={20} /></button>
            </div>
          )}

          <div className={styles.canvasScroll} ref={canvasScrollRef}>
            {activeNode ? (
              activeNode.type === "collection" ? (
                <div className={styles.collectionPane} data-testid="collection-pane">
                  {/* 标题与单行统一工具栏全部由 CollectionPane 承接（N4 校准） */}
                  <Suspense
                    fallback={
                      <div className={styles.editorSkeleton} aria-busy="true" aria-label="正在载入数据库">
                        {[0, 1, 2, 3, 4].map((i) => (
                          <div key={i} className={styles.skelLine} style={{ width: "100%" }} />
                        ))}
                      </div>
                    }
                  >
                    <CollectionPane
                      key={activeNode.id}
                      collectionId={activeNode.id}
                      title={docTitle}
                      onTitleChange={(nextTitle: string) => syncNodeTitle(activeNode.id, nextTitle)}
                      nodeProps={activeNodeRecord?.props}
                      onUpdateProps={(patch: Record<string, unknown>) => updateNodeProps(activeNode.id, patch)}
                      token={token}
                      onRecordsChanged={refreshNodes}
                      onOpenRecordFullPage={(recId: string) => openById(recId)}
                      peekCloseSignal={peekCloseSignal}
                      onPeekChange={onPeekChange}
                    />
                  </Suspense>
                </div>
              ) : activeNode.type === "record" ? (
                <Suspense
                  fallback={
                    <div className={styles.editorSkeleton} aria-busy="true" aria-label="正在载入记录">
                      <div className={styles.skelTitle} />
                      {[84, 72, 90, 64, 78].map((w, i) => (
                        <div key={i} className={styles.skelLine} style={{ width: `${w}%` }} />
                      ))}
                    </div>
                  }
                >
                  <RecordFullPage
                    key={activeNode.id}
                    recordId={activeNode.id}
                    token={token}
                    pageStyle={activePageStyle}
                    nodeProps={activeNodeRecord?.props}
                    onUpdateProps={(patch: Record<string, unknown>) => updateNodeProps(activeNode.id, patch)}
                    onTitleChange={(nextTitle: string) => syncNodeTitle(activeNode.id, nextTitle)}
                    onOpenNode={openById}
                    onNodesChanged={refreshNodes}
                    onPresenceChange={setCollabPresence}
                    onWordCountChange={setWordCount}
                    onMetaLoaded={handleEditorMetaLoaded}
                    onSaved={handleEditorSaved}
                  />
                </Suspense>
              ) : (
                <EditorBoundary key={activeNode.id} nodeId={activeNode.id}>
                  {EditorPaneComponent ? (
                    <EditorPaneComponent
                      nodeId={activeNode.id}
                      token={token}
                      onTitleChange={(nextTitle) => syncNodeTitle(activeNode.id, nextTitle)}
                      onOpenNode={openById}
                      onNodesChanged={refreshNodes}
                      onPresenceChange={setCollabPresence}
                      pageStyle={activePageStyle}
                      nodeProps={activeNode.props}
                      onUpdateProps={(patch) => updateNodeProps(activeNode.id, patch)}
                      onWordCountChange={setWordCount}
                      onMetaLoaded={handleEditorMetaLoaded}
                      onSaved={handleEditorSaved}
                      externalTitle={externalTitle}
                      autoFocusTitle={activeNode.id === autoFocusNodeId}
                      onTitleAutoFocused={() =>
                        setAutoFocusNodeId((cur) => (cur === activeNode.id ? null : cur))
                      }
                      activeCommentId={activeCommentId}
                      onRequestInlineComment={(req) => {
                        setPendingInlineComment(req);
                        openRightPanel("comments");
                      }}
                      onSelectComment={(commentId) => {
                        setActiveCommentId(commentId);
                        openRightPanel("comments");
                      }}
                      removeCommentSignal={removeCommentSignal}
                      focusCommentSignal={focusCommentSignal}
                      onInboxChanged={refreshInboxCount}
                      onOpenInbox={() => openInbox("proposals")}
                    />
                  ) : (
                    <div className={styles.editorSkeleton} aria-busy="true" aria-label="正在载入编辑器">
                      <div className={styles.skelTitle} />
                      {[92, 78, 86, 64, 90, 72, 48].map((w, i) => (
                        <div key={i} className={styles.skelLine} style={{ width: `${w}%` }} />
                      ))}
                    </div>
                  )}
                </EditorBoundary>
              )
            ) : (
              <Suspense
                fallback={
                  <div className={styles.editorSkeleton} aria-busy="true" aria-label="正在载入首页">
                    <div className={styles.skelTitle} />
                    {[90, 75, 82, 60].map((w, i) => (
                      <div key={i} className={styles.skelLine} style={{ width: `${w}%` }} />
                    ))}
                  </div>
                }
              >
                <HomePane
                  token={token}
                  spaceName={spaceName}
                  spaceCount={spaces.length}
                  nodes={sidebarNodes}
                  favoriteNodes={favoriteNodes}
                  inboxTotal={inboxTotal}
                  inboxStaleCount={inboxStaleCount}
                  creating={creating}
                  canCreate={Boolean(defaultSpaceId)}
                  busyImport={busy !== null}
                  onOpenNode={(id) => openById(id)}
                  onCreateDoc={() => void createDoc()}
                  onCreateCollection={() => void createCollection()}
                  onOpenCapture={() => setCapture({})}
                  onOpenSearch={() => openSearchPalette("all")}
                  onOpenInbox={openInbox}
                  onImportMarkdown={() => fileInputRef.current?.click()}
                  onConnectAgent={() => setAgentQuickStartOpen(true)}
                />
              </Suspense>
            )}
          </div>
        </div>

        {rightPanel === "audit" && (
          <Suspense fallback={null}>
            <AuditPanel
              token={token}
              nodeId={activeNode?.id ?? null}
              nodeTitle={docTitle || null}
              narrow={narrow}
              onClose={() => {
                setRightPanel(null);
                if (!narrow) editedButton.current?.focus();
              }}
              onOpenHistory={() => openRightPanel("revisions")}
              onSelectNode={(nodeId) => {
                if (narrow) setRightPanel(null);
                openById(nodeId);
              }}
            />
          </Suspense>
        )}

        {rightPanel === "comments" && (
          <Suspense fallback={null}>
            <CommentsDrawer
              narrow={narrow}
              token={token}
              nodeId={activeNode?.id ?? null}
              nodeTitle={docTitle || null}
              activeCommentId={activeCommentId}
              pendingInline={pendingInlineComment}
              onSelectComment={(commentId, blockId) => {
                setActiveCommentId(commentId);
                if (commentId) {
                  setFocusCommentSignal((prev) => ({
                    commentId,
                    blockId,
                    seq: (prev?.seq ?? 0) + 1,
                  }));
                }
              }}
              onCancelPendingInline={() => setPendingInlineComment(null)}
              onInlineCommentCreated={(commentId) => {
                setPendingInlineComment(null);
                setActiveCommentId(commentId);
              }}
              onCommentDeleted={(commentId) => {
                setRemoveCommentSignal((prev) => ({
                  commentId,
                  seq: (prev?.seq ?? 0) + 1,
                }));
                setActiveCommentId((cur) => (cur === commentId ? null : cur));
              }}
              onOpenCountChange={setOpenCommentCount}
              onClose={() => {
                setRightPanel(null);
                if (!narrow) commentsButton.current?.focus();
              }}
            />
          </Suspense>
        )}

        {rightPanel === "revisions" && (
          <Suspense fallback={null}>
            <RevisionHistoryDrawer
              narrow={narrow}
              token={token}
              nodeId={activeNode?.id ?? null}
              nodeTitle={docTitle || null}
              onRestored={(restored) => {
                syncNodeTitle(restored.id, restored.title, {
                  updatedAt: restored.updatedAt,
                  pushToEditor: true,
                });
                if (!getCachedDocMeta(restored.id) && activeNode && activeNode.id === restored.id && activeNode.spaceId) {
                  putCachedDocMeta({
                    id: restored.id,
                    title: restored.title,
                    spaceId: activeNode.spaceId,
                    props: activeNode.props,
                    updatedAt: restored.updatedAt ?? activeNode.updatedAt,
                  });
                }
              }}
              onClose={() => {
                setRightPanel(null);
                moreButton.current?.focus();
              }}
            />
          </Suspense>
        )}
      </div>

      {overlayOpen && <div className={styles.scrim} onClick={closeOverlays} aria-hidden />}

      {narrow &&
        !drawerOpen &&
        !rightPanel &&
        !inboxOpen &&
        !trashOpen &&
        !settingsState.open && (
          <nav
            className={styles.mobileBottomBar}
            aria-label="移动端快捷导航"
            data-testid="mobile-bottom-bar"
          >
            <button
              type="button"
              className={styles.mobileBottomBtn}
              data-active={!activeNode ? "true" : undefined}
              onClick={() => clearActiveNode("push")}
            >
              <HomeIcon />
              <span>首页</span>
            </button>
            <button
              type="button"
              className={styles.mobileBottomBtn}
              onClick={() => openSearchPalette("all")}
            >
              <SearchIcon />
              <span>搜索</span>
            </button>
            <button
              type="button"
              className={styles.mobileBottomCaptureBtn}
              data-testid="mobile-bottom-capture"
              onClick={() => setCapture({})}
            >
              <BoltIcon size={16} />
              <span>速记</span>
              {offlinePendingItems.length > 0 && (
                <span className={styles.mobileBottomBadge}>{offlinePendingItems.length}</span>
              )}
            </button>
            <button
              type="button"
              className={styles.mobileBottomBtn}
              data-testid="mobile-bottom-inbox"
              onClick={() => openInbox("proposals")}
            >
              <InboxIcon />
              <span>收件箱</span>
              {inboxTotal > 0 && (
                <span className={styles.mobileBottomBadge}>{inboxTotal}</span>
              )}
            </button>
          </nav>
        )}

      {createOpen && !collapsed && createMenuPos && createPortal(
        <div
          ref={createMenuRef}
          className={styles.createMenu}
          data-testid="sidebar-create-menu"
          style={{
            top: createMenuPos.top,
            ...(createMenuPos.right !== undefined
              ? { right: createMenuPos.right }
              : { left: createMenuPos.left }),
          }}
        >
          <Menu aria-label="新建或捕获">
            <MenuItem
              disabled={creating || !defaultSpaceId}
              onClick={() => {
                setCreateOpen(false);
                void createDoc();
              }}
            >
              新建文档
            </MenuItem>
            <MenuItem
              disabled={creating || !defaultSpaceId}
              onClick={() => {
                setCreateOpen(false);
                void createCollection();
              }}
            >
              新建数据库
            </MenuItem>
            <MenuItem
              disabled={!defaultSpaceId || busy !== null}
              data-testid="sidebar-create-import-md"
              onClick={() => {
                setCreateOpen(false);
                setDrawerOpen(false);
                fileInputRef.current?.click();
              }}
            >
              导入 Markdown
            </MenuItem>
            <MenuItem
              onClick={() => {
                setCreateOpen(false);
                setCapture({});
                setDrawerOpen(false);
              }}
            >
              快速捕获
            </MenuItem>
          </Menu>
        </div>,
        document.body,
      )}

      <Suspense fallback={null}>
      {accountMenuOpen && !collapsed && (
        <WorkspaceAccountMenu
          token={token}
          spaces={spaces}
          activeSpaceId={defaultSpaceId}
          themePref={themePref}
          triggerRef={workspaceBtnRef}
          onSelectSpace={switchSpace}
          onCreateSpace={handleCreateSpace}
          onChangeTheme={(pref) => {
            setThemePref(pref);
            applyThemePref(pref);
          }}
          onOpenSettings={() => {
            setInboxOpen(false);
            setSettingsState({
              open: true,
              tab: "general",
              object: activeNode ? `node:${activeNode.id}` : null,
              principalId: null,
            });
            setDrawerOpen(false);
          }}
          onLogout={onLogout}
          onClose={() => setAccountMenuOpen(false)}
        />
      )}

      {searchMounted && (
      <SearchPalette
        open={searchOpen}
        initialFilterMode={searchInitialMode}
        openSeq={searchOpenSeq}
        token={token}
        spaceName={spaceName}
        spaces={spaces}
        nodes={nodes}
        commands={paletteCommands}
        onClose={() => setSearchOpen(false)}
        onPick={(id, blockId) => {
          setSearchOpen(false);
          openById(id);
          if (blockId) {
            const nextHash = `#block-${blockId}`;
            if (window.location.hash === nextHash) {
              window.dispatchEvent(new HashChangeEvent("hashchange"));
            } else {
              window.location.hash = nextHash;
            }
          }
        }}
      />
      )}

      {inboxOpen && (
        <ProposalInbox
          token={token}
          leftOffset={narrow ? 0 : collapsed ? 48 : railWidth}
          spaces={spaces}
          activeSpaceId={defaultSpaceId}
          initialTab={inboxTabRequest?.tab}
          initialTabVersion={inboxTabRequest?.version}
          onClose={() => {
            setInboxOpen(false);
            setInboxTabRequest(null);
            refreshInboxCount();
          }}
          onApplied={() => {
            refreshNodes();
            refreshInboxCount();
          }}
          onNavigateNode={(nodeId, blockId) => {
            setInboxOpen(false);
            setInboxTabRequest(null);
            openById(nodeId);
            if (blockId) {
              const nextHash = `#block-${blockId}`;
              if (window.location.hash === nextHash) {
                window.dispatchEvent(new HashChangeEvent("hashchange"));
              } else {
                window.location.hash = nextHash;
              }
            }
          }}
          onCountsChange={setInboxTotal}
        />
      )}

      {capture && (
        <QuickCapture
          token={token}
          principalId={principalId}
          spaceId={defaultSpaceId}
          nodes={nodes}
          initial={capture}
          onClose={() => setCapture(null)}
          onSaved={() => refreshNodes()}
          onQueued={() => setOfflineQueue(listOfflineQueue(principalId))}
          onOpenInbox={(id) => {
            setCapture(null);
            openById(id);
          }}
        />
      )}

      {shareTarget && (
        <ShareModal
          token={token}
          nodeId={shareTarget.nodeId}
          spaceId={shareTarget.spaceId}
          initialTab={shareTarget.tab}
          spaceName={spaceNameById[shareTarget.spaceId] ?? spaceName}
          nodeTitle={activeNode?.title}
          anchorRect={shareTarget.anchorRect ?? null}
          onOpenFullMatrix={object => setSettingsState({ open: true, tab: "permissions", object, principalId: null })}
          onClose={() => setShareTarget(null)}
        />
      )}

      {nodePermTarget && (
        <NodePermissionsModal
          token={token}
          nodeId={nodePermTarget.nodeId}
          initialTab={nodePermTarget.tab}
          onClose={() => setNodePermTarget(null)}
          onOpenFullMatrix={(obj) => {
            setSettingsState({
              open: true,
              tab: "permissions",
              object: obj,
              principalId: null,
            });
          }}
        />
      )}

      {settingsState.open && (
        <WorkspaceSettingsModal
          token={token}
          spaceId={activeNode?.spaceId ?? defaultSpaceId}
          spaceName={spaceName}
          spaces={spaces}
          themePref={themePref}
          onChangeTheme={(pref) => {
            setThemePref(pref);
            applyThemePref(pref);
          }}
          onRefreshSpaces={refreshSpaces}
          initialTab={settingsState.tab}
          initialObject={settingsState.object}
          initialPrincipalId={settingsState.principalId}
          busyImport={busy !== null}
          onClose={() => setSettingsState((prev) => ({ ...prev, open: false }))}
          onPickVault={() => vaultInputRef.current?.click()}
          onNavigateNode={(nodeId) => openById(nodeId)}
          onDataChanged={() => {
            refreshNodes();
            refreshInboxCount();
          }}
          onImported={(rootId) => {
            refreshNodes();
            if (rootId) openById(rootId);
          }}
        />
      )}

      {trashOpen && (
        <TrashModal
          token={token}
          spaces={spaceNameById}
          nodeTitleById={nodeTitleById}
          onClose={() => setTrashOpen(false)}
          onRestored={(restored) => {
            refreshNodes();
            setNotice({ title: `已从回收站恢复「${restored.title || "无标题"}」` });
          }}
          onOpenNode={(nodeId) => {
            setTrashOpen(false);
            openById(nodeId);
          }}
        />
      )}

      {agentQuickStartOpen && (
        <Suspense fallback={null}>
          <AgentQuickStartModal
            open={agentQuickStartOpen}
            token={token}
            onClose={() => setAgentQuickStartOpen(false)}
          />
        </Suspense>
      )}

      {agentDispatchOpen && (
        <Suspense fallback={null}>
          <AgentTaskDispatchModal
            open={agentDispatchOpen}
            token={token}
            nodeId={activeNode?.id ?? null}
            nodeTitle={activeNode ? (docTitle || activeNode.title || "无标题") : null}
            spaceId={activeNode?.spaceId ?? defaultSpaceId}
            spaceName={spaceName}
            onClose={() => setAgentDispatchOpen(false)}
            onConnectAgent={() => setAgentQuickStartOpen(true)}
            onDispatched={(res) => {
              setNotice({
                title: `已向 ${res.agentName} 派发任务`,
                hint:
                  res.matchedWebhooks > 0
                    ? `已写入审计链并触发 ${res.matchedWebhooks} 个 Webhook`
                    : "已写入审计链与 Agent 待办提及",
              });
            }}
          />
        </Suspense>
      )}

      {moveTargetNode && (
        <MoveNodeModal
          node={moveTargetNode}
          nodes={filterNodesBySpace(nodes, moveTargetNode.spaceId ?? defaultSpaceId)}
          spaceName={
            moveTargetNode.spaceId
              ? (spaceNameById[moveTargetNode.spaceId] ?? spaceName)
              : spaceName
          }
          onMove={async (targetParentId) => {
            await moveNode(moveTargetNode.id, {
              parentId: targetParentId,
              spaceId: moveTargetNode.spaceId,
            });
          }}
          onClose={() => setMoveTargetNode(null)}
        />
      )}

      {singleExportOpen && activeNode && (
        <SinglePageExportModal
          open={singleExportOpen}
          nodeTitle={docTitle || "无标题"}
          hasChildren={activeHasChildren}
          exporting={singleExporting}
          onExport={({ blockIds, includeSubpages }) => {
            void exportDoc(blockIds, includeSubpages);
          }}
          onClose={() => {
            if (!singleExporting) setSingleExportOpen(false);
          }}
        />
      )}
      </Suspense>
    </div>
  );
}

interface TreeEntry {
  node: NavNode;
  children: TreeEntry[];
}

/** 按 parentId 组树。排除数据库 record 行（在集合视图内管理）；父节点不在列表里的当作根，避免整棵子树消失。 */
function buildTree(nodes: NavNode[]): TreeEntry[] {
  const visible = nodes.filter((n) => n.type !== "record");
  const byId = new Map(visible.map((n) => [n.id, n]));
  const children = new Map<string | null, NavNode[]>();
  for (const n of visible) {
    const parent = n.parentId && byId.has(n.parentId) ? n.parentId : null;
    const list = children.get(parent) ?? [];
    list.push(n);
    children.set(parent, list);
  }
  const walk = (parent: string | null): TreeEntry[] =>
    (children.get(parent) ?? []).map((node) => ({ node, children: walk(node.id) }));
  return walk(null);
}

function treeEntryContains(entry: TreeEntry, targetId: string): boolean {
  if (entry.node.id === targetId) return true;
  for (const child of entry.children) {
    if (treeEntryContains(child, targetId)) return true;
  }
  return false;
}

function isDescendant(nodes: NavNode[], ancestorId: string, targetId: string): boolean {
  if (ancestorId === targetId) return true;
  const byId = new Map(nodes.map((n) => [n.id, n]));
  let cur = byId.get(targetId)?.parentId ?? null;
  const seen = new Set<string>([targetId]);
  while (cur && !seen.has(cur)) {
    if (cur === ancestorId) return true;
    seen.add(cur);
    cur = byId.get(cur)?.parentId ?? null;
  }
  return false;
}

/** 深度优先收集指定节点在当前空间下的所有子文档，供「包含子页面」单文件导出串联 */
function collectDescendantDocs(
  nodes: NavNode[],
  rootId: string,
  spaceId?: string,
): Array<{ node: NavNode; depth: number }> {
  const childrenMap = new Map<string, NavNode[]>();
  for (const n of nodes) {
    if (!n.parentId) continue;
    if (spaceId && n.spaceId && n.spaceId !== spaceId) continue;
    const list = childrenMap.get(n.parentId) ?? [];
    list.push(n);
    childrenMap.set(n.parentId, list);
  }
  const out: Array<{ node: NavNode; depth: number }> = [];
  const visited = new Set<string>([rootId]);
  const walk = (parentId: string, depth: number) => {
    const kids = childrenMap.get(parentId);
    if (!kids) return;
    for (const child of kids) {
      if (visited.has(child.id)) continue;
      visited.add(child.id);
      if (child.type !== "collection" && child.type !== "record") {
        out.push({ node: child, depth });
      }
      walk(child.id, depth + 1);
    }
  };
  walk(rootId, 1);
  return out;
}

function TreeRow({
  entry,
  depth,
  collapsed,
  collapsedFolders,
  activeId,
  sidebarFocusId,
  allNodes,
  dragNodeId,
  dragNodeIdRef,
  dropTarget,
  onDragStartNode,
  onDragOverNode,
  onDragLeaveNode,
  onDropNode,
  onDragEndNode,
  onToggle,
  onSelect,
  onCreateChild,
  onToggleFavorite,
  onCopyLink,
  onDuplicate,
  onMoveModal,
  onDelete,
  onRename,
  rowMenu,
  onRowMenu,
}: {
  entry: TreeEntry;
  depth: number;
  collapsed: boolean;
  collapsedFolders: Set<string>;
  activeId: string | null;
  sidebarFocusId: string | null;
  allNodes: NavNode[];
  dragNodeId: string | null;
  dragNodeIdRef: React.MutableRefObject<string | null>;
  dropTarget: { nodeId: string; zone: "before" | "inside" | "after" } | null;
  onDragStartNode: (id: string) => void;
  onDragOverNode: (targetId: string, zone: "before" | "inside" | "after") => void;
  onDragLeaveNode: (targetId: string) => void;
  onDropNode: (draggedId: string, targetNode: NavNode, zone: "before" | "inside" | "after") => void;
  onDragEndNode: () => void;
  onToggle: (id: string) => void;
  onSelect: (node: NavNode) => void;
  onCreateChild: (node: NavNode) => void;
  onToggleFavorite: (node: NavNode) => void;
  onCopyLink: (node: NavNode) => void;
  onDuplicate: (node: NavNode) => void;
  onMoveModal: (node: NavNode) => void;
  onDelete: (node: NavNode) => void;
  onRename: (node: NavNode, title: string) => void;
  rowMenu: { nodeId: string; renaming: boolean } | null;
  onRowMenu: (menu: { nodeId: string; renaming: boolean } | null) => void;
}) {
  const { node, children } = entry;
  const hasChildren = children.length > 0;
  const folded = collapsedFolders.has(node.id);
  const [showAllChildren, setShowAllChildren] = useState(false);
  const { visibleChildren, hiddenChildCount } = useMemo(() => {
    if (showAllChildren || children.length <= SIDEBAR_CHILD_LIMIT) {
      return { visibleChildren: children, hiddenChildCount: 0 };
    }
    const head = children.slice(0, SIDEBAR_CHILD_LIMIT);
    const activeOutside = sidebarFocusId
      ? children.slice(SIDEBAR_CHILD_LIMIT).find((c) => treeEntryContains(c, sidebarFocusId))
      : undefined;
    const visible = activeOutside ? [...head, activeOutside] : head;
    return {
      visibleChildren: visible,
      hiddenChildCount: Math.max(0, children.length - visible.length),
    };
  }, [children, showAllChildren, sidebarFocusId]);
  const menuOpen = rowMenu?.nodeId === node.id;
  const rowRef = useRef<HTMLLIElement>(null);
  const [menuPlaceTop, setMenuPlaceTop] = useState(false);
  const customIcon = readPageIcon(node.props);
  const isFav = readPageFavorite(node.props);
  const activeDropZone = dropTarget?.nodeId === node.id ? dropTarget.zone : undefined;
  const isActive = activeId === node.id;

  useEffect(() => {
    if (!isActive) return;
    rowRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [isActive]);

  useEffect(() => {
    if (!menuOpen) {
      setMenuPlaceTop(false);
      return;
    }
    const rect = rowRef.current?.getBoundingClientRect();
    if (rect) {
      const spaceBelow = window.innerHeight - rect.bottom;
      setMenuPlaceTop(spaceBelow < 280 && rect.top > 240);
    }
    const close = (e: MouseEvent) => {
      if (rowRef.current && !rowRef.current.contains(e.target as Node)) onRowMenu(null);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onRowMenu(null); };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", onKey);
    };
  }, [menuOpen, onRowMenu]);

  const computeZone = (e: React.DragEvent<HTMLLIElement>): "before" | "inside" | "after" => {
    const rect = e.currentTarget.getBoundingClientRect();
    const ratio = rect.height > 0 ? (e.clientY - rect.top) / rect.height : 0.5;
    if (ratio < 0.25) return "before";
    if (ratio > 0.75) return "after";
    return "inside";
  };

  const renderNodeIcon = () =>
    customIcon ? (
      <span className={styles.navEmoji} aria-hidden>{customIcon}</span>
    ) : node.type === "collection" ? (
      <CollectionIcon className={styles.navIcon} />
    ) : hasChildren ? (
      <NestedDocIcon className={`${styles.navIcon} ${styles.parentDocIcon}`} />
    ) : (
      <DocIcon className={styles.navIcon} />
    );

  return (
    <>
      <li
        ref={rowRef}
        role="option"
        aria-selected={activeId === node.id}
        className={`${styles.navItem} ${styles.treeRow}`}
        style={collapsed ? { position: "relative" } : ({ "--tree-depth": depth, position: "relative" } as React.CSSProperties)}
        draggable={!collapsed && !(menuOpen && rowMenu?.renaming)}
        data-dragging={dragNodeId === node.id ? "true" : undefined}
        data-drop-zone={activeDropZone}
        data-depth={depth}
        data-parent-id={node.parentId ?? ""}
        data-has-children={hasChildren ? "true" : undefined}
        data-folded={hasChildren && folded ? "true" : undefined}
        data-menu-open={menuOpen ? "true" : undefined}
        onDragStart={(e) => {
          e.stopPropagation();
          e.dataTransfer.effectAllowed = "move";
          e.dataTransfer.setData("text/plain", node.id);
          onDragStartNode(node.id);
        }}
        onDragOver={(e) => {
          const draggedId = dragNodeIdRef.current || e.dataTransfer.getData("text/plain");
          if (!draggedId || draggedId === node.id || isDescendant(allNodes, draggedId, node.id)) {
            return;
          }
          e.preventDefault();
          e.stopPropagation();
          e.dataTransfer.dropEffect = "move";
          onDragOverNode(node.id, computeZone(e));
        }}
        onDragLeave={(e) => {
          if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
          onDragLeaveNode(node.id);
        }}
        onDrop={(e) => {
          const draggedId = dragNodeIdRef.current || e.dataTransfer.getData("text/plain");
          if (!draggedId || draggedId === node.id || isDescendant(allNodes, draggedId, node.id)) {
            onDragEndNode();
            return;
          }
          e.preventDefault();
          e.stopPropagation();
          const zone = activeDropZone ?? computeZone(e);
          onDropNode(draggedId, node, zone);
        }}
        onDragEnd={onDragEndNode}
        onClick={() => onSelect(node)}
        tabIndex={0}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
          if (e.key === "Enter") {
            onSelect(node);
          } else if (e.key === "ArrowRight" && hasChildren && folded) {
            e.preventDefault();
            onToggle(node.id);
          } else if (e.key === "ArrowLeft" && hasChildren && !folded) {
            e.preventDefault();
            onToggle(node.id);
          }
        }}
        title={node.title || "无标题"}
        // 标题会重复（同名文档、导入的副本）。给行留一个稳定的锚点，
        // 自动化测试和预取都要能把「这一行」和某个节点对上
        data-node-id={node.id}
        data-node-type={node.type ?? "doc"}
      >
        {!collapsed &&
          (hasChildren ? (
            <button
              type="button"
              className={styles.chevron}
              aria-expanded={!folded}
              aria-label={folded ? `展开「${node.title || "无标题"}」` : `折叠「${node.title || "无标题"}」`}
              data-folded={folded ? "true" : undefined}
              data-testid={`tree-toggle-${node.id}`}
              onClick={(e) => {
                e.stopPropagation();
                onToggle(node.id);
              }}
              onKeyDown={(e) => e.stopPropagation()}
            >
              <ChevronIcon open={!folded} />
            </button>
          ) : (
            <span className={styles.chevronSpacer} aria-hidden="true" />
          ))}
        {renderNodeIcon()}
        {!collapsed && <span className={styles.navText}>{node.title || "无标题"}</span>}
        {!collapsed && hasChildren && folded && (
          <span
            className={styles.childCount}
            data-testid={`tree-count-${node.id}`}
            title={`包含 ${children.length} 个子页面`}
            aria-label={`包含 ${children.length} 个子页面`}
          >
            {children.length}
          </span>
        )}
        {!collapsed && (
          <>
            <span className={styles.rowActions}>
              {node.type !== "record" && (
                <button
                  type="button"
                  className={`${styles.rowAction} ${styles.rowActionCreate}`}
                  aria-label={`在「${node.title || "无标题"}」下新建子页面`}
                  title="新建子页面"
                  onClick={(e) => {
                    e.stopPropagation();
                    onCreateChild(node);
                  }}
                  onKeyDown={(e) => e.stopPropagation()}
                >
                  <PlusIcon />
                </button>
              )}
              <button
                type="button"
                className={`${styles.rowAction} ${styles.rowActionMore}`}
                aria-label={`「${node.title || "无标题"}」的更多操作`}
                aria-haspopup="menu"
                aria-expanded={menuOpen}
                title="更多操作"
                data-testid={`tree-row-more-${node.id}`}
                onClick={(e) => {
                  e.stopPropagation();
                  onRowMenu(menuOpen ? null : { nodeId: node.id, renaming: false });
                }}
                onKeyDown={(e) => e.stopPropagation()}
              >
                <MoreIcon />
              </button>
            </span>
            {menuOpen && (
              <div
                className={styles.rowMenu}
                role="menu"
                data-testid="tree-row-menu"
                data-placement={menuPlaceTop ? "top" : undefined}
                onClick={(e) => e.stopPropagation()}
              >
                {rowMenu.renaming ? (
                  <input
                    id={`sidebar-rename-${node.id}`}
                    name="nodeRename"
                    autoFocus
                    defaultValue={node.title}
                    aria-label="新标题"
                    onKeyDown={(e) => {
                      e.stopPropagation();
                      if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                      if (e.key === "Enter") {
                        onRename(node, e.currentTarget.value);
                        onRowMenu(null);
                      }
                    }}
                  />
                ) : (
                  <>
                    {node.type !== "record" && (
                      <button
                        type="button"
                        role="menuitem"
                        className={styles.menuItem}
                        data-testid="tree-menu-create-child"
                        onClick={() => { onRowMenu(null); onCreateChild(node); }}
                      >
                        新建子页面
                      </button>
                    )}
                    <button
                      type="button"
                      role="menuitem"
                      className={styles.menuItem}
                      data-testid="tree-menu-rename"
                      onClick={() => onRowMenu({ nodeId: node.id, renaming: true })}
                    >
                      重命名
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      className={styles.menuItem}
                      data-testid="tree-menu-favorite"
                      onClick={() => { onRowMenu(null); onToggleFavorite(node); }}
                    >
                      {isFav ? "取消收藏" : "收藏"}
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      className={styles.menuItem}
                      data-testid="tree-menu-copy-link"
                      onClick={() => { onRowMenu(null); onCopyLink(node); }}
                    >
                      复制链接
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      className={styles.menuItem}
                      data-testid="tree-menu-duplicate"
                      onClick={() => { onRowMenu(null); onDuplicate(node); }}
                    >
                      创建副本
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      className={styles.menuItem}
                      data-testid="tree-menu-move"
                      onClick={() => { onRowMenu(null); onMoveModal(node); }}
                    >
                      移动到…
                    </button>
                    <div className={styles.menuDivider} role="separator" />
                    <button
                      type="button"
                      role="menuitem"
                      className={`${styles.menuItem} ${styles.menuItemDanger}`}
                      data-testid="tree-menu-trash"
                      onClick={() => { onRowMenu(null); onDelete(node); }}
                    >
                      移至回收站
                    </button>
                  </>
                )}
              </div>
            )}
          </>
        )}
      </li>
      {hasChildren && !folded && (
        <>
          {visibleChildren.map((child) => (
            <TreeRow
              key={child.node.id}
              entry={child}
              depth={depth + 1}
              collapsed={collapsed}
              collapsedFolders={collapsedFolders}
              activeId={activeId}
              sidebarFocusId={sidebarFocusId}
              allNodes={allNodes}
              dragNodeId={dragNodeId}
              dragNodeIdRef={dragNodeIdRef}
              dropTarget={dropTarget}
              onDragStartNode={onDragStartNode}
              onDragOverNode={onDragOverNode}
              onDragLeaveNode={onDragLeaveNode}
              onDropNode={onDropNode}
              onDragEndNode={onDragEndNode}
              onToggle={onToggle}
              onSelect={onSelect}
              onCreateChild={onCreateChild}
              onToggleFavorite={onToggleFavorite}
              onCopyLink={onCopyLink}
              onDuplicate={onDuplicate}
              onMoveModal={onMoveModal}
              onDelete={onDelete}
              onRename={onRename}
              rowMenu={rowMenu}
              onRowMenu={onRowMenu}
            />
          ))}
          {!collapsed && (hiddenChildCount > 0 || (showAllChildren && children.length > SIDEBAR_CHILD_LIMIT)) && (
            <li className={styles.treeMoreLi} role="presentation">
              <button
                type="button"
                className={styles.treeMoreBtn}
                style={{ "--tree-depth": depth + 1 } as React.CSSProperties}
                data-testid={`sidebar-children-toggle-${node.id}`}
                onClick={() => setShowAllChildren((v) => !v)}
              >
                <span>{showAllChildren ? "收起列表" : `显示更多 (${hiddenChildCount})`}</span>
              </button>
            </li>
          )}
        </>
      )}
    </>
  );
}

const RAIL_WIDTH_KEY = "syno.railWidth";
const RAIL_WIDTH_MIN = 270;
const RAIL_WIDTH_MAX = 600;
function clampRailWidth(n: number): number {
  if (!Number.isFinite(n)) return RAIL_WIDTH_MIN;
  return Math.min(RAIL_WIDTH_MAX, Math.max(RAIL_WIDTH_MIN, Math.round(n)));
}

/* ── 内联 SVG 图标（Lucide 风格） ── */
function MenuIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <line x1="4" y1="6" x2="20" y2="6" /><line x1="4" y1="12" x2="20" y2="12" /><line x1="4" y1="18" x2="20" y2="18" />
    </svg>
  );
}

function PlusIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <line x1="12" y1="5" x2="12" y2="19" /><line x1="5" y1="12" x2="19" y2="12" />
    </svg>
  );
}

function CollapseIcon({ collapsed }: { collapsed: boolean }) {
  return collapsed ? (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <rect x="3" y="3" width="18" height="18" rx="2" /><line x1="9" y1="3" x2="9" y2="21" />
    </svg>
  ) : (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <rect x="3" y="3" width="18" height="18" rx="2" /><line x1="9" y1="3" x2="9" y2="21" />
    </svg>
  );
}

function DocIcon({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
      <polyline points="14 2 14 8 20 8" />
    </svg>
  );
}

function NestedDocIcon({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M15 2H9a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h9a2 2 0 0 0 2-2V7z" />
      <polyline points="15 2 15 7 20 7" />
      <path d="M4 7v12a2 2 0 0 0 2 2h9" />
    </svg>
  );
}

function CollectionIcon({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <line x1="3" y1="10" x2="21" y2="10" />
      <line x1="9" y1="10" x2="9" y2="20" />
    </svg>
  );
}

function SearchIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <circle cx="11" cy="11" r="7" /><line x1="21" y1="21" x2="16.5" y2="16.5" />
    </svg>
  );
}

function HomeIcon() {
  return (
    <svg className={styles.navIcon} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M3 11 12 3l9 8" /><path d="M5 10v10h14V10" />
    </svg>
  );
}

function InboxIcon() {
  return (
    <svg className={styles.navIcon} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M22 12h-6l-2 3h-4l-2-3H2" /><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z" />
    </svg>
  );
}

function ChevronIcon({ open }: { open: boolean }) {
  // S-07：基准朝下，折叠时旋转 -90° 指向右
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden style={{ transform: open ? "none" : "rotate(-90deg)" }}>
      <polyline points="6 9 12 15 18 9" />
    </svg>
  );
}

function MoreIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" stroke="none" aria-hidden>
      <circle cx="5" cy="12" r="2" />
      <circle cx="12" cy="12" r="2" />
      <circle cx="19" cy="12" r="2" />
    </svg>
  );
}

function PalettePlusIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M8 3.25v9.5M3.25 8h9.5" />
    </svg>
  );
}

function FullWidthIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M5 5 2 8l3 3" />
      <path d="M11 5l3 3-3 3" />
      <path d="M2 8h12" />
    </svg>
  );
}

function PaletteHomeIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M2.5 7.5 8 2.75l5.5 4.75" />
      <path d="M4 6.5V13a.75.75 0 0 0 .75.75h6.5A.75.75 0 0 0 12 13V6.5" />
    </svg>
  );
}

function WifiOffIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M1.5 1.5 14.5 14.5" />
      <path d="M5.6 5.6A7.2 7.2 0 0 0 2 7.2" />
      <path d="M14 7.2a7.2 7.2 0 0 0-5.1-2.1" />
      <path d="M4.2 9.7a4.6 4.6 0 0 1 3.1-1.3" />
      <path d="M11.8 9.7a4.6 4.6 0 0 0-1-.7" />
      <circle cx="8" cy="12.5" r="0.8" fill="currentColor" stroke="none" />
    </svg>
  );
}
