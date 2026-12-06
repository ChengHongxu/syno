/**
 * Syno 离线缓存 Service Worker
 *
 * 策略：
 *  - 静态资源（/assets/ 带内容 hash 的 JS/CSS/字体/图片）：Cache-first
 *  - 安全只读 API（/api/ GET，不含敏感 auth/credentials/audit）：Network-first，离线降级缓存
 *  - 导航请求（HTML）：Network-first，离线返回 /offline.html
 */

const CACHE_VERSION = "syno-v3";
const STATIC_CACHE = `${CACHE_VERSION}-static`;
const API_CACHE = `${CACHE_VERSION}-api`;

const PRECACHE_URLS = ["/", "/offline.html"];

const UNCACHEABLE_API_PREFIXES = [
  "/api/auth/",
  "/api/credentials",
  "/api/audit/",
  "/api/export/",
  "/api/system/",
];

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

// ── Message ──────────────────────────────────────────────────────────────────
self.addEventListener("message", (event) => {
  if (event.data?.type === "SKIP_WAITING") {
    self.skipWaiting();
    return;
  }
  if (event.data?.type === "CLEAR_API_CACHE") {
    event.waitUntil(caches.delete(API_CACHE));
    return;
  }
  if (event.data?.type === "GET_CACHE_STATUS") {
    const replyPort = event.ports?.[0];
    getCacheStatus().then((status) => {
      const msg = { type: "CACHE_STATUS", status };
      if (replyPort) replyPort.postMessage(msg);
      else event.source?.postMessage(msg);
    });
  }
});

// ── Fetch ─────────────────────────────────────────────────────────────────────
self.addEventListener("fetch", (event) => {
  const { request } = event;
  const url = new URL(request.url);

  // 只处理同源请求
  if (url.origin !== self.location.origin) return;

  // API 请求：仅缓存非敏感 GET 请求
  if (url.pathname.startsWith("/api/")) {
    if (request.method !== "GET") return;
    if (UNCACHEABLE_API_PREFIXES.some((p) => url.pathname.startsWith(p))) return;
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

async function getCacheStatus() {
  const staticKeys = await caches.open(STATIC_CACHE).then((c) => c.keys());
  const apiKeys = await caches.open(API_CACHE).then((c) => c.keys());
  return { staticEntries: staticKeys.length, apiEntries: apiKeys.length, version: CACHE_VERSION };
}
