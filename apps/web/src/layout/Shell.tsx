import { useState, useEffect, useCallback, useRef, useMemo, lazy, Suspense, type MouseEvent } from "react";
import { Button, ToastContainer } from "@syno/ui";
import styles from "./Shell.module.css";
import { callOp, getOpScopeKey, invalidateOpCache, subscribeOpInvalidation, subscribeOpWrites } from "../lib/api.ts";
import { buildRouteHref, navigate, parseRoute, RouteOverrideContext, useRoute } from "../router/router.ts";
import { useOpQuery } from "../state/queryStore.ts";
import { createWorkspaceSpace, normalizeWorkspaceRoute, useWorkspaceStore } from "../state/workspaceStore.ts";
import { getCachedDocMeta, putCachedDocMeta, readPageStyle, type DocMeta, type PageStyle } from "../lib/doc-cache.ts";
import { enqueueOfflineItem, isLikelyNetworkError } from "../lib/offline-queue.ts";
import { XIcon } from "../components/navigationIcons.tsx";
import type { PendingInlineComment } from "./CommentsDrawer.tsx";
import type { InspectorTab } from "./DocumentInspector.tsx";
import type { InitialMemoryState } from "../proposals/memory-inbox.ts";
import type { CategoryTab as InboxCategoryTab, InboxCounts } from "../proposals/ProposalInbox.tsx";
import {
  applyThemePref,
  readThemePref,
  subscribeSystemTheme,
  type ThemePref,
} from "../lib/theme.ts";
import { readKeybindingOverrides, saveKeybindingOverrides } from "../lib/commands.ts";
import type { AppearanceSettings } from "../settings/PreferencesPanel.tsx";
import { formatRelativeTimeZh, readPageFavorite } from "../lib/page-identity.ts";
import {
  pickDeleteFallbackNode,
  resolveBreadcrumbSpaceName,
} from "./space-scope.ts";
import type { FilterMode as SearchFilterMode } from "../editor/search/SearchPalette.tsx";
import { CAPTURE_PARAM_KEYS, readCaptureParams } from "../capture/capture-blocks.ts";
import { parseYmd, toLocalYmd } from "../journal/local-date.ts";
import EditorBoundary from "../editor/EditorBoundary.tsx";
import {
  CollectionPane,
  DocumentInspector,
  HomePane,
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
import { WorkspaceTopBar } from "./shell/TopBarFrame.tsx";
import { readShellNode, useShellDocIO } from "./shell/useShellDocIOState.ts";
import { useShellOfflineSync } from "./shell/useShellOfflineSync.ts";
import { useShellPrefetch } from "./shell/useShellPrefetch.ts";
import { useShellPresence } from "./shell/useShellPresence.ts";
import { useShellShortcuts } from "./shell/useShellShortcuts.ts";
import { useShellSwipe } from "./shell/useShellSwipe.ts";
import {
  closeModalRoute, getBackgroundRoute, getModalState, isModalRoute, isRevisionHistoryPanel, openModalRoute,
  pageRoute, readInspectorTab, replaceModalBackground, settingsTab, toInboxCategory, WORKSPACE_OVERLAY_TITLES,
} from "./shell/routes.ts";
import {
  NARROW,
  NODE_PAGE,
  displayNavTitle,
  errText,
  formatEditedFull,
  getAncestorIds,
  type AgentDispatchDetail,
  type CaptureRequest,
  type NavNode,
  type NodePermTarget,
  type Notice,
  type SettingsTarget,
  type ShareTarget,
} from "./shell/types.ts";

const TopBar = lazy(() => import("./shell/TopBar.tsx"));
const CalendarPage = lazy(() => import("../journal/CalendarPage.tsx"));
const TasksPage = lazy(() => import("../journal/TasksPage.tsx"));
const JournalConfigModal = lazy(() => import("../journal/JournalConfigModal.tsx"));

const UNLOADED_NODES: NavNode[] = [];
const NO_ANCESTORS: NavNode[] = [];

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
  const modalRoute = isModalRoute(route) ? route : null;
  const settingsRoute = route.kind === "settings" || route.kind === "spaceSettings" ? route : null;
  const workspaceOverlay = route.kind === "inbox" || route.kind === "agents" || route.kind === "graph" ? route : null;
  const modalState = modalRoute ? getModalState() : null;
  const backgroundHref = modalRoute ? modalState?.returnTo ?? "/home" : `${location.pathname}${location.search}${location.hash}`;
  // The background URL can stay fixed while the active history entry changes.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const backgroundRoute = useMemo(() => getBackgroundRoute(route), [backgroundHref]);
  const spaceSettingsId = settingsRoute?.kind === "spaceSettings" ? settingsRoute.spaceId : null;
  const activePage = backgroundRoute.kind === "page" || backgroundRoute.kind === "shortPage" ? backgroundRoute : null;
  const activeNodeId = activePage?.nodeId ?? null;
  const narrow = useNarrow();
  useIdleEditorPrefetch();
  useIdlePanelPrefetch();
  const EditorPaneComponent = useEditorPaneComponent(Boolean(activePage));

  const [themePref, setThemePref] = useState<ThemePref>(() => readThemePref());
  const [appearance, setAppearance] = useState<AppearanceSettings | null>(null);
  const appearanceWrite = useRef(Promise.resolve());
  const themePrefRef = useRef(themePref);
  themePrefRef.current = themePref;
  useEffect(() => subscribeSystemTheme(() => themePrefRef.current), []);
  useEffect(() => {
    let cancelled = false;
    void import("../lib/theme-appearance.ts").then(async ({ applyAppearance, isThemePresetId, readSavedAppearance, sanitizeCustomTokens }) => {
      if (cancelled) return;
      const saved = readSavedAppearance();
      applyAppearance(saved, false);
      const remote = await callOp<{
        themePreset?: string;
        customTokens?: Record<string, string>;
        customKeybindings?: Record<string, string>;
      }>("appearance.get", {}, token).catch(() => null);
      if (cancelled) return;
      const next = remote ? {
        themePreset: isThemePresetId(remote.themePreset) ? remote.themePreset : "paper-ink" as const,
        customTokens: sanitizeCustomTokens(remote.customTokens),
      } : saved;
      if (remote) applyAppearance(next);
      const customKeybindings = remote?.customKeybindings
        ? saveKeybindingOverrides(remote.customKeybindings) : readKeybindingOverrides();
      setAppearance({ ...next, customKeybindings });
    });
    return () => {
      cancelled = true;
    };
  }, [token]);
  const updateAppearance = useStable(async (patch: Partial<AppearanceSettings>) => {
    if (!appearance) return;
    const next = { ...appearance, ...patch };
    setAppearance(next);
    if (patch.customKeybindings) saveKeybindingOverrides(patch.customKeybindings);
    if (patch.themePreset || patch.customTokens) {
      void import("../lib/theme-appearance.ts").then(({ applyAppearance }) => applyAppearance(next));
    }
    // The server reads and updates the same row for both panels. Keep edits in order.
    const write = appearanceWrite.current.then(async () => { await callOp("appearance.update", patch, token); });
    appearanceWrite.current = write.catch(() => {});
    return write;
  });
  const handleChangeTheme = useCallback((pref: ThemePref) => {
    setThemePref(pref);
    applyThemePref(pref);
  }, []);

  const [capture, setCapture] = useState<CaptureRequest | null>(null);
  const canvasScrollRef = useRef<HTMLDivElement>(null);

  const [drawerOpen, setDrawerOpen] = useState(false);
  const inspectorTab = readInspectorTab(activePage?.panel);
  const linkedRevisionHistory = isRevisionHistoryPanel(activePage?.panel);
  const [revisionNodeId, setRevisionNodeId] = useState<string | null>(null);

  const [activeCommentId, setActiveCommentId] = useState<string | null>(null);
  const [pendingInlineComment, setPendingInlineComment] = useState<PendingInlineComment | null>(null);
  const [removeCommentSignal, setRemoveCommentSignal] = useState<{ commentId: string; seq: number } | null>(null);
  const [focusCommentSignal, setFocusCommentSignal] = useState<{ commentId: string; blockId: string | null; seq: number } | null>(null);
  const [externalTitle, setExternalTitle] = useState<{ title: string; version: number } | null>(null);
  const [autoFocusNodeId, setAutoFocusNodeId] = useState<string | null>(null);
  const [peekCloseSignal, setPeekCloseSignal] = useState(0);

  const [resolvedNode, setResolvedNode] = useState<NavNode | null>(null);
  const [nodeReadVersion, setNodeReadVersion] = useState(0);
  const [nodeRead, setNodeRead] = useState<{
    id: string;
    result: Awaited<ReturnType<typeof readShellNode>>;
    retryOnList: boolean;
  } | null>(null);
  const metadata = nodeRead?.id === activeNodeId ? nodeRead : null;
  const nodeMissing = metadata?.result.status === "missing";
  const ancestors = metadata?.result.status === "ready" ? metadata.result.ancestors : NO_ANCESTORS;
  const [nodes, setNodes] = useState(UNLOADED_NODES);
  const nodesRef = useRef(nodes);
  nodesRef.current = nodes;
  const knownNode = nodes.find((node) => node.id === activeNodeId);
  const cachedNode = metadata?.result.status === "retry" ? metadata.result.cached : null;
  const activeNode = nodeMissing ? null : resolvedNode?.id === activeNodeId ? resolvedNode : knownNode ?? cachedNode;
  const renderableNode = metadata ? activeNode : null;
  const revisionOpen = Boolean(!modalRoute && renderableNode && (linkedRevisionHistory || revisionNodeId === renderableNode.id));
  const activeInspectorTab = renderableNode && !revisionOpen ? inspectorTab : null;
  const activeNodeIdRef = useRef(activeNodeId);
  activeNodeIdRef.current = activeNodeId;
  const setActiveNode = useStable((update: (node: NavNode | null) => NavNode | null) => {
    setResolvedNode((previous) => update(previous?.id === activeNodeId ? previous : activeNode));
  });
  const routeSpaceId = backgroundRoute.kind === "space" || backgroundRoute.kind === "page"
    ? backgroundRoute.spaceId : undefined;
  const workspace = useWorkspaceStore(token, routeSpaceId ?? activeNode?.spaceId);
  const { spaces, validatedSpaces, spaceId: defaultSpaceId, spaceName, workspaceName, railWidth, setRailCollapsed, refreshSpaces, spacesError } = workspace;
  const collapsed = workspace.railCollapsed && !narrow;

  const [accountMenuOpen, setAccountMenuOpen] = useState(false);
  const accountButtonRef = useRef<HTMLButtonElement>(null);
  const toggleAccountMenu = useCallback(() => setAccountMenuOpen((open) => !open), []);

  const [creating, setCreating] = useState(false);
  const [duplicating, setDuplicating] = useState(false);
  const [wordCount, setWordCount] = useState(0);
  const [copiedLink, setCopiedLink] = useState(false);
  const copyTimerRef = useRef<number | undefined>(undefined);
  const [trashOpen, setTrashOpen] = useState(false);
  const [moveTargetNode, setMoveTargetNode] = useState<NavNode | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const deleteSeqRef = useRef(0);
  const importSpaceRef = useRef<string | undefined>(undefined);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [searchOpen, setSearchOpen] = useState(false);
  const [searchInitialMode, setSearchInitialMode] = useState<SearchFilterMode>("all");
  const [searchOpenSeq, setSearchOpenSeq] = useState(0);
  const openSearchPalette = useStable((mode: SearchFilterMode = "all") => {
    if (modalRoute) return;
    setSearchInitialMode(mode);
    setSearchOpenSeq((n) => n + 1);
    setSearchOpen(true);
  });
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
  const editedButton = useRef<HTMLButtonElement>(null);
  const [expandedFolders, setExpandedFolders] = useState<Set<string>>(() => new Set());
  const expandFolders = useCallback((ids: string[]) => {
    setExpandedFolders((prev) => ids.every((id) => prev.has(id)) ? prev : new Set([...prev, ...ids]));
  }, []);
  const [tagRefreshVersion, setTagRefreshVersion] = useState(0);
  const tagRefreshSeq = useRef(0);
  const inboxQuery = useOpQuery<{ counts: InboxCounts }>("inbox.summary", {}, token);
  const [inboxCounts, setInboxCounts] = useState<InboxCounts>({ proposals: 0, memoryCandidates: 0, mentions: 0, stale: 0, failedTasks: 0, total: 0 });
  useEffect(() => { if (inboxQuery.data) setInboxCounts(inboxQuery.data.counts); }, [inboxQuery.data]);
  const refreshInboxCount = inboxQuery.refresh;
  const [verifyDueDays, setVerifyDueDays] = useState(90);

  const settingsSpace = spaces.find((space) => space.id === settingsRoute?.spaceId);
  const settings = settingsRoute ? {
    tab: spaceSettingsId ? "spaces" as const : settingsTab(settingsRoute.section),
    object: modalState?.settings?.object ?? null,
    principalId: modalState?.settings?.principalId ?? null,
    spaceId: settingsSpace?.id ?? defaultSpaceId,
    spaceName: settingsSpace?.name ?? spaceName,
  } : null;
  const openSettings = useStable((target: SettingsTarget, spaceId = defaultSpaceId ?? undefined) => {
    closeNavigationMenus();
    openModalRoute({ kind: "settings", section: target.tab, spaceId }, { settings: target });
  });
  const onSelectSettingsTab = useStable((tab: SettingsTarget["tab"], principalId: string | null = null) => {
    if (!settingsRoute) return;
    const spaceId = settingsRoute.kind === "settings" ? settingsRoute.spaceId : defaultSpaceId ?? undefined;
    openModalRoute({ kind: "settings", section: tab, spaceId }, { settings: { tab, principalId, object: null } });
  });
  const onOpenModalLink = useStable((event: MouseEvent<HTMLAnchorElement>) => {
    const target = parseRoute(new URL(event.currentTarget.href));
    if (!isModalRoute(target)) return;
    event.preventDefault();
    closeNavigationMenus();
    openModalRoute(target);
  });
  const onSpaceSettingsDeleted = useStable((deletedSpaceId: string) => {
    if (spaceSettingsId === deletedSpaceId) onSelectSettingsTab("spaces");
  });
  const onCreateFromTemplate = useStable((spaceId: string) => {
    openSettings({ tab: "templates", object: null, principalId: null }, spaceId);
  });
  const [nodePermTarget, setNodePermTarget] = useState<NodePermTarget | null>(null);
  const [shareTarget, setShareTarget] = useState<ShareTarget | null>(null);
  const [agentQuickStartOpen, setAgentQuickStartOpen] = useState(false);
  const [journalConfigOpen, setJournalConfigOpen] = useState(false);
  const [agentDispatch, setAgentDispatch] = useState<AgentDispatchDetail | null>(null);
  const [agentRefreshKey, setAgentRefreshKey] = useState(0);
  const refreshAgents = useCallback(() => setAgentRefreshKey((key) => key + 1), []);
  const openGraph = useStable((mode: "global" | "local" = "global") => {
    closeNavigationMenus();
    openModalRoute(mode === "local" && activeNode
      ? { kind: "graph", mode, spaceId: activeNode.spaceId, focus: activeNode.id }
      : { kind: "graph" });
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
      if (activeNodeId) setNodeReadVersion((version) => version + 1);
      void refreshSpaces({ fresh: true });
      refreshNodes(true);
      void refreshInboxCount({ fresh: true });
    },
    onDocCacheHydrated: () => {
      if (!activeNodeId || activeNode || metadata?.result.status !== "retry") return;
      const cached = getCachedDocMeta(activeNodeId);
      if (cached) setResolvedNode(cached);
    },
    onNotice: setNotice,
  });

  useEffect(() => {
    if (!spacesError) return;
    reportConnectionFailure(spacesError);
    if (!isLikelyNetworkError(spacesError)) setNotice({ title: `加载空间失败：${errText(spacesError)}` });
  }, [spacesError, reportConnectionFailure]);
  useEffect(() => {
    if (inboxQuery.error) reportConnectionFailure(inboxQuery.error);
  }, [inboxQuery.error, reportConnectionFailure]);

  const clearActiveNode = useStable((historyMode: "push" | "replace" = "push") => {
    setDrawerOpen(false);
    navigate({ kind: "home" }, { replace: historyMode === "replace", state: {} });
  });
  const closeNavigationMenus = useCallback(() => {
    setDrawerOpen(false);
    setAccountMenuOpen(false);
    setSearchOpen(false);
    setShowMenu(false);
    setRevisionNodeId(null);
  }, []);
  const openInbox = useStable((tab?: InboxCategoryTab, memory?: InitialMemoryState) => {
    closeNavigationMenus();
    openModalRoute({ kind: "inbox", category: toInboxCategory(tab) }, { memory });
  });

  useEffect(closeNavigationMenus, [backgroundRoute.kind, activeNodeId, closeNavigationMenus]);

  const spaceNameById = useMemo(
    () => Object.fromEntries(spaces.map((s) => [s.id, s.name])),
    [spaces],
  );
  const nodeTitleById = useMemo(
    () => Object.fromEntries(nodes.map((n) => [n.id, displayNavTitle(n)])),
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
    const unsubscribeInvalidation = subscribeOpInvalidation((changedScope, ops) => {
      if (scope === changedScope && ops.has("node.list")) refreshNodes();
    });
    const unsubscribeWrites = subscribeOpWrites((changedScope, op) => {
      if (changedScope === scope && op === "journal.migrateLegacy" && activeNodeIdRef.current) {
        setNodeReadVersion((version) => version + 1);
      }
    });
    return () => {
      unsubscribeInvalidation();
      unsubscribeWrites();
    };
  }, [token, refreshNodes]);

  const { onNavHoverPrefetch, cancelNavHoverPrefetch } = useShellPrefetch(token, nodes, activeNode);

  const setInspectorTab = useStable((tab: InspectorTab | null) => {
    if (modalRoute || !activePage || (tab && !renderableNode)) return;
    setRevisionNodeId(null);
    navigate({ ...activePage, panel: tab ?? undefined }, { replace: true });
    if (tab && !inspectorTab) setPeekCloseSignal((value) => value + 1);
    if (tab && narrow) setDrawerOpen(false);
  });
  const onOpenInspector = useStable(() => {
    setInspectorTab(activeInspectorTab ? null : "outline");
  });
  const toggleRail = useStable(() => {
    if (modalRoute) return;
    if (!narrow) {
      setRailCollapsed((value) => !value);
      return;
    }
    setDrawerOpen((value) => !value);
    setInspectorTab(null);
  });
  const onPeekChange = useCallback((open: boolean) => { if (open) setInspectorTab(null); }, [setInspectorTab]);
  const closeOverlays = useCallback(() => {
    setDrawerOpen(false);
    setInspectorTab(null);
    setAccountMenuOpen(false);
  }, [setInspectorTab]);

  useEffect(() => {
    setActiveCommentId(null);
    setPendingInlineComment(null);
    setExternalTitle(null);
  }, [activeNodeId]);

  const overlayOpen = narrow && drawerOpen;
  const swipeHandlers = useShellSwipe({ narrow, drawerOpen, panelOpen: Boolean(activeInspectorTab), closeOverlays });

  // 系统分享面板 / PWA 快捷方式 / ?capture=1 进来：直接弹快速捕获并清掉地址栏参数
  useEffect(() => {
    const { open, draft } = readCaptureParams(window.location.search);
    if (!open) return;
    setCapture({ draft });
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

  const openQuickCapture = useStable(() => { if (!modalRoute) setCapture((v) => v ?? {}); });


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

  const journalRequest = useRef(0);
  const openJournalByDate = useStable(async (date: string, target?: { spaceId?: string; collectionId?: string }) => {
    if (!parseYmd(date)) return;
    const request = ++journalRequest.current;
    const source = location.href;
    try {
      const { node } = await callOp<{ node: NavNode }>("journal.getOrCreate", { date, ...target }, token);
      // The write invalidates node.list, which refreshes the sidebar through its subscription.
      if (request === journalRequest.current && source === location.href) selectNode(node);
    } catch (error) {
      if (request !== journalRequest.current || source !== location.href) return;
      reportConnectionFailure(error);
      setNotice({ title: `打开日记失败：${errText(error)}` });
    }
  });
  const openTodayJournal = useStable(() => { if (!modalRoute && !journalConfigOpen) void openJournalByDate(toLocalYmd()); });
  const openCalendar = useStable(() => { if (!modalRoute && !journalConfigOpen) navigate({ kind: "calendar" }); });
  const openHome = useStable(() => {
    if (modalRoute || journalConfigOpen) return;
    closeNavigationMenus();
    navigate({ kind: "home" });
  });
  const openAgents = useStable(() => {
    closeNavigationMenus();
    openModalRoute({ kind: "agents" });
  });
  const openTasks = useStable(() => { if (!modalRoute && !journalConfigOpen) navigate({ kind: "tasks" }); });
  const openJournalConfig = useCallback(() => setJournalConfigOpen(true), []);
  useShellShortcuts({
    overlayOpen,
    closeOverlays,
    toggleRail,
    togglePanel: onOpenInspector,
    toggleSearchPalette,
    onQuickCapture: openQuickCapture,
    onOpenInbox: openInbox,
    onOpenGraph: openGraph,
    onTodayJournal: openTodayJournal,
    onOpenCalendar: openCalendar,
    onOpenHome: openHome,
    onOpenAgents: openAgents,
    onOpenTasks: openTasks,
  });

  const navigateWithOptionalBlock = useStable((nodeId: string, blockId?: string | null) => {
    const node = nodesRef.current.find((n) => n.id === nodeId) ?? (activeNode?.id === nodeId ? activeNode : { id: nodeId });
    if (nodeId === activeNodeId) expandFolders(getAncestorIds(nodesById, nodeId));
    closeNavigationMenus();
    const hash = location.hash;
    navigate(pageRoute(node, blockId), { state: {} });
    if (nodeId === activeNodeId && blockId && hash === location.hash) window.dispatchEvent(new HashChangeEvent("hashchange"));
  });
  const openById = useCallback((nodeId: string) => navigateWithOptionalBlock(nodeId), [navigateWithOptionalBlock]);

  useEffect(() => {
    setResolvedNode((previous) => previous?.id === activeNodeId ? previous : null);
    setNodeRead(null);
    setAutoFocusNodeId((previous) => previous === activeNodeId ? previous : null);
  }, [activeNodeId]);

  useEffect(() => {
    if (!activeNodeId) return;
    let alive = true;
    const listedAtStart = nodesRef.current.some(({ id }) => id === activeNodeId);
    void readShellNode(token, activeNodeId).then((result) => {
      if (!alive) return;
      if (result.status === "ready") {
        putCachedDocMeta({ ...getCachedDocMeta(activeNodeId), ...result.node });
        setResolvedNode(result.node);
      } else if (result.status === "retry") {
        reportConnectionFailure(result.error);
        if (!isLikelyNetworkError(result.error)) setNotice({ title: `打开页面失败：${errText(result.error)}` });
      }
      setNodeRead({ id: activeNodeId, result, retryOnList: result.status === "retry" && !listedAtStart });
    });
    return () => { alive = false; };
  }, [activeNodeId, nodeReadVersion, token, reportConnectionFailure]);

  const retryListedNode = Boolean(knownNode && metadata?.retryOnList);
  useEffect(() => {
    if (retryListedNode) setNodeReadVersion((version) => version + 1);
  }, [activeNodeId, retryListedNode]);

  useEffect(() => {
    if (!validatedSpaces) return;
    const fallback = normalizeWorkspaceRoute(route, validatedSpaces,
      nodeMissing ? null : activeNode ?? undefined);
    if (modalRoute) {
      if (fallback?.kind === modalRoute.kind) navigate(fallback, { replace: true });
      return;
    }
    if (fallback) {
      navigate(fallback, { replace: true });
    } else if (activePage?.panel && !linkedRevisionHistory && activePage.panel !== inspectorTab) {
      navigate({ ...activePage, panel: inspectorTab ?? undefined }, { replace: true });
    } else if (activeNode?.spaceId && activePage && location.pathname !== "/" &&
      (activePage.kind === "shortPage" || activePage.spaceId !== activeNode.spaceId) &&
      validatedSpaces.some((space) => space.id === activeNode.spaceId)) {
      navigate({ ...activePage, kind: "page", spaceId: activeNode.spaceId }, { replace: true });
    }
  }, [activeNode, activePage, nodeMissing, inspectorTab, linkedRevisionHistory, route, modalRoute, validatedSpaces]);

  const createDoc = useStable(async (spaceId = defaultSpaceId) => {
    if (!spaceId || creating) return;
    const queueOfflineDoc = () => {
      try {
        enqueueOfflineItem(principalId, {
          kind: "create_doc",
          spaceId,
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
        spaceId,
        type: "doc",
        title: "",
      }, token);
      const createdNode: NavNode = { ...data.node, spaceId: data.node.spaceId ?? spaceId };
      putCachedDocMeta({ ...createdNode, spaceId: createdNode.spaceId ?? spaceId });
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

  const createCollection = useStable(async (spaceId = defaultSpaceId) => {
    if (!spaceId || creating) return;
    setCreating(true);
    try {
      const { DEFAULT_COLLECTION_FIELDS } = await import("../editor/collection/defaultSchema.ts");
      const data = await callOp<{ node: NavNode }>("node.create", {
        spaceId,
        type: "collection",
        title: "",
        props: { schema: { fields: DEFAULT_COLLECTION_FIELDS } },
      }, token);
      selectNode({ ...data.node, spaceId: data.node.spaceId ?? spaceId }, "push");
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

  const { busy, singleExporting, exportDoc, onPickFile } = useShellDocIO({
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
    const seq = ++deleteSeqRef.current;
    try {
      const res = await callOp<{ deletedIds: string[] }>("node.delete", { nodeId: node.id }, token);
      const deletedSet = new Set(res.deletedIds);
      const currentNodes = nodesRef.current;
      const removeDeleted = (list: NavNode[]) => list.filter(({ id }) => !deletedSet.has(id));
      // 下一个删除回包可能先于 React 重绘到达。
      const remaining = removeDeleted(currentNodes);
      nodesRef.current = remaining;
      setNodes((previous) => previous === currentNodes ? remaining : removeDeleted(previous));
      const foreground = parseRoute(location);
      const background = getBackgroundRoute(foreground);
      if ((background.kind === "page" || background.kind === "shortPage") && deletedSet.has(background.nodeId)) {
        const fallback = pickDeleteFallbackNode(currentNodes, deletedSet, node);
        activeNodeIdRef.current = fallback?.id ?? null;
        if (isModalRoute(foreground)) replaceModalBackground(fallback ? pageRoute(fallback) : { kind: "home" });
        else if (fallback) selectNode(fallback, "replace");
        else clearActiveNode("replace");
      }
      if (seq !== deleteSeqRef.current) return;
      const title = displayNavTitle(node);
      let restoring = false;
      const action = {
        id: seq,
        label: "撤销",
        onClick: async () => {
          if (restoring) return;
          restoring = true;
          const pending = { title: `正在恢复「${title}」…` };
          setNotice((current) => current?.action === action ? pending : current);
          try {
            const { restoredIds } = await callOp<{ restoredIds?: string[] }>("node.restore", { nodeId: node.id }, token);
            const viewingId = activeNodeIdRef.current;
            if (viewingId && (viewingId === node.id || restoredIds?.includes(viewingId))) {
              setNodeReadVersion((version) => version + 1);
            }
            // 写入会使 node.list 缓存失效，侧栏订阅会重新加载恢复后的目录。
            setNotice((current) => current === pending ? { title: `已从回收站恢复「${title}」` } : current);
          } catch (error) {
            restoring = false;
            setNotice((current) => current === pending ? { title: `恢复页面失败：${errText(error)}`, action } : current);
          }
        },
      };
      setNotice({
        title: `已将「${title}」移至回收站`,
        hint: "可随时从侧栏底部「回收站」还原或彻底删除",
        action,
      });
    } catch (e) {
      if (seq === deleteSeqRef.current) setNotice({ title: `移至回收站失败：${errText(e)}` });
    }
  });

  const sidebarFocusId =
    activeNode?.type === "record" ? (activeNode.parentId ?? activeNode.id) : (activeNode?.id ?? null);
  const sidebarFocusPath = useMemo(() => new Set(sidebarFocusId
    ? [sidebarFocusId, ...getAncestorIds(nodesById, sidebarFocusId), ...ancestors.map(({ id }) => id).reverse()]
    : []), [sidebarFocusId, nodesById, ancestors]);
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
          expandFolders([parentId, ...getAncestorIds(nodesById, parentId)]);
        }
        const updateMovedNode = (node: NavNode): NavNode => {
          if (node.id === nodeId) return { ...node, ...res.node };
          if (spaceId && getAncestorIds(nodesById, node.id).includes(nodeId)) return { ...node, spaceId, updatedAt };
          return node;
        };
        setNodes((previous) => previous.map(updateMovedNode));
        if (activeNodeIdRef.current === activeNodeId && (activeNodeId === nodeId || sidebarFocusPath.has(nodeId))) {
          setActiveNode((current) => current && (current.id === nodeId ? updateMovedNode(current) : { ...current, spaceId }));
          setNodeReadVersion((version) => version + 1);
        }
      } catch (e) {
        setNotice({ title: `移动页面失败：${errText(e)}` });
      }
    },
  );

  const docTitle = activeNodeRecord ? displayNavTitle(activeNodeRecord) : "";

  const canvasView = activePage ? "document" : backgroundRoute.kind === "space" || backgroundRoute.kind === "calendar" || backgroundRoute.kind === "tasks"
    ? backgroundRoute.kind : "home";
  const canvasTitle = canvasView === "calendar" ? "日历" : canvasView === "tasks" ? "任务" : "首页";
  const currentView = settingsRoute ? "settings" : workspaceOverlay?.kind ?? canvasView;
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
  const onDispatchAgent = useCallback((agentId?: string) => openAgentDispatch({ agentId, nodeId: null }), [openAgentDispatch]);
  const onDispatchCurrent = useStable(() => { if (!modalRoute) openAgentDispatch(); });
  const onDispatchComment = useCallback((instruction: string) => openAgentDispatch({ instruction }), [openAgentDispatch]);

  useEffect(() => {
    const handleAgentDispatch = (event: Event) => openAgentDispatch((event as CustomEvent<AgentDispatchDetail>).detail ?? {});
    window.addEventListener("syno:open-agent-dispatch", handleAgentDispatch);
    return () => window.removeEventListener("syno:open-agent-dispatch", handleAgentDispatch);
  }, [openAgentDispatch]);

  const title = settingsRoute ? "系统设置" : workspaceOverlay ? WORKSPACE_OVERLAY_TITLES[workspaceOverlay.kind]
    : activeNode ? docTitle.trim() || "无标题" : canvasTitle;
  useEffect(() => { document.title = `${title} — 同知 Syno`; }, [title]);

  useEffect(() => { canvasScrollRef.current?.scrollTo(0, 0); }, [canvasView]);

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
  const breadcrumbSpaceName = useMemo(
    () => resolveBreadcrumbSpaceName(activeNodeRecord?.spaceId, defaultSpaceId, spaces),
    [activeNodeRecord?.spaceId, defaultSpaceId, spaces],
  );

  const handleCreateSpace = useStable(async (name: string) => {
    const space = await createWorkspaceSpace(token, name);
    closeNavigationMenus();
    navigate({ kind: "space", spaceId: space.id });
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

  const noop = useCallback(() => {}, []);
  const onOpenSearchAll = useCallback(() => openSearchPalette("all"), [openSearchPalette]);
  const onImportMdRail = useCallback((spaceId?: string) => {
    importSpaceRef.current = spaceId;
    setDrawerOpen(false);
    fileInputRef.current?.click();
  }, []);
  const onOpenCaptureRail = useCallback(() => { setCapture({}); setDrawerOpen(false); }, []);
  const goHome = useCallback(() => clearActiveNode(), [clearActiveNode]);
  const onOpenInboxProp = useCallback(() => openInbox("proposals"), [openInbox]);
  const onOpenLocalGraph = useCallback(() => openGraph("local"), [openGraph]);
  const onOpenTrashRail = useCallback(() => { setTrashOpen(true); setDrawerOpen(false); }, []);
  const onOpenHistory = useStable(() => {
    if (!renderableNode || modalRoute) return;
    setInspectorTab(null);
    setRevisionNodeId(renderableNode.id);
  });
  const onOpenShareStable = useStable((anchorRect: ShareTarget["anchorRect"]) => {
    if (activeNode && defaultSpaceId) {
      setShareTarget({ nodeId: activeNode.id, spaceId: activeNode.spaceId || defaultSpaceId, tab: "share", anchorRect });
    }
  });
  const onToggleFavCur = useCallback(() => toggleFavorite(), [toggleFavorite]);
  const onCopyLinkCur = useCallback(() => { void copyPageLink(); }, [copyPageLink]);
  const onTopBarMove = useStable(() => { if (activeNode) setMoveTargetNode(activeNode); });
  const onTopBarTrash = useStable(() => { if (activeNode) void deleteNode(activeNode); });
  const onOpenPermissions = useStable(() => {
    if (!renderableNode) return;
    const tab = renderableNode.type === "doc" || renderableNode.type === "record" ? "blocks" : "node";
    setNodePermTarget({ nodeId: renderableNode.id, tab });
  });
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
      setInspectorTab("comments");
    },
    [setInspectorTab],
  );
  const onSelectComment = useCallback(
    (commentId: string) => {
      setActiveCommentId(commentId);
      setInspectorTab("comments");
    },
    [setInspectorTab],
  );

  const editedRelative = formatRelativeTimeZh(activeNodeRecord?.updatedAt);
  const editedFull = formatEditedFull(activeNodeRecord?.updatedAt);
  const parent = activeNode?.parentId
    ? nodesById.get(activeNode.parentId) ?? ancestors.find(({ id }) => id === activeNode.parentId)
    : undefined;

  const workspaceTopBar = <WorkspaceTopBar title={canvasTitle} narrow={narrow} drawerOpen={drawerOpen}
    onToggleRail={toggleRail} usingOfflineCache={usingOfflineCache} />;

  const anyModalOpen =
    journalConfigOpen ||
    modalRoute !== null ||
    accountMenuOpen ||
    searchOpen ||
    capture !== null ||
    shareTarget !== null ||
    nodePermTarget !== null ||
    trashOpen ||
    agentQuickStartOpen ||
    agentDispatch !== null ||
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
      <ToastContainer />
      <ShellRail
        token={token}
        narrow={narrow}
        collapsed={collapsed}
        defaultSpaceId={defaultSpaceId}
        workspaceName={workspaceName}
        spaces={spaces}
        railWidth={railWidth}
        setRailWidth={workspace.setRailWidth}
        accountButtonRef={accountButtonRef}
        accountMenuOpen={accountMenuOpen}
        onToggleAccountMenu={toggleAccountMenu}
        onToggleRail={toggleRail}
        onOpenSearch={onOpenSearchAll}
        onCreateSpace={handleCreateSpace}
        onCreateDoc={createDoc}
        onCreateCollection={createCollection}
        onCreateFromTemplate={onCreateFromTemplate}
        onImportMarkdown={onImportMdRail}
        onOpenCapture={onOpenCaptureRail}
        currentView={currentView}
        onNavigate={closeNavigationMenus}
        onOpenSettings={onOpenModalLink}
        onOpenWorkspaceOverlay={onOpenModalLink}
        settingsActive={Boolean(settingsRoute)}
        onOpenTrash={onOpenTrashRail}
        activeId={activeNodeId}
        activeSpaceId={activeNode?.spaceId ?? routeSpaceId}
        inboxCounts={inboxCounts}
        creating={creating}
        importing={busy !== null}
        treeReady={nodes !== UNLOADED_NODES}
        nodes={nodes}
        nodesById={nodesById}
        sidebarFocusPath={sidebarFocusPath}
        expandedFolders={expandedFolders}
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
      />

      {/* ── Main ── */}
      <main className={styles.main} inert={Boolean(modalRoute)} data-panel-open={String(Boolean(activeInspectorTab))}>
        <div className={styles.canvas}>
          <input
            id="syno-import-md-input"
            name="importMarkdownFile"
            ref={fileInputRef}
            type="file"
            accept=".md,.markdown,.txt,text/markdown,text/plain"
            onChange={(event) => {
              const spaceId = importSpaceRef.current;
              importSpaceRef.current = undefined;
              void onPickFile(event, spaceId);
            }}
            hidden
          />
          {renderableNode ? <Suspense fallback={workspaceTopBar}>
            <TopBar
              narrow={narrow}
              drawerOpen={drawerOpen}
              onToggleRail={toggleRail}
              activeNode={renderableNode}
              parentNode={parent}
              breadcrumbSpaceName={breadcrumbSpaceName}
              docTitle={docTitle}
              currentReviewState={currentReviewState}
              activePageStyle={activePageStyle}
              usingOfflineCache={usingOfflineCache}
              editedRelative={editedRelative}
              editedFull={editedFull}
              defaultSpaceId={defaultSpaceId}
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
              moreButtonRef={moreButton}
              onOpenParent={openById}
              onClearActiveNode={goHome}
              onOpenInspector={onOpenInspector}
              activeInspectorTab={activeInspectorTab}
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
              onOpenPermissions={onOpenPermissions}
              onOpenExport={onOpenExport}
            />
          </Suspense> : workspaceTopBar}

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
            <div className={styles.notice}>
              <div className={styles.noticeBody} role="status">
                <div>{notice.title}</div>
                {notice.items && (
                  <ul className={styles.noticeItems}>
                    {notice.items.map((item, i) => <li key={i}>{item}</li>)}
                  </ul>
                )}
                {notice.hint && <div className={styles.noticeHint}>{notice.hint}</div>}
              </div>
              <div className={styles.noticeActions}>
                {notice.action && <Button key={notice.action.id} type="button" variant="ghost" size="sm" onClick={notice.action.onClick}>{notice.action.label}</Button>}
                <button className={styles.noticeClose} onClick={() => setNotice(null)} aria-label="关闭提示" type="button"><XIcon size={20} /></button>
              </div>
            </div>
          )}

          <div className={styles.canvasScroll} ref={canvasScrollRef}>
            <RouteOverrideContext.Provider value={modalRoute ? backgroundRoute : null}>{renderableNode ? (
              renderableNode.type === "collection" ? (
                <div className={styles.collectionPane} data-testid="collection-pane">
                  <Suspense fallback={<PaneSkeleton label="正在载入数据库" widths={[100, 100, 100, 100, 100]} title={false} />}>
                    <CollectionPane
                      key={renderableNode.id}
                      collectionId={renderableNode.id}
                      title={docTitle}
                      onTitleChange={onEditorTitle}
                      nodeProps={activeNodeRecord?.props}
                      onUpdateProps={onEditorProps}
                      token={token}
                      onRecordsChanged={noop}
                      onOpenRecordFullPage={openById}
                      peekCloseSignal={peekCloseSignal}
                      onPeekChange={onPeekChange}
                      onDispatchAgent={(detail) => openAgentDispatch({ ...detail, spaceId: renderableNode.spaceId })}
                    />
                  </Suspense>
                </div>
              ) : renderableNode.type === "record" ? (
                <Suspense fallback={<PaneSkeleton label="正在载入记录" widths={[84, 72, 90, 64, 78]} />}>
                  <RecordFullPage
                    key={renderableNode.id}
                    recordId={renderableNode.id}
                    spaceId={renderableNode.spaceId}
                    token={token}
                    pageStyle={activePageStyle}
                    nodeProps={activeNodeRecord?.props}
                    onUpdateProps={onEditorProps}
                    onTitleChange={onEditorTitle}
                    onOpenNode={openById}
                    onOpenJournal={openJournalByDate}
                    onDispatchAgent={openAgentDispatch}
                    peekCloseSignal={peekCloseSignal}
                    onPeekChange={onPeekChange}
                    onNodesChanged={refreshNodes}
                    onPresenceChange={setCollabPresence}
                    onWordCountChange={setWordCount}
                    onMetaLoaded={handleEditorMetaLoaded}
                    onSaved={handleEditorSaved}
                  />
                </Suspense>
              ) : (
                <EditorBoundary key={renderableNode.id} nodeId={renderableNode.id}>
                  {EditorPaneComponent ? (
                    <EditorPaneComponent
                      nodeId={renderableNode.id}
                      token={token}
                      initialNodeMeta={renderableNode.spaceId ? { ...renderableNode, spaceId: renderableNode.spaceId } : undefined}
                      spaceDefaultTags={spaces.find((space) => space.id === renderableNode.spaceId)?.defaultTags}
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
                      autoFocusTitle={renderableNode.id === autoFocusNodeId}
                      onTitleAutoFocused={onTitleAutoFocused}
                      activeCommentId={activeCommentId}
                      onRequestInlineComment={onReqInlineComment}
                      onSelectComment={onSelectComment}
                      removeCommentSignal={removeCommentSignal}
                      focusCommentSignal={focusCommentSignal}
                      onInboxChanged={refreshInboxCount}
                      onOpenInbox={onOpenInboxProp}
                      hideMiniToc={activeInspectorTab === "outline" || overlayOpen || showMenu || anyModalOpen || revisionOpen}
                      onOpenGraph={onOpenLocalGraph}
                      onOpenJournal={openJournalByDate}
                      onDispatchAgent={openAgentDispatch}
                      journalPeekCloseSignal={peekCloseSignal}
                      onJournalPeekChange={onPeekChange}
                    />
                  ) : (
                    <PaneSkeleton label="正在载入编辑器" widths={[92, 78, 86, 64, 90, 72, 48]} />
                  )}
                </EditorBoundary>
              )
            ) : activePage ? (
              nodeMissing ? <p className={styles.editorSkeleton} role="status">页面不存在或无法访问</p>
                : <PaneSkeleton label="正在载入页面" widths={[92, 78, 86]} />
            ) : backgroundRoute.kind === "calendar" ? (
              <Suspense fallback={<PaneSkeleton label="正在载入日历" widths={[98, 98, 98]} />}>
                <CalendarPage token={token} route={backgroundRoute} spaces={spaces} onConfigure={openJournalConfig}
                  onOpenJournal={openJournalByDate} onOpenRecord={openById} onDispatchAgent={openAgentDispatch} />
              </Suspense>
            ) : backgroundRoute.kind === "tasks" ? (
              <Suspense fallback={<PaneSkeleton label="正在载入任务" widths={[92, 78, 86]} />}>
                <TasksPage token={token} route={backgroundRoute} active={route.kind === "tasks" && !journalConfigOpen}
                  onConfigure={openJournalConfig} />
              </Suspense>
            ) : (
              <Suspense fallback={<PaneSkeleton label="正在载入首页" widths={[90, 75, 82, 60]} />}>
                <HomePane
                  token={token}
                  spaceFilter={backgroundRoute.kind === "home" || backgroundRoute.kind === "space" ? backgroundRoute.spaceId ?? null : null}
                  defaultSpaceId={defaultSpaceId}
                  spaces={spaces}
                  nodes={nodes}
                  inboxCounts={inboxCounts}
                  creating={creating}
                  onCreateDoc={createDoc}
                  onCreateCollection={createCollection}
                  onOpenPages={() => openSearchPalette("title")}
                  onOpenJournal={openJournalByDate}
                  onOpenRecord={openById}
                  onDispatchTask={openAgentDispatch}
                  onConfigureJournal={openJournalConfig}
                  onDispatchAgent={(spaceId) => openAgentDispatch({ spaceId })}
                />
              </Suspense>
            )}</RouteOverrideContext.Provider>
          </div>
        </div>

        {activeInspectorTab && renderableNode && (
          <Suspense fallback={null}>
            <DocumentInspector
              token={token} narrow={narrow} nodeId={renderableNode.id} nodeTitle={docTitle}
              tab={activeInspectorTab} onTabChange={setInspectorTab} onSelectNode={openById}
              onClose={() => { setInspectorTab(null); editedButton.current?.focus(); }}
              comments={{
                activeCommentId,
                pendingInline: pendingInlineComment,
                onSelectComment: (commentId, blockId) => {
                  setActiveCommentId(commentId);
                  if (commentId) setFocusCommentSignal((previous) => ({ commentId, blockId, seq: (previous?.seq ?? 0) + 1 }));
                },
                onCancelPendingInline: () => setPendingInlineComment(null),
                onInlineCommentCreated: (commentId) => {
                  setPendingInlineComment(null);
                  setActiveCommentId(commentId);
                },
                onCommentDeleted: (commentId) => {
                  setRemoveCommentSignal((previous) => ({ commentId, seq: (previous?.seq ?? 0) + 1 }));
                  setActiveCommentId((current) => current === commentId ? null : current);
                },
                onDispatchComment,
              }}
            />
          </Suspense>
        )}

        {revisionOpen && renderableNode && (
          <Suspense fallback={null}>
            <RevisionHistoryDrawer
              narrow={narrow}
              token={token}
              nodeId={renderableNode.id}
              nodeTitle={docTitle || null}
              onRestored={(restored) => {
                syncNodeTitle(restored.id, restored.title, {
                  updatedAt: restored.updatedAt,
                  pushToEditor: true,
                });
                if (!getCachedDocMeta(restored.id) && activeNode && activeNode.id === restored.id && activeNode.spaceId) {
                  putCachedDocMeta({
                    ...activeNode,
                    title: restored.title,
                    spaceId: activeNode.spaceId,
                    updatedAt: restored.updatedAt ?? activeNode.updatedAt,
                  });
                }
              }}
              onClose={() => {
                if (linkedRevisionHistory) {
                  setInspectorTab(null);
                  moreButton.current?.focus();
                } else {
                  setRevisionNodeId(null);
                }
              }}
            />
          </Suspense>
        )}
      </main>

      {overlayOpen && <div className={styles.scrim} onClick={closeOverlays} aria-hidden />}

      {narrow &&
        !drawerOpen &&
        !activeInspectorTab && !revisionOpen &&
        !trashOpen &&
        !modalRoute && (
          <MobileBottomBar
            currentView={canvasView}
            offlinePendingCount={offlinePendingItems.length}
            inboxCounts={inboxCounts}
            onOpenSearch={onOpenSearchAll}
            onOpenCapture={() => setCapture({})}
            onNavigate={closeNavigationMenus}
          />
        )}

      {journalConfigOpen && <Suspense fallback={null}>
        <JournalConfigModal token={token} spaces={spaces} nodes={nodes} onClose={() => setJournalConfigOpen(false)} />
      </Suspense>}

      {(anyModalOpen || searchMounted) && (
        <Suspense fallback={null}>
          <ShellModals
            token={token}
            principalId={principalId}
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
            appearance={appearance}
            onUpdateAppearance={updateAppearance}
            busy={busy}
            singleExporting={singleExporting}
            accountButtonRef={accountButtonRef}
            accountMenuOpen={accountMenuOpen}
            onCloseAccountMenu={() => setAccountMenuOpen(false)}
            onOpenSettingsLink={onOpenModalLink}
            onChangeTheme={handleChangeTheme}
            onLogout={onLogout}
            searchMounted={searchMounted}
            searchOpen={searchOpen}
            searchInitialMode={searchInitialMode}
            searchOpenSeq={searchOpenSeq}
            onCloseSearch={() => setSearchOpen(false)}
            onPickMemory={(memoryId) => openInbox("memories", { tab: "active", memoryId })}
            onCreateDoc={() => void createDoc()}
            onCreateCollection={() => void createCollection()}
            onToggleFullWidth={() => void updatePageStyle({ fullWidth: !activePageStyle.fullWidth })}
            onGoHome={goHome}
            onTodayJournal={openTodayJournal}
            onOpenCalendar={openCalendar}
            onOpenTasks={openTasks}
            capture={capture}
            onCloseCapture={() => setCapture(null)}
            onCaptureQueued={refreshOfflineQueue}
            shareTarget={shareTarget}
            onCloseShare={() => setShareTarget(null)}
            nodePermTarget={nodePermTarget}
            onCloseNodePerm={() => setNodePermTarget(null)}
            settings={settings}
            spaceSettingsId={spaceSettingsId}
            onSpaceSettingsDeleted={onSpaceSettingsDeleted}
            onOpenSettings={openSettings}
            onSelectSettingsTab={onSelectSettingsTab}
            onCloseRouteModal={closeModalRoute}
            workspaceOverlay={workspaceOverlay}
            initialMemoryState={modalState?.memory}
            tagRefreshVersion={tagRefreshVersion}
            onInboxApplied={refreshNodes}
            getInboxNodePath={getInboxNodePath}
            onInboxCountsChange={setInboxCounts}
            agentRefreshKey={agentRefreshKey}
            onDispatchAgent={onDispatchAgent}
            onCloseDrawer={() => setDrawerOpen(false)}
            onRefreshSpaces={() => refreshSpaces({ fresh: true })}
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
            onOpenGraph={openGraph}
            onOpenInbox={openInbox}
            onOpenById={navigateWithOptionalBlock}
            onTagsChanged={handleTagsChanged}
            onNotice={setNotice}
          />
        </Suspense>
      )}
    </div>
  );
}
