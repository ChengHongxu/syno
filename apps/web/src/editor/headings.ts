import { useCallback, useEffect, useSyncExternalStore, type RefObject } from "react";
import type { Editor } from "@tiptap/core";

export interface EditorHeadingItem {
  key: string;
  blockId: string | null;
  level: 1 | 2 | 3;
  text: string;
  pos: number;
}

export function extractEditorHeadings(editor: Editor | null): EditorHeadingItem[] {
  if (!editor || editor.isDestroyed) return [];
  const items: EditorHeadingItem[] = [];
  let idx = 0;
  editor.state.doc.descendants((node, pos) => {
    if (node.type.name === "heading") {
      const text = node.textContent.trim();
      const rawLevel = Number(node.attrs["level"] ?? 2);
      const level: 1 | 2 | 3 = rawLevel === 1 ? 1 : rawLevel === 3 ? 3 : 2;
      const blockId =
        typeof node.attrs["blockId"] === "string" && node.attrs["blockId"].trim()
          ? (node.attrs["blockId"] as string).trim()
          : null;
      if (text) {
        items.push({
          key: blockId ?? `h-${idx}-${pos}`,
          blockId,
          level,
          text,
          pos,
        });
      }
      idx += 1;
      return false;
    }
    return true;
  });
  return items;
}

export function findHeadingElement(
  editor: Editor | null,
  bodyEl: HTMLElement | null,
  item: EditorHeadingItem,
): HTMLElement | null {
  if (item.blockId && bodyEl) {
    const escaped =
      typeof CSS !== "undefined" && typeof CSS.escape === "function"
        ? CSS.escape(item.blockId)
        : item.blockId.replace(/"/g, '\\"');
    const byAttr = bodyEl.querySelector<HTMLElement>(`[data-block-id="${escaped}"]`);
    if (byAttr) return byAttr;
  }
  if (editor && !editor.isDestroyed) {
    try {
      const dom = editor.view.nodeDOM(item.pos);
      if (dom instanceof HTMLElement) return dom;
    } catch {
      // pos 可能已变更，降级到文本匹配
    }
  }
  if (bodyEl) {
    const headings = bodyEl.querySelectorAll<HTMLElement>("h1, h2, h3");
    for (const h of headings) {
      if ((h.textContent ?? "").trim() === item.text) return h;
    }
  }
  return null;
}

interface HeadingStore {
  key: string;
  listeners: Set<(key: string) => void>;
  jumping: boolean;
  jumpTimer: number | null;
  jumpEndTop: number | null;
}

const headingStores = new WeakMap<Editor, HeadingStore>();

function getHeadingStore(editor: Editor): HeadingStore {
  let store = headingStores.get(editor);
  if (!store) {
    store = { key: "", listeners: new Set(), jumping: false, jumpTimer: null, jumpEndTop: null };
    headingStores.set(editor, store);
  }
  return store;
}

function publishHeading(store: HeadingStore, key: string) {
  if (store.key === key) return;
  store.key = key;
  for (const listener of store.listeners) listener(key);
}

function endHeadingJump(store: HeadingStore, scrollTop: number | null = null) {
  if (store.jumpTimer !== null) window.clearTimeout(store.jumpTimer);
  store.jumpTimer = null;
  store.jumping = false;
  store.jumpEndTop = scrollTop;
}

export function scrollToEditorHeading(
  editor: Editor | null,
  bodyEl: HTMLElement | null,
  item: EditorHeadingItem,
) {
  const el = findHeadingElement(editor, bodyEl, item);
  if (!el) return;
  if (editor) {
    const store = getHeadingStore(editor);
    const scroller = findScrollContainer(bodyEl ?? el) ?? document.scrollingElement;
    endHeadingJump(store);
    store.jumping = true;
    store.jumpTimer = window.setTimeout(() => endHeadingJump(store, scroller?.scrollTop ?? 0), 1000);
    publishHeading(store, item.key);
  }
  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  el.scrollIntoView({ behavior: reducedMotion ? "instant" : "smooth", block: "start" });
  if (!reducedMotion) {
    el.animate?.(
      [{ backgroundColor: "var(--notion-bg-yellow)" }, { backgroundColor: "transparent" }],
      { duration: 1400, easing: "ease-out" },
    );
  }
}

function findScrollContainer(bodyEl: HTMLElement): HTMLElement | null {
  for (let el = bodyEl.parentElement; el && el !== document.body; el = el.parentElement) {
    if (/(auto|scroll)/.test(window.getComputedStyle(el).overflowY)) return el;
  }
  return null;
}

export function useActiveHeadingKey(
  editor: Editor,
  headings: readonly EditorHeadingItem[],
  bodyRef?: RefObject<HTMLElement | null>,
  enabled = true,
) {
  const store = getHeadingStore(editor);
  const subscribe = useCallback((listener: () => void) => {
    store.listeners.add(listener);
    const unsubscribe = () => {
      editor.off("destroy", unsubscribe);
      store.listeners.delete(listener);
      if (store.listeners.size === 0) endHeadingJump(store);
    };
    editor.on("destroy", unsubscribe);
    return unsubscribe;
  }, [editor, store]);
  const activeKey = useSyncExternalStore(subscribe, () => store.key, () => "");

  useEffect(() => {
    if (!enabled || editor.isDestroyed || headings.length < 2 ||
        typeof IntersectionObserver === "undefined") return;
    const bodyEl = bodyRef?.current ?? editor.view.dom.parentElement;
    if (!bodyEl) return;

    const root = findScrollContainer(bodyEl);
    const scroller = root ?? document.scrollingElement;
    const scrollOffset = 120;
    const resolveHeading = (item: EditorHeadingItem) => {
      const el = findHeadingElement(editor, bodyEl, item);
      return el?.isConnected && /^H[1-3]$/.test(el.tagName) ? el : null;
    };
    const elements = headings.map(resolveHeading);
    const sync = () => {
      const scrollTop = scroller?.scrollTop ?? 0;
      // Keep the clicked section until a new scroll moves away from the jump endpoint.
      if (store.jumping || scrollTop === store.jumpEndTop) return;
      store.jumpEndTop = null;
      const viewportTop = root ? root.getBoundingClientRect().top + root.clientTop : 0;
      const top = viewportTop + scrollOffset;
      const bottom = viewportTop + (root?.clientHeight ?? window.innerHeight);
      let lastAbove = -1;
      let firstVisible = -1;
      let lastVisible = -1;
      elements.forEach((el, index) => {
        if (el && !el.isConnected) {
          observer.unobserve(el);
          el = elements[index] = resolveHeading(headings[index]!);
          if (el) observer.observe(el);
        }
        if (!el) return;
        const rect = el.getBoundingClientRect();
        if (rect.top <= top) lastAbove = index;
        if (rect.top < bottom && rect.bottom > viewportTop) {
          if (firstVisible < 0) firstVisible = index;
          lastVisible = index;
        }
      });
      const atEnd = scroller && scrollTop > 0 &&
        scroller.scrollHeight - scroller.clientHeight - scrollTop <= 1;
      // A short final section may never reach the active heading offset.
      const activeIndex = atEnd && lastVisible >= 0 ? lastVisible
        : lastAbove >= 0 ? lastAbove : firstVisible;
      publishHeading(store, (headings[activeIndex] ?? headings[0])!.key);
    };
    const observer = new IntersectionObserver(sync, {
      root,
      rootMargin: `-${scrollOffset}px 0px 0px 0px`,
      threshold: [0, 1],
    });

    for (const el of elements) {
      if (el) observer.observe(el);
    }
    // A scroll jump can pass a heading without intersecting the visible area.
    const scrollTarget = root ?? document;
    const onScrollEnd = () => {
      if (store.jumping) endHeadingJump(store, scroller?.scrollTop ?? 0);
      else sync();
    };
    scrollTarget.addEventListener("scrollend", onScrollEnd);
    return () => {
      observer.disconnect();
      scrollTarget.removeEventListener("scrollend", onScrollEnd);
    };
  }, [editor, headings, bodyRef, enabled, store]);

  return headings.some((item) => item.key === activeKey) ? activeKey : headings[0]?.key ?? "";
}
