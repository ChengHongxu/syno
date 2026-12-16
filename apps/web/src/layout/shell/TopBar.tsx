import { memo, Suspense, useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { RefObject } from "react";
import { Button, IconButton } from "@syno/ui";
import { AgentIcon, Columns2Icon, CommentIcon, LockIcon, ShareIcon, StarIcon } from "../../components/icons.tsx";
import { matchesKeybinding, resolveEffectiveKeybindings, subscribeKeybindings } from "../../lib/commands.ts";
import type { PageStyle } from "../../lib/doc-cache.ts";
import { DISPATCH_TASK_LABEL, formatReviewState, UNTITLED_PAGE_LABEL } from "../../lib/domain-labels.ts";
import { formatShortcut } from "../../lib/shortcuts.ts";
import type { ShareAnchorRect } from "../../share/ShareModal.tsx";
import type { InspectorTab } from "../DocumentInspector.tsx";
import type { PageMenuView } from "../PageOverflowMenu.tsx";
import styles from "../Shell.module.css";
import { MenuIcon, MoreIcon } from "./icons.tsx";
import { PageOverflowMenu } from "./lazyPanels.ts";
import { getPageMenuTrigger, type PageMenuTrigger } from "./page-menu-view.ts";
import topBarStyles from "./TopBar.module.css";
import type { NavNode, RightPanelKind } from "./types.ts";

export interface TopBarProps {
  narrow: boolean;
  drawerOpen: boolean;
  onToggleRail: () => void;
  activeNode: NavNode | null;
  parentNode: NavNode | undefined;
  breadcrumbSpaceName: string;
  viewTitle: string;
  docTitle: string;
  currentReviewState: string;
  activePageStyle: PageStyle;
  usingOfflineCache: boolean;
  editedRelative: string;
  editedFull: string;
  defaultSpaceId: string | null;
  rightPanel: RightPanelKind;
  openCommentCount: number;
  isFavorite: boolean;
  showMenu: boolean;
  onSetShowMenu: (updater: boolean | ((prev: boolean) => boolean)) => void;
  verifyDueDays: number;
  onChangeVerifyDueDays: (days: number) => void;
  reviewBusy: boolean;
  busy: "export" | "import" | null;
  singleExporting: boolean;
  copiedLink: boolean;
  duplicating: boolean;
  wordCount: number;
  editedButtonRef: RefObject<HTMLButtonElement | null>;
  commentsButtonRef: RefObject<HTMLButtonElement | null>;
  moreButtonRef: RefObject<HTMLButtonElement | null>;
  onOpenParent: (id: string) => void;
  onClearActiveNode: () => void;
  onTogglePanel: () => void;
  /** Toggle the inspector without an argument, or open a specific tab. */
  onOpenInspector?: (tab?: InspectorTab) => void;
  activeInspectorTab?: InspectorTab | null;
  onToggleComments: () => void;
  onDispatchAgent: () => void;
  onOpenHistory: () => void;
  onOpenShare: (anchorRect: ShareAnchorRect | null) => void;
  onToggleFavorite: () => void;
  onUpdatePageStyle: (patch: Partial<PageStyle>) => void;
  onUpdateReviewState: (next: "draft" | "verified" | "stale") => void;
  onCopyLink: () => void;
  onDuplicate: () => void;
  onMove: () => void;
  onTrash: () => void;
  onOpenBlockAcl: () => void;
  onOpenPermissions: () => void;
  onImportMarkdown: () => void;
  onOpenExport: () => void;
}

const DISPATCH_SHORTCUT = "Alt+Shift+D";
const getDispatchShortcut = () => Object.values(resolveEffectiveKeybindings()).includes(DISPATCH_SHORTCUT)
  ? ""
  : formatShortcut(DISPATCH_SHORTCUT);
const getInspectorShortcut = () => formatShortcut(resolveEffectiveKeybindings()["panel.audit"]);

const TopBar = memo(function TopBar({
  narrow,
  drawerOpen,
  onToggleRail,
  activeNode,
  parentNode,
  breadcrumbSpaceName,
  viewTitle,
  docTitle,
  currentReviewState,
  activePageStyle,
  usingOfflineCache,
  editedRelative,
  editedFull,
  defaultSpaceId,
  rightPanel,
  openCommentCount,
  isFavorite,
  showMenu,
  onSetShowMenu,
  verifyDueDays,
  onChangeVerifyDueDays,
  reviewBusy,
  busy,
  singleExporting,
  copiedLink,
  duplicating,
  wordCount,
  editedButtonRef,
  commentsButtonRef,
  moreButtonRef,
  onOpenParent,
  onClearActiveNode,
  onTogglePanel,
  onOpenInspector,
  activeInspectorTab,
  onToggleComments,
  onDispatchAgent,
  onOpenHistory,
  onOpenShare,
  onToggleFavorite,
  onUpdatePageStyle,
  onUpdateReviewState,
  onCopyLink,
  onDuplicate,
  onMove,
  onTrash,
  onOpenBlockAcl,
  onOpenPermissions,
  onImportMarkdown,
  onOpenExport,
}: TopBarProps) {
  const reviewButtonRef = useRef<HTMLButtonElement>(null);
  const [menuView, setMenuView] = useState<PageMenuView>("root");
  const [opener, setOpener] = useState<PageMenuTrigger>("root");
  const expandedTrigger = getPageMenuTrigger(showMenu ? menuView : null, opener);
  const closeMenu = useCallback(() => {
    onSetShowMenu(false);
    const trigger = opener === "governance" ? reviewButtonRef : moreButtonRef;
    (trigger.current ?? moreButtonRef.current)?.focus();
  }, [opener, onSetShowMenu, moreButtonRef]);
  const toggleMenu = (trigger: PageMenuTrigger) => {
    if (trigger === expandedTrigger) {
      closeMenu();
      return;
    }
    setMenuView(trigger);
    setOpener(trigger);
    onSetShowMenu(true);
  };
  const inspectorShortcut = useSyncExternalStore(subscribeKeybindings, getInspectorShortcut, getInspectorShortcut);
  const dispatchShortcut = useSyncExternalStore(subscribeKeybindings, getDispatchShortcut, getDispatchShortcut);
  const reviewLabel = currentReviewState === "verified" || currentReviewState === "stale"
    ? formatReviewState(currentReviewState).label
    : null;
  const isCollection = activeNode?.type === "collection";
  const inspectorOpen = onOpenInspector ? activeInspectorTab != null : rightPanel === "audit";
  const separator = <span className={`${styles.breadcrumbSep} ${topBarStyles.separator}`} aria-hidden="true">/</span>;

  useEffect(() => {
    if (!activeNode || !dispatchShortcut || showMenu) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat || event.isComposing || !matchesKeybinding(event, DISPATCH_SHORTCUT)) return;
      if (document.querySelector('[aria-modal="true"], dialog:modal, [role="dialog"]:popover-open')) return;
      event.preventDefault();
      onDispatchAgent();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [activeNode, dispatchShortcut, showMenu, onDispatchAgent]);

  // ⋯ 菜单点外面关闭 / Escape 也关
  useEffect(() => {
    if (!showMenu) return;
    const handler = (e: MouseEvent) => {
      if (!(e.target as Element).closest?.("[data-page-menu]")) onSetShowMenu(false);
    };
    const keyHandler = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      e.preventDefault();
      e.stopPropagation();
      if (menuView === "root" || menuView === opener) closeMenu();
      else setMenuView("root");
    };
    const controller = new AbortController();
    const { signal } = controller;
    document.addEventListener("mousedown", handler, { signal });
    document.addEventListener("keydown", keyHandler, { signal, capture: true });
    return () => controller.abort();
  }, [showMenu, menuView, opener, closeMenu, onSetShowMenu]);

  return (
    <header className={styles.topbar}>
      {narrow && (
        <button
          className={styles.iconBtn}
          onClick={onToggleRail}
          title={`打开侧栏 (${formatShortcut("Mod+\\")})`}
          aria-label="打开侧栏"
          aria-expanded={drawerOpen}
        >
          <MenuIcon />
        </button>
      )}
      {(activeNode || narrow) && <nav className={styles.breadcrumb} aria-label="当前位置">
        {activeNode ? (
          <>
            {breadcrumbSpaceName && (
              <>
                <button type="button" className={styles.breadcrumbItem} onClick={onClearActiveNode} title={breadcrumbSpaceName}>
                  {breadcrumbSpaceName}
                </button>
                {separator}
              </>
            )}
            {parentNode && (
              <>
                <button type="button" className={styles.breadcrumbItem} onClick={() => onOpenParent(parentNode.id)}
                  title={parentNode.title || UNTITLED_PAGE_LABEL}>
                  {parentNode.title || UNTITLED_PAGE_LABEL}
                </button>
                {separator}
              </>
            )}
            <span
              className={`${styles.breadcrumbItem} ${styles.breadcrumbCurrent}`}
              aria-current="page"
              title={docTitle || UNTITLED_PAGE_LABEL}
              data-testid="breadcrumb-current"
            >
              {docTitle || UNTITLED_PAGE_LABEL}
            </span>
            {!isCollection && activePageStyle.locked && (
              <span
                className={`${styles.lockedBadge} ${topBarStyles.locked}`}
                data-testid="topbar-locked-badge"
                title="页面已锁定，防止误编辑"
              >
                <LockIcon size={16} className={styles.lockedBadgeIcon} />
                <span>已锁定</span>
              </span>
            )}
          </>
        ) : <span className={`${styles.breadcrumbItem} ${styles.breadcrumbCurrent}`}>{viewTitle}</span>}
        {usingOfflineCache && (
          <span
            className={styles.offlineCacheBadge}
            data-testid="topbar-offline-cache-badge"
            title="当前展示的是本地 IndexedDB 离线缓存数据，联网后将自动更新"
          >
            离线缓存视图
          </span>
        )}
      </nav>}
      <span className={styles.spacer} />
      {activeNode && <>
        {!isCollection && activeNode.type !== "record" && (
          <span className={styles.statusAnchor} aria-hidden />
        )}
        {reviewLabel && (
          <button
            ref={reviewButtonRef}
            type="button"
            className={`${styles.topbarActionBtn} ${topBarStyles.review}`}
            data-testid="topbar-review-badge"
            data-review-state={currentReviewState}
            data-page-menu
            aria-label={`${reviewLabel}，打开知识治理与权限`}
            aria-haspopup="menu"
            aria-expanded={expandedTrigger === "governance"}
            title="知识治理与权限"
            onClick={() => toggleMenu("governance")}
          >
            <span className={topBarStyles.capsule}>{reviewLabel}</span>
          </button>
        )}
        {defaultSpaceId && (
          <Button
            variant="ghost"
            type="button"
            className={`${styles.topbarActionBtn} ${topBarStyles.hide}`}
            onClick={(event) => onOpenShare(event.currentTarget.getBoundingClientRect())}
            title="公开分享当前页面或整个空间，管理密码、有效期与访客评论"
            aria-label="公开分享"
          >
            <ShareIcon />
            <span className={styles.topbarActionLabel}>分享</span>
          </Button>
        )}
        {!onOpenInspector && (
          <Button
            variant="ghost"
            type="button"
            className={`${styles.topbarActionBtn} ${topBarStyles.comments}`}
            data-active={rightPanel === "comments" ? "true" : undefined}
            aria-pressed={rightPanel === "comments"}
            ref={commentsButtonRef}
            onClick={onToggleComments}
            title="查看或发表评论"
            aria-label={`评论，${openCommentCount} 条未解决`}
            data-testid="topbar-comments-btn"
          >
            <CommentIcon />
            <span className={`${styles.topbarBadge} ${topBarStyles.hide}`} data-testid="topbar-comments-badge">{openCommentCount}</span>
          </Button>
        )}
        <button
          type="button"
          className={`${styles.topbarIconBtn} ${topBarStyles.iconAction}`}
          onClick={onDispatchAgent}
          title={dispatchShortcut ? `${DISPATCH_TASK_LABEL} (${dispatchShortcut})` : DISPATCH_TASK_LABEL}
          aria-label={DISPATCH_TASK_LABEL}
          aria-keyshortcuts={dispatchShortcut ? DISPATCH_SHORTCUT : undefined}
        >
          <AgentIcon />
        </button>
        <button
          type="button"
          className={`${styles.topbarIconBtn} ${topBarStyles.hide}`}
          data-favorite={isFavorite ? "true" : "false"}
          aria-pressed={isFavorite}
          onClick={onToggleFavorite}
          title={isFavorite ? "取消收藏" : "收藏页面"}
          aria-label={isFavorite ? "取消收藏" : "收藏页面"}
          data-testid="topbar-favorite-btn"
        >
          <StarIcon filled={isFavorite} />
        </button>
        <button
          ref={editedButtonRef}
          type="button"
          className={`${styles.topbarIconBtn} ${topBarStyles.iconAction}`}
          data-testid="topbar-edited-time"
          data-active={inspectorOpen ? "true" : undefined}
          aria-expanded={inspectorOpen}
          aria-label={inspectorOpen ? "关闭文档面板" : "打开文档面板"}
          aria-description={openCommentCount > 0 ? `${openCommentCount} 条未解决评论` : undefined}
          title={`文档面板 (${inspectorShortcut})`}
          onClick={() => (onOpenInspector ?? onTogglePanel)()}
        >
          <Columns2Icon />
          {openCommentCount > 0 && <span className={topBarStyles.commentDot} aria-hidden="true" />}
        </button>
        <div className={styles.menuWrap} data-page-menu>
          <IconButton
            className={styles.menuBtn}
            ref={moreButtonRef}
            onClick={() => toggleMenu("root")}
            aria-haspopup="menu"
            aria-expanded={expandedTrigger === "root"}
            title="更多操作"
            aria-label="更多操作"
            data-testid="topbar-more-btn"
          >
            <MoreIcon />
          </IconButton>
          {showMenu && (
            <Suspense fallback={null}>
              <PageOverflowMenu
                view={menuView}
                onViewChange={setMenuView}
                onClose={closeMenu}
                isFavorite={isFavorite}
                onToggleFavorite={onToggleFavorite}
                onOpenShare={defaultSpaceId ? onOpenShare : undefined}
                onDispatchAgent={onDispatchAgent}
                dispatchShortcut={dispatchShortcut}
                isCollection={isCollection}
                pageStyle={activePageStyle}
                onUpdatePageStyle={onUpdatePageStyle}
                reviewState={currentReviewState}
                verifyDueDays={verifyDueDays}
                onChangeVerifyDueDays={onChangeVerifyDueDays}
                onUpdateReviewState={(state) => {
                  if (state === "draft" && opener === "governance") moreButtonRef.current?.focus();
                  onUpdateReviewState(state);
                }}
                reviewBusy={reviewBusy || busy !== null}
                copiedLink={copiedLink}
                duplicating={duplicating}
                importDisabled={!defaultSpaceId || busy !== null}
                exportDisabled={busy !== null || singleExporting}
                onOpenInspector={onOpenInspector}
                onCopyLink={onCopyLink}
                onDuplicate={onDuplicate}
                onMove={onMove}
                onTrash={onTrash}
                onOpenBlockAcl={onOpenBlockAcl}
                onOpenPermissions={onOpenPermissions}
                onTogglePanel={onTogglePanel}
                onOpenHistory={onOpenHistory}
                onImportMarkdown={onImportMarkdown}
                onOpenExport={onOpenExport}
                wordCount={isCollection ? null : wordCount}
                editedRelative={editedRelative}
                editedFull={editedFull}
              />
            </Suspense>
          )}
        </div>
      </>}
    </header>
  );
});

export default TopBar;
