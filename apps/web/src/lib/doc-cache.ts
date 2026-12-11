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
import { getCacheAccess } from "./api.ts";
import { deleteCachedKeys, listCachedOps, makeCacheKey, putCachedOp, type CacheAccess } from "./idb-cache.ts";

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
let activeAccess: CacheAccess | null = null;
let hydrated = false;

function accessDocCache(): CacheAccess | null {
  const access = getCacheAccess();
  if (activeAccess !== access) {
    cache.clear();
    hydrated = false;
    activeAccess = access;
  }
  return access;
}

export function getCachedDocMeta(id: string): DocMeta | null {
  return accessDocCache() ? cache.get(id) ?? null : null;
}

export async function hydrateDocMetaCache(): Promise<void> {
  const access = accessDocCache();
  if (!access || hydrated) return;
  hydrated = true;
  const rows = await listCachedOps<DocMeta>(access, DOC_META_OP);
  if (access.signal.aborted) return;
  for (const meta of rows) {
    if (meta?.id && !cache.has(meta.id)) cache.set(meta.id, meta);
  }
}

export function putCachedDocMeta(meta: DocMeta): void {
  const access = accessDocCache();
  if (!access || !meta.id) return;
  cache.set(meta.id, meta);
  void putCachedOp(access, DOC_META_OP, meta.id, meta);
}

export function forgetCachedDocMeta(id: string): void {
  const access = accessDocCache();
  if (!access || !id) return;
  cache.delete(id);
  void deleteCachedKeys(access, [makeCacheKey(access, DOC_META_OP, id)]);
}
