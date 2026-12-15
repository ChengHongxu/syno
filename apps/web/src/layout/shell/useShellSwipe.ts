import { useRef } from "react";
import type { MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent } from "react";

interface UseShellSwipeArgs {
  narrow: boolean;
  drawerOpen: boolean;
  panelOpen: boolean;
  closeOverlays: () => void;
}

/**
 * 窄屏抽屉与底部面板侧滑关闭手势：
 * - 仅响应非鼠标触摸指针；位移超过 12px 且沿关闭方向为主时接管
 * - 侧滑结束后 300ms 内拦截捕获阶段 click，防止误选落点导航项
 */
export function useShellSwipe({
  narrow,
  drawerOpen,
  panelOpen,
  closeOverlays,
}: UseShellSwipeArgs) {
  const swipeRef = useRef<{
    kind: "rail" | "panel";
    el: HTMLElement;
    x: number;
    y: number;
    claimed: boolean;
    axis: "x" | "y";
  } | null>(null);
  const swipeTimer = useRef<number | null>(null);
  const lastSwipeEnd = useRef(0);

  function onSwipeStart(e: ReactPointerEvent) {
    if (!narrow || e.pointerType === "mouse") return;
    if (swipeTimer.current !== null) {
      window.clearTimeout(swipeTimer.current);
      swipeTimer.current = null;
    }
    const target = e.target as HTMLElement;
    const rail = drawerOpen ? target.closest('aside[aria-label="工作区侧栏"]') : null;
    const panel = !rail && panelOpen ? target.closest("aside") : null;
    const el = (rail ?? panel) as HTMLElement | null;
    if (!el) return;
    const kind = rail ? "rail" : "panel";
    const sheet =
      kind === "panel" &&
      window.matchMedia("(max-width: 767px)").matches &&
      !!target.closest("[data-grab]");
    swipeRef.current = { kind, el, x: e.clientX, y: e.clientY, claimed: false, axis: sheet ? "y" : "x" };
  }

  function onSwipeMove(e: ReactPointerEvent) {
    const s = swipeRef.current;
    if (!s) return;
    const dx = e.clientX - s.x;
    const dy = e.clientY - s.y;
    const along = s.axis === "y" ? dy : dx;
    const across = s.axis === "y" ? dx : dy;
    if (!s.claimed) {
      if (Math.abs(along) < 12) return;
      if (Math.abs(along) <= Math.abs(across) * 1.2) return;
      if (s.axis === "y" ? along < 0 : s.kind === "rail" ? along > 0 : along < 0) return;
      s.claimed = true;
      s.el.style.transition = "none";
    }
    const offset = s.axis === "y" ? Math.max(0, dy) : s.kind === "rail" ? Math.min(0, dx) : Math.max(0, dx);
    s.el.style.transform = s.axis === "y" ? `translateY(${offset}px)` : `translateX(${offset}px)`;
  }

  function onSwipeEnd(e: ReactPointerEvent) {
    const s = swipeRef.current;
    swipeRef.current = null;
    if (!s || !s.claimed) return;
    lastSwipeEnd.current = Date.now();
    const cancelled = e.type === "pointercancel";
    const delta = cancelled ? 0 : s.axis === "y" ? e.clientY - s.y : e.clientX - s.x;
    const size = s.axis === "y" ? s.el.offsetHeight || 400 : s.el.offsetWidth || 320;
    const closeDelta = s.axis === "y" ? delta : s.kind === "rail" ? -delta : delta;
    const far = closeDelta > Math.max(56, size * 0.3);

    if (s.axis === "y") {
      if (far) {
        closeOverlays();
        return;
      }
      s.el.style.transition = "transform 160ms ease-out";
      s.el.style.transform = "translateY(0)";
      swipeTimer.current = window.setTimeout(() => {
        swipeTimer.current = null;
        s.el.style.transition = "";
        s.el.style.transform = "";
      }, 170);
      return;
    }

    const sign = s.kind === "rail" ? -1 : 1;
    s.el.style.transition = "transform 160ms ease-out";
    s.el.style.transform = `translateX(${far ? sign * size : 0}px)`;
    if (!far) {
      swipeTimer.current = window.setTimeout(() => {
        swipeTimer.current = null;
        s.el.style.transition = "";
        s.el.style.transform = "";
      }, 170);
      return;
    }
    closeOverlays();
    swipeTimer.current = window.setTimeout(() => {
      swipeTimer.current = null;
      s.el.style.transition = "";
      s.el.style.transform = "";
    }, 170);
  }

  function onClickCapture(e: ReactMouseEvent) {
    if (Date.now() - lastSwipeEnd.current < 300) {
      e.preventDefault();
      e.stopPropagation();
    }
  }

  return { onSwipeStart, onSwipeMove, onSwipeEnd, onClickCapture };
}
