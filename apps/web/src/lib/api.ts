/**
 * lib/api.ts — 对 /api/ops/:name 的薄封装。
 * 同时兼容 Bearer 访问令牌与同站 HttpOnly 会话 Cookie（token === "cookie"），
 * 并对安全只读操作接入 IndexedDB 离线读缓存与写后失效。
 */
import {
  deleteCachedKeys,
  getCachedOp,
  invalidateOps,
  makeCacheKey,
  stableStringify,
  type CacheAccess,
  putCachedOp,
} from "./idb-cache.ts";

import { readCookieGeneration, readSession, writeSession } from "./app-session.ts";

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
    public readonly details?: unknown,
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

const DEDUPE_READ_OPS: ReadonlySet<string> = new Set([
  ...CACHEABLE_READ_OPS,
  "principal.whoami",
  "agent.listTasks",
  "proposal.list",
  "comment.list",
  "node.edges",
  "node.getBatch",
  "node.listRevisions",
  "workspace.get",
  "appearance.get",
  "workspace.getAgentsFrozen",
  "workspace.getAutomationPolicy",
  "tag.list",
  "change.list",
  "inbox.list",
  "node.graph",
  "memory.list",
  "journal.getConfig",
  "journal.listRange",
  "template.list",
]);

const MEM_TTL_MS: Record<string, number> = {
  "principal.whoami": Infinity,
  "node.list": 8_000,
  "node.getBatch": 10_000,
  "node.listRevisions": 10_000,
  "workspace.get": 30_000,
  "agent.list": 10_000,
  "agent.listTasks": 5_000,
  "inbox.summary": 8_000,
  "principal.list": 30_000,
  "space.list": 10_000,
  "appearance.get": 10_000,
  "tag.list": 5_000,
  "change.list": 8_000,
  "inbox.list": 5_000,
  "node.graph": 15_000,
  "memory.list": 8_000,
  "journal.getConfig": 10_000,
  "journal.listRange": 8_000,
};

type OpPartition = { scope: string; op: string };
const inFlight = new Map<string, OpPartition & { promise: Promise<unknown> }>();
const memCache = new Map<string, OpPartition & { data: unknown; expiresAt: number }>();
const invalidationListeners = new Set<(scope: string | null, ops: ReadonlySet<string>) => void>();

export function subscribeOpInvalidation(listener: (scope: string | null, ops: ReadonlySet<string>) => void) {
  invalidationListeners.add(listener);
  return () => { invalidationListeners.delete(listener); };
}
const writeListeners = new Set<(scope: string, op: string, data: unknown) => void>();

export function subscribeOpWrites(listener: (scope: string, op: string, data: unknown) => void) {
  writeListeners.add(listener);
  return () => { writeListeners.delete(listener); };
}

export let cacheEpoch = 0;
export let authEpoch = 0;
let sessionAbort = new AbortController();

async function readOfflineCache<T>(access: CacheAccess, name: string, body: unknown): Promise<T | null> {
  const cached = await getCachedOp<T>(access, name, body);
  if (access.signal.aborted) return null;
  if (cached !== null) notifyOfflineCacheHit(name);
  return cached;
}

export const OFFLINE_CACHE_HIT_EVENT = "syno:offline-cache-hit";
export const OFFLINE_CACHE_CLEARED_EVENT = "syno:offline-cache-cleared";

let lastServedFromCache = false;
let lastLiveNetworkAt = 0;

export function getLastLiveNetworkAt(): number {
  return lastLiveNetworkAt;
}

export function recordLiveNetworkActivity(now = Date.now()): void {
  lastLiveNetworkAt = now;
}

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

function invalidateAfterWrite(access: CacheAccess | null, scope: string, name: string, body: unknown): void {
  const opsToInvalidate = ["change.list"];
  const undo = name === "session.undo" || name === "change.undo";
  const tagRename = name === "tag.rename";
  const aclChange = /^(space|grant|proposal)\./.test(name) || name === "principal.setStatus";
  if (aclChange || /^(memory|node)\./.test(name) || tagRename || undo) {
    opsToInvalidate.push("memory.list");
  }
  if (/^(tag|node|record|space|memory)\./.test(name)) {
    opsToInvalidate.push("tag.list");
  }
  if (name.startsWith("node.")) {
    opsToInvalidate.push("node.list", "collection.query", "inbox.summary", "node.backlinks");
  } else if (name.startsWith("record.") || name.startsWith("collection.")) {
    opsToInvalidate.push("collection.query", "node.list", "inbox.summary");
  } else if (name.startsWith("space.")) {
    opsToInvalidate.push("space.list", "node.list", "inbox.summary");
  } else if (tagRename) {
    opsToInvalidate.push("node.get", "node.list", "space.list", "collection.query", "inbox.summary");
  } else if (name.startsWith("proposal.")) {
    opsToInvalidate.push("inbox.summary", "node.list", "collection.query", "proposal.list");
  } else if (name.startsWith("memory.")) {
    opsToInvalidate.push("inbox.summary");
    if (name === "memory.promoteToNode") opsToInvalidate.push("node.list", "node.backlinks");
  } else if (name === "template.instantiate" || name === "automation.run" || undo) {
    opsToInvalidate.push("node.list", "inbox.summary");
  } else if (name.startsWith("blockAcl.")) {
    opsToInvalidate.push("inbox.summary", "node.graph");
  } else if (name === "session.fail") {
    opsToInvalidate.push("inbox.summary");
  } else if (name.startsWith("comment.")) {
    opsToInvalidate.push("inbox.summary", "comment.list");
  } else if (name.startsWith("inbox.")) {
    opsToInvalidate.push("inbox.summary");
    if (name === "inbox.reverifyStale") opsToInvalidate.push("node.list");
  } else if (name === "agent.dispatchTask" || name === "agent.updateTask") {
    opsToInvalidate.push("agent.listTasks", "inbox.summary");
  } else if (name.startsWith("agent.") || name.startsWith("principal.")) {
    opsToInvalidate.push("agent.list", "principal.list");
    if (name === "agent.update") opsToInvalidate.push("agent.listTasks");
  } else if (name.startsWith("appearance.")) {
    opsToInvalidate.push("appearance.get");
  } else if (name.startsWith("grant.")) {
    opsToInvalidate.push("space.list", "principal.list", "node.get", "node.list", "agent.list", "agent.listTasks", "inbox.summary");
  } else if (name === "workspace.setAgentsFrozen") {
    opsToInvalidate.push("workspace.getAgentsFrozen");
  } else if (name === "workspace.setAutomationPolicy") {
    opsToInvalidate.push("workspace.getAutomationPolicy");
  }

  const journalDbMutation = name === "journal.initJournalDb" || name === "journal.migrateLegacy";
  if (journalDbMutation) opsToInvalidate.push("node.list", "collection.query", "tag.list");
  if (name === "journal.migrateLegacy") opsToInvalidate.push("node.get");
  if (journalDbMutation || ["journal.updateConfig", "journal.initTaskBoard", "journal.getOrCreate", "node.delete", "node.restore", "node.move",
    "node.updateTitle", "node.updateProps", "space.archive", "space.restore", "space.delete", "grant.create",
    "grant.revoke", "template.delete", "collection.updateSchema"].includes(name) || undo) {
    opsToInvalidate.push("journal.getConfig");
  }
  if (journalDbMutation || ["journal.getOrCreate", "journal.updateConfig", "record.create", "record.update", "record.delete",
    "node.updateDocument", "collection.updateSchema", "node.delete", "node.restore", "node.move", "node.updateTitle", "node.updateProps", "node.setBlocks",
    "node.patchBlocks", "node.restoreRevision", "space.archive", "space.restore", "space.delete", "grant.create",
    "grant.revoke"].includes(name) || name.startsWith("blockAcl.") || tagRename || undo) {
    opsToInvalidate.push("journal.listRange");
  }
  if (name === "journal.getOrCreate" || name === "journal.initTaskBoard") opsToInvalidate.push("node.list", "tag.list");
  if (name.startsWith("template.")) opsToInvalidate.push("template.list");

  const targets = extractTargetNodeIds(body);
  if (targets.length || opsToInvalidate.includes("node.list")) opsToInvalidate.push("node.getBatch");
  if (["node.setBlocks", "node.patchBlocks", "node.updateTitle", "node.createRevision", "node.restoreRevision",
    "node.delete", "node.restore", "space.archive", "space.restore", "space.delete", "grant.create", "grant.revoke",
    "principal.setStatus", "proposal.approve", "change.undo", "session.undo"].includes(name)) {
    opsToInvalidate.push("node.listRevisions");
  }
  if (["workspace.update", "space.archive", "space.restore", "space.delete", "principal.invite", "principal.setStatus"].includes(name)) {
    opsToInvalidate.push("workspace.get");
  }
  if (name === "principal.setStatus") opsToInvalidate.push("node.getBatch", "inbox.summary", "node.graph");
  if (opsToInvalidate.includes("inbox.summary")) opsToInvalidate.push("inbox.list");
  invalidateReadCaches(scope, access, opsToInvalidate, targets);
}

export function invalidateOpCache(token: string, ops: readonly string[]): void {
  invalidateReadCaches(getOpScopeKey(token), getCacheAccess(token) ?? restorePrincipal(token)?.access ?? null, ops);
}

function invalidateReadCaches(scope: string, access: CacheAccess | null, ops: readonly string[], targetIds: string[] = []): void {
  cacheEpoch += 1;
  const invalidated = new Set(ops);
  if (invalidated.has("node.list")) invalidated.add("node.graph");
  if (targetIds.length) invalidated.add("node.get");
  for (const cache of [memCache, inFlight]) {
    for (const [key, entry] of cache) {
      if (entry.scope === scope && invalidated.has(entry.op)) cache.delete(key);
    }
  }
  if (access) {
    void invalidateOps(access, ops);
    if (targetIds.length) {
      const keys = targetIds.flatMap((nodeId) => [
        makeCacheKey(access, "node.get", { nodeId, includeDoc: false }),
        makeCacheKey(access, "node.get", { nodeId, includeDoc: true }),
        makeCacheKey(access, "node.get", { nodeId }),
      ]);
      void deleteCachedKeys(access, keys);
    }
  }
  for (const listener of invalidationListeners) listener(scope, invalidated);
}

export function authHeaders(token: string): Record<string, string> {
  if (!token || token === "cookie") return {};
  return { authorization: `Bearer ${token}` };
}

export function getOpScopeKey(token: string): string {
  return JSON.stringify([authEpoch, token, token === "cookie" ? readCookieGeneration() : null]);
}

export function getOpKey(scope: string, name: string, body: unknown): string {
  return stableStringify([scope, name, name === "principal.whoami" ? {} : body ?? {}]);
}

export function callOp<T>(
  name: string,
  body: unknown,
  token: string,
  options?: { fresh: boolean },
): Promise<T> {
  const cacheable = CACHEABLE_READ_OPS.has(name);
  const dedupe = DEDUPE_READ_OPS.has(name);
  const fresh = options?.fresh && name !== "principal.whoami";
  const scope = getOpScopeKey(token);
  const access = getCacheAccess(token);
  const ttl = MEM_TTL_MS[name] ?? 0;
  const reqKey = dedupe ? getOpKey(scope, name, body) : "";

  if (dedupe && !fresh) {
    const existing = inFlight.get(reqKey);
    if (existing) return existing.promise as Promise<T>;
    const hit = memCache.get(reqKey);
    if (hit && hit.expiresAt > Date.now()) return Promise.resolve(hit.data as T);
    if (hit) memCache.delete(reqKey);
  }

  const epoch = cacheEpoch;
  const isCurrent = () => scope === getOpScopeKey(token);
  const readFallback = (): Promise<T | null> => {
    const scope = isCurrent() ? access ?? restorePrincipal(token)?.access : null;
    return scope ? readOfflineCache<T>(scope, name, body).then((data) => isCurrent() ? data : null) : Promise.resolve(null);
  };
  const run = async (): Promise<T> => {
    if (cacheable && globalThis.navigator?.onLine === false) {
      const cached = await readFallback();
      if (cached !== null) return cached;
    }

    try {
      const res = await fetch(`/api/ops/${name}`, {
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/json", ...authHeaders(token) },
        body: JSON.stringify(body),
      });
      if (res.status < 500 && isCurrent()) recordLiveNetworkActivity();

      if (!res.ok) {
        const raw = (await res.json().catch(() => null)) as { error?: ApiError } | null;
        const apiErr = raw?.error;
        if (!apiErr && (res.status === 500 || res.status === 502 || res.status === 503 || res.status === 504)) {
          if (cacheable) {
            const cached = await readFallback();
            if (cached !== null) return cached;
          }
          throw new SynoApiError("backend_unavailable", "后端服务暂不可用（请确认服务端已启动）", res.status);
        }
        throw new SynoApiError(apiErr?.code ?? "unknown", apiErr?.message ?? res.statusText, res.status, apiErr?.details);
      }

      const data = (await res.json()) as T;
      if (!isCurrent()) throw new SynoApiError("unauthorized", "登录状态已变更", 401);
      notifyNetworkLive();
      const currentAccess = access ?? getCacheAccess(token);
      const latest = inFlight.get(reqKey)?.promise === promise;
      if (latest && ttl > 0) {
        const now = Date.now();
        for (const [key, entry] of memCache) if (entry.expiresAt <= now) memCache.delete(key);
        memCache.set(reqKey, { scope, op: name, data, expiresAt: now + ttl });
      }
      if (latest && currentAccess && epoch === cacheEpoch && cacheable) void putCachedOp(currentAccess, name, body, data);
      if (res.headers.get("x-syno-op-mutated") === "1") {
        invalidateAfterWrite(currentAccess, scope, name, body);
        for (const listener of writeListeners) listener(scope, name, data);
      }
      return data;
    } catch (err) {
      if (cacheable && isNetworkFailure(err)) {
        const cached = await readFallback();
        if (cached !== null) return cached;
      }
      throw err;
    }
  };

  const promise = run();
  if (dedupe) {
    inFlight.set(reqKey, { scope, op: name, promise });
    const clear = () => {
      if (inFlight.get(reqKey)?.promise === promise) inFlight.delete(reqKey);
    };
    promise.then(clear, clear);
  }
  return promise;
}

/* ------------------------------ 主体缓存 ------------------------------ */

export interface PrincipalSelf {
  id: string;
  kind: "human" | "agent" | "service";
  handle: string;
  displayName: string;
  email?: string | null;
}

interface CachedPrincipal {
  token: string;
  self: PrincipalSelf;
  access: CacheAccess;
  cookieGeneration: string | null;
  verifiedOnline: boolean;
}

let principalCache: CachedPrincipal | null = null;
let principalPromise: { scope: string; promise: Promise<PrincipalSelf> } | null = null;

function currentPrincipal(token?: string): CachedPrincipal | null {
  const cached = principalCache;
  if (!cached || (token !== undefined && token !== cached.token)) return null;
  return cached.token !== "cookie" || cached.cookieGeneration === readCookieGeneration() ? cached : null;
}

function restorePrincipal(token: string): CachedPrincipal | null {
  const current = currentPrincipal(token);
  if (current) return current;
  const stored = readSession();
  const identity = stored?.identity;
  if (stored?.token !== token || !identity?.principal?.id || !identity.workspaceId) return null;
  const cookieGeneration = token === "cookie" ? readCookieGeneration() : null;
  if (token === "cookie" && (!cookieGeneration || identity.cookieGeneration !== cookieGeneration)) return null;
  principalCache = {
    token, self: identity.principal, cookieGeneration, verifiedOnline: false,
    access: { principalId: identity.principal.id, workspaceId: identity.workspaceId, signal: sessionAbort.signal },
  };
  return principalCache;
}

export function getCacheAccess(token?: string): CacheAccess | null {
  return currentPrincipal(token)?.access ?? null;
}

export function getCachedPrincipalSelf(token: string): PrincipalSelf | null {
  return (currentPrincipal(token) ?? (globalThis.navigator?.onLine === false ? restorePrincipal(token) : null))?.self ?? null;
}

/**
 * 当前 token 对应的主体 ID，进程内缓存一次。
 *
 * 用途：本地镜像的键要按主体隔离。每次切文档都多打一次 whoami 不划算，
 * 所以按 token 缓存；token 变了（重新登录/换账号）自然重新取。
 */
export async function getPrincipalId(token: string): Promise<string> {
  return (await getPrincipalSelf(token)).id;
}

/** 完整的自身主体信息。同一个 token 只打一次网络请求（并发调用共享同一在途 Promise）。 */
export function getPrincipalSelf(token: string): Promise<PrincipalSelf> {
  const cached = currentPrincipal(token);
  if (cached?.verifiedOnline) return Promise.resolve(cached.self);
  if (globalThis.navigator?.onLine === false) {
    const offline = restorePrincipal(token);
    if (offline) return Promise.resolve(offline.self);
  }
  const scope = getOpScopeKey(token);
  if (principalPromise?.scope === scope) return principalPromise.promise;
  const epoch = authEpoch;
  const cookieGeneration = token === "cookie" ? readCookieGeneration() : null;
  const promise = Promise.all([
    callOp<{ principal: PrincipalSelf }>("principal.whoami", {}, token),
    callOp<{ workspaceId: string }>("workspace.getAgentsFrozen", {}, token),
  ])
    .then(([{ principal }, { workspaceId }]) => {
      if (epoch !== authEpoch || (token === "cookie" && cookieGeneration !== readCookieGeneration()) ||
          !principal.id || !workspaceId) {
        throw new SynoApiError("unauthorized", "无法确认工作区登录身份", 401);
      }
      principalCache = {
        token, self: principal, cookieGeneration, verifiedOnline: true,
        access: { principalId: principal.id, workspaceId, signal: sessionAbort.signal },
      };
      if (readSession()?.token === token && (token !== "cookie" || cookieGeneration)) {
        const { id, kind, handle, displayName } = principal;
        writeSession({ token, identity: { workspaceId, principal: { id, kind, handle, displayName }, cookieGeneration: cookieGeneration ?? undefined } });
      }
      return principal;
    })
    .catch((error: unknown) => {
      if (epoch === authEpoch && (token !== "cookie" || cookieGeneration === readCookieGeneration())) {
        if (isNetworkFailure(error) || (error instanceof SynoApiError && error.code === "backend_unavailable")) {
          const offline = restorePrincipal(token);
          if (offline) return offline.self;
        } else if (error instanceof SynoApiError && [401, 403].includes(error.status) && readSession()?.token === token) {
          resetPrincipalCache();
        }
      }
      throw error;
    })
    .finally(() => {
      if (principalPromise?.promise === promise) principalPromise = null;
    });
  principalPromise = { scope, promise };
  return promise;
}

/** 退出登录时调用，避免下一个账号复用上一个账号的缓存键与离线缓存 */
export function resetPrincipalCache(): void {
  const session = readSession();
  if (session?.identity) writeSession({ token: session.token });
  principalCache = null;
  principalPromise = null;
  memCache.clear();
  inFlight.clear();
  cacheEpoch += 1;
  authEpoch += 1;
  sessionAbort.abort();
  sessionAbort = new AbortController();
  lastServedFromCache = false;
  lastLiveNetworkAt = 0;
  for (const listener of invalidationListeners) listener(null, new Set());
}
