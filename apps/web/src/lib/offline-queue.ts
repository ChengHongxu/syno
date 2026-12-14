import { SynoApiError } from "./api.ts";
import type { CaptureKind } from "../capture/capture-blocks.ts";

export type OfflineQueueStatus = "pending" | "conflict";

interface QueueEntry {
  id: string;
  createdAt: string;
  status: OfflineQueueStatus;
  lastError?: string;
  retryCount?: number;
  nextRetryAt?: number;
}

export interface OfflineCaptureItem extends QueueEntry {
  kind: "capture";
  spaceId: string;
  preferredInboxId: string | null;
  captureKind: CaptureKind;
  text: string;
  tags?: string[];
  sourceUrl?: string;
  sourceTitle?: string;
}

export interface OfflineCreateDocItem extends QueueEntry {
  kind: "create_doc";
  spaceId: string;
  parentId: string | null;
  title: string;
}

export interface OfflineUpdateTitleItem extends QueueEntry {
  kind: "update_title";
  spaceId?: string;
  nodeId: string;
  title: string;
}

export interface OfflineUpdateRecordItem extends QueueEntry {
  kind: "update_record";
  spaceId?: string;
  recordId: string;
  values: Record<string, unknown>;
}

export interface OfflineCreateCommentItem extends QueueEntry {
  kind: "create_comment";
  spaceId?: string;
  nodeId: string;
  body: string;
  parentId?: string | null;
  blockId?: string | null;
  quote?: string | null;
}

export type OfflineQueueItem =
  | OfflineCaptureItem
  | OfflineCreateDocItem
  | OfflineUpdateTitleItem
  | OfflineUpdateRecordItem
  | OfflineCreateCommentItem;

export type EnqueueOfflineInput =
  | Omit<OfflineCaptureItem, keyof QueueEntry>
  | Omit<OfflineCreateDocItem, keyof QueueEntry>
  | Omit<OfflineUpdateTitleItem, keyof QueueEntry>
  | Omit<OfflineUpdateRecordItem, keyof QueueEntry>
  | Omit<OfflineCreateCommentItem, keyof QueueEntry>;

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

const KEY_PREFIX = "syno:offline-queue:";
const MAX_AUTO_RETRIES = 6;
const listeners = new Set<() => void>();

function resolveStorage(explicit?: StorageLike): StorageLike | null {
  if (explicit) return explicit;
  try {
    return typeof globalThis.localStorage !== "undefined" ? globalThis.localStorage : null;
  } catch {
    return null;
  }
}

export function queueStorageKey(principalId: string): string {
  return `${KEY_PREFIX}${principalId}`;
}

export class OfflineQueueStorageError extends Error {
  constructor(cause?: unknown) {
    super("无法保存本地离线队列，请检查浏览器存储空间或权限", { cause });
  }
}

export function offlineQueueRetryAt(items: readonly OfflineQueueItem[]): number {
  const next = items.find((item) => item.status === "pending");
  if (!next || (next.retryCount ?? 0) >= MAX_AUTO_RETRIES) return Infinity;
  return next.nextRetryAt ?? 0;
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
  if (!s) throw new OfflineQueueStorageError();
  try {
    if (items.length === 0) {
      s.removeItem(queueStorageKey(principalId));
    } else {
      s.setItem(queueStorageKey(principalId), JSON.stringify(items));
    }
  } catch (error) {
    throw new OfflineQueueStorageError(error);
  }
  notify();
}

export function formatOfflineQueueItemLabel(item: OfflineQueueItem): string {
  switch (item.kind) {
    case "capture":
      return `速记「${item.text.slice(0, 24)}」`;
    case "create_doc":
      return `新建文档「${item.title || "未命名"}」`;
    case "update_title":
      return `修改标题「${item.title || "未命名"}」`;
    case "update_record":
      return `更新记录（${Object.keys(item.values).length} 项）`;
    case "create_comment":
      return `发表评论「${item.body.slice(0, 24)}」`;
  }
}

export function listOfflineQueue(principalId: string, storage?: StorageLike): OfflineQueueItem[] {
  if (!principalId) return [];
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
      if (typeof obj.id !== "string" || typeof obj.createdAt !== "string") {
        continue;
      }
      const status: OfflineQueueStatus =
        obj.status === "conflict" ? "conflict" : "pending";
      const lastError = typeof obj.lastError === "string" ? obj.lastError : undefined;
      const retryCount = typeof obj.retryCount === "number" && Number.isInteger(obj.retryCount) ? obj.retryCount : undefined;
      const nextRetryAt = typeof obj.nextRetryAt === "number" && Number.isFinite(obj.nextRetryAt) ? obj.nextRetryAt : undefined;
      const entry = { id: obj.id, createdAt: obj.createdAt, status, lastError, retryCount, nextRetryAt };
      const optSpaceId = typeof obj.spaceId === "string" ? obj.spaceId : undefined;

      if (obj.kind === "capture" && typeof obj.spaceId === "string" && typeof obj.text === "string") {
        valid.push({
          ...entry,
          kind: "capture",
          spaceId: obj.spaceId,
          preferredInboxId: typeof obj.preferredInboxId === "string" ? obj.preferredInboxId : null,
          captureKind: obj.captureKind === "todo" || obj.captureKind === "quote" ? obj.captureKind : "note",
          text: obj.text,
          tags: Array.isArray(obj.tags) ? obj.tags.filter((tag): tag is string => typeof tag === "string") : undefined,
          sourceUrl: typeof obj.sourceUrl === "string" ? obj.sourceUrl : undefined,
          sourceTitle: typeof obj.sourceTitle === "string" ? obj.sourceTitle : undefined,
        });
      } else if (obj.kind === "create_doc" && typeof obj.spaceId === "string") {
        valid.push({
          ...entry,
          kind: "create_doc",
          spaceId: obj.spaceId,
          parentId: typeof obj.parentId === "string" ? obj.parentId : null,
          title: typeof obj.title === "string" ? obj.title : "",
        });
      } else if (obj.kind === "update_title" && typeof obj.nodeId === "string" && typeof obj.title === "string") {
        valid.push({
          ...entry,
          kind: "update_title",
          spaceId: optSpaceId,
          nodeId: obj.nodeId,
          title: obj.title,
        });
      } else if (
        obj.kind === "update_record" &&
        typeof obj.recordId === "string" &&
        obj.values &&
        typeof obj.values === "object" &&
        !Array.isArray(obj.values)
      ) {
        valid.push({
          ...entry,
          kind: "update_record",
          spaceId: optSpaceId,
          recordId: obj.recordId,
          values: obj.values as Record<string, unknown>,
        });
      } else if (
        obj.kind === "create_comment" &&
        typeof obj.nodeId === "string" &&
        typeof obj.body === "string"
      ) {
        valid.push({
          ...entry,
          kind: "create_comment",
          spaceId: optSpaceId,
          nodeId: obj.nodeId,
          body: obj.body,
          parentId: typeof obj.parentId === "string" ? obj.parentId : obj.parentId === null ? null : undefined,
          blockId: typeof obj.blockId === "string" ? obj.blockId : obj.blockId === null ? null : undefined,
          quote: typeof obj.quote === "string" ? obj.quote : obj.quote === null ? null : undefined,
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
  if (!principalId || principalId === "anon") throw new Error("请先确认登录身份，再保存离线操作");
  const existing = listOfflineQueue(principalId, storage);
  const nowIso = new Date().toISOString();

  // 合并同一节点的连续 pending 标题修改，避免离线期间多次键入产生冗余重放
  if (input.kind === "update_title" && existing.length > 0) {
    const last = existing[existing.length - 1]!;
    if (last.kind === "update_title" && last.status === "pending" && last.nodeId === input.nodeId) {
      const merged: OfflineUpdateTitleItem = {
        ...last,
        id: makeQueueId(),
        nextRetryAt: undefined,
        retryCount: undefined,
        lastError: undefined,
        title: input.title,
        spaceId: input.spaceId ?? last.spaceId,
        createdAt: nowIso,
      };
      saveQueue(principalId, [...existing.slice(0, -1), merged], storage);
      return merged;
    }
  }

  const item: OfflineQueueItem = {
    ...input,
    id: makeQueueId(),
    createdAt: nowIso,
    status: "pending",
  } as OfflineQueueItem;
  saveQueue(principalId, [...existing, item], storage);
  return item;
}

export function updateOfflineItem(
  principalId: string,
  id: string,
  patch: Partial<Omit<QueueEntry, "id" | "createdAt">>,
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
    return { ...rest, status: "pending" as const, retryCount: undefined, nextRetryAt: undefined };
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
  if (err instanceof SynoApiError) return err.code === "backend_unavailable" || [502, 503, 504].includes(err.status);
  if (err && typeof err === "object" && "status" in err && typeof (err as { status: unknown }).status === "number") {
    return false;
  }
  if (err instanceof TypeError) return true;
  if (err instanceof Error) {
    return /network|fetch|offline|failed to fetch|load failed|connection|timeout|err_internet/i.test(err.message);
  }
  return false;
}
