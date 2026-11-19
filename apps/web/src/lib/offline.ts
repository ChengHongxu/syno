/**
 * 离线桥接层
 *
 * 在浏览器中：通过 Service Worker 消息通道操作缓存
 * 在 Tauri 桌面端：同时监听 Tauri 的 network-status-changed 事件
 */

export type CacheStatus = {
  staticEntries: number;
  apiEntries: number;
  version: string;
};

/** 是否运行在 Tauri 桌面容器中 */
export const isTauri = (): boolean =>
  typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

/** 查询 Service Worker 缓存状态 */
export async function getCacheStatus(): Promise<CacheStatus | null> {
  if (!("serviceWorker" in navigator)) return null;
  const reg = await navigator.serviceWorker.getRegistration();
  if (!reg?.active) return null;

  return new Promise((resolve) => {
    const channel = new MessageChannel();
    channel.port1.onmessage = (e) => {
      if (e.data?.type === "CACHE_STATUS") resolve(e.data.status);
    };
    reg.active!.postMessage({ type: "GET_CACHE_STATUS" }, [channel.port2]);
    setTimeout(() => resolve(null), 2000);
  });
}

/** 把一个离线 op 写入 SW 队列（网络恢复时自动重放） */
export function queueOfflineOp(payload: {
  opName: string;
  body: Record<string, unknown>;
  token: string;
}): void {
  if (!("serviceWorker" in navigator)) return;
  navigator.serviceWorker.getRegistration().then((reg) => {
    reg?.active?.postMessage({ type: "QUEUE_OFFLINE_OP", payload });
  });
}

/** 触发 SW 离线队列刷新（联网后调用） */
export function flushOfflineQueue(): void {
  if (!("serviceWorker" in navigator)) return;
  navigator.serviceWorker.getRegistration().then((reg) => {
    reg?.active?.postMessage({ type: "FLUSH_OFFLINE_QUEUE" });
  });
}

/**
 * 监听网络状态变化。
 * 在 Tauri 桌面端额外监听来自 Rust 的 "network-status-changed" 事件。
 * 返回取消监听函数。
 */
export function onNetworkChange(cb: (online: boolean) => void): () => void {
  const onOnline = () => { cb(true); flushOfflineQueue(); };
  const onOffline = () => cb(false);
  window.addEventListener("online", onOnline);
  window.addEventListener("offline", onOffline);

  let unlisten: (() => void) | null = null;

  if (isTauri()) {
    // new Function bypasses TS module resolution — this import only resolves
    // inside the Tauri webview where the package is bundled by the desktop app.
    // eslint-disable-next-line @typescript-eslint/no-implied-eval
    (new Function('m', 'return import(m)')('@tauri-apps/api/event') as Promise<any>)
      .then((mod: any) => {
        mod.listen("network-status-changed", (e: any) => {
          const online = e.payload as boolean;
          cb(online);
          if (online) flushOfflineQueue();
        }).then((fn: () => void) => { unlisten = fn; });
      }).catch(() => {});
  }

  return () => {
    window.removeEventListener("online", onOnline);
    window.removeEventListener("offline", onOffline);
    unlisten?.();
  };
}
