import { SynoApiError } from "./api.ts";
import {
  CAPTURE_INBOX_PROP,
  CAPTURE_INBOX_TITLE,
  CAPTURE_KIND_LABEL,
  buildCaptureBlocks,
  type CaptureKind,
} from "../capture/capture-blocks.ts";

export type OfflineQueueStatus = "pending" | "syncing" | "conflict";

export interface OfflineCaptureItem {
  id: string;
  kind: "capture";
  spaceId: string;
  preferredInboxId: string | null;
  captureKind: CaptureKind;
  text: string;
  sourceUrl?: string;
  sourceTitle?: string;
  createdAt: string;
  status: OfflineQueueStatus;
  lastError?: string;
}

export interface OfflineCreateDocItem {
  id: string;
  kind: "create_doc";
  spaceId: string;
  parentId: string | null;
  title: string;
  createdAt: string;
  status: OfflineQueueStatus;
  lastError?: string;
}

export type OfflineQueueItem = OfflineCaptureItem | OfflineCreateDocItem;

export type EnqueueOfflineInput =
  | Omit<OfflineCaptureItem, "id" | "createdAt" | "status" | "lastError">
  | Omit<OfflineCreateDocItem, "id" | "createdAt" | "status" | "lastError">;

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export type QueueCallOp = <T>(name: string, body: unknown, token: string) => Promise<T>;

export interface FlushOfflineResult {
  syncedCount: number;
  conflictCount: number;
  syncedNodeIds: string[];
  stoppedOffline: boolean;
}

const KEY_PREFIX = "syno:offline-queue:";
const LAST_PRINCIPAL_KEY = "syno:offline-queue:last-principal";
const listeners = new Set<() => void>();
const inflightFlush = new Map<string, Promise<FlushOfflineResult>>();

function resolveStorage(explicit?: StorageLike): StorageLike | null {
  if (explicit) return explicit;
  try {
    return typeof globalThis.localStorage !== "undefined" ? globalThis.localStorage : null;
  } catch {
    return null;
  }
}

export function queueStorageKey(principalId: string): string {
  return `${KEY_PREFIX}${principalId || "anon"}`;
}

export function getRememberedPrincipalId(explicitStorage?: StorageLike): string {
  const storage = resolveStorage(explicitStorage);
  if (!storage) return "anon";
  try {
    return storage.getItem(LAST_PRINCIPAL_KEY) || "anon";
  } catch {
    return "anon";
  }
}

export function rememberPrincipalId(principalId: string, explicitStorage?: StorageLike): void {
  const storage = resolveStorage(explicitStorage);
  if (!storage || !principalId) return;
  try {
    storage.setItem(LAST_PRINCIPAL_KEY, principalId);
  } catch {
    /* ignore */
  }
}

function notify(): void {
  for (const fn of listeners) {
    try {
      fn();
    } catch {
      /* ignore subscriber errors */
    }
  }
}

function makeQueueId(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return globalThis.crypto.randomUUID();
  }
  return `oq-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function saveQueue(principalId: string, items: OfflineQueueItem[], storage?: StorageLike): void {
  const s = resolveStorage(storage);
  if (!s) return;
  try {
    if (items.length === 0) {
      s.removeItem(queueStorageKey(principalId));
    } else {
      s.setItem(queueStorageKey(principalId), JSON.stringify(items));
    }
  } catch {
    /* quota/private mode fallback */
  }
  notify();
}

export function listOfflineQueue(principalId: string, storage?: StorageLike): OfflineQueueItem[] {
  const s = resolveStorage(storage);
  if (!s) return [];
  try {
    const raw = s.getItem(queueStorageKey(principalId));
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const valid: OfflineQueueItem[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object") continue;
      const obj = item as Record<string, unknown>;
      if (typeof obj.id !== "string" || typeof obj.spaceId !== "string" || typeof obj.createdAt !== "string") {
        continue;
      }
      const status: OfflineQueueStatus =
        obj.status === "conflict" ? "conflict" : "pending";
      if (obj.kind === "capture" && typeof obj.text === "string") {
        valid.push({
          id: obj.id,
          kind: "capture",
          spaceId: obj.spaceId,
          preferredInboxId: typeof obj.preferredInboxId === "string" ? obj.preferredInboxId : null,
          captureKind: obj.captureKind === "todo" || obj.captureKind === "quote" ? obj.captureKind : "note",
          text: obj.text,
          sourceUrl: typeof obj.sourceUrl === "string" ? obj.sourceUrl : undefined,
          sourceTitle: typeof obj.sourceTitle === "string" ? obj.sourceTitle : undefined,
          createdAt: obj.createdAt,
          status,
          lastError: typeof obj.lastError === "string" ? obj.lastError : undefined,
        });
      } else if (obj.kind === "create_doc") {
        valid.push({
          id: obj.id,
          kind: "create_doc",
          spaceId: obj.spaceId,
          parentId: typeof obj.parentId === "string" ? obj.parentId : null,
          title: typeof obj.title === "string" ? obj.title : "",
          createdAt: obj.createdAt,
          status,
          lastError: typeof obj.lastError === "string" ? obj.lastError : undefined,
        });
      }
    }
    return valid;
  } catch {
    return [];
  }
}

export function enqueueOfflineItem(
  principalId: string,
  input: EnqueueOfflineInput,
  storage?: StorageLike,
): OfflineQueueItem {
  const existing = listOfflineQueue(principalId, storage);
  const item: OfflineQueueItem = {
    ...input,
    id: makeQueueId(),
    createdAt: new Date().toISOString(),
    status: "pending",
  } as OfflineQueueItem;
  saveQueue(principalId, [...existing, item], storage);
  return item;
}

export function updateOfflineItem(
  principalId: string,
  id: string,
  patch: Partial<Pick<OfflineQueueItem, "status" | "lastError">>,
  storage?: StorageLike,
): void {
  const existing = listOfflineQueue(principalId, storage);
  let changed = false;
  const next = existing.map((item) => {
    if (item.id !== id) return item;
    changed = true;
    return { ...item, ...patch };
  });
  if (changed) saveQueue(principalId, next, storage);
}

export function removeOfflineItem(principalId: string, id: string, storage?: StorageLike): void {
  const existing = listOfflineQueue(principalId, storage);
  const next = existing.filter((item) => item.id !== id);
  if (next.length !== existing.length) {
    saveQueue(principalId, next, storage);
  }
}

export function retryConflictItems(principalId: string, storage?: StorageLike): number {
  const existing = listOfflineQueue(principalId, storage);
  let retried = 0;
  const next = existing.map((item) => {
    if (item.status !== "conflict") return item;
    retried += 1;
    const { lastError: _dropped, ...rest } = item;
    return { ...rest, status: "pending" as const };
  });
  if (retried > 0) saveQueue(principalId, next, storage);
  return retried;
}

export function subscribeOfflineQueue(cb: () => void): () => void {
  listeners.add(cb);
  const onStorage = (e: StorageEvent) => {
    if (!e.key || e.key.startsWith(KEY_PREFIX)) cb();
  };
  if (typeof window !== "undefined") {
    window.addEventListener("storage", onStorage);
  }
  return () => {
    listeners.delete(cb);
    if (typeof window !== "undefined") {
      window.removeEventListener("storage", onStorage);
    }
  };
}

export function isLikelyNetworkError(err: unknown): boolean {
  if (err instanceof SynoApiError) return false;
  if (err && typeof err === "object" && "status" in err && typeof (err as { status: unknown }).status === "number") {
    return false;
  }
  if (err instanceof TypeError) return true;
  if (err instanceof Error) {
    return /network|fetch|offline|failed to fetch|load failed|connection|timeout|err_internet/i.test(err.message);
  }
  return false;
}

async function findSpaceInbox(
  callOpFn: QueueCallOp,
  spaceId: string,
  token: string,
): Promise<string | null> {
  let after: { sortKey: string; id: string } | undefined;
  for (let i = 0; i < 20; i++) {
    const page = await callOpFn<{
      nodes: Array<{ id: string; type?: string; props?: Record<string, unknown> }>;
      nextCursor: { sortKey: string; id: string } | null;
    }>("node.list", { spaceId, limit: 200, after, excludeTypes: ["record"] }, token);
    const hit = page.nodes.find((n) => n.type === "doc" && n.props?.[CAPTURE_INBOX_PROP] === true);
    if (hit) return hit.id;
    if (!page.nextCursor) break;
    after = page.nextCursor;
  }
  return null;
}

function isNotFoundApiError(err: unknown): boolean {
  if (err instanceof SynoApiError) {
    return err.status === 404 || err.code === "not_found";
  }
  if (err && typeof err === "object") {
    const rec = err as { status?: unknown; code?: unknown };
    return rec.status === 404 || rec.code === "not_found";
  }
  return false;
}

export async function flushOfflineQueue(opts: {
  principalId: string;
  token: string;
  callOpFn: QueueCallOp;
  storage?: StorageLike;
}): Promise<FlushOfflineResult> {
  const key = opts.principalId || "anon";
  const running = inflightFlush.get(key);
  if (running) return running;

  const task = (async (): Promise<FlushOfflineResult> => {
    const snapshot = listOfflineQueue(key, opts.storage);
    const syncedNodeIds: string[] = [];
    let syncedCount = 0;
    let conflictCount = 0;
    let stoppedOffline = false;

    for (const item of snapshot) {
      if (item.status !== "pending") continue;
      if (typeof navigator !== "undefined" && navigator.onLine === false) {
        stoppedOffline = true;
        break;
      }

      try {
        if (item.kind === "capture") {
          const blocks = buildCaptureBlocks(
            {
              kind: item.captureKind,
              text: item.text,
              sourceUrl: item.sourceUrl,
              sourceTitle: item.sourceTitle,
            },
            new Date(item.createdAt),
          );
          const patches = blocks.map((block) => ({ op: "insert", block }));
          const rationale = `离线快速捕获同步：${CAPTURE_KIND_LABEL[item.captureKind]}`;

          let targetId = item.preferredInboxId;
          let patched = false;
          if (targetId) {
            try {
              await opts.callOpFn("node.patchBlocks", { nodeId: targetId, patches, rationale }, opts.token);
              patched = true;
            } catch (patchErr) {
              if (!isNotFoundApiError(patchErr)) throw patchErr;
              targetId = null;
            }
          }
          if (!patched) {
            const discovered = await findSpaceInbox(opts.callOpFn, item.spaceId, opts.token);
            if (discovered) {
              await opts.callOpFn("node.patchBlocks", { nodeId: discovered, patches, rationale }, opts.token);
              targetId = discovered;
            } else {
              const created = await opts.callOpFn<{ node: { id: string } }>(
                "node.create",
                {
                  spaceId: item.spaceId,
                  type: "doc",
                  title: CAPTURE_INBOX_TITLE,
                  props: { [CAPTURE_INBOX_PROP]: true },
                  blocks,
                },
                opts.token,
              );
              targetId = created.node.id;
            }
          }
          if (targetId && !syncedNodeIds.includes(targetId)) syncedNodeIds.push(targetId);
        } else {
          const created = await opts.callOpFn<{ node: { id: string } }>(
            "node.create",
            {
              spaceId: item.spaceId,
              ...(item.parentId ? { parentId: item.parentId } : {}),
              type: "doc",
              title: item.title,
            },
            opts.token,
          );
          syncedNodeIds.push(created.node.id);
        }

        removeOfflineItem(key, item.id, opts.storage);
        syncedCount += 1;
      } catch (err) {
        if (isLikelyNetworkError(err)) {
          stoppedOffline = true;
          break;
        }
        conflictCount += 1;
        updateOfflineItem(
          key,
          item.id,
          {
            status: "conflict",
            lastError: err instanceof Error ? err.message : String(err),
          },
          opts.storage,
        );
      }
    }

    return { syncedCount, conflictCount, syncedNodeIds, stoppedOffline };
  })();

  inflightFlush.set(key, task);
  try {
    return await task;
  } finally {
    inflightFlush.delete(key);
  }
}
