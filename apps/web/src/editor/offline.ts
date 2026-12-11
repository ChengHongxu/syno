/**
 * 本地镜像：把 Y.Doc 增量写进 IndexedDB。
 *
 * 目的只有一个 —— 断网时编辑不丢。它不是第二份真相：
 * 服务端仍按节流把 Y.Doc 投影回块树，本地副本只负责在重连之前
 * 兜住还没送出去的增量。
 *
 * 三条边界：
 * 1. 按主体隔离。键里带 principalId，同一浏览器上换账号看不到
 *    上一个账号的缓存。ULID 不可猜，但这不能代替隔离。
 * 2. 只存 Yjs 更新，不存块树。块树的真相只能在服务端产生，
 *    本地再存一份必然分叉。
 * 3. 可能「复活」已删内容。若服务端的协作二进制丢失后从块树重新播种，
 *    本地副本里的旧增量会在重连时合并回去。这是 Yjs 的合并语义，
 *    不是 bug；需要彻底清空时调 clearLocalMirror。
 */
import { clearDocument, IndexeddbPersistence } from "y-indexeddb";
import { FRAGMENT } from "@syno/editor";
import * as Y from "yjs";

const PREFIX = "syno";
const HOT_CACHE_MAX_DOCS = 12;
const HOT_CACHE_MAX_BYTES = 1_500_000;

/**
 * 内存热缓存（按 principalId/nodeId 隔离，最多 12 篇）：
 * 同标签页切回近期访问过的文档时，同步把最新 Yjs 状态写进 Y.Doc，
 * 做到首帧即出内容且 WS SyncStep1 直接带完整状态向量（0 字节重复收发）。
 */
const hotYDocCache = new Map<string, Uint8Array>();

export function getHotYDocState(principalId: string, nodeId: string): Uint8Array | null {
  const key = localMirrorKey(principalId, nodeId);
  const hit = hotYDocCache.get(key);
  if (!hit) return null;
  hotYDocCache.delete(key);
  hotYDocCache.set(key, hit);
  return hit;
}

export function setHotYDocState(principalId: string, nodeId: string, ydoc: Y.Doc): void {
  if (!principalId || principalId === "anon") return;
  try {
    if (ydoc.getXmlFragment(FRAGMENT).length === 0) return;
    const encoded = Y.encodeStateAsUpdate(ydoc);
    if (encoded.byteLength === 0 || encoded.byteLength > HOT_CACHE_MAX_BYTES) return;
    const key = localMirrorKey(principalId, nodeId);
    hotYDocCache.delete(key);
    hotYDocCache.set(key, encoded);
    while (hotYDocCache.size > HOT_CACHE_MAX_DOCS) {
      const oldest = hotYDocCache.keys().next().value;
      if (oldest === undefined) break;
      hotYDocCache.delete(oldest);
    }
  } catch {
    // 忽略序列化异常，绝不影响编辑
  }
}

export function clearHotYDocStates(): void {
  hotYDocCache.clear();
}

/** 本地镜像的数据库名。主体 + 节点，两者都不可跨用。 */
export function localMirrorKey(principalId: string, nodeId: string): string {
  return `${PREFIX}/${principalId}/${nodeId}`;
}

export interface LocalMirror {
  persistence: IndexeddbPersistence | null;
  /** 本地副本已载入（不代表与服务端一致，只代表可以开始编辑） */
  whenSynced: Promise<void>;
  destroy(): void;
}

const LOCAL_MIRROR_SYNC_TIMEOUT_MS = 2500;

/**
 * 打开一篇文档的本地镜像。
 * whenSynced 之后，Y.Doc 已经带上本地残留的增量，可以安全地
 * 让 Hocuspocus 的远端状态合并进来 —— 两边都是增量，不会互相覆盖。
 *
 * 若浏览器禁用 IndexedDB（隐私模式/配额满/异常损坏）或持久层长期卡死，
 * 必须在超时后自动降级放行，绝不阻塞编辑器启动。
 */
export function openLocalMirror(principalId: string, nodeId: string, ydoc: Y.Doc): LocalMirror {
  let persistence: IndexeddbPersistence | null = null;
  try {
    persistence = new IndexeddbPersistence(localMirrorKey(principalId, nodeId), ydoc);
  } catch {
    return {
      persistence: null,
      whenSynced: Promise.resolve(),
      destroy() {},
    };
  }

  let settled = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const whenSynced = new Promise<void>((resolve) => {
    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      resolve();
    };
    persistence!.once("synced", finish);
    timer = setTimeout(finish, LOCAL_MIRROR_SYNC_TIMEOUT_MS);
  });

  return {
    persistence,
    whenSynced,
    destroy() {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      // destroy 会断开 IndexedDB 连接并停止后续写入；已写入的增量保留
      try {
        persistence?.destroy();
      } catch {
        // 忽略关闭期 IndexedDB 异常
      }
    },
  };
}

/**
 * 抹掉一篇文档的本地副本。仅在「本地缓存明显坏了」时使用：
 * 删库之后必须重新从服务端加载，否则下一次编辑会把旧增量写回去。
 */
export async function clearLocalMirror(principalId: string, nodeId: string): Promise<void> {
  hotYDocCache.delete(localMirrorKey(principalId, nodeId));
  if (typeof indexedDB !== "undefined") await clearDocument(localMirrorKey(principalId, nodeId));
}

/** Hocuspocus also uses its generic permission-denied fallback for loading errors. */
export function isCollabAccessDenied(reason: string): boolean {
  const code = reason.trim().toLowerCase();
  if (/^syno:doc-load-error(?:$|[:\s])/.test(code)) return false;
  if (code === "syno:acl-denied" || code === "syno:auth-denied") return true;
  return /\b(?:forbidden|unauthori[sz]ed|access (?:denied|revoked)|invalid (?:credentials?|token))\b|无权|权限不足|权限已撤销|凭据|需要 viewer 权限|受限块.*块级隐私/i.test(reason);
}
