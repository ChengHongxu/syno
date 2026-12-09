/**
 * lib/idb-cache.ts — 只读 RPC 响应与文档元信息的 IndexedDB 持久化缓存（L2）。
 *
 * - 数据库：`syno-rpc-cache`，对象仓库：`ops`（主键 `key = `${opName}:${stableKey}``，索引 `ts`）
 * - LRU 容量上限：500 条（超限时按 `ts` 升序淘汰最旧条目）
 * - 零第三方依赖，仅使用原生 IndexedDB API
 * - SSR / Node 测试 / 隐私模式禁用 IndexedDB 时全部静默降级为 noop
 */

const DB_NAME = "syno-rpc-cache";
const DB_VERSION = 1;
const STORE_NAME = "ops";
const MAX_ENTRIES = 500;
const PRUNE_TARGET = 450;
const TOUCH_INTERVAL_MS = 60_000;

interface CacheRecord {
  key: string;
  data: unknown;
  ts: number;
}

let dbPromise: Promise<IDBDatabase | null> | null = null;

/** 确定性序列化：对象键按字典序排列，忽略 undefined 字段，确保等价载荷命中同一缓存键 */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => (v === undefined ? "null" : stableStringify(v))).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  const parts: string[] = [];
  for (const k of keys) {
    const v = obj[k];
    if (v === undefined) continue;
    parts.push(`${JSON.stringify(k)}:${stableStringify(v)}`);
  }
  return `{${parts.join(",")}}`;
}

export function makeCacheKey(opName: string, body: unknown): string {
  try {
    return `${opName}:${stableStringify(body ?? {})}`;
  } catch {
    return `${opName}:{}`;
  }
}

function openDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  if (dbPromise) return dbPromise;

  dbPromise = new Promise<IDBDatabase | null>((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          const store = db.createObjectStore(STORE_NAME, { keyPath: "key" });
          store.createIndex("ts", "ts", { unique: false });
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        db.onversionchange = () => {
          db.close();
          dbPromise = null;
        };
        db.onclose = () => {
          dbPromise = null;
        };
        resolve(db);
      };
      req.onerror = () => {
        dbPromise = null;
        resolve(null);
      };
      req.onblocked = () => {
        dbPromise = null;
        resolve(null);
      };
    } catch {
      dbPromise = null;
      resolve(null);
    }
  });
  return dbPromise;
}

function prefixRange(prefix: string): IDBKeyRange | null {
  if (typeof IDBKeyRange === "undefined") return null;
  return IDBKeyRange.bound(prefix, `${prefix}\uffff`);
}

function pruneIfNeeded(store: IDBObjectStore): void {
  const countReq = store.count();
  countReq.onsuccess = () => {
    let toRemove = countReq.result - PRUNE_TARGET;
    if (countReq.result <= MAX_ENTRIES || toRemove <= 0) return;
    const cursorReq = store.index("ts").openCursor();
    cursorReq.onsuccess = () => {
      const cursor = cursorReq.result;
      if (!cursor || toRemove <= 0) return;
      cursor.delete();
      toRemove -= 1;
      cursor.continue();
    };
  };
}

/** 读取缓存项；命中且距上次访问超过阈值时后台刷新时间戳以维持 LRU */
export async function getCachedOp<T>(opName: string, body: unknown): Promise<T | null> {
  const db = await openDb();
  if (!db) return null;
  const key = makeCacheKey(opName, body);
  return new Promise<T | null>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, "readonly");
      const req = tx.objectStore(STORE_NAME).get(key);
      req.onsuccess = () => {
        const rec = req.result as CacheRecord | undefined;
        if (!rec) {
          resolve(null);
          return;
        }
        const now = Date.now();
        if (now - rec.ts > TOUCH_INTERVAL_MS) {
          void touchRecord(db, rec.key, rec.data, now);
        }
        resolve(rec.data as T);
      };
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

function touchRecord(db: IDBDatabase, key: string, data: unknown, ts: number): void {
  try {
    const tx = db.transaction(STORE_NAME, "readwrite");
    tx.objectStore(STORE_NAME).put({ key, data, ts } satisfies CacheRecord);
  } catch {
    /* ignore */
  }
}

/** 写入缓存项并在超限时按 LRU 淘汰最旧记录 */
export async function putCachedOp(opName: string, body: unknown, data: unknown): Promise<void> {
  const db = await openDb();
  if (!db) return;
  const key = makeCacheKey(opName, body);
  return new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, "readwrite");
      const store = tx.objectStore(STORE_NAME);
      store.put({ key, data, ts: Date.now() } satisfies CacheRecord);
      pruneIfNeeded(store);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}

/** 批量删除指定操作名的所有缓存项（前缀匹配 `${opName}:`） */
export async function invalidateOps(opNames: readonly string[]): Promise<void> {
  if (opNames.length === 0) return;
  const db = await openDb();
  if (!db) return;
  return new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, "readwrite");
      const store = tx.objectStore(STORE_NAME);
      for (const op of opNames) {
        const range = prefixRange(`${op}:`);
        if (range) store.delete(range);
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}

/** 删除指定键列表（用于精确失效单个节点的 node.get / doc.meta 缓存） */
export async function deleteCachedKeys(keys: readonly string[]): Promise<void> {
  if (keys.length === 0) return;
  const db = await openDb();
  if (!db) return;
  return new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, "readwrite");
      const store = tx.objectStore(STORE_NAME);
      for (const k of keys) store.delete(k);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}

/** 精确删除单条缓存项 */
export async function deleteCachedOp(opName: string, body: unknown): Promise<void> {
  return deleteCachedKeys([makeCacheKey(opName, body)]);
}

/** 读取某个 op 前缀下的全部缓存条目（供 doc-cache 启动水合 L1 Map 使用） */
export async function listCachedOps<T>(opName: string): Promise<Array<{ key: string; data: T }>> {
  const db = await openDb();
  if (!db) return [];
  const range = prefixRange(`${opName}:`);
  if (!range) return [];
  return new Promise<Array<{ key: string; data: T }>>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, "readonly");
      const req = tx.objectStore(STORE_NAME).getAll(range);
      req.onsuccess = () => {
        const rows = Array.isArray(req.result) ? (req.result as CacheRecord[]) : [];
        resolve(rows.map((r) => ({ key: r.key, data: r.data as T })));
      };
      req.onerror = () => resolve([]);
    } catch {
      resolve([]);
    }
  });
}

/** 退出登录时清空全部 IndexedDB RPC 缓存，防止跨账号残留 */
export async function clearRpcCache(): Promise<void> {
  const db = await openDb();
  if (!db) return;
  return new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}
