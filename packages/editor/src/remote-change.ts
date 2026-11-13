import type { Transaction } from "@tiptap/pm/state";
import { ySyncPluginKey } from "@tiptap/y-tiptap";

export { ySyncPluginKey };

/**
 * 这次事务是否由协作层从 Yjs 渲染而来（远端更新、本地镜像加载、首次渲染）。
 *
 * 必须用 @tiptap/y-tiptap 的 key：Collaboration 扩展用的是它。
 * y-prosemirror 也导出同名的 ySyncPluginKey，但那是另一个 PluginKey 实例
 * （内部 key 是 `y-sync$` 与 `y-sync$1`），拿它查 meta 永远是 undefined。
 */
export function isRemoteChange(tr: Transaction): boolean {
  const meta = tr.getMeta(ySyncPluginKey) as { isChangeOrigin?: boolean } | undefined;
  return meta?.isChangeOrigin === true;
}
