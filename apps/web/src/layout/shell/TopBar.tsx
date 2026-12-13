import { memo, Suspense, useEffect, useRef } from "react";
import type { RefObject } from "react";
import { Button, IconButton } from "@syno/ui";
import { AgentIcon, CommentIcon, LockIcon, ShareIcon, StarIcon } from "../../components/icons.tsx";
import type { PageStyle } from "../../lib/doc-cache.ts";
import { formatShortcut } from "../../lib/shortcuts.ts";
import type { ShareAnchorRect } from "../../share/ShareModal.tsx";
import styles from "../Shell.module.css";
import { MenuIcon, MoreIcon } from "./icons.tsx";
import { PageOverflowMenu } from "./lazyPanels.ts";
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
  const menuRef = useRef<HTMLDivElement>(null);
  const shareBtnRef = useRef<HTMLButtonElement | null>(null);

  // ⋯ 菜单点外面关闭 / Escape 也关
  useEffect(() => {
    if (!showMenu) return;
    const handler = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        onSetShowMenu(false);
      }
    };
    const keyHandler = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) onSetShowMenu(false);
    };
    document.addEventListener("mousedown", handler);
    document.addEventListener("keydown", keyHandler);
    return () => {
      document.removeEventListener("mousedown", handler);
      document.removeEventListener("keydown", keyHandler);
    };
  }, [showMenu, onSetShowMenu]);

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
        {activeNode ? <button
          className={styles.breadcrumbItem}
          onClick={() => (parentNode ? onOpenParent(parentNode.id) : onClearActiveNode())}
        >
          {parentNode ? parentNode.title || "无标题" : breadcrumbSpaceName}
        </button> : <span className={`${styles.breadcrumbItem} ${styles.breadcrumbCurrent}`}>{viewTitle}</span>}
        {activeNode && (
          <>
            <span className={styles.breadcrumbSep} aria-hidden>/</span>
            <span
              className={`${styles.breadcrumbItem} ${styles.breadcrumbCurrent}`}
              title={currentReviewState === "verified" ? "已验证知识：Agent 修改将强制进入人工审批（L3）" : undefined}
              data-testid="breadcrumb-current"
            >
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
      {activeNode && activeNode.type !== "collection" && activeNode.type !== "record" && (
        <span className={styles.statusAnchor} aria-hidden />
      )}
      {activeNode && <div id="syno-topbar-trust-slot" data-testid="topbar-trust-slot" className={styles.topTrustSlot} />}
      {activeNode && editedRelative && (
        <button
          ref={editedButtonRef}
          type="button"
          className={styles.topbarEditedBtn}
          data-testid="topbar-edited-time"
          data-active={rightPanel === "audit" ? "true" : undefined}
          aria-pressed={rightPanel === "audit"}
          aria-label="查看页面动态"
          title={editedFull || undefined}
          onClick={onTogglePanel}
        >
          上次编辑 {editedRelative}
        </button>
      )}
      {activeNode && defaultSpaceId && (
        <Button
          variant="ghost"
          type="button"
          className={styles.topbarActionBtn}
          ref={shareBtnRef}
          onClick={() => {
            const rect = shareBtnRef.current?.getBoundingClientRect();
            onOpenShare(
              rect
                ? { top: rect.top, right: rect.right, bottom: rect.bottom, left: rect.left }
                : null,
            );
          }}
          title="公开分享当前页面或整个空间，管理密码、有效期与访客评论"
          aria-label="公开分享"
        >
          <ShareIcon />
          <span className={styles.topbarActionLabel}>分享</span>
        </Button>
      )}
      {activeNode && (
        <Button
          variant="ghost"
          type="button"
          className={styles.topbarActionBtn}
          data-active={rightPanel === "comments" ? "true" : undefined}
          aria-pressed={rightPanel === "comments"}
          ref={commentsButtonRef}
          onClick={onToggleComments}
          title="查看或发表评论"
          aria-label={`评论，${openCommentCount} 条未解决`}
          data-testid="topbar-comments-btn"
        >
          <CommentIcon />
          <span className={styles.topbarBadge} data-testid="topbar-comments-badge">{openCommentCount}</span>
        </Button>
      )}
      {activeNode && !narrow && (
        <Button
          type="button"
          variant="ghost"
          className={styles.topbarActionBtn}
          onClick={onDispatchAgent}
          title="委派 Agent"
          aria-label="委派 Agent"
        >
          <AgentIcon size={16} />
          <span className={styles.topbarActionLabel}>委派 Agent</span>
        </Button>
      )}
      {activeNode && (
        <IconButton
          type="button"
          className={styles.topbarIconBtn}
          data-active={isFavorite ? "true" : undefined}
          data-favorite={isFavorite ? "true" : "false"}
          aria-pressed={isFavorite}
          onClick={onToggleFavorite}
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
            ref={moreButtonRef}
            onClick={() => onSetShowMenu((v) => !v)}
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
                onClose={() => onSetShowMenu(false)}
                isCollection={activeNode.type === "collection"}
                font={activePageStyle.font ?? "sans"}
                onSetFont={(font) => onUpdatePageStyle({ font })}
                smallText={Boolean(activePageStyle.smallText)}
                onToggleSmallText={() => onUpdatePageStyle({ smallText: !activePageStyle.smallText })}
                fullWidth={Boolean(activePageStyle.fullWidth)}
                onToggleFullWidth={() => onUpdatePageStyle({ fullWidth: !activePageStyle.fullWidth })}
                locked={Boolean(activePageStyle.locked)}
                onToggleLocked={() => onUpdatePageStyle({ locked: !activePageStyle.locked })}
                reviewState={currentReviewState}
                verifyDueDays={verifyDueDays}
                onChangeVerifyDueDays={onChangeVerifyDueDays}
                onMarkVerified={() => onUpdateReviewState("verified")}
                onClearVerified={() => onUpdateReviewState("draft")}
                onMarkStale={() => onUpdateReviewState("stale")}
                reviewBusy={reviewBusy || busy !== null}
                copiedLink={copiedLink}
                duplicating={duplicating}
                importDisabled={!defaultSpaceId || busy !== null}
                exportDisabled={!activeNode || busy !== null || singleExporting}
                auditActive={rightPanel === "audit"}
                historyActive={rightPanel === "revisions"}
                onCopyLink={onCopyLink}
                onDuplicate={onDuplicate}
                onMove={onMove}
                onTrash={onTrash}
                onOpenBlockAcl={onOpenBlockAcl}
                onOpenPermissions={onOpenPermissions}
                onOpenAudit={onTogglePanel}
                onDispatchAgent={onDispatchAgent}
                onOpenHistory={onOpenHistory}
                onImportMarkdown={onImportMarkdown}
                onOpenExport={() => {
                  onSetShowMenu(false);
                  onOpenExport();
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
  );
});

export default TopBar;
