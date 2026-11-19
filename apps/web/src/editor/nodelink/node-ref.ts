/**
 * 页面引用 / 块引用的纯函数：href 拼装与解析、跨文档跳转后的目标块定位与闪烁。
 *
 * 不依赖 Tiptap / ProseMirror。权限抽屉、反链面板、悬停预览这些首屏就会被
 * Shell 静态引入的模块只从这里取；如果它们去 import NodeLink.tsx，顶层的
 * Extension.create() 有副作用、摇不掉，整个 650 kB 编辑器栈会被拖进首屏。
 */

/** 链接的节点 id 前缀，与服务端 @syno/blocks 的 NODE_REF_PREFIX 保持一致 */
export const NODE_REF_PREFIX = "/p/";
export const UNCREATED_REF_PATH = "/p/_uncreated";

export function nodeRefHref(nodeId: string): string {
  return `${NODE_REF_PREFIX}${nodeId}`;
}

export function blockRefHref(nodeId: string, blockId: string): string {
  return `${NODE_REF_PREFIX}${nodeId}#${blockId}`;
}

export function uncreatedRefHref(title: string): string {
  return `${UNCREATED_REF_PATH}?title=${encodeURIComponent(title.trim().slice(0, 200))}`;
}

export function uncreatedRefTitle(href: string | null | undefined): string | null {
  if (!href || !href.startsWith(UNCREATED_REF_PATH)) return null;
  const rest = href.slice(UNCREATED_REF_PATH.length);
  if (!rest.startsWith("?")) return null;
  try {
    const params = new URLSearchParams(rest.slice(1).split("#", 1)[0] ?? "");
    const t = params.get("title")?.trim() ?? "";
    return t.length > 0 && t.length <= 200 ? t : null;
  } catch {
    return null;
  }
}

export function nodeRefId(href: string | null | undefined): string | null {
  if (!href || !href.startsWith(NODE_REF_PREFIX)) return null;
  const id = href.slice(NODE_REF_PREFIX.length).split(/[?#]/, 1)[0] ?? "";
  if (id === "_uncreated") return null;
  return id.length > 0 && id.length <= 64 ? id : null;
}

export function nodeRefBlockTarget(
  href: string | null | undefined,
): { nodeId: string; blockId: string | null } | null {
  const nodeId = nodeRefId(href);
  if (!nodeId || !href) return null;
  const hashIdx = href.indexOf("#");
  if (hashIdx < 0) return { nodeId, blockId: null };
  const rawBlock = href.slice(hashIdx + 1).trim();
  return {
    nodeId,
    blockId: rawBlock.length > 0 && rawBlock.length <= 64 ? rawBlock : null,
  };
}

/* ── 跨文档跳转后的目标块定位与闪烁高亮 ── */

let pendingFocus: { nodeId: string; blockId: string; expiresAt: number } | null = null;

export function setPendingBlockFocus(nodeId: string, blockId: string): void {
  pendingFocus = { nodeId, blockId, expiresAt: Date.now() + 8000 };
}

export function consumePendingBlockFocus(nodeId: string): string | null {
  if (!pendingFocus) return null;
  if (Date.now() > pendingFocus.expiresAt) {
    pendingFocus = null;
    return null;
  }
  if (pendingFocus.nodeId !== nodeId) return null;
  const id = pendingFocus.blockId;
  pendingFocus = null;
  return id;
}

export function scrollToAndFlashBlock(container: HTMLElement | null, blockId: string): boolean {
  const root = container ?? document.body;
  const escaped = typeof CSS !== "undefined" && CSS.escape ? CSS.escape(blockId) : blockId;
  const el = root.querySelector<HTMLElement>(`[data-block-id="${escaped}"]`);
  if (!el) return false;
  el.scrollIntoView({ behavior: "smooth", block: "center" });
  el.setAttribute("data-block-flash", "true");
  window.setTimeout(() => {
    el.removeAttribute("data-block-flash");
  }, 1800);
  return true;
}
