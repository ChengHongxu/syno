import { SynoApiError } from "./api.ts";
import {
  CAPTURE_INBOX_PROP,
  CAPTURE_INBOX_TITLE,
  CAPTURE_KIND_LABEL,
  buildCaptureBlocks,
} from "../capture/capture-blocks.ts";

import {
  isLikelyNetworkError,
  listOfflineQueue,
  offlineQueueRetryAt,
  removeOfflineItem,
  updateOfflineItem,
  type StorageLike,
} from "./offline-queue.ts";

export type QueueCallOp = <T>(name: string, body: unknown, token: string) => Promise<T>;

export interface FlushOfflineResult {
  syncedCount: number;
  conflictCount: number;
  syncedNodeIds: string[];
  stoppedOffline: boolean;
}

const completedWrites = new Map<string, Set<string>>();
const inflightFlush = new Map<string, Promise<FlushOfflineResult>>();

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

function pushUnique(arr: string[], id: string | null | undefined): void {
  if (id && !arr.includes(id)) arr.push(id);
}

interface FlushOptions {
  principalId: string;
  token: string;
  callOpFn: QueueCallOp;
  storage?: StorageLike;
  force?: boolean;
  signal?: AbortSignal;
}

export async function tryFlushOfflineQueue(opts: FlushOptions): Promise<FlushOfflineResult | null> {
  const locks = globalThis.navigator?.locks;
  if (!locks?.request) return flushOfflineQueue(opts);
  return await locks.request("syno-offline-queue-flush", { ifAvailable: true }, (lock) =>
    lock ? flushOfflineQueue(opts) : null,
  );
}

export async function flushOfflineQueue(opts: FlushOptions): Promise<FlushOfflineResult> {
  const key = opts.principalId;
  const running = inflightFlush.get(key);
  if (running) return running;

  const task = (async (): Promise<FlushOfflineResult> => {
    const snapshot = listOfflineQueue(key, opts.storage);
    const completed = completedWrites.get(key) ?? new Set<string>();
    const syncedNodeIds: string[] = [];
    let syncedCount = 0;
    let conflictCount = 0;
    let stoppedOffline = false;

    for (let idx = 0; idx < snapshot.length; idx++) {
      const item = snapshot[idx]!;
      if (opts.signal?.aborted) break;
      if (completed.has(item.id)) {
        removeOfflineItem(key, item.id, opts.storage);
        completed.delete(item.id);
        if (!completed.size) completedWrites.delete(key);
        continue;
      }
      if (item.status !== "pending") continue;
      if (!opts.force && offlineQueueRetryAt([item]) > Date.now()) break;
      if (typeof navigator !== "undefined" && navigator.onLine === false) {
        stoppedOffline = true;
        break;
      }

      // 防御性去重：若存储中存在同一节点的连续 pending 标题修改（例如多标签写入），跳过旧项直接发最新值
      if (item.kind === "update_title") {
        const nextItem = snapshot[idx + 1];
        if (
          nextItem &&
          nextItem.status === "pending" &&
          nextItem.kind === "update_title" &&
          nextItem.nodeId === item.nodeId
        ) {
          removeOfflineItem(key, item.id, opts.storage);
          continue;
        }
      }

      const call: QueueCallOp = (name, body, token) => {
        opts.signal?.throwIfAborted();
        return opts.callOpFn(name, body, token);
      };
      try {
        if (item.kind === "capture") {
          const blocks = buildCaptureBlocks(
            {
              kind: item.captureKind,
              text: item.text,
              tags: item.tags,
              sourceUrl: item.sourceUrl,
              sourceTitle: item.sourceTitle,
            },
            new Date(item.createdAt),
          );
          const patches = blocks.map((block) => ({ op: "insert", block }));
          const rationale = `离线快速捕获同步：${CAPTURE_KIND_LABEL[item.captureKind]}`;
          const append = { patches, rationale, ...(item.tags?.length ? { captureTags: item.tags } : {}) };

          let targetId = item.preferredInboxId;
          let patched = false;
          if (targetId) {
            try {
              await call("node.patchBlocks", { nodeId: targetId, ...append }, opts.token);
              patched = true;
            } catch (patchErr) {
              if (!isNotFoundApiError(patchErr)) throw patchErr;
              targetId = null;
            }
          }
          if (!patched) {
            const discovered = await findSpaceInbox(call, item.spaceId, opts.token);
            if (discovered) {
              await call("node.patchBlocks", { nodeId: discovered, ...append }, opts.token);
              targetId = discovered;
            } else {
              const created = await call<{ node: { id: string } }>(
                "node.create",
                {
                  spaceId: item.spaceId,
                  type: "doc",
                  title: CAPTURE_INBOX_TITLE,
                  props: { [CAPTURE_INBOX_PROP]: true },
                  ...(item.tags?.length ? { tags: item.tags } : {}),
                  blocks,
                },
                opts.token,
              );
              targetId = created.node.id;
            }
          }
          pushUnique(syncedNodeIds, targetId);
        } else if (item.kind === "create_doc") {
          const created = await call<{ node: { id: string } }>(
            "node.create",
            {
              spaceId: item.spaceId,
              ...(item.parentId ? { parentId: item.parentId } : {}),
              type: "doc",
              title: item.title,
            },
            opts.token,
          );
          pushUnique(syncedNodeIds, created.node.id);
        } else if (item.kind === "update_title") {
          await call(
            "node.updateTitle",
            { nodeId: item.nodeId, title: item.title },
            opts.token,
          );
          pushUnique(syncedNodeIds, item.nodeId);
        } else if (item.kind === "update_record") {
          await call(
            "record.update",
            { recordId: item.recordId, values: item.values },
            opts.token,
          );
          pushUnique(syncedNodeIds, item.recordId);
        } else if (item.kind === "create_comment") {
          const bodyPayload: Record<string, unknown> = {
            nodeId: item.nodeId,
            body: item.body,
          };
          if (item.parentId) bodyPayload.parentId = item.parentId;
          if (item.blockId) bodyPayload.blockId = item.blockId;
          if (item.quote) bodyPayload.quote = item.quote;
          await call("comment.create", bodyPayload, opts.token);
          pushUnique(syncedNodeIds, item.nodeId);
        }

      } catch (err) {
        if (opts.signal?.aborted) break;
        if (isLikelyNetworkError(err)) {
          const retryCount = opts.force ? 1 : (item.retryCount ?? 0) + 1;
          updateOfflineItem(key, item.id, {
            retryCount,
            nextRetryAt: Date.now() + Math.min(2 ** (retryCount - 1) * 5_000, 5 * 60_000),
            lastError: err instanceof Error ? err.message : String(err),
          }, opts.storage);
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
        continue;
      }
      try {
        removeOfflineItem(key, item.id, opts.storage);
      } catch (error) {
        completed.add(item.id);
        completedWrites.set(key, completed);
        throw error;
      }
      syncedCount += 1;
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
