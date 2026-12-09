/**
 * 文档元信息两级缓存（L1 内存 Map + L2 IndexedDB）。
 *
 * 打开文档时编辑器要发一次 node.get 才能画出标题 —— 而侧栏本来就已经
 * 知道这篇文档叫什么。多等一次往返换来的是「点开之后标题先空一下」，
 * 这正是操作看起来慢的主要原因，而不是正文（正文本来就要等协作同步）。
 *
 * L1 同步 Map 保证零延迟读取；每次写入异步透写到 idb-cache，启动时按需水合，
 * 离线冷刷新后仍可秒出标题、空间与页面样式。
 */
import {
  deleteCachedOp,
  getCachedOp,
  invalidateOps,
  listCachedOps,
  putCachedOp,
} from "./idb-cache.ts";

const DOC_META_OP = "doc.meta";

export interface PageStyle {
  font?: "sans" | "serif" | "mono";
  smallText?: boolean;
  fullWidth?: boolean;
  locked?: boolean;
}

export function readPageStyle(props?: Record<string, unknown> | null): PageStyle {
  const raw = props?.pageStyle;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const obj = raw as Record<string, unknown>;
  const font =
    obj.font === "serif" || obj.font === "mono" || obj.font === "sans"
      ? obj.font
      : undefined;
  return {
    font,
    smallText: obj.smallText === true,
    fullWidth: obj.fullWidth === true,
    locked: obj.locked === true,
  };
}

export interface DocMeta {
  id: string;
  title: string;
  spaceId: string;
  props?: Record<string, unknown>;
  reviewState?: string;
  epistemicTier?: string;
  staleReason?: string | null;
  taintedByNodeId?: string | null;
  reviewDueAt?: string | null;
  verifiedAt?: string | null;
  updatedAt?: string;
}

const cache = new Map<string, DocMeta>();
let hydrated = false;

export function getCachedDocMeta(id: string): DocMeta | null {
  return cache.get(id) ?? null;
}

/** 异步查 L1 + L2（冷启动未水合完时可直接命中 IndexedDB 并回填 L1） */
export async function loadCachedDocMeta(id: string): Promise<DocMeta | null> {
  const hit = cache.get(id);
  if (hit) return hit;
  if (!id) return null;
  const persisted = await getCachedOp<DocMeta>(DOC_META_OP, id);
  if (persisted?.id && !cache.has(persisted.id)) {
    cache.set(persisted.id, persisted);
  }
  return cache.get(id) ?? persisted ?? null;
}

/** 从 IndexedDB 水合文档元信息到 L1 Map（不覆盖本会话内已写入的新值） */
export async function hydrateDocMetaCache(): Promise<number> {
  if (hydrated) return 0;
  hydrated = true;
  const rows = await listCachedOps<DocMeta>(DOC_META_OP);
  let loaded = 0;
  for (const row of rows) {
    const meta = row.data;
    if (meta && typeof meta.id === "string" && meta.id && !cache.has(meta.id)) {
      cache.set(meta.id, meta);
      loaded += 1;
    }
  }
  return loaded;
}

export function putCachedDocMeta(meta: DocMeta): void {
  // 只缓存有 id 的；空标题也缓存，占位符本来就由界面决定怎么显示
  if (!meta.id) return;
  cache.set(meta.id, meta);
  void putCachedOp(DOC_META_OP, meta.id, meta);
}

/** 文档被删除或改名后，旧标题不该继续出现 */
export function forgetCachedDocMeta(id: string): void {
  cache.delete(id);
  if (id) void deleteCachedOp(DOC_META_OP, id);
}

/** 退出登录时清空全部文档元信息缓存，避免跨账号残留 */
export function clearDocMetaCache(): void {
  cache.clear();
  hydrated = false;
  void invalidateOps([DOC_META_OP]);
}
