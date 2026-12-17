import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  OFFLINE_CACHE_CLEARED_EVENT,
  OFFLINE_CACHE_HIT_EVENT,
  callOp,
  getCacheAccess,
  getLastLiveNetworkAt,
  getPrincipalId,
  recordLiveNetworkActivity,
} from "../../lib/api.ts";
import { hydrateDocMetaCache } from "../../lib/doc-cache.ts";
import { onNetworkChange } from "../../lib/offline.ts";
import {
  isLikelyNetworkError,
  offlineQueueRetryAt,
  listOfflineQueue,
  removeOfflineItem,
  retryConflictItems,
  subscribeOfflineQueue,
  type OfflineQueueItem,
} from "../../lib/offline-queue.ts";
import type { Notice } from "./types.ts";

const HEALTH_SKIP_FRESH_MS = 30_000;

export function shouldProbeHealth(force: boolean, recovering: boolean, lastLiveAt: number, now = Date.now()): boolean {
  return force || recovering || lastLiveAt === 0 || now - lastLiveAt >= HEALTH_SKIP_FRESH_MS;
}

export interface UseShellOfflineSyncArgs {
  token: string;
  onSyncedNodes: () => void;
  onReconnected: () => void;
  onDocCacheHydrated: () => void;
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
  reportConnectionFailure: (error: unknown) => void;
}

/**
 * 统一管理壳层在线/离线状态、IndexedDB 读缓存命中提示、文档元信息水合与离线写队列自动重放。
 */
export function useShellOfflineSync({
  token,
  onSyncedNodes,
  onReconnected,
  onDocCacheHydrated,
  onNotice,
}: UseShellOfflineSyncArgs): ShellOfflineSyncState {
  const [principalId, setPrincipalId] = useState(() => getCacheAccess(token)?.principalId ?? "");
  const [offlineQueue, setOfflineQueue] = useState<OfflineQueueItem[]>([]);
  const [syncingQueue, setSyncingQueue] = useState(false);
  const [lockRetryAt, setLockRetryAt] = useState(0);
  const [storageError, setStorageError] = useState(false);
  const flushing = useRef(false);
  const [browserOffline, setBrowserOffline] = useState(() => !navigator.onLine);
  const [backendUnavailable, updateBackendUnavailable] = useState(false);
  const backendUnavailableRef = useRef(false);
  const setBackendUnavailable = useCallback((value: boolean) => {
    backendUnavailableRef.current = value;
    updateBackendUnavailable(value);
  }, []);
  const isOffline = browserOffline || backendUnavailable;
  const [usingOfflineCache, updateUsingOfflineCache] = useState(false);
  const usingOfflineCacheRef = useRef(false);
  const setUsingOfflineCache = useCallback((value: boolean) => {
    usingOfflineCacheRef.current = value;
    updateUsingOfflineCache(value);
  }, []);
  const [connectionVersion, setConnectionVersion] = useState(0);
  const callbacks = useRef({ onSyncedNodes, onReconnected, onDocCacheHydrated, onNotice });
  callbacks.current = { onSyncedNodes, onReconnected, onDocCacheHydrated, onNotice };

  const reportConnectionFailure = useCallback((error: unknown) => {
    if (isLikelyNetworkError(error)) setBackendUnavailable(true);
  }, [setBackendUnavailable]);

  useEffect(() => {
    let request: AbortController | null = null;
    let disposed = false;
    const probe = async (force = false) => {
      if (request || !navigator.onLine || document.hidden) return;
      const recovering = backendUnavailableRef.current || usingOfflineCacheRef.current;
      if (!shouldProbeHealth(force, recovering, getLastLiveNetworkAt())) return;
      const controller = new AbortController();
      request = controller;
      try {
        const response = await fetch("/health", {
          cache: "no-store",
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]),
        });
        if (!disposed && !controller.signal.aborted) {
          const unavailable = response.status >= 500;
          if (!unavailable) recordLiveNetworkActivity();
          setBackendUnavailable(unavailable);
        }
      } catch {
        if (!disposed && !controller.signal.aborted) setBackendUnavailable(true);
      } finally {
        if (request === controller) request = null;
      }
    };
    const refresh = () => { void probe(); };
    const stopNetworkListener = onNetworkChange((online) => {
      setBrowserOffline(!online);
      if (online) {
        void probe(true);
      } else {
        request?.abort();
        request = null;
        setBackendUnavailable(true);
      }
    });
    refresh();
    const timer = window.setInterval(refresh, 10000);
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      disposed = true;
      request?.abort();
      stopNetworkListener();
      window.clearInterval(timer);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [token, setBackendUnavailable]);

  const previouslyOffline = useRef(isOffline);
  useEffect(() => {
    if (previouslyOffline.current && !isOffline) {
      setConnectionVersion((version) => version + 1);
      setUsingOfflineCache(false);
      callbacks.current.onReconnected();
    }
    previouslyOffline.current = isOffline;
  }, [isOffline, setUsingOfflineCache]);

  // 监听 api.ts 发出的只读 RPC 离线缓存命中 / 恢复联网事件
  useEffect(() => {
    const onHit = () => {
      setUsingOfflineCache(true);
      if (navigator.onLine) setBackendUnavailable(true);
    };
    const onCleared = () => setUsingOfflineCache(false);
    window.addEventListener(OFFLINE_CACHE_HIT_EVENT, onHit);
    window.addEventListener(OFFLINE_CACHE_CLEARED_EVENT, onCleared);
    return () => {
      window.removeEventListener(OFFLINE_CACHE_HIT_EVENT, onHit);
      window.removeEventListener(OFFLINE_CACHE_CLEARED_EVENT, onCleared);
    };
  }, [setBackendUnavailable, setUsingOfflineCache]);

  useEffect(() => {
    let alive = true;
    getPrincipalId(token)
      .then(async (id) => {
        if (!alive) return;
        setPrincipalId(id);
        await hydrateDocMetaCache();
        if (alive) callbacks.current.onDocCacheHydrated();
      })
      .catch((error) => { if (alive) reportConnectionFailure(error); });
    return () => {
      alive = false;
    };
  }, [token, connectionVersion, reportConnectionFailure]);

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

  const reportQueueError = useCallback((error: unknown) => {
    setStorageError(true);
    callbacks.current.onNotice({ title: error instanceof Error ? error.message : "同步离线队列失败" });
  }, []);

  const flush = useCallback(async (force: boolean) => {
    const access = getCacheAccess(token);
    if (!access || access.principalId !== principalId || isOffline || !navigator.onLine || flushing.current) return;
    const items = listOfflineQueue(principalId);
    if (force ? !items.some((item) => item.status === "pending") : offlineQueueRetryAt(items) > Date.now()) return;
    flushing.current = true;
    setSyncingQueue(true);
    if (force) setStorageError(false);
    try {
      if (await getPrincipalId(token) !== principalId || access.signal.aborted) return;
      const { tryFlushOfflineQueue } = await import("../../lib/offline-queue-flush.ts");
      const res = await tryFlushOfflineQueue({ principalId, token, callOpFn: callOp, force, signal: access.signal });
      if (access.signal.aborted) return;
      if (!res) {
        setLockRetryAt(Date.now() + 1_000);
        return;
      }
      setLockRetryAt(0);
      if (res.syncedCount > 0) {
        callbacks.current.onSyncedNodes();
        callbacks.current.onNotice({
          title: `已同步 ${res.syncedCount} 条离线记录`,
          hint: res.conflictCount > 0 ? `另有 ${res.conflictCount} 条需手动处理` : undefined,
        });
      }
    } catch (error) {
      if (!access.signal.aborted) reportQueueError(error);
    } finally {
      flushing.current = false;
      if (!access.signal.aborted) setSyncingQueue(false);
    }
  }, [principalId, token, isOffline, reportQueueError]);

  const retryAt = Math.max(lockRetryAt, offlineQueueRetryAt(offlineQueue));
  useEffect(() => {
    if (isOffline || storageError || syncingQueue || !Number.isFinite(retryAt)) return;
    const timer = window.setTimeout(() => void flush(false), Math.max(0, retryAt - Date.now()));
    return () => window.clearTimeout(timer);
  }, [isOffline, storageError, syncingQueue, retryAt, flush]);

  useEffect(() => {
    if (connectionVersion) void flush(true);
  }, [connectionVersion, flush]);

  const runOfflineFlush = useCallback(() => flush(true), [flush]);
  const retryConflicts = useCallback(() => {
    try {
      retryConflictItems(principalId);
      void flush(true);
    } catch (error) {
      reportQueueError(error);
    }
  }, [principalId, flush, reportQueueError]);

  const discardConflictItem = useCallback((id: string) => {
    try {
      removeOfflineItem(principalId, id);
    } catch (error) {
      reportQueueError(error);
    }
  }, [principalId, reportQueueError]);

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
    reportConnectionFailure,
  };
}
