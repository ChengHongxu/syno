import { lazy, memo, Suspense, useEffect, useState, useSyncExternalStore } from "react";
import type { Dispatch, MouseEvent, RefObject, SetStateAction } from "react";
import { AgentIcon, BoltIcon, CalendarIcon, SettingsIcon, TrashIcon } from "../../components/navigationIcons.tsx";
import { getCachedPrincipalSelf, getPrincipalSelf } from "../../lib/api.ts";
import { resolveEffectiveKeybindings, subscribeKeybindings } from "../../lib/commands.ts";
import { formatShortcut } from "../../lib/shortcuts.ts";
import type { InboxCounts } from "../../proposals/ProposalInbox.tsx";
import { AppLink } from "../../router/AppLink.tsx";
import styles from "../Shell.module.css";
import { CollapseIcon, GraphIcon, HomeIcon, InboxIcon, SearchIcon } from "./icons.tsx";
import type { SidebarTreeProps } from "./SidebarTree.tsx";
import { RAIL_WIDTH_MAX, RAIL_WIDTH_MIN, clampRailWidth } from "./types.ts";

const SidebarTree = lazy(() => import("./SidebarTree.tsx"));
const SpaceSwitcher = lazy(() => import("./SpaceSwitcher.tsx"));
const railShortcuts = () => {
  const keys = resolveEffectiveKeybindings();
  return [
    formatShortcut(keys["capture.open"]),
    formatShortcut(keys["search.open"]),
    formatShortcut(keys["rail.toggle"]),
    formatShortcut(keys["inbox.open"]),
    formatShortcut(keys["graph.open"]),
    formatShortcut(keys["calendar.open"]),
    formatShortcut(keys["home.open"]),
    formatShortcut(keys["agents.open"]),
  ].join("\0");
};

const NAV_ITEMS = [
  [{ kind: "home" }, "首页", HomeIcon],
  [{ kind: "calendar" }, "日历", CalendarIcon],
] as const;

interface ShellRailProps extends SidebarTreeProps {
  token: string;
  narrow: boolean;
  collapsed: boolean;
  workspaceName: string;
  railWidth: number;
  setRailWidth: Dispatch<SetStateAction<number>>;
  accountButtonRef: RefObject<HTMLButtonElement | null>;
  accountMenuOpen: boolean;
  onToggleAccountMenu: () => void;
  onToggleRail: () => void;
  onOpenSearch: () => void;
  onOpenCapture: () => void;
  onOpenWorkspaceOverlay: (event: MouseEvent<HTMLAnchorElement>) => void;
  currentView: typeof NAV_ITEMS[number][0]["kind"] | "inbox" | "graph" | "agents" | "tasks" | "document" | "space" | "settings";
  onOpenTrash: () => void;
  inboxCounts: InboxCounts;
  settingsActive: boolean;
}

export default memo(function ShellRail({
  token, narrow, collapsed, workspaceName, railWidth, setRailWidth, accountButtonRef,
  accountMenuOpen, onToggleAccountMenu, onToggleRail, onOpenSearch, onOpenCapture,
  currentView, onOpenWorkspaceOverlay, onOpenTrash, inboxCounts, settingsActive, ...tree
}: ShellRailProps) {
  const [hint, searchHint, railHint, inboxHint, graphHint, calendarHint, homeHint, agentsHint] = useSyncExternalStore(
    subscribeKeybindings,
    railShortcuts,
    railShortcuts,
  ).split("\0");
  const [self, setSelf] = useState(() => getCachedPrincipalSelf(token));
  useEffect(() => {
    let active = true;
    void getPrincipalSelf(token).then((principal) => { if (active) setSelf(principal); }).catch(() => {});
    return () => { active = false; };
  }, [token]);
  const accountName = self?.displayName || self?.handle || "个人账号";
  const { total, failedTasks } = inboxCounts;
  const inboxLabel = `收件箱，${total} 条待处理${failedTasks ? `，含 ${failedTasks} 条异常执行` : ""}`;
  const collapseLabel = narrow ? "关闭侧栏" : collapsed ? "展开侧栏" : "折叠侧栏";
  const collapseTitle = !narrow && railHint ? `${collapseLabel} (${railHint})` : collapseLabel;
  const toolClass = collapsed ? styles.navItem : styles.iconBtn;
  const tools = [
    [{ kind: "graph" }, "知识图谱", graphHint, GraphIcon],
    [{ kind: "agents" }, "Agents", agentsHint, AgentIcon],
  ] as const;
  return (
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
      <div className={styles.railContent}>
        <div className={styles.railTop}>
          {!collapsed && <div className={styles.workspaceIdentity} title={workspaceName}>
            <span className={styles.workspaceBadge} aria-hidden>{Array.from(workspaceName)[0]?.toUpperCase()}</span>
            <span className={styles.workspaceName}>{workspaceName}</span>
          </div>}
          <button type="button" className={styles.collapseBtn} onClick={onToggleRail}
            title={collapseTitle} aria-label={collapseLabel} aria-expanded={narrow || !collapsed}>
            <CollapseIcon collapsed={collapsed} />
          </button>
        </div>
        {!collapsed && (
          <button type="button" className={styles.searchBox} onClick={onOpenSearch}>
            <SearchIcon /><span>搜索文档、块、命令…</span><kbd>{searchHint}</kbd>
          </button>
        )}
        <nav className={styles.railNavigation} aria-label="主导航">
          {collapsed && <>
            <div className={styles.navSection} data-testid="sidebar-collapsed-actions">
              <button type="button" className={styles.navItem} data-testid="sidebar-collapsed-search"
                aria-label="搜索文档、块、命令" title={`搜索${searchHint ? ` (${searchHint})` : ""}`} onClick={onOpenSearch}>
                <SearchIcon />
              </button>
              {tree.spaces.length > 0 && <Suspense fallback={null}>
                <SpaceSwitcher spaces={tree.spaces} selectedId={tree.defaultSpaceId} onNavigate={tree.onNavigate} />
              </Suspense>}
            </div>
            <div className={styles.collapsedDivider} role="separator" />
          </>}
          <div className={collapsed ? styles.navSection : styles.topNav} data-testid="sidebar-top-nav">
            {NAV_ITEMS.map(([to, label, Icon]) => {
              const { kind } = to;
              const shortcut = kind === "calendar" ? calendarHint : homeHint;
              return <AppLink key={kind} to={to} className={styles.navItem} data-testid={`sidebar-${kind}`}
                aria-current={currentView === kind ? "page" : undefined}
                aria-label={label} title={`${label} (${shortcut})`} onClick={tree.onNavigate}>
                <Icon />
                {!collapsed && <span>{label}</span>}
              </AppLink>;
            })}
          </div>
          {collapsed && <div className={styles.collapsedDivider} role="separator" />}
          <div className={collapsed ? styles.navSection : styles.modalTools} role="group" aria-label="工作区工具" data-testid="sidebar-modal-tools">
            <button type="button" className={toolClass} data-testid="sidebar-capture" aria-haspopup="dialog"
              aria-label="快速捕获" title={`快速捕获 (${hint})`} onClick={onOpenCapture}>
              <BoltIcon />
            </button>
            <AppLink to={{ kind: "inbox" }} className={toolClass} data-testid="sidebar-inbox"
              aria-current={currentView === "inbox" ? "page" : undefined} aria-haspopup="dialog"
              aria-label={inboxLabel} title={`${inboxLabel} (${inboxHint})`} onClick={onOpenWorkspaceOverlay}>
              <InboxIcon />
              {total > 0 && <span className={styles.inboxCount} data-compact={collapsed || undefined} data-urgent={failedTasks > 0 || undefined} aria-hidden>
                {total > 99 ? "99+" : total}
              </span>}
            </AppLink>
            {tools.map(([to, label, shortcut, Icon]) => <AppLink key={to.kind} to={to} className={toolClass}
              data-testid={`sidebar-${to.kind}`} aria-current={currentView === to.kind ? "page" : undefined}
              aria-haspopup="dialog" aria-label={label} title={`${label} (${shortcut})`} onClick={onOpenWorkspaceOverlay}>
              <Icon />
            </AppLink>)}
          </div>
        </nav>
        {!collapsed && <div className={styles.navTree}>
          <Suspense fallback={null}><SidebarTree {...tree} /></Suspense>
        </div>}
        <div className={styles.railFooter}>
          <button type="button" ref={accountButtonRef} className={`${styles.footerButton} ${styles.accountButton}`} data-testid="sidebar-workspace-menu"
            onClick={onToggleAccountMenu} title={accountName} aria-label={`个人账号，${accountName}`} aria-expanded={accountMenuOpen} aria-haspopup="dialog">
            <span className={styles.workspaceBadge} aria-hidden>{Array.from(accountName)[0]?.toUpperCase()}</span>
            {!collapsed && <span className={styles.navText}>{accountName}</span>}
          </button>
          <button type="button" className={styles.footerButton} data-testid="sidebar-trash"
            onClick={onOpenTrash} title="回收站" aria-label="回收站" aria-haspopup="dialog">
            <TrashIcon className={styles.footerIcon} />
          </button>
          <AppLink to={{ kind: "settings", section: "preferences" }} className={styles.footerButton} data-testid="sidebar-settings"
            onClick={tree.onOpenSettings} title="设置" aria-label="设置" aria-haspopup="dialog" aria-current={settingsActive ? "page" : undefined}>
            <SettingsIcon className={styles.footerIcon} />
          </AppLink>
        </div>
      </div>
    </aside>
  );
});
