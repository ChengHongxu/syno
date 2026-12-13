import { SERVER_OFFLINE_MESSAGE } from "../../lib/app-session.ts";
import {
  formatOfflineQueueItemLabel,
  type OfflineQueueItem,
} from "../../lib/offline-queue.ts";
import styles from "../Shell.module.css";
import { WifiOffIcon } from "./icons.tsx";

export interface OfflineBannerProps {
  isOffline: boolean;
  usingOfflineCache: boolean;
  syncingQueue: boolean;
  offlinePendingItems: OfflineQueueItem[];
  offlineConflictItems: OfflineQueueItem[];
  onFlush: () => void;
  onRetryConflicts: () => void;
  onDiscardConflict: (id: string) => void;
  onReload: () => void;
}

export default function OfflineBanner({
  isOffline,
  usingOfflineCache,
  syncingQueue,
  offlinePendingItems,
  offlineConflictItems,
  onFlush,
  onRetryConflicts,
  onDiscardConflict,
  onReload,
}: OfflineBannerProps) {
  if (
    !isOffline &&
    !usingOfflineCache &&
    offlinePendingItems.length === 0 &&
    offlineConflictItems.length === 0
  ) {
    return null;
  }

  const mode = isOffline
    ? "offline"
    : offlineConflictItems.length > 0
      ? "conflict"
      : offlinePendingItems.length > 0
        ? "pending"
        : "cache";

  return (
    <div
      className={styles.offlineBanner}
      data-mode={mode}
      data-testid="offline-queue-banner"
      role="status"
      aria-live="assertive"
    >
      <div className={styles.offlineBannerRow}>
        <WifiOffIcon />
        <span className={styles.offlineBannerText}>
          {isOffline
            ? offlinePendingItems.length > 0
              ? `${SERVER_OFFLINE_MESSAGE}。有 ${offlinePendingItems.length} 条本地记录待同步。`
              : `${SERVER_OFFLINE_MESSAGE}。仍可阅读已缓存的内容。`
            : offlineConflictItems.length > 0
              ? `有 ${offlineConflictItems.length} 条离线队列同步失败，请重试或丢弃`
              : offlinePendingItems.length > 0
                ? syncingQueue
                  ? `正在同步 ${offlinePendingItems.length} 条离线队列…`
                  : `发现 ${offlinePendingItems.length} 条待同步离线记录`
                : "当前处于离线缓存视图 — 正在展示本地缓存内容"}
        </span>
        {!isOffline && offlinePendingItems.length > 0 && (
          <button
            type="button"
            className={styles.offlineActionBtn}
            disabled={syncingQueue}
            data-testid="offline-queue-sync-btn"
            onClick={onFlush}
          >
            {syncingQueue ? "同步中…" : "立即同步"}
          </button>
        )}
        {!isOffline && offlineConflictItems.length > 0 && (
          <button
            type="button"
            className={styles.offlineActionBtn}
            disabled={syncingQueue}
            data-testid="offline-queue-retry-btn"
            onClick={onRetryConflicts}
          >
            全部重试
          </button>
        )}
        {!isOffline && usingOfflineCache && offlinePendingItems.length === 0 && offlineConflictItems.length === 0 && (
          <button
            type="button"
            className={styles.offlineActionBtn}
            data-testid="offline-cache-refresh-btn"
            onClick={onReload}
          >
            重新加载
          </button>
        )}
      </div>
      {offlineConflictItems.length > 0 && (
        <ul className={styles.offlineConflictList}>
          {offlineConflictItems.map((item) => (
            <li key={item.id} className={styles.offlineConflictRow}>
              <span className={styles.offlineConflictText}>
                {formatOfflineQueueItemLabel(item)}
                {item.lastError ? `：${item.lastError}` : ""}
              </span>
              <button
                type="button"
                className={styles.offlineDiscardBtn}
                onClick={() => onDiscardConflict(item.id)}
              >
                丢弃
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
