import { useState, useEffect, useCallback, useRef, useMemo, Suspense } from "react";
import styles from "./Shell.module.css";
import { callOp, getOpScopeKey, subscribeOpInvalidation } from "../lib/api.ts";
import { buildRouteHref, navigate, useRoute } from "../router/router.ts";
import { useOpQuery } from "../state/queryStore.ts";
import { createWorkspaceSpace, normalizeWorkspaceRoute, useWorkspaceStore } from "../state/workspaceStore.ts";
import { getCachedDocMeta, putCachedDocMeta, readPageStyle, type DocMeta, type PageStyle } from "../lib/doc-cache.ts";
import { enqueueOfflineItem, isLikelyNetworkError } from "../lib/offline-queue.ts";
import { XIcon } from "../components/icons.tsx";
import type { PendingInlineComment } from "./CommentsDrawer.tsx";
import type { InitialMemoryState } from "../proposals/memory-inbox.ts";
import type { CategoryTab as InboxCategoryTab, InboxCounts } from "../proposals/ProposalInbox.tsx";
import {
  applyThemePref,
  readThemePref,
  subscribeSystemTheme,
  type ThemePref,
} from "../lib/theme.ts";
import { saveKeybindingOverrides } from "../lib/commands.ts";
import { formatRelativeTimeZh, readPageFavorite } from "../lib/page-identity.ts";
import {
  filterNodesBySpace,
  pickDeleteFallbackNode,
  resolveBreadcrumbSpaceName,
} from "./space-scope.ts";
import type { FilterMode as SearchFilterMode } from "../editor/search/SearchPalette.tsx";
import { CAPTURE_PARAM_KEYS, readCaptureParams, type CaptureDraft } from "../capture/capture-blocks.ts";
import EditorBoundary from "../editor/EditorBoundary.tsx";
import {
  AgentPage,
  AuditPanel,
  CollectionPane,
  CommentsDrawer,
  HomePane,
  ProposalInbox,
  RecordFullPage,
  RevisionHistoryDrawer,
  ShellModals,
  useEditorPaneComponent,
  useIdleEditorPrefetch,
  useIdlePanelPrefetch,
} from "./shell/lazyPanels.ts";
import MobileBottomBar from "./shell/MobileBottomBar.tsx";
import OfflineBanner from "./shell/OfflineBanner.tsx";
import ShellRail from "./shell/ShellRail.tsx";
import TopBar from "./shell/TopBar.tsx";
import { useShellDocIO } from "./shell/useShellDocIOState.ts";
import { useShellOfflineSync } from "./shell/useShellOfflineSync.ts";
import { useShellPrefetch } from "./shell/useShellPrefetch.ts";
import { useShellPresence } from "./shell/useShellPresence.ts";
import { useShellShortcuts } from "./shell/useShellShortcuts.ts";
import { useShellSwipe } from "./shell/useShellSwipe.ts";
import { closeModalRoute, getBackgroundRoute, getModalState, isModalRoute, openModalRoute, pageRoute, settingsTab, toInboxCategory, toInboxTab } from "./shell/routes.ts";
import {
  NARROW,
  NODE_PAGE,
  errText,
  formatEditedFull,
  getAncestorIds,
  type AgentDispatchDetail,
  type NavNode,
  type NodePermTarget,
  type Notice,
  type RightPanelKind,
  type RowMenuState,
  type SettingsTarget,
  type ShareTarget,
} from "./shell/types.ts";

const UNLOADED_NODES: NavNode[] = [];

interface Props {
  token: string;
  onLogout: () => void;
}

function useStable<T extends (...args: never[]) => unknown>(fn: T): T {
  const ref = useRef(fn);
  ref.current = fn;
  return useCallback(((...args: never[]) => ref.current(...args)) as T, []);
}

function PaneSkeleton({ label, widths, title = true }: { label: string; widths: number[]; title?: boolean }) {
  return (
    <div className={styles.editorSkeleton} aria-busy="true" aria-label={label}>
      {title && <div className={styles.skelTitle} />}
      {widths.map((w, i) => (
        <div key={i} className={styles.skelLine} style={{ width: `${w}%` }} />
      ))}
    </div>
  );
}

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
  const route = useRoute();
  const background = getBackgroundRoute(route);
  const activePage = background.kind === "page" || background.kind === "shortPage" ? background : null;
  const activeNodeId = activePage?.nodeId ?? null;
  const narrow = useNarrow();
  useIdleEditorPrefetch();
  useIdlePanelPrefetch();
  const EditorPaneComponent = useEditorPaneComponent(Boolean(activePage));

  const [themePref, setThemePref] = useState<ThemePref>(() => readThemePref());
  const themePrefRef = useRef(themePref);
  themePrefRef.current = themePref;
  useEffect(() => subscribeSystemTheme(() => themePrefRef.current), []);
  useEffect(() => {
    let cancelled = false;
    void import("../lib/theme-appearance.ts").then(({ applyAppearance, isThemePresetId, readSavedAppearance }) => {
      if (cancelled) return;
      applyAppearance(readSavedAppearance(), false);
      callOp<{
        themePreset?: string;
        customTokens?: Record<string, string>;
        customKeybindings?: Record<string, string>;
      }>("appearance.get", {}, token)
        .then((prefs) => {
          if (cancelled) return;
          applyAppearance({
            themePreset: isThemePresetId(prefs.themePreset) ? prefs.themePreset : "paper-ink",
            customTokens: prefs.customTokens ?? {},
          });
          if (prefs.customKeybindings) saveKeybindingOverrides(prefs.customKeybindings);
        })
        .catch(() => {});
    });
    return () => {
      cancelled = true;
    };
  }, [token]);
  const handleChangeTheme = useCallback((pref: ThemePref) => {
    setThemePref(pref);
    applyThemePref(pref);
  }, []);

  const [capture, setCapture] = useState<Partial<CaptureDraft> | null>(null);
  const canvasScrollRef = useRef<HTMLDivElement>(null);

  const [drawerOpen, setDrawerOpen] = useState(false);
  const [workspacePanel, setWorkspacePanel] = useState<RightPanelKind>(null);
  const pagePanel = activePage?.kind === "page" ? activePage.panel : undefined;
  const rightPanel = activePage ? (pagePanel === "audit" || pagePanel === "comments" || pagePanel === "revisions" ? pagePanel : null) : workspacePanel;
  const panelOpen = rightPanel === "audit" || rightPanel === "comments";

  const [activeCommentId, setActiveCommentId] = useState<string | null>(null);
  const [pendingInlineComment, setPendingInlineComment] = useState<PendingInlineComment | null>(null);
  const [openCommentCount, setOpenCommentCount] = useState(0);
  const [removeCommentSignal, setRemoveCommentSignal] = useState<{ commentId: string; seq: number } | null>(null);
  const [focusCommentSignal, setFocusCommentSignal] = useState<{ commentId: string; blockId: string | null; seq: number } | null>(null);
  const [externalTitle, setExternalTitle] = useState<{ title: string; version: number } | null>(null);
  const [autoFocusNodeId, setAutoFocusNodeId] = useState<string | null>(null);
  const [peekCloseSignal, setPeekCloseSignal] = useState(0);

  const [resolvedNode, setResolvedNode] = useState<NavNode | null>(null);
  const [failedNodeId, setFailedNodeId] = useState<string | null>(null);
  const [nodes, setNodes] = useState(UNLOADED_NODES);
  const nodesRef = useRef(nodes);
  nodesRef.current = nodes;
  const knownNode = nodes.find((node) => node.id === activeNodeId);
  const activeNode = activeNodeId && resolvedNode?.id === activeNodeId ? resolvedNode : knownNode ?? null;
  const activeNodeIdRef = useRef(activeNodeId);
  activeNodeIdRef.current = activeNodeId;
  const activeNodeRef = useRef(activeNode);
  activeNodeRef.current = activeNode;
  const setActiveNode = useCallback((update: (node: NavNode | null) => NavNode | null) => {
    setResolvedNode((previous) => update(previous?.id === activeNodeIdRef.current ? previous : activeNodeRef.current));
  }, []);
  const freshNodeMetaRef = useRef<Map<string, { meta: DocMeta; at: number }>>(new Map());
  const workspace = useWorkspaceStore(token, ("spaceId" in route ? route.spaceId : undefined) ??
    (activePage?.kind === "shortPage" ? activeNode?.spaceId : undefined) ??
    ("spaceId" in background ? background.spaceId : undefined));
  const { spaces, validatedSpaces, spaceId: defaultSpaceId, spaceName, railWidth, setRailCollapsed, refreshSpaces, spacesError } = workspace;
  const collapsed = workspace.railCollapsed && !narrow;
  const sidebarNodes = useMemo(
    () => filterNodesBySpace(nodes, defaultSpaceId).filter((node) => node.type !== "record"),
    [nodes, defaultSpaceId],
  );
  const sidebarNodesById = useMemo(() => new Map(sidebarNodes.map((node) => [node.id, node])), [sidebarNodes]);

  const [accountMenuOpen, setAccountMenuOpen] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const workspaceBtnRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (collapsed) {
      setAccountMenuOpen(false);
      setCreateOpen(false);
    }
  }, [collapsed]);

  const [creating, setCreating] = useState(false);
  const [duplicating, setDuplicating] = useState(false);
  const [wordCount, setWordCount] = useState(0);
  const [copiedLink, setCopiedLink] = useState(false);
  const copyTimerRef = useRef<number | undefined>(undefined);
  const [trashOpen, setTrashOpen] = useState(false);
  const [moveTargetNode, setMoveTargetNode] = useState<NavNode | null>(null);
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
  const [searchMounted, setSearchMounted] = useState(false);
  useEffect(() => { if (searchOpen) setSearchMounted(true); }, [searchOpen]);

  const [singleExportOpen, setSingleExportOpen] = useState(false);
  const [reviewBusy, setReviewBusy] = useState(false);
  const [showMenu, setShowMenu] = useState(false);
  const moreButton = useRef<HTMLButtonElement>(null);
  const commentsButton = useRef<HTMLButtonElement>(null);
  const editedButton = useRef<HTMLButtonElement>(null);
  const [expandedFolders, setExpandedFolders] = useState<Set<string>>(() => new Set());
  const expandFolders = useCallback((ids: string[]) => {
    setExpandedFolders((prev) => ids.every((id) => prev.has(id)) ? prev : new Set([...prev, ...ids]));
  }, []);
  const [allPagesOpen, setAllPagesOpen] = useState(false);
  const [rowMenu, setRowMenu] = useState<RowMenuState | null>(null);
  const inboxRoute = background.kind === "inbox" ? background : undefined;
  const inboxOpen = Boolean(inboxRoute);
  const agentsOpen = background.kind === "agents";
  const [tagRefreshVersion, setTagRefreshVersion] = useState(0);
  const tagRefreshSeq = useRef(0);
  const initialMemoryState = inboxRoute?.category === "memories" ? history.state?.memory as InitialMemoryState | undefined : undefined;
  const inboxQuery = useOpQuery<{ counts: InboxCounts }>("inbox.summary", {}, token);
  const [inboxCounts, setInboxCounts] = useState<InboxCounts>({ proposals: 0, memoryCandidates: 0, mentions: 0, stale: 0, failedTasks: 0, total: 0 });
  useEffect(() => { if (inboxQuery.data) setInboxCounts(inboxQuery.data.counts); }, [inboxQuery.data]);
  const refreshInboxCount = inboxQuery.refresh;
  const [verifyDueDays, setVerifyDueDays] = useState(90);

  const settingsRoute = route.kind === "settings" || route.kind === "spaceSettings" ? route : null;
  const settingsTarget = settingsRoute ? getModalState().settings : undefined;
  const openSettings = useStable((target: SettingsTarget) => {
    openModalRoute({ kind: "settings", section: target.tab, spaceId: defaultSpaceId ?? undefined }, route, target);
  });
  const closeRouteModal = useStable(() => closeModalRoute(defaultSpaceId));
  const [nodePermTarget, setNodePermTarget] = useState<NodePermTarget | null>(null);
  const [shareTarget, setShareTarget] = useState<ShareTarget | null>(null);
  const [agentQuickStartOpen, setAgentQuickStartOpen] = useState(false);
  const [agentDispatch, setAgentDispatch] = useState<AgentDispatchDetail | null>(null);
  const [agentRefreshKey, setAgentRefreshKey] = useState(0);
  const refreshAgents = useCallback(() => setAgentRefreshKey((key) => key + 1), []);
  const graphRoute = route.kind === "graph" ? route : null;
  const openGraphModal = useStable((mode: "global" | "local" = "global") => {
    openModalRoute({ kind: "graph", mode, spaceId: defaultSpaceId ?? undefined, focus: activeNodeId ?? undefined }, route);
  });

  const { presence, setCollabPresence } = useShellPresence(token, activeNode?.id ?? null);

  const {
    principalId,
    isOffline,
    usingOfflineCache,
    syncingQueue,
    offlinePendingItems,
    offlineConflictItems,
    runOfflineFlush,
    retryConflicts,
    discardConflictItem,
    refreshOfflineQueue,
    reportConnectionFailure,
  } = useShellOfflineSync({
    token,
    onSyncedNodes: () => refreshNodes(),
    onReconnected: () => {
      void refreshSpaces({ fresh: true });
      refreshNodes(true);
      void refreshInboxCount({ fresh: true });
    },
    onNotice: setNotice,
  });

  useEffect(() => {
    if (!spacesError) return;
    reportConnectionFailure(spacesError);
    if (!isLikelyNetworkError(spacesError)) setNotice({ title: `加载工作空间失败：${errText(spacesError)}` });
  }, [spacesError, reportConnectionFailure]);
  useEffect(() => {
    if (inboxQuery.error) reportConnectionFailure(inboxQuery.error);
  }, [inboxQuery.error, reportConnectionFailure]);

  const clearActiveNode = useStable((historyMode: "push" | "replace" = "push") => {
    setWorkspacePanel(null);
    setDrawerOpen(false);
    navigate({ kind: "home", spaceId: defaultSpaceId ?? undefined }, { replace: historyMode === "replace", state: {} });
  });
  const closeNavigationMenus = useCallback(() => {
    setDrawerOpen(false);
    setWorkspacePanel(null);
    setAccountMenuOpen(false);
    setCreateOpen(false);
    setSearchOpen(false);
    setRowMenu(null);
  }, []);
  const openInbox = useStable((tab?: InboxCategoryTab, memory?: InitialMemoryState) => {
    closeNavigationMenus();
    navigate({ kind: "inbox", category: toInboxCategory(tab), spaceId: defaultSpaceId ?? undefined }, { state: { memory } });
  });

  useEffect(closeNavigationMenus, [route.kind, activeNodeId, closeNavigationMenus]);

  const spaceNameById = useMemo(
    () => Object.fromEntries(spaces.map((s) => [s.id, s.name])),
    [spaces],
  );
  const nodeTitleById = useMemo(
    () => Object.fromEntries(nodes.map((n) => [n.id, n.title || "无标题"])),
    [nodes],
  );

  const nodesById = useMemo(() => new Map(nodes.map((node) => [node.id, node])), [nodes]);
  const getInboxNodePath = useCallback((nodeId: string) => {
    const node = nodesById.get(nodeId);
    if (!node) return undefined;
    const ancestorTitles = getAncestorIds(nodesById, nodeId).reverse().map((id) => nodeTitleById[id]);
    const space = node.spaceId ? spaceNameById[node.spaceId] : undefined;
    return [space, ...ancestorTitles, nodeTitleById[nodeId]].filter(Boolean).join(" / ");
  }, [nodesById, nodeTitleById, spaceNameById]);

  const nodesSeqRef = useRef(0);
  const refreshNodes = useCallback((fresh = false) => {
    const seq = ++nodesSeqRef.current;
    const all: NavNode[] = [];
    const page = (after?: { sortKey: string; id: string }): Promise<void> =>
      callOp<{ nodes: NavNode[]; nextCursor: { sortKey: string; id: string } | null }>(
        "node.list",
        { limit: NODE_PAGE, after, excludeTypes: ["record"] },
        token,
        fresh ? { fresh } : undefined,
      ).then((data) => {
        if (seq !== nodesSeqRef.current) return;
        all.push(...data.nodes);
        if (data.nextCursor) return page(data.nextCursor);
        setNodes(all);
      });
    page().catch((e) => {
      if (seq !== nodesSeqRef.current) return;
      setNodes((previous) => previous === UNLOADED_NODES ? [] : previous);
      reportConnectionFailure(e);
      if (!isLikelyNetworkError(e)) setNotice({ title: `加载文档列表失败：${errText(e)}` });
    });
  }, [token, reportConnectionFailure]);

  useEffect(() => {
    refreshNodes();
    const scope = getOpScopeKey(token);
    return subscribeOpInvalidation((changedScope, ops) => {
      if (scope === changedScope && ops.has("node.list")) refreshNodes();
    });
  }, [token, refreshNodes]);

  const { onNavHoverPrefetch, cancelNavHoverPrefetch } = useShellPrefetch(token, nodes, activeNode);

  const setRightPanel = useStable((kind: RightPanelKind) => {
    if (kind === rightPanel) return;
    if (kind && !rightPanel) setPeekCloseSignal((n) => n + 1);
    if (activePage && route === background) {
      const page = activePage.kind === "page" ? activePage : activeNode?.spaceId
        ? { kind: "page" as const, spaceId: activeNode.spaceId, nodeId: activePage.nodeId, blockId: activePage.blockId }
        : null;
      if (page) navigate({ ...page, panel: kind ?? undefined }, { replace: true });
    } else if (!activePage) {
      setWorkspacePanel(kind);
    }
  });
  const toggleRail = useCallback(() => {
    if (!narrow) {
      setRailCollapsed((v) => !v);
      return;
    }
    setDrawerOpen((v) => !v);
    setRightPanel(null);
  }, [narrow, setRailCollapsed, setRightPanel]);

  const openRightPanel = useCallback((kind: Exclude<RightPanelKind, null>) => {
    setRightPanel(kind);
    if (narrow) setDrawerOpen(false);
  }, [narrow, setRightPanel]);
  const toggleRightPanel = useCallback((kind: Exclude<RightPanelKind, null>) => {
    setRightPanel(rightPanel === kind ? null : kind);
    if (narrow) setDrawerOpen(false);
  }, [narrow, rightPanel, setRightPanel]);

  const togglePanel = useCallback(() => { toggleRightPanel("audit"); }, [toggleRightPanel]);
  const onPeekChange = useCallback((open: boolean) => { if (open) setRightPanel(null); }, [setRightPanel]);
  const closeOverlays = useCallback(() => {
    setDrawerOpen(false);
    setRightPanel(null);
    setAccountMenuOpen(false);
    setCreateOpen(false);
  }, [setRightPanel]);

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
    return () => { cancelled = true; };
  }, [activeNode?.id, token]);

  const overlayOpen = narrow && drawerOpen;
  const swipeHandlers = useShellSwipe({ narrow, drawerOpen, panelOpen, closeOverlays });

  // 系统分享面板 / PWA 快捷方式 / ?capture=1 进来：直接弹快速捕获并清掉地址栏参数
  useEffect(() => {
    const { open, draft } = readCaptureParams(window.location.search);
    if (!open) return;
    setCapture(draft);
    const url = new URL(window.location.href);
    for (const k of CAPTURE_PARAM_KEYS) url.searchParams.delete(k);
    navigate(url.href, { replace: true });
  }, []);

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

  const openQuickCapture = useCallback(() => { setCapture((v) => v ?? {}); }, []);
  useShellShortcuts({
    overlayOpen,
    closeOverlays,
    toggleRail,
    togglePanel,
    toggleSearchPalette,
    onQuickCapture: openQuickCapture,
    onOpenInbox: openInbox,
    onOpenGraph: () => openGraphModal("global"),
  });

  const syncNodeTitle = useCallback(
    (nodeId: string, nextTitle: string, opts?: { updatedAt?: string; pushToEditor?: boolean }) => {
      setNodes((prev) =>
        prev.map((n) => (n.id === nodeId ? { ...n, title: nextTitle, updatedAt: opts?.updatedAt ?? n.updatedAt } : n)),
      );
      setActiveNode((cur) =>
        cur && cur.id === nodeId ? { ...cur, title: nextTitle, updatedAt: opts?.updatedAt ?? cur.updatedAt } : cur,
      );
      if (activeNodeIdRef.current === nodeId) {
        if (opts?.pushToEditor) {
          setExternalTitle((prev) => ({ title: nextTitle, version: (prev?.version ?? 0) + 1 }));
        }
      }
      const cached = getCachedDocMeta(nodeId);
      if (cached) {
        putCachedDocMeta({ ...cached, title: nextTitle, updatedAt: opts?.updatedAt ?? cached.updatedAt });
      }
    },
    [setActiveNode],
  );

  const selectNode = useStable((node: NavNode, historyMode: "push" | "replace" = "push") => {
    setResolvedNode(node);
    closeNavigationMenus();
    navigate(pageRoute(node), { replace: historyMode === "replace", state: {} });
  });

  const navigateWithOptionalBlock = useStable((nodeId: string, blockId?: string | null) => {
    const node = nodesRef.current.find((n) => n.id === nodeId) ?? (activeNode?.id === nodeId ? activeNode : { id: nodeId });
    if (nodeId === activeNodeId) expandFolders(getAncestorIds(sidebarNodesById, nodeId));
    closeNavigationMenus();
    const hash = location.hash;
    navigate(pageRoute(node, blockId), { replace: isModalRoute(route), state: {} });
    if (nodeId === activeNodeId && blockId && hash === location.hash) window.dispatchEvent(new HashChangeEvent("hashchange"));
  });
  const openById = useCallback((nodeId: string) => navigateWithOptionalBlock(nodeId), [navigateWithOptionalBlock]);

  const needsNode = Boolean(activeNodeId && !activeNode);
  useEffect(() => {
    setResolvedNode((previous) => previous?.id === activeNodeId ? previous : null);
    setFailedNodeId(null);
    setAutoFocusNodeId((previous) => previous === activeNodeId ? previous : null);
  }, [activeNodeId]);
  useEffect(() => {
    if (!activeNodeId || !needsNode) return;
    let alive = true;
    callOp<{ node: NavNode & Partial<DocMeta> }>("node.get", { nodeId: activeNodeId, includeDoc: false }, token)
      .then(({ node }) => {
        if (!alive) return;
        if (node.spaceId && node.type !== "collection" && node.type !== "record") {
          const meta = { ...node, spaceId: node.spaceId };
          putCachedDocMeta(meta);
          freshNodeMetaRef.current.set(node.id, { meta, at: Date.now() });
        }
        setResolvedNode(node);
      })
      .catch((error: unknown) => {
        if (!alive) return;
        reportConnectionFailure(error);
        if (isLikelyNetworkError(error)) {
          const cached = getCachedDocMeta(activeNodeId);
          if (cached) { setResolvedNode({ ...cached, type: "doc" }); return; }
        }
        setFailedNodeId(activeNodeId);
        setNotice({ title: `打开文档失败：${errText(error)}`, hint: "文档可能已被删除，或链接里的 ID 有误" });
      });
    return () => { alive = false; };
  }, [activeNodeId, needsNode, token, reportConnectionFailure]);

  useEffect(() => {
    if (!validatedSpaces) return;
    const fallback = normalizeWorkspaceRoute(route, validatedSpaces, activeNode ?? (failedNodeId && failedNodeId === activeNodeId ? null : undefined));
    if (fallback) {
      navigate(fallback, { replace: true });
    } else if (activeNode?.spaceId && activePage && route === background && location.pathname !== "/" &&
      (activePage.kind === "shortPage" || activePage.spaceId !== activeNode.spaceId) &&
      validatedSpaces.some((space) => space.id === activeNode.spaceId)) {
      navigate({ ...activePage, kind: "page", spaceId: activeNode.spaceId }, { replace: true });
    }
  }, [activeNode, activeNodeId, activePage, background, failedNodeId, route, validatedSpaces]);

  const createDoc = useStable(async () => {
    if (!defaultSpaceId || creating) return;
    const queueOfflineDoc = () => {
      try {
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
      } catch (error) {
        setNotice({ title: errText(error) });
      }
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
      const createdNode: NavNode = { ...data.node, spaceId: data.node.spaceId ?? defaultSpaceId };
      putCachedDocMeta({ ...createdNode, spaceId: createdNode.spaceId ?? defaultSpaceId });
      setNodes((prev) => (prev.some((n) => n.id === createdNode.id) ? prev : [...prev, createdNode]));
      setAutoFocusNodeId(createdNode.id);
      selectNode(createdNode, "push");
    } catch (e) {
      if (isLikelyNetworkError(e)) {
        reportConnectionFailure(e);
        queueOfflineDoc();
      }
      else setNotice({ title: `新建文档失败：${errText(e)}` });
    } finally {
      setCreating(false);
    }
  });

  const createCollection = useStable(async () => {
    if (!defaultSpaceId || creating) return;
    setCreating(true);
    try {
      const { DEFAULT_COLLECTION_FIELDS } = await import("../editor/collection/defaultSchema.ts");
      const data = await callOp<{ node: NavNode }>("node.create", {
        spaceId: defaultSpaceId,
        type: "collection",
        title: "",
        props: { schema: { fields: DEFAULT_COLLECTION_FIELDS } },
      }, token);
      selectNode(data.node, "push");
    } catch (e) {
      setNotice({ title: `新建数据库失败：${errText(e)}` });
    } finally {
      setCreating(false);
    }
  });

  const activeHasChildren = activeNode ? nodes.some((n) => n.parentId === activeNode.id) : false;

  const activeNodeRecord = useMemo(() => {
    if (!activeNode) return null;
    const fromList = nodes.find((n) => n.id === activeNode.id);
    if (!fromList) return activeNode;
    if (!activeNode.spaceId) return fromList;
    return {
      ...fromList,
      ...activeNode,
      props: activeNode.props ?? fromList.props,
      updatedAt: activeNode.updatedAt || fromList.updatedAt,
    };
  }, [activeNode, nodes]);

  const { busy, singleExporting, progress, exportDoc, onPickFile, onPickVault } = useShellDocIO({
    token,
    defaultSpaceId,
    activeNode,
    activeNodeRecord,
    activeHasChildren,
    nodes,
    selectNode,
    setNotice,
    setSingleExportOpen,
  });

  const createChild = useStable(async (parent: NavNode) => {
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
        putCachedDocMeta({ ...createdNode, spaceId: createdNode.spaceId });
      }
      setNodes((prev) => (prev.some((n) => n.id === createdNode.id) ? prev : [...prev, createdNode]));
      setAutoFocusNodeId(createdNode.id);
      selectNode(createdNode, "push");
    } catch (e) {
      setNotice({ title: `新建子页面失败：${errText(e)}` });
    } finally {
      setCreating(false);
    }
  });

  const renameNode = useStable(async (node: NavNode, title: string) => {
    const queueOfflineRename = () => {
      try {
        enqueueOfflineItem(principalId, {
          kind: "update_title",
          spaceId: node.spaceId ?? defaultSpaceId ?? undefined,
          nodeId: node.id,
          title,
        });
        syncNodeTitle(node.id, title, { pushToEditor: true });
        setNotice({
          title: "当前处于离线状态，已加入重命名队列",
          hint: "恢复网络连接后将自动同步最新标题",
        });
      } catch (error) {
        setNotice({ title: errText(error) });
      }
    };
    if (typeof navigator !== "undefined" && !navigator.onLine) {
      queueOfflineRename();
      return;
    }
    try {
      await callOp("node.updateTitle", { nodeId: node.id, title }, token);
      syncNodeTitle(node.id, title, { pushToEditor: true });
    } catch (e) {
      if (isLikelyNetworkError(e)) {
        reportConnectionFailure(e);
        queueOfflineRename();
      }
      else setNotice({ title: `重命名失败：${errText(e)}` });
    }
  });

  const deleteNode = useStable(async (node: NavNode) => {
    try {
      const res = await callOp<{ deletedIds: string[] }>("node.delete", { nodeId: node.id }, token);
      const deletedSet = new Set(res.deletedIds);
      if (activeNode && deletedSet.has(activeNode.id)) {
        const fallback = pickDeleteFallbackNode(nodes, deletedSet, node);
        if (fallback) selectNode(fallback, "replace");
        else clearActiveNode("replace");
      }
      setNodes((prev) => prev.filter((n) => !deletedSet.has(n.id)));
      setNotice({
        title: `已将「${node.title || "无标题"}」移至回收站`,
        hint: "可随时从侧栏底部「回收站」还原或彻底删除",
      });
    } catch (e) {
      setNotice({ title: `移至回收站失败：${errText(e)}` });
    }
  });

  const sidebarFocusId =
    activeNode?.type === "record" ? (activeNode.parentId ?? activeNode.id) : (activeNode?.id ?? null);
  const sidebarFocusPath = useMemo(
    () => new Set(sidebarFocusId ? [sidebarFocusId, ...getAncestorIds(sidebarNodesById, sidebarFocusId)] : []),
    [sidebarFocusId, sidebarNodesById],
  );
  const lastFocusPath = useRef(sidebarFocusPath);

  useEffect(() => {
    const previous = lastFocusPath.current;
    lastFocusPath.current = sidebarFocusPath;
    // 编辑标题或刷新列表时，保留用户手动折叠的目录。
    if (previous.size === sidebarFocusPath.size && [...previous].every((id) => sidebarFocusPath.has(id))) return;
    expandFolders([...sidebarFocusPath].slice(1));
  }, [expandFolders, sidebarFocusPath]);

  const moveNode = useStable(
    async (
      nodeId: string,
      opts: { parentId?: string | null; spaceId?: string; beforeId?: string | null; afterId?: string | null },
    ) => {
      try {
        const res = await callOp<{ node: NavNode }>("node.move", { nodeId, ...opts }, token);
        const { parentId, spaceId, updatedAt } = res.node;
        if (parentId) {
          expandFolders([parentId, ...getAncestorIds(sidebarNodesById, parentId)]);
        }
        const updateMovedNode = (node: NavNode): NavNode => node.id === nodeId
          ? { ...node, parentId: parentId ?? null, spaceId: spaceId ?? node.spaceId, updatedAt: updatedAt ?? node.updatedAt }
          : node;
        setNodes((prev) => prev.map(updateMovedNode));
        setActiveNode((cur) => cur && updateMovedNode(cur));
      } catch (e) {
        setNotice({ title: `移动页面失败：${errText(e)}` });
      }
    },
  );

  const docTitle = activeNode?.title ?? activeNodeRecord?.title ?? "";

  const currentView = inboxOpen ? "inbox" : agentsOpen ? "agents" : activePage ? "document" : "home";
  const viewTitle = settingsRoute ? "设置" : graphRoute ? "知识图谱" : inboxOpen ? "收件箱" : agentsOpen ? "Agents" : "首页";
  const openAgentDispatch = useStable((detail: AgentDispatchDetail = {}) => {
    const nodeId = detail.nodeId === undefined ? (activeNode?.id ?? null) : detail.nodeId;
    const target = nodeId === activeNode?.id ? activeNode : nodesRef.current.find((node) => node.id === nodeId);
    setAgentDispatch({
      ...detail,
      nodeId,
      nodeTitle: detail.nodeTitle === undefined
        ? (target ? (target.id === activeNode?.id ? docTitle : target.title) : null)
        : detail.nodeTitle,
      spaceId: detail.spaceId === undefined ? (target?.spaceId ?? defaultSpaceId) : detail.spaceId,
    });
  });
  const onDispatchAgent = useCallback((agentId?: string) => openAgentDispatch({ agentId }), [openAgentDispatch]);
  const onDispatchCurrent = useCallback(() => openAgentDispatch(), [openAgentDispatch]);
  const onDispatchComment = useCallback((instruction: string) => openAgentDispatch({ instruction }), [openAgentDispatch]);

  useEffect(() => {
    const handleAgentDispatch = (event: Event) => openAgentDispatch((event as CustomEvent<AgentDispatchDetail>).detail ?? {});
    window.addEventListener("syno:open-agent-dispatch", handleAgentDispatch);
    return () => window.removeEventListener("syno:open-agent-dispatch", handleAgentDispatch);
  }, [openAgentDispatch]);

  useEffect(() => {
    document.title = `${activeNode && !settingsRoute && !graphRoute ? docTitle.trim() || "无标题" : viewTitle} — 同知 Syno`;
  }, [activeNode, viewTitle, docTitle, settingsRoute, graphRoute]);

  useEffect(() => { canvasScrollRef.current?.scrollTo(0, 0); }, [currentView]);

  const currentReviewState = useMemo(() => {
    if (!activeNode) return "draft";
    return nodes.find((n) => n.id === activeNode.id)?.reviewState ?? activeNode.reviewState ?? "draft";
  }, [activeNode, nodes]);

  const updateReviewState = useStable(async (next: "draft" | "verified" | "stale") => {
    if (!activeNode || reviewBusy) return;
    setReviewBusy(true);
    const reviewDueAt = next === "verified" ? new Date(Date.now() + verifyDueDays * 86_400_000).toISOString() : undefined;
    try {
      await callOp("node.setReviewState", { nodeId: activeNode.id, reviewState: next, reviewDueAt }, token);
      setActiveNode((prev) => (prev && prev.id === activeNode.id ? { ...prev, reviewState: next } : prev));
    } catch (e) {
      setNotice({ title: `设置审阅状态失败：${errText(e)}` });
    } finally {
      setReviewBusy(false);
    }
  });

  const activePageStyle = useMemo<PageStyle>(() => readPageStyle(activeNodeRecord?.props), [activeNodeRecord?.props]);

  const updateNodeProps = useStable(async (nodeId: string, patch: Record<string, unknown>) => {
    const target = (activeNode?.id === nodeId ? activeNodeRecord : null) ?? nodes.find((n) => n.id === nodeId) ?? null;
    const prevProps = target?.props ?? {};
    const optimisticProps: Record<string, unknown> = { ...prevProps };
    for (const [k, v] of Object.entries(patch)) {
      if (v === null) delete optimisticProps[k];
      else optimisticProps[k] = v;
    }

    const applyNodePatch = (props: Record<string, unknown>, updatedAt?: string) => {
      setActiveNode((cur) => (cur && cur.id === nodeId ? { ...cur, props, updatedAt: updatedAt ?? cur.updatedAt } : cur));
      setNodes((prev) => prev.map((n) => (n.id === nodeId ? { ...n, props, updatedAt: updatedAt ?? n.updatedAt } : n)));
      const cached = getCachedDocMeta(nodeId);
      if (cached) putCachedDocMeta({ ...cached, props, updatedAt: updatedAt ?? cached.updatedAt });
    };

    applyNodePatch(optimisticProps);
    try {
      const res = await callOp<{ node: NavNode }>("node.updateProps", { nodeId, props: patch }, token);
      applyNodePatch(res.node.props ?? optimisticProps, res.node.updatedAt);
    } catch (e) {
      applyNodePatch(prevProps);
      setNotice({ title: `保存页面属性失败：${errText(e)}` });
    }
  });

  const isFavorite = Boolean(activeNodeRecord && readPageFavorite(activeNodeRecord.props));
  const favoriteNodes = useMemo(() => sidebarNodes.filter((n) => readPageFavorite(n.props)), [sidebarNodes]);
  const breadcrumbSpaceName = useMemo(
    () => resolveBreadcrumbSpaceName(activeNodeRecord?.spaceId, defaultSpaceId, spaces),
    [activeNodeRecord?.spaceId, defaultSpaceId, spaces],
  );

  const switchSpace = useStable((spaceId: string) => {
    closeNavigationMenus();
    if (activeNode?.spaceId === spaceId) return;
    navigate({ kind: "space", spaceId });
  });

  const handleCreateSpace = useStable(async (name: string) => {
    const trimmed = name.trim();
    if (!trimmed) return;
    const space = await createWorkspaceSpace(token, trimmed);
    switchSpace(space.id);
    setNotice({ title: `已创建空间「${space.name}」` });
  });

  const toggleFavorite = useStable((targetNodeId?: string) => {
    const id = targetNodeId ?? activeNode?.id;
    if (!id) return;
    const target = (activeNode?.id === id ? activeNodeRecord : null) ?? nodes.find((n) => n.id === id);
    const currentlyFav = readPageFavorite(target?.props);
    void updateNodeProps(id, { favorite: currentlyFav ? null : true });
  });

  const copyPageLink = useStable(async (targetNodeId?: string) => {
    const id = targetNodeId ?? activeNode?.id;
    if (!id) return;
    const node = nodesRef.current.find((item) => item.id === id) ?? (activeNode?.id === id ? activeNode : { id });
    const text = new URL(buildRouteHref(pageRoute(node)), location.origin).href;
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
      if (targetNodeId) setNotice({ title: "已复制页面链接到剪贴板" });
    } catch (e) {
      setNotice({ title: `复制链接失败：${errText(e)}` });
    }
  });

  const updatePageStyle = useStable(async (patch: Partial<PageStyle>) => {
    if (!activeNode || activeNode.type === "collection") return;
    const prevStyle = readPageStyle(activeNodeRecord?.props);
    const nextStyle: PageStyle = {
      font: patch.font !== undefined ? patch.font : (prevStyle.font ?? "sans"),
      smallText: patch.smallText !== undefined ? patch.smallText : Boolean(prevStyle.smallText),
      fullWidth: patch.fullWidth !== undefined ? patch.fullWidth : Boolean(prevStyle.fullWidth),
      locked: patch.locked !== undefined ? patch.locked : Boolean(prevStyle.locked),
    };
    await updateNodeProps(activeNode.id, { pageStyle: nextStyle });
  });

  const duplicateNodeById = useStable(async (nodeId: string) => {
    if (duplicating) return;
    setDuplicating(true);
    setShowMenu(false);
    try {
      const res = await callOp<{ node: NavNode }>("node.duplicate", { nodeId }, token);
      selectNode(res.node, "push");
    } catch (e) {
      setNotice({ title: `创建副本失败：${errText(e)}` });
    } finally {
      setDuplicating(false);
    }
  });

  const duplicateActiveNode = useStable(async () => {
    if (!activeNode) return;
    await duplicateNodeById(activeNode.id);
  });

  const handleEditorMetaLoaded = useCallback((meta: DocMeta) => {
    setActiveNode((cur) =>
      cur && cur.id === meta.id
        ? { ...cur, title: meta.title, spaceId: meta.spaceId, props: meta.props ?? cur.props, updatedAt: meta.updatedAt ?? cur.updatedAt }
        : cur,
    );
    setNodes((prev) =>
      prev.map((n) =>
        n.id === meta.id ? { ...n, title: meta.title, props: meta.props ?? n.props, updatedAt: meta.updatedAt ?? n.updatedAt } : n,
      ),
    );
  }, [setActiveNode]);

  const handleTagsChanged = useStable(async () => {
    const seq = ++tagRefreshSeq.current;
    setTagRefreshVersion(seq);
    const nodeId = activeNodeIdRef.current;
    if (!nodeId) return;
    try {
      const { node } = await callOp<{ node: Pick<NavNode, "props" | "tags" | "updatedAt"> }>(
        "node.get", { nodeId, includeDoc: false }, token, { fresh: true },
      );
      if (seq !== tagRefreshSeq.current || nodeId !== activeNodeIdRef.current) return;
      const { props, tags, updatedAt } = node;
      setActiveNode((current) => current?.id === nodeId ? { ...current, props, tags, updatedAt } : current);
      freshNodeMetaRef.current.delete(nodeId);
      const cached = getCachedDocMeta(nodeId);
      if (cached) putCachedDocMeta({ ...cached, props, updatedAt });
    } catch (error) {
      if (seq === tagRefreshSeq.current && nodeId === activeNodeIdRef.current) reportConnectionFailure(error);
    }
  });

  const handleEditorSaved = useCallback(() => {
    const nowIso = new Date().toISOString();
    setActiveNode((cur) => (cur ? { ...cur, updatedAt: nowIso } : cur));
  }, [setActiveNode]);

  const handleToggleFolder = useCallback((id: string) => {
    setExpandedFolders((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const openAllPages = useCallback(() => setAllPagesOpen(true), []);
  const noop = useCallback(() => {}, []);
  const onOpenSearchAll = useCallback(() => openSearchPalette("all"), [openSearchPalette]);
  const onImportMdRail = useCallback(() => { setDrawerOpen(false); fileInputRef.current?.click(); }, []);
  const onOpenCaptureRail = useCallback(() => { setCapture({}); setDrawerOpen(false); }, []);
  const goHome = useCallback(() => clearActiveNode(), [clearActiveNode]);
  const openAgents = useCallback(() => {
    closeNavigationMenus();
    navigate({ kind: "agents" });
  }, [closeNavigationMenus]);
  const onOpenInboxAll = useCallback(() => openInbox(), [openInbox]);
  const onOpenInboxProp = useCallback(() => openInbox("proposals"), [openInbox]);
  const onOpenLocalGraph = useCallback(() => openGraphModal("local"), [openGraphModal]);
  const onOpenTrashRail = useCallback(() => { setTrashOpen(true); setDrawerOpen(false); }, []);
  const onToggleComments = useCallback(() => toggleRightPanel("comments"), [toggleRightPanel]);
  const onOpenHistory = useCallback(() => openRightPanel("revisions"), [openRightPanel]);
  const onOpenShareStable = useStable((anchorRect: ShareTarget["anchorRect"]) => {
    if (activeNode && defaultSpaceId) {
      setShareTarget({ nodeId: activeNode.id, spaceId: activeNode.spaceId || defaultSpaceId, tab: "share", anchorRect });
    }
  });
  const onToggleFavCur = useCallback(() => toggleFavorite(), [toggleFavorite]);
  const onCopyLinkCur = useCallback(() => { void copyPageLink(); }, [copyPageLink]);
  const onTopBarMove = useStable(() => { if (activeNode) setMoveTargetNode(activeNode); });
  const onTopBarTrash = useStable(() => { if (activeNode) void deleteNode(activeNode); });
  const onOpenBlockAcl = useStable(() => { if (activeNode) setNodePermTarget({ nodeId: activeNode.id, tab: "blocks" }); });
  const onOpenPerms = useStable(() => {
    if (!activeNode) return;
    openSettings({ tab: "permissions", object: `node:${activeNode.id}`, principalId: null });
  });
  const onImportMdTop = useCallback(() => { fileInputRef.current?.click(); }, []);
  const onOpenExport = useCallback(() => setSingleExportOpen(true), []);
  const onEditorTitle = useStable((nextTitle: string) => { if (activeNode) syncNodeTitle(activeNode.id, nextTitle); });
  const onEditorProps = useStable((patch: Record<string, unknown>) => {
    if (activeNode) return updateNodeProps(activeNode.id, patch);
  });
  const onTitleAutoFocused = useStable(() => {
    setAutoFocusNodeId((cur) => (cur === activeNode?.id ? null : cur));
  });
  const onReqInlineComment = useCallback(
    (req: PendingInlineComment) => {
      setPendingInlineComment(req);
      openRightPanel("comments");
    },
    [openRightPanel],
  );
  const onSelectComment = useCallback(
    (commentId: string) => {
      setActiveCommentId(commentId);
      openRightPanel("comments");
    },
    [openRightPanel],
  );

  const initialEditorMeta = useMemo(() => {
    if (!activeNode || activeNode.type === "collection" || activeNode.type === "record") return null;
    const hit = freshNodeMetaRef.current.get(activeNode.id);
    if (hit && Date.now() - hit.at < 10_000) return { m: hit.meta, f: true };
    const c = getCachedDocMeta(activeNode.id);
    if (c) return { m: c, f: false };
    return activeNodeRecord?.spaceId ? { m: activeNodeRecord as DocMeta, f: false } : null;
  }, [activeNode, activeNodeRecord]);

  const editedRelative = formatRelativeTimeZh(activeNodeRecord?.updatedAt);
  const editedFull = formatEditedFull(activeNodeRecord?.updatedAt);
  const parent = useMemo(
    () => nodes.find((node) => node.id === activeNode?.parentId),
    [nodes, activeNode?.parentId],
  );

  const anyModalOpen =
    (accountMenuOpen && !collapsed) ||
    allPagesOpen ||
    searchMounted ||
    capture !== null ||
    shareTarget !== null ||
    nodePermTarget !== null ||
    settingsRoute ||
    trashOpen ||
    agentQuickStartOpen ||
    agentDispatch !== null ||
    graphRoute ||
    moveTargetNode !== null ||
    (singleExportOpen && activeNode !== null);

  return (
    <div
      className={styles.shell}
      style={collapsed ? undefined : { ["--rail-w" as string]: `${railWidth}px` }}
      data-rail-collapsed={String(collapsed)}
      data-drawer-open={String(narrow && drawerOpen)}
      onPointerDown={swipeHandlers.onSwipeStart}
      onPointerMove={swipeHandlers.onSwipeMove}
      onPointerUp={swipeHandlers.onSwipeEnd}
      onPointerCancel={swipeHandlers.onSwipeEnd}
      onClickCapture={swipeHandlers.onClickCapture}
    >
      <ShellRail
        narrow={narrow}
        collapsed={collapsed}
        defaultSpaceId={defaultSpaceId}
        spaceName={spaceName}
        railWidth={railWidth}
        setRailWidth={workspace.setRailWidth}
        workspaceBtnRef={workspaceBtnRef}
        accountMenuOpen={accountMenuOpen}
        createOpen={createOpen}
        onSetAccountMenuOpen={setAccountMenuOpen}
        onSetCreateOpen={setCreateOpen}
        onToggleRail={toggleRail}
        onOpenSearch={onOpenSearchAll}
        onOpenAllPages={openAllPages}
        onCreateDoc={createDoc}
        onCreateCollection={createCollection}
        onImportMarkdown={onImportMdRail}
        onOpenCapture={onOpenCaptureRail}
        currentView={currentView}
        onNavigate={closeNavigationMenus}
        onOpenTrash={onOpenTrashRail}
        activeNodeId={activeNode?.id ?? null}
        inboxCounts={inboxCounts}
        creating={creating}
        busy={busy}
        treeReady={nodes !== UNLOADED_NODES}
        sidebarNodes={sidebarNodes}
        sidebarNodesById={sidebarNodesById}
        favoriteNodes={favoriteNodes}
        sidebarFocusPath={sidebarFocusPath}
        expandedFolders={expandedFolders}
        rowMenu={rowMenu}
        onRowMenu={setRowMenu}
        onToggleFolder={handleToggleFolder}
        onCreateChild={createChild}
        onToggleFavorite={toggleFavorite}
        onCopyLink={copyPageLink}
        onDuplicate={duplicateNodeById}
        onMoveModal={setMoveTargetNode}
        onMoveNode={moveNode}
        onDelete={deleteNode}
        onRename={renameNode}
        onNavHoverPrefetch={onNavHoverPrefetch}
        onCancelNavHoverPrefetch={cancelNavHoverPrefetch}
        presence={presence}
      />

      {/* ── Main ── */}
      <main className={styles.main} data-panel-open={String(panelOpen)}>
        <div className={styles.canvas}>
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

          <TopBar
            narrow={narrow}
            drawerOpen={drawerOpen}
            onToggleRail={toggleRail}
            activeNode={activeNode}
            parentNode={parent}
            breadcrumbSpaceName={breadcrumbSpaceName}
            viewTitle={viewTitle}
            docTitle={docTitle}
            currentReviewState={currentReviewState}
            activePageStyle={activePageStyle}
            usingOfflineCache={usingOfflineCache}
            editedRelative={editedRelative}
            editedFull={editedFull}
            defaultSpaceId={defaultSpaceId}
            rightPanel={rightPanel}
            openCommentCount={openCommentCount}
            isFavorite={isFavorite}
            showMenu={showMenu}
            onSetShowMenu={setShowMenu}
            verifyDueDays={verifyDueDays}
            onChangeVerifyDueDays={setVerifyDueDays}
            reviewBusy={reviewBusy}
            busy={busy}
            singleExporting={singleExporting}
            copiedLink={copiedLink}
            duplicating={duplicating}
            wordCount={showMenu ? wordCount : 0}
            editedButtonRef={editedButton}
            commentsButtonRef={commentsButton}
            moreButtonRef={moreButton}
            onOpenParent={openById}
            onClearActiveNode={goHome}
            onTogglePanel={togglePanel}
            onToggleComments={onToggleComments}
            onDispatchAgent={onDispatchCurrent}
            onOpenHistory={onOpenHistory}
            onOpenShare={onOpenShareStable}
            onToggleFavorite={onToggleFavCur}
            onUpdatePageStyle={updatePageStyle}
            onUpdateReviewState={updateReviewState}
            onCopyLink={onCopyLinkCur}
            onDuplicate={duplicateActiveNode}
            onMove={onTopBarMove}
            onTrash={onTopBarTrash}
            onOpenBlockAcl={onOpenBlockAcl}
            onOpenPermissions={onOpenPerms}
            onImportMarkdown={onImportMdTop}
            onOpenExport={onOpenExport}
          />

          {progress && (
            <div className={styles.notice} role="status" aria-live="polite">
              <span>{progress}</span>
            </div>
          )}

          <OfflineBanner
            isOffline={isOffline}
            usingOfflineCache={usingOfflineCache}
            syncingQueue={syncingQueue}
            offlinePendingItems={offlinePendingItems}
            offlineConflictItems={offlineConflictItems}
            onFlush={() => void runOfflineFlush()}
            onRetryConflicts={retryConflicts}
            onDiscardConflict={discardConflictItem}
            onReload={() => {
              void refreshSpaces({ fresh: true });
              refreshNodes(true);
              void refreshInboxCount({ fresh: true });
            }}
          />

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

          <div className={styles.canvasScroll} ref={canvasScrollRef} data-inbox={inboxOpen || undefined}>
            {inboxOpen ? (
              <Suspense fallback={<PaneSkeleton label="正在载入收件箱" widths={[75, 82, 60]} />}>
                <ProposalInbox
                  key={initialMemoryState?.memoryId ?? inboxRoute?.category ?? "inbox"}
                  token={token}
                  spaces={spaces}
                  activeSpaceId={defaultSpaceId}
                  initialTab={toInboxTab(inboxRoute?.category)}
                  initialMemoryState={initialMemoryState}
                  tagRefreshVersion={tagRefreshVersion}
                  onApplied={refreshNodes}
                  getNodePath={getInboxNodePath}
                  onNavigateNode={navigateWithOptionalBlock}
                  onCountsChange={setInboxCounts}
                />
              </Suspense>
            ) : activeNode ? (
              activeNode.type === "collection" ? (
                <div className={styles.collectionPane} data-testid="collection-pane">
                  <Suspense fallback={<PaneSkeleton label="正在载入数据库" widths={[100, 100, 100, 100, 100]} title={false} />}>
                    <CollectionPane
                      key={activeNode.id}
                      collectionId={activeNode.id}
                      title={docTitle}
                      onTitleChange={onEditorTitle}
                      nodeProps={activeNodeRecord?.props}
                      onUpdateProps={onEditorProps}
                      token={token}
                      onRecordsChanged={noop}
                      onOpenRecordFullPage={openById}
                      peekCloseSignal={peekCloseSignal}
                      onPeekChange={onPeekChange}
                    />
                  </Suspense>
                </div>
              ) : activeNode.type === "record" ? (
                <Suspense fallback={<PaneSkeleton label="正在载入记录" widths={[84, 72, 90, 64, 78]} />}>
                  <RecordFullPage
                    key={activeNode.id}
                    recordId={activeNode.id}
                    token={token}
                    pageStyle={activePageStyle}
                    nodeProps={activeNodeRecord?.props}
                    onUpdateProps={onEditorProps}
                    onTitleChange={onEditorTitle}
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
                      initialNodeMeta={initialEditorMeta?.m}
                      initialNodeMetaFresh={initialEditorMeta?.f}
                      spaceDefaultTags={spaces.find((space) => space.id === activeNode.spaceId)?.defaultTags}
                      onTitleChange={onEditorTitle}
                      onOpenNode={openById}
                      onNodesChanged={refreshNodes}
                      onPresenceChange={setCollabPresence}
                      pageStyle={activePageStyle}
                      nodeProps={activeNodeRecord?.props}
                      onUpdateProps={onEditorProps}
                      onWordCountChange={setWordCount}
                      onMetaLoaded={handleEditorMetaLoaded}
                      onSaved={handleEditorSaved}
                      externalTitle={externalTitle}
                      autoFocusTitle={activeNode.id === autoFocusNodeId}
                      onTitleAutoFocused={onTitleAutoFocused}
                      activeCommentId={activeCommentId}
                      onRequestInlineComment={onReqInlineComment}
                      onSelectComment={onSelectComment}
                      removeCommentSignal={removeCommentSignal}
                      focusCommentSignal={focusCommentSignal}
                      onInboxChanged={refreshInboxCount}
                      onOpenInbox={onOpenInboxProp}
                      onOpenGraph={onOpenLocalGraph}
                    />
                  ) : (
                    <PaneSkeleton label="正在载入编辑器" widths={[92, 78, 86, 64, 90, 72, 48]} />
                  )}
                </EditorBoundary>
              )
            ) : activePage ? (
              failedNodeId === activeNodeId ? null : <PaneSkeleton label="正在载入页面" widths={[92, 78, 86]} />
            ) : agentsOpen ? (
              <Suspense fallback={<PaneSkeleton label="正在载入 Agents" widths={[72, 85, 72]} />}>
                <AgentPage
                  token={token}
                  embedded
                  page
                  presence={presence}
                  agentRefreshKey={agentRefreshKey}
                  onClose={goHome}
                  onDispatchAgent={onDispatchAgent}
                  onOpenPermissions={(principalId) => openSettings({ tab: "permissions", object: null, principalId })}
                />
              </Suspense>
            ) : (
              <Suspense fallback={<PaneSkeleton label="正在载入首页" widths={[90, 75, 82, 60]} />}>
                <HomePane
                  token={token}
                  spaceId={defaultSpaceId}
                  nodes={sidebarNodes}
                  inboxCounts={inboxCounts}
                  presence={presence}
                  agentRefreshKey={agentRefreshKey}
                  creating={creating}
                  canCreate={Boolean(defaultSpaceId)}
                  onOpenAllPages={openAllPages}
                  onCreateDoc={() => void createDoc()}
                  onCreateCollection={() => void createCollection()}
                  onOpenInbox={openInbox}
                  onOpenAgents={openAgents}
                  onDispatchAgent={onDispatchCurrent}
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
                if (narrow) return;
                if (editedButton.current?.getClientRects().length) editedButton.current.focus();
                else moreButton.current?.focus();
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
              onDispatchComment={onDispatchComment}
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
      </main>

      {overlayOpen && <div className={styles.scrim} onClick={closeOverlays} aria-hidden />}

      {narrow &&
        !drawerOpen &&
        !rightPanel &&
        !trashOpen &&
        !settingsRoute && (
          <MobileBottomBar
            currentView={currentView}
            offlinePendingCount={offlinePendingItems.length}
            inboxCounts={inboxCounts}
            onGoHome={goHome}
            onOpenSearch={onOpenSearchAll}
            onOpenCapture={() => setCapture({})}
            onOpenInbox={onOpenInboxAll}
            onOpenAgents={openAgents}
          />
        )}

      {anyModalOpen && (
        <Suspense fallback={null}>
          <ShellModals
            token={token}
            principalId={principalId}
            narrow={narrow}
            collapsed={collapsed}
            spaces={spaces}
            spaceName={spaceName}
            spaceNameById={spaceNameById}
            nodeTitleById={nodeTitleById}
            defaultSpaceId={defaultSpaceId}
            nodes={nodes}
            activeNode={activeNode}
            docTitle={docTitle}
            activePageStyle={activePageStyle}
            activeHasChildren={activeHasChildren}
            themePref={themePref}
            busy={busy}
            singleExporting={singleExporting}
            workspaceBtnRef={workspaceBtnRef}
            accountMenuOpen={accountMenuOpen}
            onCloseAccountMenu={() => setAccountMenuOpen(false)}
            onSelectSpace={switchSpace}
            onCreateSpace={handleCreateSpace}
            onChangeTheme={handleChangeTheme}
            onLogout={onLogout}
            searchMounted={searchMounted}
            allPagesOpen={allPagesOpen}
            allPagesNodes={sidebarNodes}
            onCloseAllPages={() => setAllPagesOpen(false)}
            searchOpen={searchOpen}
            searchInitialMode={searchInitialMode}
            searchOpenSeq={searchOpenSeq}
            onCloseSearch={() => setSearchOpen(false)}
            onPickMemory={(memoryId) => openInbox("memories", { tab: "active", memoryId })}
            onCreateDoc={() => void createDoc()}
            onCreateCollection={() => void createCollection()}
            onToggleFullWidth={() => void updatePageStyle({ fullWidth: !activePageStyle.fullWidth })}
            onGoHome={goHome}
            capture={capture}
            onCloseCapture={() => setCapture(null)}
            onCaptureQueued={refreshOfflineQueue}
            shareTarget={shareTarget}
            onCloseShare={() => setShareTarget(null)}
            nodePermTarget={nodePermTarget}
            onCloseNodePerm={() => setNodePermTarget(null)}
            settings={settingsRoute ? {
              tab: settingsTab(settingsRoute.section), object: settingsTarget?.object ?? null, principalId: settingsTarget?.principalId ?? null,
            } : null}
            onOpenSettings={openSettings}
            onCloseRouteModal={closeRouteModal}
            onCloseDrawer={() => setDrawerOpen(false)}
            onRefreshSpaces={refreshSpaces}
            onPickVault={() => vaultInputRef.current?.click()}
            trashOpen={trashOpen}
            onOpenTrash={() => setTrashOpen(true)}
            onCloseTrash={() => setTrashOpen(false)}
            agentQuickStartOpen={agentQuickStartOpen}
            onOpenAgentQuickStart={() => setAgentQuickStartOpen(true)}
            onCloseAgentQuickStart={() => setAgentQuickStartOpen(false)}
            agentDispatch={agentDispatch}
            onOpenAgentDispatch={onDispatchCurrent}
            onCloseAgentDispatch={() => setAgentDispatch(null)}
            onRefreshAgents={refreshAgents}
            moveTargetNode={moveTargetNode}
            onMoveNode={moveNode}
            onCloseMoveTarget={() => setMoveTargetNode(null)}
            singleExportOpen={singleExportOpen}
            onExportDoc={(blockIds, includeSubpages) => void exportDoc(blockIds, includeSubpages)}
            onCloseSingleExport={() => setSingleExportOpen(false)}
            graph={graphRoute}
            onOpenGraph={openGraphModal}
            onOpenById={navigateWithOptionalBlock}
            onTagsChanged={handleTagsChanged}
            onNotice={setNotice}
          />
        </Suspense>
      )}
    </div>
  );
}
