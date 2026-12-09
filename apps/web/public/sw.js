/**
 * Syno 离线缓存 Service Worker
 *
 * 分层离线策略：
 *  - 静态构建产物（/assets/ 带内容 hash 的 JS/CSS/字体/图片）：Cache-first
 *  - 应用图标与清单（/favicon.*, /manifest.webmanifest）：Network-first，离线回退缓存
 *  - 导航请求（HTML）：Network-first 并刷新 `/` 壳缓存；离线时优先回退至缓存的 SPA 壳 `/`，
 *    让应用本体在离线刷新后顺利启动，仅在无壳缓存时退回 `/offline.html`
 *  - 安全只读 GET API（/api/ GET，不含 auth/credentials/audit/export/system）：Network-first，离线降级缓存
 *  - POST /api/ops/* RPC 请求：SW 直接透传，不拦截；只读 RPC 缓存与离线回退由
 *    `apps/web/src/lib/api.ts` + `idb-cache.ts`（IndexedDB `syno-rpc-cache`）承接，
 *    离线写队列由 `offline-queue.ts` 承接
 */

const CACHE_VERSION = "syno-v4";
const STATIC_CACHE = `${CACHE_VERSION}-static`;
const API_CACHE = `${CACHE_VERSION}-api`;

const PRECACHE_URLS = ["/", "/offline.html", "/manifest.webmanifest", "/favicon.svg"];

const UNCACHEABLE_API_PREFIXES = [
  "/api/auth/",
  "/api/credentials",
  "/api/audit/",
  "/api/export/",
  "/api/system/",
];

const SHELL_META_ASSETS = new Set([
  "/favicon.ico",
  "/favicon.svg",
  "/manifest.webmanifest",
]);

// ── Install ──────────────────────────────────────────────────────────────────
self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(STATIC_CACHE).then((cache) =>
      Promise.allSettled(PRECACHE_URLS.map((url) => cache.add(url)))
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

  // API 请求：POST /api/ops/* 透传交由 api.ts + idb-cache.ts 处理；仅缓存非敏感 GET 请求
  if (url.pathname.startsWith("/api/")) {
    if (request.method !== "GET") return;
    if (UNCACHEABLE_API_PREFIXES.some((p) => url.pathname.startsWith(p))) return;
    event.respondWith(networkFirstApi(request));
    return;
  }

  // 带内容 hash 的静态构建产物（/assets/*）：cache-first
  if (isHashedStaticAsset(url.pathname)) {
    event.respondWith(cacheFirstStatic(request));
    return;
  }

  // 根部清单与图标：network-first，离线回退缓存
  if (request.method === "GET" && SHELL_META_ASSETS.has(url.pathname)) {
    event.respondWith(networkFirstStatic(request));
    return;
  }

  // 导航请求：network-first，离线优先回退 SPA 壳 `/`，否则返回 /offline.html
  if (request.mode === "navigate") {
    event.respondWith(networkFirstNavigate(request, url.pathname));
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

async function networkFirstStatic(request) {
  try {
    const response = await fetch(request);
    if (response.ok) {
      const cache = await caches.open(STATIC_CACHE);
      cache.put(request, response.clone());
    }
    return response;
  } catch {
    const cached = await caches.match(request);
    if (cached) return cached;
    return new Response(null, { status: 504 });
  }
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

async function networkFirstNavigate(request, pathname) {
  try {
    const response = await fetch(request);
    const contentType = response.headers.get("content-type") || "";
    if (response.ok && contentType.includes("text/html") && pathname !== "/offline.html") {
      const cache = await caches.open(STATIC_CACHE);
      // 持续刷新 SPA 壳缓存，确保离线刷新任意 `/?n=...` 或 `/p/...` 都能直接启动应用
      cache.put("/", response.clone());
    }
    return response;
  } catch {
    const cached = await caches.match(request);
    if (cached) return cached;
    const shell = await caches.match("/");
    if (shell) return shell;
    const offline = await caches.match("/offline.html");
    if (offline) return offline;
    return new Response("<h1>离线中</h1>", {
      headers: { "Content-Type": "text/html;charset=utf-8" },
    });
  }
}

function isHashedStaticAsset(pathname) {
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
