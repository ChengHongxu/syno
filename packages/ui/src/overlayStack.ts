interface Overlay {
  id: string;
  parentId?: string;
  content: HTMLElement;
  layer?: HTMLElement;
  opener: HTMLElement | null;
  locksScroll?: boolean;
}

const overlays: Overlay[] = [];
let outsideFocus: HTMLElement | null = null;
let previousOverflow: string;

export function hasOpenOverlay(): boolean {
  return overlays.length > 0;
}

export function isTopOverlay(id: string): boolean {
  return overlays[overlays.length - 1]?.id === id;
}

export function registerOverlay(overlay: Overlay): () => void {
  const { id, opener, content, locksScroll } = overlay;
  if (!overlays.length) outsideFocus = opener;
  if (locksScroll && !overlays.some(item => item.locksScroll)) {
    previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
  }

  // Nested portals can register before their parents in the same commit.
  const childIndex = overlays.findIndex(item => item.parentId === id);
  overlays.splice(childIndex < 0 ? overlays.length : childIndex, 0, overlay);
  updateLayers();

  return () => {
    const wasTop = isTopOverlay(id);
    overlays.splice(overlays.indexOf(overlay), 1);
    updateLayers();
    if (locksScroll && !overlays.some(item => item.locksScroll)) {
      document.body.style.overflow = previousOverflow;
    }

    if (!wasTop) return;
    const top = overlays[overlays.length - 1];
    const target = top ? (top.content.contains(opener) ? opener : null) : outsideFocus;
    if (!top) outsideFocus = null;

    // Let React finish removing all closing portals before moving focus.
    queueMicrotask(() => {
      if (top !== overlays[overlays.length - 1]) return;
      const active = document.activeElement;
      if (!locksScroll && active !== document.body && !content.contains(active)) return;
      if (top?.content.contains(active)) return;
      target?.focus({ preventScroll: true });
      if (top && !top.content.contains(document.activeElement)) top.content.focus({ preventScroll: true });
    });
  };
}

function updateLayers(): void {
  overlays.forEach(({ content, layer = content }, index) => layer.style.setProperty('--ui-overlay-order', String(index)));
}

type EscapeEvent = Pick<KeyboardEvent, 'key' | 'defaultPrevented' | 'repeat' | 'isComposing' | 'keyCode' | 'preventDefault' | 'stopPropagation'>;

export function dismissOverlayOnEscape(id: string, event: EscapeEvent, close: () => void): void {
  if (event.key !== 'Escape' || event.defaultPrevented || event.repeat || event.isComposing || event.keyCode === 229 || !isTopOverlay(id)) return;
  event.preventDefault();
  event.stopPropagation();
  close();
}
