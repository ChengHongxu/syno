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

export function scrollToEditorHeading(
  editor: Editor | null,
  bodyEl: HTMLElement | null,
  item: EditorHeadingItem,
): boolean {
  const el = findHeadingElement(editor, bodyEl, item);
  if (!el) return false;
  el.scrollIntoView({ behavior: "smooth", block: "start" });
  el.setAttribute("data-toc-flash", "true");
  window.setTimeout(() => {
    el.removeAttribute("data-toc-flash");
  }, 1400);
  return true;
}
