import { AgentIcon, BoltIcon } from "../../components/navigationIcons.tsx";
import type { InboxCounts } from "../../proposals/ProposalInbox.tsx";
import { AppLink } from "../../router/AppLink.tsx";
import styles from "../Shell.module.css";
import { HomeIcon, InboxIcon, SearchIcon } from "./icons.tsx";

export interface MobileBottomBarProps {
  currentView: "home" | "inbox" | "agents" | "document" | "graph" | "space" | "settings" | "calendar" | "tasks";
  offlinePendingCount: number;
  inboxCounts: InboxCounts;
  onOpenSearch: () => void;
  onOpenCapture: () => void;
  onNavigate: () => void;
}

export default function MobileBottomBar({
  currentView,
  offlinePendingCount,
  inboxCounts: { total: inboxTotal, failedTasks },
  onOpenSearch,
  onOpenCapture,
  onNavigate,
}: MobileBottomBarProps) {
  return (
    <nav
      className={styles.mobileBottomBar}
      aria-label="移动端快捷导航"
      data-testid="mobile-bottom-bar"
    >
      <AppLink
        to={{ kind: "home" }}
        className={styles.mobileBottomBtn}
        data-active={currentView === "home" || undefined}
        aria-current={currentView === "home" ? "page" : undefined}
        onClick={onNavigate}
      >
        <HomeIcon />
        <span>首页</span>
      </AppLink>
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
      <AppLink
        to={{ kind: "inbox" }}
        className={styles.mobileBottomBtn}
        data-testid="mobile-bottom-inbox"
        data-active={currentView === "inbox" || undefined}
        aria-current={currentView === "inbox" ? "page" : undefined}
        aria-label={failedTasks ? `收件箱，${inboxTotal} 条待处理，含 ${failedTasks} 条异常执行` : inboxTotal ? `收件箱，${inboxTotal} 条待处理` : undefined}
        onClick={onNavigate}
      >
        <InboxIcon />
        <span>收件箱</span>
        {inboxTotal > 0 && (
          <span className={styles.mobileBottomBadge}>{inboxTotal}</span>
        )}
      </AppLink>
      <AppLink
        to={{ kind: "agents" }}
        className={styles.mobileBottomBtn}
        data-testid="mobile-bottom-agents"
        data-active={currentView === "agents" || undefined}
        aria-current={currentView === "agents" ? "page" : undefined}
        onClick={onNavigate}
      >
        <AgentIcon size={16} />
        <span>Agents</span>
      </AppLink>
    </nav>
  );
}
