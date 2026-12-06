/**
 * 离线状态与 Service Worker 缓存桥接层。
 */

export type CacheStatus = {
  staticEntries: number;
  apiEntries: number;
  version: string;
};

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

/** 登出时通知 Service Worker 清理私有 API 缓存 */
export function clearApiCache(): void {
  if (!("serviceWorker" in navigator)) return;
  navigator.serviceWorker.getRegistration().then((reg) => {
    reg?.active?.postMessage({ type: "CLEAR_API_CACHE" });
  }).catch(() => {});
}

/** 监听浏览器网络在线/离线状态变化，返回取消监听函数 */
export function onNetworkChange(cb: (online: boolean) => void): () => void {
  const onOnline = () => cb(true);
  const onOffline = () => cb(false);
  window.addEventListener("online", onOnline);
  window.addEventListener("offline", onOffline);

  return () => {
    window.removeEventListener("online", onOnline);
    window.removeEventListener("offline", onOffline);
  };
}
