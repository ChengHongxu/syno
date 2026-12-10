/**
 * 正文图片加载失败的占位。
 *
 * 为什么不改 `src`：图片的 `src` 是 schema 属性，ProseMirror 的
 * DOMObserver 会把「attributes」类型的 mutation 当作内容变更，
 * 重新解析这个节点并写回 state —— 改一次 src 就会被当成一次真实编辑，
 * 存进 Yjs、进历史栈、触发保存。所以这里只写一个 schema 里没有的
 * `data-broken`，靠 CSS 画占位，文档内容一个字节都不动。
 *
 * 为什么用 capture 监听：`img` 的 `error` 事件不冒泡，挂在编辑器根上
 * 收不到，必须捕获阶段监听。
 */
import { Extension } from "@tiptap/core";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";

export const ImageFallbackKey = new PluginKey("imageFallback");

/** 失败的图片打上这个标记，CSS 据此换成占位样式 */
export const BROKEN_ATTR = "data-broken";
/** 失败前的地址。不放进 `title`：title 是 schema 属性，改了同样会写回文档 */
export const BROKEN_SRC_ATTR = "data-broken-src";

/**
 * ProseMirror 在行内原子节点（如 @ 提及）前插入的无 src 占位 img，
 * 用来修正光标位置，不是图片内容。它天然「加载失败」，绝不能当破图处理，
 * 否则会被画成 120px 高的占位块
 */
function isSeparator(img: HTMLImageElement) {
  return img.classList.contains("ProseMirror-separator");
}

function markBroken(img: HTMLImageElement) {
  if (isSeparator(img)) return;
  if (img.getAttribute(BROKEN_ATTR) === "1") return;
  img.setAttribute(BROKEN_ATTR, "1");
  // 空 src 说明图片还没开始加载（渲染中的中间态），不是失败
  const src = img.getAttribute("src");
  if (src) img.setAttribute(BROKEN_SRC_ATTR, src);
}

function clearBroken(img: HTMLImageElement) {
  if (!img.hasAttribute(BROKEN_ATTR)) return;
  img.removeAttribute(BROKEN_ATTR);
  img.removeAttribute(BROKEN_SRC_ATTR);
}

/**
 * 文档里的图可能在监听挂上之前就已经失败（本地缓存、首屏同步解码），
 * 那些不会再有 `error` 事件。已 complete 且没有尺寸的就是这种。
 */
function sweepBroken(root: HTMLElement) {
  if (typeof root.getElementsByTagName === "function") {
    const imgs = root.getElementsByTagName("img");
    for (let i = 0; i < imgs.length; i++) {
      const img = imgs[i]!;
      if (img.complete && img.naturalWidth === 0) markBroken(img);
    }
    return;
  }
  root.querySelectorAll("img").forEach((img) => {
    if (img.complete && img.naturalWidth === 0) markBroken(img);
  });
}

export const ImageFallback = Extension.create({
  name: "imageFallback",

  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: ImageFallbackKey,
        view(view: EditorView) {
          const dom = view.dom;

          const onError = (event: Event) => {
            const target = event.target as HTMLElement | null;
            if (target?.tagName === "IMG") markBroken(target as HTMLImageElement);
          };
          const onLoad = (event: Event) => {
            const target = event.target as HTMLElement | null;
            if (target?.tagName === "IMG") clearBroken(target as HTMLImageElement);
          };

          dom.addEventListener("error", onError, true);
          dom.addEventListener("load", onLoad, true);
          sweepBroken(dom);

          return {
            update(nextView, prevState) {
              // 光标移动、选区变化、装饰刷新不触发整树 img 扫描
              if (prevState && prevState.doc === nextView.state.doc) return;
              // 换文档、撤销恢复出之前失败的图时，靠它补上标记
              sweepBroken(dom);
            },
            destroy() {
              dom.removeEventListener("error", onError, true);
              dom.removeEventListener("load", onLoad, true);
            },
          };
        },
      }),
    ];
  },
});
