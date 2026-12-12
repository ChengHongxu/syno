import { memo, useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { Dispatch, RefObject, SetStateAction } from "react";
import { IconButton, Menu, MenuItem, Tag } from "@syno/ui";
import { BoltIcon, TrashIcon as LucideTrashIcon } from "../../components/icons.tsx";
import type { PresenceEntry } from "../../editor/EditorPane.tsx";
import { formatShortcut } from "../../lib/shortcuts.ts";
import styles from "../Shell.module.css";
import {
  CollapseIcon,
  HomeIcon,
  InboxIcon,
  PlusIcon,
  SearchIcon,
} from "./icons.tsx";
import SidebarTree from "./SidebarTree.tsx";
import {
  RAIL_WIDTH_KEY,
  RAIL_WIDTH_MAX,
  RAIL_WIDTH_MIN,
  clampRailWidth,
  type NavNode,
  type RowMenuState,
  type SpaceRow,
} from "./types.ts";

export interface ShellRailProps {
  onOpenAgentsSettings?: () => void;
  narrow: boolean;
  collapsed: boolean;
  railWidth: number;
  onSetRailWidth: Dispatch<SetStateAction<number>>;
  workspaceBtnRef: RefObject<HTMLButtonElement | null>;
  spaceName: string;
  spaces: SpaceRow[];
  defaultSpaceId: string | null;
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
  onGoHome: () => void;
  onOpenInbox: () => void;
  onOpenTrash: () => void;
  activeNodeId: string | null;
  inboxOpen: boolean;
  inboxTotal: number;
  creating: boolean;
  busy: "export" | "import" | null;
  sidebarNodes: NavNode[];
  sidebarNodesById: ReadonlyMap<string, NavNode>;
  favoriteNodes: NavNode[];
  sidebarFocusPath: ReadonlySet<string>;
  expandedFolders: ReadonlySet<string>;
  rowMenu: RowMenuState | null;
  onRowMenu: (menu: RowMenuState | null) => void;
  onToggleFolder: (id: string) => void;
  onOpenById: (id: string) => void;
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
  railWidth,
  onSetRailWidth,
  workspaceBtnRef,
  spaceName,
  spaces,
  defaultSpaceId,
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
  onGoHome,
  onOpenInbox,
  onOpenTrash,
  activeNodeId,
  inboxOpen,
  inboxTotal,
  creating,
  busy,
  sidebarNodes,
  sidebarNodesById,
  favoriteNodes,
  sidebarFocusPath,
  expandedFolders,
  rowMenu,
  onRowMenu,
  onToggleFolder,
  onOpenById,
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
  onOpenAgentsSettings,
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
  const editingAgents = agents.filter((p) => p.activity === "editing");

  return (
    <>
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
              const move = (ev: PointerEvent) => onSetRailWidth(clampRailWidth(startW + ev.clientX - startX));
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
              onSetRailWidth((w) => {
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
            aria-expanded={!collapsed}
          >
            <CollapseIcon collapsed={collapsed} />
          </button>
        </div>

        {!collapsed && (
          <button
            className={styles.searchBox}
            onClick={onOpenSearch}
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
            <button
              className={styles.navItem}
              aria-current={!activeNodeId && !inboxOpen ? "page" : undefined}
              data-testid="sidebar-home"
              aria-label="首页"
              title="首页"
              onClick={onGoHome}
            >
              <HomeIcon />
              {!collapsed && <span className={styles.navText}>首页</span>}
            </button>
            <button
              className={styles.navItem}
              aria-current={inboxOpen ? "page" : undefined}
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
              onClick={onOpenInbox}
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

          <SidebarTree
            key={defaultSpaceId}
            collapsed={collapsed}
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
            onOpenById={onOpenById}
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
        </div>

        {!collapsed && agents.length > 0 && (() => {
          const primary = editingAgents[0] ?? agents[0]!;
          const label =
            agents.length === 1 || editingAgents.length > 0
              ? primary.summary
                ? `${primary.displayName} · ${primary.summary}`
                : editingAgents.length > 0
                  ? `${primary.displayName}…`
                  : primary.displayName
              : `${agents.length} 个 Agent`;
          const title = agents
            .map((a) => `${a.displayName}（${a.summary || (a.activity === "editing" ? "正在写入" : "正在查看")}）`)
            .join("、");
          return (
            <button
              type="button"
              className={styles.agentStatus}
              title={title}
              aria-label={`${label}，${editingAgents.length > 0 ? "写入中" : "在线"}，点击查看 Agent 设置`}
              data-testid="sidebar-agent-status"
              onClick={onOpenAgentsSettings}
            >
              <span className={styles.agentDot} aria-hidden />
              <span className={styles.agentLabel}>{label}</span>
              <span className={styles.agentCount}>
                {editingAgents.length > 0 ? "写入中" : "在线"}
              </span>
            </button>
          );
        })()}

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
