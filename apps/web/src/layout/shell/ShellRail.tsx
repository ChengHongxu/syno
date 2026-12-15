import { lazy, memo, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { Dispatch, RefObject, SetStateAction } from "react";
import { IconButton, Menu, MenuItem } from "@syno/ui";
import { AgentIcon, BoltIcon, TrashIcon as LucideTrashIcon } from "../../components/icons.tsx";
import type { PresenceEntry } from "../../editor/EditorPane.tsx";
import { formatShortcut } from "../../lib/shortcuts.ts";
import type { InboxCounts } from "../../proposals/ProposalInbox.tsx";
import styles from "../Shell.module.css";
import { AppLink } from "../../router/AppLink.tsx";
import {
  CollapseIcon,
  HomeIcon,
  InboxIcon,
  PlusIcon,
  SearchIcon,
} from "./icons.tsx";
import {
  RAIL_WIDTH_MAX,
  RAIL_WIDTH_MIN,
  clampRailWidth,
  type NavNode,
  type RowMenuState,
} from "./types.ts";

const SidebarTree = lazy(() => import("./SidebarTree.tsx"));

export interface ShellRailProps {
  narrow: boolean;
  collapsed: boolean;
  defaultSpaceId: string | null;
  spaceName: string;
  railWidth: number;
  setRailWidth: Dispatch<SetStateAction<number>>;
  workspaceBtnRef: RefObject<HTMLButtonElement | null>;
  accountMenuOpen: boolean;
  createOpen: boolean;
  onSetAccountMenuOpen: Dispatch<SetStateAction<boolean>>;
  onSetCreateOpen: Dispatch<SetStateAction<boolean>>;
  onToggleRail: () => void;
  onOpenSearch: () => void;
  onOpenAllPages: () => void;
  onCreateDoc: () => void;
  onCreateCollection: () => void;
  onImportMarkdown: () => void;
  onOpenCapture: () => void;
  currentView: "home" | "inbox" | "agents" | "document";
  onNavigate: () => void;
  onOpenTrash: () => void;
  activeNodeId: string | null;
  inboxCounts: InboxCounts;
  creating: boolean;
  busy: "export" | "import" | null;
  treeReady: boolean;
  sidebarNodes: NavNode[];
  sidebarNodesById: ReadonlyMap<string, NavNode>;
  favoriteNodes: NavNode[];
  sidebarFocusPath: ReadonlySet<string>;
  expandedFolders: ReadonlySet<string>;
  rowMenu: RowMenuState | null;
  onRowMenu: (menu: RowMenuState | null) => void;
  onToggleFolder: (id: string) => void;
  onCreateChild: (node: NavNode) => void;
  onToggleFavorite: (nodeId: string) => void;
  onCopyLink: (nodeId: string) => void;
  onDuplicate: (nodeId: string) => void;
  onMoveModal: (node: NavNode) => void;
  onMoveNode: (
    nodeId: string,
    opts: {
      parentId?: string | null;
      spaceId?: string;
      beforeId?: string | null;
      afterId?: string | null;
    },
  ) => void;
  onDelete: (node: NavNode) => void;
  onRename: (node: NavNode, title: string) => void;
  onNavHoverPrefetch: (e: { target: EventTarget | null }) => void;
  onCancelNavHoverPrefetch: () => void;
  presence: PresenceEntry[];
}

const ShellRail = memo(function ShellRail({
  narrow,
  collapsed,
  defaultSpaceId,
  spaceName,
  railWidth,
  setRailWidth,
  workspaceBtnRef,
  accountMenuOpen,
  createOpen,
  onSetAccountMenuOpen,
  onSetCreateOpen,
  onToggleRail,
  onOpenSearch,
  onOpenAllPages,
  onCreateDoc,
  onCreateCollection,
  onImportMarkdown,
  onOpenCapture,
  currentView,
  onNavigate,
  onOpenTrash,
  activeNodeId,
  inboxCounts,
  creating,
  busy,
  treeReady,
  sidebarNodes,
  sidebarNodesById,
  favoriteNodes,
  sidebarFocusPath,
  expandedFolders,
  rowMenu,
  onRowMenu,
  onToggleFolder,
  onCreateChild,
  onToggleFavorite,
  onCopyLink,
  onDuplicate,
  onMoveModal,
  onMoveNode,
  onDelete,
  onRename,
  onNavHoverPrefetch,
  onCancelNavHoverPrefetch,
  presence,
}: ShellRailProps) {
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

  // 新建菜单（Portal）打开时追踪触发器位置，并处理点外关闭 / Escape 关闭
  useEffect(() => {
    if (!createOpen) return;
    updateCreateMenuPos();
    const handlePointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (createMenuRef.current?.contains(target)) return;
      if (createBtnRef.current?.contains(target)) return;
      onSetCreateOpen(false);
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onSetCreateOpen(false);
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
  }, [createOpen, updateCreateMenuPos, onSetCreateOpen]);

  const agents = presence.filter((p) => p.kind === "agent");
  const online = agents.length > 0;
  const agentStatus = `${agents.length} 在线${agents.some((p) => p.activity === "editing") ? " · 写入中" : ""}`;
  const { total: inboxTotal, failedTasks } = inboxCounts;
  const inboxLabel = `收件箱，${inboxTotal} 条待处理${failedTasks ? `，含 ${failedTasks} 条失败任务` : ""}`;

  return (
    <>
      <aside className={styles.rail} aria-label="工作区侧栏">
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
              const end = () => {
                handle.dataset.dragging = "false";
                handle.removeEventListener("pointermove", move);
                handle.removeEventListener("lostpointercapture", end);
              };
              handle.addEventListener("pointermove", move);
              handle.addEventListener("lostpointercapture", end);
            }}
            onKeyDown={(e) => {
              const step = e.key === "ArrowRight" ? 10 : e.key === "ArrowLeft" ? -10 : 0;
              if (!step) return;
              e.preventDefault();
              setRailWidth((width) => clampRailWidth(width + step));
            }}
          />
        )}
        <nav className={styles.railContent} aria-label="主导航">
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
                  onSetCreateOpen(false);
                  onSetAccountMenuOpen((v) => !v);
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
                    onSetAccountMenuOpen(false);
                    if (!createOpen) updateCreateMenuPos();
                    onSetCreateOpen((open) => !open);
                  }}
                >
                  <PlusIcon />
                </IconButton>
              </div>
            )}
            <button
              type="button"
              className={styles.collapseBtn}
              onClick={onToggleRail}
              title={
                narrow
                  ? `关闭侧栏 (${formatShortcut("Esc")})`
                  : collapsed
                    ? `展开侧栏 (${formatShortcut("Mod+\\")})`
                    : `折叠侧栏 (${formatShortcut("Mod+\\")})`
              }
              aria-label={narrow ? "关闭侧栏" : collapsed ? "展开侧栏" : "折叠侧栏"}
              aria-expanded={narrow || !collapsed}
            >
              <CollapseIcon collapsed={collapsed} />
            </button>
          </div>

          {!collapsed && (
            <button
              type="button"
              className={styles.searchBox}
              aria-label="搜索文档、块、命令"
              onClick={onOpenSearch}
              title={`检索 (${formatShortcut("Mod+K")})`}
            >
              <SearchIcon />
              <span>搜索文档、块、命令…</span>
              <kbd>{formatShortcut("Mod+K")}</kbd>
            </button>
          )}

          <div className={styles.railNavigation}>
            {collapsed && (
              <>
                <div className={styles.navSection} data-testid="sidebar-collapsed-actions">
                  <button
                    type="button"
                    className={styles.navItem}
                    data-testid="sidebar-collapsed-search"
                    aria-label="搜索文档、块、命令"
                    title={`搜索 (${formatShortcut("Mod+K")})`}
                    onClick={onOpenSearch}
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
                    onClick={onCreateDoc}
                  >
                    <PlusIcon />
                  </button>
                  <button
                    type="button"
                    className={styles.navItem}
                    data-testid="sidebar-collapsed-capture"
                    aria-label="快速捕获"
                    title={`快速捕获 (${formatShortcut("Alt+N")})`}
                    onClick={onOpenCapture}
                  >
                    <BoltIcon size={16} />
                  </button>
                </div>
                <div className={styles.collapsedDivider} role="separator" />
              </>
            )}

            <div className={styles.navSection} data-testid="sidebar-top-nav">
              <AppLink
                className={styles.navItem}
                aria-current={currentView === "home" ? "page" : undefined}
                data-testid="sidebar-home"
                aria-label="首页"
                title="首页"
                to={{ kind: "home", spaceId: defaultSpaceId ?? undefined }}
                onClick={onNavigate}
              >
                <HomeIcon />
                {!collapsed && <span className={styles.navText}>首页</span>}
              </AppLink>
              <AppLink
                className={styles.navItem}
                aria-current={currentView === "inbox" ? "page" : undefined}
                data-testid="sidebar-inbox"
                aria-label={inboxLabel}
                title={inboxLabel}
                to={{ kind: "inbox", spaceId: defaultSpaceId ?? undefined }}
                onClick={onNavigate}
              >
                <InboxIcon />
                {!collapsed && <span className={styles.navText}>收件箱</span>}
                {!collapsed && inboxTotal > 0 && <span className={styles.inboxCount}>{inboxTotal}</span>}
                {(collapsed ? inboxTotal > 0 : failedTasks > 0) && (
                  <span className={styles.navStatusDot} data-warning={failedTasks > 0 || undefined} aria-hidden />
                )}
              </AppLink>
              <AppLink
                className={styles.navItem}
                aria-current={currentView === "agents" ? "page" : undefined}
                data-testid="sidebar-agents"
                aria-label={online ? `Agents，${agentStatus}` : "Agents"}
                title={online
                  ? agents.map((p) => `${p.displayName}（${p.summary || (p.activity === "editing" ? "写入中" : "在线")}）`).join("、")
                  : "Agents"}
                to={{ kind: "agents" }}
                onClick={onNavigate}
              >
                <AgentIcon className={styles.navIcon} />
                {!collapsed && <span className={styles.navText}>Agents</span>}
                {online && (
                  <>
                    <span className={styles.navStatusDot} data-agent aria-hidden />
                    {!collapsed && <span className={styles.navScopeHint}>{agentStatus}</span>}
                  </>
                )}
              </AppLink>
            </div>

          </div>

          {!collapsed && treeReady && <div className={styles.navTree}>
            <Suspense fallback={null}>
              <SidebarTree
                key={defaultSpaceId}
                sidebarNodes={sidebarNodes}
                sidebarNodesById={sidebarNodesById}
                favoriteNodes={favoriteNodes}
                activeId={activeNodeId}
                sidebarFocusPath={sidebarFocusPath}
                creating={creating}
                canCreate={Boolean(defaultSpaceId)}
                expandedFolders={expandedFolders}
                rowMenu={rowMenu}
                onRowMenu={onRowMenu}
                onToggleFolder={onToggleFolder}
                onNavigate={onNavigate}
                onOpenAllPages={onOpenAllPages}
                onCreateDoc={onCreateDoc}
                onCreateChild={onCreateChild}
                onToggleFavorite={onToggleFavorite}
                onCopyLink={onCopyLink}
                onDuplicate={onDuplicate}
                onMoveModal={onMoveModal}
                onMoveNode={onMoveNode}
                onDelete={onDelete}
                onRename={onRename}
                onNavHoverPrefetch={onNavHoverPrefetch}
                onCancelNavHoverPrefetch={onCancelNavHoverPrefetch}
              />
            </Suspense>
          </div>}

          <div className={styles.railFooter}>
            <button
              type="button"
              className={styles.settingsEntryBtn}
              data-testid="sidebar-trash"
              onClick={onOpenTrash}
              title="回收站"
              aria-label="回收站"
            >
              <LucideTrashIcon size={16} className={styles.footerIcon} />
              {!collapsed && <span className={styles.navText}>回收站</span>}
            </button>
          </div>
        </nav>
      </aside>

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
                onSetCreateOpen(false);
                onCreateDoc();
              }}
            >
              新建文档
            </MenuItem>
            <MenuItem
              disabled={creating || !defaultSpaceId}
              onClick={() => {
                onSetCreateOpen(false);
                onCreateCollection();
              }}
            >
              新建数据库
            </MenuItem>
            <MenuItem
              disabled={!defaultSpaceId || busy !== null}
              data-testid="sidebar-create-import-md"
              onClick={() => {
                onSetCreateOpen(false);
                onImportMarkdown();
              }}
            >
              导入 Markdown
            </MenuItem>
            <MenuItem
              onClick={() => {
                onSetCreateOpen(false);
                onOpenCapture();
              }}
            >
              快速捕获
            </MenuItem>
          </Menu>
        </div>,
        document.body,
      )}
    </>
  );
});

export default ShellRail;
