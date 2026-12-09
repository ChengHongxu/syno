/**
 * lib/api.ts — 对 /api/ops/:name 的薄封装。
 * 同时兼容 Bearer 访问令牌与同站 HttpOnly 会话 Cookie（token === "cookie"），
 * 并对安全只读操作接入 IndexedDB 离线读缓存与写后失效。
 */
import {
  clearRpcCache,
  deleteCachedKeys,
  getCachedOp,
  invalidateOps,
  makeCacheKey,
  putCachedOp,
} from "./idb-cache.ts";

export interface ApiError {
  code: string;
  message: string;
  details?: unknown;
}

export class SynoApiError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status: number,
  ) {
    super(message);
  }
}

/** 允许写入 IndexedDB 离线读缓存的安全只读 RPC 操作白名单 */
export const CACHEABLE_READ_OPS: ReadonlySet<string> = new Set([
  "space.list",
  "node.list",
  "node.get",
  "collection.query",
  "principal.list",
  "agent.list",
  "node.backlinks",
  "inbox.summary",
]);

const READ_ONLY_OP_RE = /\.(list|get|query|search|summary|whoami|backlinks|revisions|diff|status|preview)$/;

export const OFFLINE_CACHE_HIT_EVENT = "syno:offline-cache-hit";
export const OFFLINE_CACHE_CLEARED_EVENT = "syno:offline-cache-cleared";

let lastServedFromCache = false;

function dispatchCacheEvent(type: string, op?: string): void {
  if (typeof window === "undefined" || typeof window.dispatchEvent !== "function") return;
  try {
    const evt =
      typeof CustomEvent === "function"
        ? new CustomEvent(type, { detail: op ? { op } : undefined })
        : new Event(type);
    window.dispatchEvent(evt);
  } catch {
    /* ignore in minimal test environments */
  }
}

function notifyOfflineCacheHit(op: string): void {
  lastServedFromCache = true;
  dispatchCacheEvent(OFFLINE_CACHE_HIT_EVENT, op);
}

function notifyNetworkLive(): void {
  if (!lastServedFromCache) return;
  lastServedFromCache = false;
  dispatchCacheEvent(OFFLINE_CACHE_CLEARED_EVENT);
}

function isNetworkFailure(err: unknown): boolean {
  if (err instanceof SynoApiError) return false;
  if (err instanceof TypeError) return true;
  if (typeof navigator !== "undefined" && navigator.onLine === false) return true;
  if (err instanceof Error) {
    return /network|fetch|offline|failed to fetch|load failed|connection|timeout|err_internet/i.test(err.message);
  }
  return false;
}

function extractTargetNodeIds(body: unknown): string[] {
  if (!body || typeof body !== "object") return [];
  const rec = body as Record<string, unknown>;
  const ids: string[] = [];
  for (const field of ["nodeId", "recordId", "collectionId"] as const) {
    const v = rec[field];
    if (typeof v === "string" && v) ids.push(v);
  }
  return ids;
}

function invalidateAfterWrite(name: string, body: unknown): void {
  if (CACHEABLE_READ_OPS.has(name) || READ_ONLY_OP_RE.test(name)) return;

  const opsToInvalidate: string[] = [];
  if (name.startsWith("node.")) {
    opsToInvalidate.push("node.list", "collection.query", "inbox.summary", "node.backlinks");
  } else if (name.startsWith("record.") || name.startsWith("collection.")) {
    opsToInvalidate.push("collection.query", "node.list", "inbox.summary");
  } else if (name.startsWith("space.")) {
    opsToInvalidate.push("space.list", "node.list");
  } else if (name.startsWith("proposal.")) {
    opsToInvalidate.push("inbox.summary", "node.list", "collection.query");
  } else if (name.startsWith("comment.")) {
    opsToInvalidate.push("inbox.summary");
  } else if (name.startsWith("agent.") || name.startsWith("principal.")) {
    opsToInvalidate.push("agent.list", "principal.list");
  }

  if (opsToInvalidate.length > 0) {
    void invalidateOps(opsToInvalidate);
  }

  const targetIds = extractTargetNodeIds(body);
  if (targetIds.length > 0) {
    const keys: string[] = [];
    for (const nodeId of targetIds) {
      keys.push(
        makeCacheKey("node.get", { nodeId, includeDoc: false }),
        makeCacheKey("node.get", { nodeId, includeDoc: true }),
        makeCacheKey("node.get", { nodeId }),
      );
    }
    void deleteCachedKeys(keys);
  }
}

export function authHeaders(token: string): Record<string, string> {
  if (!token || token === "cookie") return {};
  return { authorization: `Bearer ${token}` };
}

export async function callOp<T>(
  name: string,
  body: unknown,
  token: string,
): Promise<T> {
  const cacheable = CACHEABLE_READ_OPS.has(name);

  if (cacheable && typeof navigator !== "undefined" && navigator.onLine === false) {
    const cached = await getCachedOp<T>(name, body);
    if (cached !== null) {
      notifyOfflineCacheHit(name);
      return cached;
    }
  }

  try {
    const res = await fetch(`/api/ops/${name}`, {
      method: "POST",
      credentials: "include",
      headers: {
        "content-type": "application/json",
        ...authHeaders(token),
      },
      body: JSON.stringify(body),
    });

    if (!res.ok) {
      const err = (await res.json().catch(() => ({ error: { code: "unknown", message: res.statusText } }))) as
        | { error: ApiError }
        | undefined;
      throw new SynoApiError(
        err?.error?.code ?? "unknown",
        err?.error?.message ?? res.statusText,
        res.status,
      );
    }

    const data = (await res.json()) as T;
    notifyNetworkLive();
    if (cacheable) {
      void putCachedOp(name, body, data);
    } else {
      invalidateAfterWrite(name, body);
    }
    return data;
  } catch (err) {
    if (cacheable && isNetworkFailure(err)) {
      const cached = await getCachedOp<T>(name, body);
      if (cached !== null) {
        notifyOfflineCacheHit(name);
        return cached;
      }
    }
    throw err;
  }
}

/* ------------------------------ 主体缓存 ------------------------------ */

export interface PrincipalSelf {
  id: string;
  kind: "human" | "agent" | "service";
  handle: string;
  displayName: string;
  email?: string | null;
}

let principalCache: { token: string; self: PrincipalSelf } | null = null;

/**
 * 当前 token 对应的主体 ID，进程内缓存一次。
 *
 * 用途：本地镜像的键要按主体隔离。每次切文档都多打一次 whoami 不划算，
 * 所以按 token 缓存；token 变了（重新登录/换账号）自然重新取。
 */
export async function getPrincipalId(token: string): Promise<string> {
  return (await getPrincipalSelf(token)).id;
}

/** 完整的自身主体信息。同一个 token 只打一次网络请求。 */
export async function getPrincipalSelf(token: string): Promise<PrincipalSelf> {
  if (principalCache?.token === token) return principalCache.self;
  const data = await callOp<{ principal: PrincipalSelf }>("principal.whoami", {}, token);
  principalCache = { token, self: data.principal };
  return data.principal;
}

/** 退出登录时调用，避免下一个账号复用上一个账号的缓存键与离线缓存 */
export function resetPrincipalCache(): void {
  principalCache = null;
  lastServedFromCache = false;
  void clearRpcCache();
}
