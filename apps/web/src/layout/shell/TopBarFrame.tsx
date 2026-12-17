import type { ReactNode } from "react";
import { formatShortcut } from "../../lib/shortcuts.ts";
import styles from "../Shell.module.css";
import { MenuIcon } from "./icons.tsx";
import frameStyles from "./TopBarFrame.module.css";

interface FrameProps {
  narrow: boolean;
  drawerOpen: boolean;
  onToggleRail: () => void;
  usingOfflineCache: boolean;
}

export function TopBarFrame({ narrow, drawerOpen, onToggleRail, usingOfflineCache, breadcrumb, children }: FrameProps & {
  breadcrumb?: ReactNode;
  children?: ReactNode;
}) {
  return <header className={styles.topbar}>
    {narrow && <button type="button" className={styles.iconBtn} onClick={onToggleRail}
      title={`打开侧栏 (${formatShortcut("Mod+\\")})`} aria-label="打开侧栏" aria-expanded={drawerOpen}>
      <MenuIcon />
    </button>}
    {breadcrumb && <nav className={styles.breadcrumb} aria-label="当前位置">
      {breadcrumb}
      {usingOfflineCache && <span className={`${styles.offlineCacheBadge} ${frameStyles.metadata}`}
        data-testid="topbar-offline-cache-badge" title="当前展示的是本地 IndexedDB 离线缓存数据，联网后将自动更新">
        离线缓存视图
      </span>}
    </nav>}
    <span className={styles.spacer} />
    {children}
  </header>;
}

export function WorkspaceTopBar({ title, ...props }: FrameProps & { title: string }) {
  return <TopBarFrame {...props} breadcrumb={props.narrow && (
    <span className={`${styles.breadcrumbItem} ${styles.breadcrumbCurrent} ${frameStyles.title}`}>{title}</span>
  )} />;
}
