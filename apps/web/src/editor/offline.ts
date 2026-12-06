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
import { IndexeddbPersistence } from "y-indexeddb";
import * as Y from "yjs";

const PREFIX = "syno";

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
  // clearData 是实例方法：需要一个绑定到目标 Doc 的实例才能清掉那个库
  const scratch = new IndexeddbPersistence(localMirrorKey(principalId, nodeId), new Y.Doc());
  await scratch.clearData();
  scratch.destroy();
}
