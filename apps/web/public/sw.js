/**
 * Syno 离线缓存 Service Worker
 *
 * 策略：
 *  - 静态资源（JS/CSS/字体/图片）：Cache-first，版本由 CACHE_VERSION 控制
 *  - API 请求（/api/）：Network-first，网络失败时降级到缓存
 *  - 导航请求（HTML）：Network-first，离线时返回 /offline.html
 *  - 其他：直接网络
 */

const CACHE_VERSION = "syno-v2";
const STATIC_CACHE = `${CACHE_VERSION}-static`;
const API_CACHE = `${CACHE_VERSION}-api`;

const PRECACHE_URLS = ["/", "/offline.html"];

// ── Install ──────────────────────────────────────────────────────────────────
self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(STATIC_CACHE).then((cache) =>
      cache.addAll(PRECACHE_URLS).catch(() => {
        // offline.html 可能还不存在，忽略
      })
    )
  );
  self.skipWaiting();
});

self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "SKIP_WAITING") {
    self.skipWaiting();
  }
});

// ── Activate ─────────────────────────────────────────────────────────────────
self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((k) => k.startsWith("syno-") && !k.startsWith(CACHE_VERSION))
          .map((k) => caches.delete(k))
      )
    )
  );
  self.clients.claim();
});

// ── Fetch ─────────────────────────────────────────────────────────────────────
self.addEventListener("fetch", (event) => {
  const { request } = event;
  const url = new URL(request.url);

  // 只处理同源请求
  if (url.origin !== self.location.origin) return;

  // API 请求：network-first，失败时返回缓存
  if (url.pathname.startsWith("/api/")) {
    if (request.method !== "GET") return; // 只缓存 GET
    event.respondWith(networkFirstApi(request));
    return;
  }

  // 静态资源（带 hash 的 JS/CSS/字体）：cache-first
  if (isStaticAsset(url.pathname)) {
    event.respondWith(cacheFirstStatic(request));
    return;
  }

  // 导航请求：network-first，离线时返回 offline.html
  if (request.mode === "navigate") {
    event.respondWith(networkFirstNavigate(request));
    return;
  }
});

// ── 策略实现 ──────────────────────────────────────────────────────────────────

async function cacheFirstStatic(request) {
  const cached = await caches.match(request);
  if (cached) return cached;
  const response = await fetch(request);
  if (response.ok) {
    const cache = await caches.open(STATIC_CACHE);
    cache.put(request, response.clone());
  }
  return response;
}

async function networkFirstApi(request) {
  try {
    const response = await fetch(request);
    if (response.ok) {
      const cache = await caches.open(API_CACHE);
      cache.put(request, response.clone());
    }
    return response;
  } catch {
    const cached = await caches.match(request);
    if (cached) return cached;
    return new Response(JSON.stringify({ error: "offline", cached: false }), {
      status: 503,
      headers: { "Content-Type": "application/json" },
    });
  }
}

async function networkFirstNavigate(request) {
  try {
    return await fetch(request);
  } catch {
    const cached = await caches.match(request);
    if (cached) return cached;
    const offline = await caches.match("/offline.html");
    if (offline) return offline;
    return new Response("<h1>离线中</h1>", {
      headers: { "Content-Type": "text/html;charset=utf-8" },
    });
  }
}

function isStaticAsset(pathname) {
  // 绝不拦截开发态源码与无 hash 路径，避免 Vite dev CSS/JS 永久命中陈旧缓存
  if (
    pathname.startsWith("/src/") ||
    pathname.startsWith("/@") ||
    pathname.startsWith("/node_modules/")
  ) {
    return false;
  }
  // 仅对生产构建带内容 hash 的 /assets/ 产物走 Cache-First
  return (
    pathname.startsWith("/assets/") &&
    /\.(js|css|woff2?|ttf|otf|png|jpg|jpeg|svg|ico|webp)$/.test(pathname)
  );
}

// ── 离线提交队列（sync.checkpointUpsert / offline.submit）──────────────────
const OFFLINE_QUEUE_KEY = "syno-offline-queue";

self.addEventListener("message", (event) => {
  if (event.data?.type === "QUEUE_OFFLINE_OP") {
    queueOfflineOp(event.data.payload);
  }
  if (event.data?.type === "FLUSH_OFFLINE_QUEUE") {
    flushOfflineQueue();
  }
  if (event.data?.type === "SKIP_WAITING") {
    self.skipWaiting();
  }
  if (event.data?.type === "GET_CACHE_STATUS") {
    // Reply on the transferred MessageChannel port when available
    const replyPort = event.ports?.[0];
    getCacheStatus().then((status) => {
      const msg = { type: "CACHE_STATUS", status };
      if (replyPort) replyPort.postMessage(msg);
      else event.source?.postMessage(msg);
    });
  }
});

async function queueOfflineOp(payload) {
  const db = await openIdb();
  const tx = db.transaction("queue", "readwrite");
  tx.objectStore("queue").add({ ...payload, queuedAt: Date.now() });
}

async function flushOfflineQueue() {
  const db = await openIdb();

  // 只读事务读取队列（IDB 事务在无未完成请求时自动提交，不能跨 await fetch 复用）
  const readTx = db.transaction("queue", "readonly");
  const all = await idbGetAll(readTx.objectStore("queue"));
  if (all.length === 0) return;

  // 稳定幂等令牌：基于首、尾条目的自增 key，同批重试保持一致
  const idempotencyToken = `flush-${all[0].id}-${all[all.length - 1].id}`;
  const token = all[all.length - 1].token;
  const ops = all.map((item) => ({ name: item.opName, input: item.body }));
  const body = JSON.stringify({ idempotencyToken, ops });

  try {
    const res = await fetch("/api/ops/desktop.offlineSubmit", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body,
    });
    if (res.ok) {
      // 新的读写事务清空队列（原只读事务已自动提交）
      const clearTx = db.transaction("queue", "readwrite");
      clearTx.objectStore("queue").clear();
      await new Promise((resolve, reject) => {
        clearTx.oncomplete = resolve;
        clearTx.onerror = () => reject(clearTx.error);
      });
    }
  } catch {
    // 仍然离线，留在队列
  }
}

async function getCacheStatus() {
  const staticKeys = await caches.open(STATIC_CACHE).then((c) => c.keys());
  const apiKeys = await caches.open(API_CACHE).then((c) => c.keys());
  return { staticEntries: staticKeys.length, apiEntries: apiKeys.length, version: CACHE_VERSION };
}

// ── 极简 IndexedDB 包装 ───────────────────────────────────────────────────────
function openIdb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open("syno-sw", 1);
    req.onupgradeneeded = (e) => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains("queue")) {
        db.createObjectStore("queue", { keyPath: "id", autoIncrement: true });
      }
    };
    req.onsuccess = (e) => resolve(e.target.result);
    req.onerror = () => reject(req.error);
  });
}

function idbGetAll(store) {
  return new Promise((resolve, reject) => {
    const req = store.getAll();
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
