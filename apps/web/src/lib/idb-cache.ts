/**
 * lib/idb-cache.ts — 只读 RPC 响应与文档元信息的 IndexedDB 持久化缓存（L2）。
 *
 * - 数据库：`syno-rpc-cache`，对象仓库：`ops`（主键包含 workspaceId、principalId、操作和参数，索引 `ts`）
 * - LRU 容量上限：500 条（超限时按 `ts` 升序淘汰最旧条目）
 * - 零第三方依赖，仅使用原生 IndexedDB API
 * - SSR / Node 测试 / 隐私模式禁用 IndexedDB 时全部静默降级为 noop
 */

const DB_NAME = "syno-rpc-cache";
const DB_VERSION = 2;
const STORE_NAME = "ops";
const MAX_ENTRIES = 500;
const PRUNE_TARGET = 450;
const TOUCH_INTERVAL_MS = 60_000;

export interface CacheAccess {
  workspaceId: string;
  principalId: string;
  signal: AbortSignal;
}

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

function opPrefix(access: CacheAccess, opName: string): string {
  return `${JSON.stringify([access.workspaceId, access.principalId, opName])}:`;
}

export function makeCacheKey(access: CacheAccess, opName: string, body: unknown): string {
  return `${opPrefix(access, opName)}${stableStringify(body ?? {})}`;
}

function openDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  if (dbPromise) return dbPromise;

  dbPromise = new Promise<IDBDatabase | null>((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (db.objectStoreNames.contains(STORE_NAME)) db.deleteObjectStore(STORE_NAME);
        const store = db.createObjectStore(STORE_NAME, { keyPath: "key" });
        store.createIndex("ts", "ts", { unique: false });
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
export async function getCachedOp<T>(access: CacheAccess, opName: string, body: unknown): Promise<T | null> {
  const db = await openDb();
  if (!db || access.signal.aborted) return null;
  const key = makeCacheKey(access, opName, body);
  return new Promise<T | null>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, "readonly");
      const req = tx.objectStore(STORE_NAME).get(key);
      req.onsuccess = () => {
        const rec = req.result as CacheRecord | undefined;
        if (!rec || access.signal.aborted) {
          resolve(null);
          return;
        }
        const now = Date.now();
        if (now - rec.ts > TOUCH_INTERVAL_MS) {
          touchRecord(db, access, rec, now);
        }
        resolve(rec.data as T);
      };
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

function writeCache(
  db: IDBDatabase,
  access: CacheAccess,
  update: (store: IDBObjectStore) => void,
): Promise<void> {
  if (access.signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, "readwrite");
      const abort = () => {
        try { tx.abort(); } catch { /* transaction already settled */ }
      };
      const finish = () => {
        access.signal.removeEventListener("abort", abort);
        resolve();
      };
      access.signal.addEventListener("abort", abort, { once: true });
      tx.oncomplete = tx.onabort = tx.onerror = finish;
      try { update(tx.objectStore(STORE_NAME)); } catch { abort(); }
    } catch {
      resolve();
    }
  });
}

function touchRecord(db: IDBDatabase, access: CacheAccess, rec: CacheRecord, ts: number): void {
  void writeCache(db, access, (store) => {
    const req = store.get(rec.key);
    req.onsuccess = () => {
      if ((req.result as CacheRecord | undefined)?.ts === rec.ts) store.put({ ...rec, ts });
    };
  });
}

export async function putCachedOp(access: CacheAccess, opName: string, body: unknown, data: unknown): Promise<void> {
  const db = await openDb();
  if (db) await writeCache(db, access, (store) => {
    store.put({ key: makeCacheKey(access, opName, body), data, ts: Date.now() } satisfies CacheRecord);
    pruneIfNeeded(store);
  });
}

export async function invalidateOps(access: CacheAccess, opNames: readonly string[]): Promise<void> {
  if (!opNames.length) return;
  const db = await openDb();
  if (db) await writeCache(db, access, (store) => {
    for (const op of opNames) {
      const range = prefixRange(opPrefix(access, op));
      if (range) store.delete(range);
    }
  });
}

export async function deleteCachedKeys(access: CacheAccess, keys: readonly string[]): Promise<void> {
  if (!keys.length) return;
  const db = await openDb();
  if (db) await writeCache(db, access, (store) => {
    for (const key of keys) store.delete(key);
  });
}

export async function listCachedOps<T>(access: CacheAccess, opName: string): Promise<T[]> {
  const db = await openDb();
  if (!db || access.signal.aborted) return [];
  const range = prefixRange(opPrefix(access, opName));
  if (!range) return [];
  return new Promise<T[]>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, "readonly");
      const req = tx.objectStore(STORE_NAME).getAll(range);
      req.onsuccess = () => {
        const rows = access.signal.aborted ? [] : req.result as CacheRecord[];
        resolve(rows.map((row) => row.data as T));
      };
      req.onerror = () => resolve([]);
    } catch {
      resolve([]);
    }
  });
}
