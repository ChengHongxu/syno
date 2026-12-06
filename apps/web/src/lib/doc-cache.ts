/**
 * 文档元信息的进程内缓存。
 *
 * 打开文档时编辑器要发一次 node.get 才能画出标题 —— 而侧栏本来就已经
 * 知道这篇文档叫什么。多等一次往返换来的是「点开之后标题先空一下」，
 * 这正是操作看起来慢的主要原因，而不是正文（正文本来就要等协作同步）。
 *
 * 这里存下已经拿到的元信息，打开时先按缓存渲染，取回新值再覆盖。
 * 预取相邻文档也写进同一张表：翻到下一篇时也能立刻有标题。
 */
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
  reviewDueAt?: string | null;
  verifiedAt?: string | null;
  updatedAt?: string;
}

const cache = new Map<string, DocMeta>();

export function getCachedDocMeta(id: string): DocMeta | null {
  return cache.get(id) ?? null;
}

export function putCachedDocMeta(meta: DocMeta): void {
  // 只缓存有 id 的；空标题也缓存，占位符本来就由界面决定怎么显示
  if (!meta.id) return;
  cache.set(meta.id, meta);
}

/** 文档被删除或改名后，旧标题不该继续出现 */
export function forgetCachedDocMeta(id: string): void {
  cache.delete(id);
}

/** 退出登录时清空全部文档元信息缓存，避免跨账号残留 */
export function clearDocMetaCache(): void {
  cache.clear();
}
