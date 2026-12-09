import { useCallback, useEffect, useMemo, useState } from "react";
import {
  OFFLINE_CACHE_CLEARED_EVENT,
  OFFLINE_CACHE_HIT_EVENT,
  callOp,
  getPrincipalId,
} from "../../lib/api.ts";
import { hydrateDocMetaCache } from "../../lib/doc-cache.ts";
import { onNetworkChange } from "../../lib/offline.ts";
import {
  flushOfflineQueue,
  getRememberedPrincipalId,
  listOfflineQueue,
  rememberPrincipalId,
  removeOfflineItem,
  retryConflictItems,
  subscribeOfflineQueue,
  type OfflineQueueItem,
} from "../../lib/offline-queue.ts";
import type { Notice } from "./types.ts";

export interface UseShellOfflineSyncArgs {
  token: string;
  onSyncedNodes: () => void;
  onNotice: (notice: Notice) => void;
}

export interface ShellOfflineSyncState {
  principalId: string;
  isOffline: boolean;
  usingOfflineCache: boolean;
  syncingQueue: boolean;
  offlinePendingItems: OfflineQueueItem[];
  offlineConflictItems: OfflineQueueItem[];
  runOfflineFlush: () => Promise<void>;
  retryConflicts: () => void;
  discardConflictItem: (id: string) => void;
  refreshOfflineQueue: () => void;
}

/**
 * 统一管理壳层在线/离线状态、IndexedDB 读缓存命中提示、文档元信息水合与离线写队列自动重放。
 */
export function useShellOfflineSync({
  token,
  onSyncedNodes,
  onNotice,
}: UseShellOfflineSyncArgs): ShellOfflineSyncState {
  const [principalId, setPrincipalId] = useState<string>(() => getRememberedPrincipalId());
  const [offlineQueue, setOfflineQueue] = useState<OfflineQueueItem[]>(() =>
    listOfflineQueue(getRememberedPrincipalId()),
  );
  const [syncingQueue, setSyncingQueue] = useState(false);
  const [isOffline, setIsOffline] = useState(() =>
    typeof navigator !== "undefined" ? !navigator.onLine : false,
  );
  const [usingOfflineCache, setUsingOfflineCache] = useState(false);

  // 挂载时从 IndexedDB 后台水合文档元信息到 L1 Map
  useEffect(() => {
    void hydrateDocMetaCache();
  }, []);

  useEffect(
    () =>
      onNetworkChange((online) => {
        setIsOffline(!online);
        if (online) setUsingOfflineCache(false);
      }),
    [],
  );

  // 监听 api.ts 发出的只读 RPC 离线缓存命中 / 恢复联网事件
  useEffect(() => {
    const onHit = () => setUsingOfflineCache(true);
    const onCleared = () => setUsingOfflineCache(false);
    window.addEventListener(OFFLINE_CACHE_HIT_EVENT, onHit);
    window.addEventListener(OFFLINE_CACHE_CLEARED_EVENT, onCleared);
    return () => {
      window.removeEventListener(OFFLINE_CACHE_HIT_EVENT, onHit);
      window.removeEventListener(OFFLINE_CACHE_CLEARED_EVENT, onCleared);
    };
  }, []);

  useEffect(() => {
    let alive = true;
    getPrincipalId(token)
      .then((id) => {
        if (!alive) return;
        rememberPrincipalId(id);
        setPrincipalId(id);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [token]);

  useEffect(() => {
    setOfflineQueue(listOfflineQueue(principalId));
    return subscribeOfflineQueue(() => {
      setOfflineQueue(listOfflineQueue(principalId));
    });
  }, [principalId]);

  const offlinePendingItems = useMemo(
    () => offlineQueue.filter((item) => item.status === "pending"),
    [offlineQueue],
  );
  const offlineConflictItems = useMemo(
    () => offlineQueue.filter((item) => item.status === "conflict"),
    [offlineQueue],
  );

  const runOfflineFlush = useCallback(async () => {
    if (isOffline || syncingQueue) return;
    if (listOfflineQueue(principalId).every((item) => item.status !== "pending")) return;
    setSyncingQueue(true);
    try {
      const res = await flushOfflineQueue({ principalId, token, callOpFn: callOp });
      if (res.syncedCount > 0) {
        onSyncedNodes();
        onNotice({
          title: `已自动同步 ${res.syncedCount} 条离线记录`,
          hint: res.conflictCount > 0 ? `另有 ${res.conflictCount} 条需手动处理` : undefined,
        });
      }
    } finally {
      setSyncingQueue(false);
    }
  }, [isOffline, syncingQueue, principalId, token, onSyncedNodes, onNotice]);

  useEffect(() => {
    if (!isOffline && offlinePendingItems.length > 0) {
      void runOfflineFlush();
    }
  }, [isOffline, offlinePendingItems.length, runOfflineFlush]);

  const retryConflicts = useCallback(() => {
    retryConflictItems(principalId);
    void runOfflineFlush();
  }, [principalId, runOfflineFlush]);

  const discardConflictItem = useCallback(
    (id: string) => {
      removeOfflineItem(principalId, id);
    },
    [principalId],
  );

  const refreshOfflineQueue = useCallback(() => {
    setOfflineQueue(listOfflineQueue(principalId));
  }, [principalId]);

  return {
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
  };
}
