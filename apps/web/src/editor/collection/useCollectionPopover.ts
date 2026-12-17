import { dismissOverlayOnEscape, registerOverlay } from "@syno/ui";
import { useId, useLayoutEffect, useRef } from "react";

export function useCollectionPopover(onEscape: () => void, focusSelector?: string, onClose = onEscape) {
  const id = useId();
  const ref = useRef<HTMLDivElement>(null);
  const callbacks = useRef({ onEscape, onClose });
  useLayoutEffect(() => { callbacks.current = { onEscape, onClose }; });

  useLayoutEffect(() => {
    const content = ref.current;
    if (!content) return;
    const unregister = registerOverlay({ id, content, opener: document.activeElement as HTMLElement | null });
    if (focusSelector) content.querySelector<HTMLElement>(focusSelector)?.focus({ preventScroll: true });
    const close = () => callbacks.current.onClose();
    const onDown = (e: MouseEvent) => { if (!content.contains(e.target as Node)) close(); };
    const onKey = (e: KeyboardEvent) => dismissOverlayOnEscape(id, e, () => callbacks.current.onEscape());
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    window.addEventListener("resize", close);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", close);
      unregister();
    };
  }, [id, focusSelector]);
  return ref;
}
