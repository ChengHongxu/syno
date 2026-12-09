import { BoltIcon } from "../../components/icons.tsx";
import styles from "../Shell.module.css";
import { HomeIcon, InboxIcon, SearchIcon } from "./icons.tsx";

export interface MobileBottomBarProps {
  hasActiveNode: boolean;
  offlinePendingCount: number;
  inboxTotal: number;
  onGoHome: () => void;
  onOpenSearch: () => void;
  onOpenCapture: () => void;
  onOpenInbox: () => void;
}

export default function MobileBottomBar({
  hasActiveNode,
  offlinePendingCount,
  inboxTotal,
  onGoHome,
  onOpenSearch,
  onOpenCapture,
  onOpenInbox,
}: MobileBottomBarProps) {
  return (
    <nav
      className={styles.mobileBottomBar}
      aria-label="移动端快捷导航"
      data-testid="mobile-bottom-bar"
    >
      <button
        type="button"
        className={styles.mobileBottomBtn}
        data-active={!hasActiveNode ? "true" : undefined}
        onClick={onGoHome}
      >
        <HomeIcon />
        <span>首页</span>
      </button>
      <button
        type="button"
        className={styles.mobileBottomBtn}
        onClick={onOpenSearch}
      >
        <SearchIcon />
        <span>搜索</span>
      </button>
      <button
        type="button"
        className={styles.mobileBottomCaptureBtn}
        data-testid="mobile-bottom-capture"
        onClick={onOpenCapture}
      >
        <BoltIcon size={16} />
        <span>速记</span>
        {offlinePendingCount > 0 && (
          <span className={styles.mobileBottomBadge}>{offlinePendingCount}</span>
        )}
      </button>
      <button
        type="button"
        className={styles.mobileBottomBtn}
        data-testid="mobile-bottom-inbox"
        onClick={onOpenInbox}
      >
        <InboxIcon />
        <span>收件箱</span>
        {inboxTotal > 0 && (
          <span className={styles.mobileBottomBadge}>{inboxTotal}</span>
        )}
      </button>
    </nav>
  );
}
