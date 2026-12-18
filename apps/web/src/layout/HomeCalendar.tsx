import { dismissOverlayOnEscape, hasOpenOverlay, IconButton, isTopOverlay, OverlayContext, registerOverlay } from "@syno/ui";
import { lazy, Suspense, useCallback, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { LoadingSkeleton } from "../components/LoadingSkeleton.tsx";
import { Columns2Icon, ExternalLinkIcon, XIcon } from "../components/icons.tsx";
import { toLocalYmd } from "../journal/local-date.ts";
import type { JournalActions } from "../journal/useJournalData.ts";
import { AppLink } from "../router/AppLink.tsx";
import { readHomeCalendarPinned, writeHomeCalendarPinned } from "./home-widgets.ts";
import controls from "./HomeControls.module.css";
import styles from "./HomePane.module.css";

const MiniCalendarPanel = lazy(() => import("../journal/MiniCalendarPanel.tsx"));
const PIN_QUERY = "(min-width: 1200px)";

function subscribeWide(onChange: () => void) {
  const query = window.matchMedia(PIN_QUERY);
  query.addEventListener("change", onChange);
  return () => query.removeEventListener("change", onChange);
}

export function useHomeCalendar() {
  const wide = useSyncExternalStore(subscribeWide, () => window.matchMedia(PIN_QUERY).matches, () => false);
  const [pinned, setPinned] = useState(readHomeCalendarPinned);
  const [collapsed, setCollapsed] = useState(false);
  const [opening, setOpening] = useState<"hover" | "pointer" | "keyboard" | null>(null);
  const id = useId();
  const anchor = useRef<HTMLButtonElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const timer = useRef<number | undefined>(undefined);
  const heldRailWasOpen = useRef(false);
  const [peekRail, setPeekRail] = useState<boolean | null>(null);
  const peekOpen = peekRail !== null;
  // Keep the current calendar mounted until the record editor closes.
  const railAvailable = peekRail ?? (wide && pinned);
  const railOpen = railAvailable && !collapsed;
  const popoverOpen = !railAvailable && opening !== null;

  const cancelDelay = useCallback(() => {
    window.clearTimeout(timer.current);
    timer.current = undefined;
  }, []);
  useEffect(() => cancelDelay, [cancelDelay]);
  const closePopover = useCallback(() => {
    cancelDelay();
    setOpening(null);
  }, [cancelDelay]);
  useLayoutEffect(closePopover, [closePopover, railAvailable]);

  useLayoutEffect(() => {
    if (peekOpen) cancelDelay();
  }, [peekOpen, cancelDelay]);

  useLayoutEffect(() => {
    const railWasRemoved = heldRailWasOpen.current && peekRail === null && !railOpen && !wide;
    heldRailWasOpen.current = railOpen && peekRail === true;
    if (!railWasRemoved) return;
    queueMicrotask(() => {
      const active = document.activeElement;
      if (active === document.body || !active?.isConnected) anchor.current?.focus({ preventScroll: true });
    });
  }, [peekRail, railOpen, wide]);

  const scheduleClose = useCallback(() => {
    if (peekOpen || !isTopOverlay(id) || timer.current !== undefined) return;
    timer.current = window.setTimeout(() => {
      timer.current = undefined;
      if (isTopOverlay(id)) closePopover();
    }, 180);
  }, [peekOpen, id, closePopover]);

  useEffect(() => {
    if (opening !== "hover" || !popoverOpen) return;
    function onPointerMove(event: PointerEvent) {
      const target = event.target;
      if (event.pointerType === "mouse" && target instanceof Node &&
          !popup.current?.contains(target) && !anchor.current?.contains(target)) scheduleClose();
    }
    document.addEventListener("pointermove", onPointerMove);
    return () => document.removeEventListener("pointermove", onPointerMove);
  }, [opening, popoverOpen, scheduleClose]);

  function onEnter(pointerType: string) {
    if (pointerType !== "mouse") return;
    cancelDelay();
    if (railAvailable || popoverOpen || hasOpenOverlay()) return;
    timer.current = window.setTimeout(() => {
      timer.current = undefined;
      if (!hasOpenOverlay()) setOpening("hover");
    }, 120);
  }

  function onLeave(pointerType: string) {
    if (pointerType !== "mouse") return;
    cancelDelay();
    if (popoverOpen && opening !== "keyboard") scheduleClose();
  }

  function toggle(keyboard: boolean) {
    cancelDelay();
    if (railAvailable) setCollapsed(!collapsed);
    else setOpening(popoverOpen ? null : keyboard ? "keyboard" : "pointer");
  }

  function pin(next: boolean) {
    closePopover();
    setPinned(next);
    setCollapsed(false);
    writeHomeCalendarPinned(next);
    if (!next) anchor.current?.focus({ preventScroll: true });
  }

  const onPeekChange = useCallback((open: boolean) => setPeekRail(open ? railAvailable : null), [railAvailable]);
  return { id, anchor, popup, wide, railAvailable, railOpen, popoverOpen, opening, toggle, pin, onEnter, onLeave,
    cancelDelay, closePopover, onPeekChange };
}

export function HomeCalendarPopover({ id, anchor, popup, layout, focusOnOpen, onClose, onEnter, onLeave, children }: {
  id: string;
  anchor: RefObject<HTMLButtonElement | null>;
  popup: RefObject<HTMLDivElement | null>;
  layout: RefObject<HTMLDivElement | null>;
  focusOnOpen: boolean;
  onClose: () => void;
  onEnter: () => void;
  onLeave: (pointerType: string) => void;
  children: ReactNode;
}) {
  useLayoutEffect(() => {
    const button = anchor.current;
    const content = popup.current;
    if (!button || !content) return;
    const unregister = registerOverlay({ id, content, opener: button });
    const reposition = () => {
      const rect = button.getBoundingClientRect();
      const gap = Number.parseFloat(getComputedStyle(content).getPropertyValue("--space-sm"));
      const { clientWidth, clientHeight } = document.documentElement;
      const width = content.getBoundingClientRect().width;
      const below = Math.max(gap, rect.bottom + gap);
      const roomBelow = clientHeight - gap - below;
      const roomAbove = rect.top - 2 * gap;
      // Position against the anchor and viewport only, so changing the selected day cannot shift the grid.
      const showAbove = roomBelow < 320 && roomAbove > roomBelow;
      const height = Math.min(600, showAbove ? roomAbove : roomBelow);
      const top = showAbove ? rect.top - gap - height : below;
      content.style.left = `${Math.max(gap, Math.min(rect.right - width, clientWidth - width - gap))}px`;
      content.style.top = `${top}px`;
      content.style.maxHeight = `${height}px`;
    };
    const onKey = (event: KeyboardEvent) => dismissOverlayOnEscape(id, event, onClose);
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (isTopOverlay(id) && !content.contains(target) && !button.contains(target)) onClose();
    };
    reposition();
    if (focusOnOpen) content.focus({ preventScroll: true });
    const observer = new ResizeObserver(reposition);
    observer.observe(button);
    if (layout.current) observer.observe(layout.current);
    window.addEventListener("resize", reposition);
    window.addEventListener("scroll", reposition, true);
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKey);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", reposition);
      window.removeEventListener("scroll", reposition, true);
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKey);
      unregister();
    };
  }, [anchor, focusOnOpen, id, layout, onClose, popup]);

  return createPortal(<OverlayContext.Provider value={id}>
    <div ref={popup} id={id} role="dialog" aria-label="迷你月历" tabIndex={-1} data-testid="home-calendar-popover"
      className={`${styles.calendarSurface} ${styles.calendarPopover}`} onPointerEnter={onEnter}
      onPointerLeave={(event) => onLeave(event.pointerType)}>
      {children}
    </div>
  </OverlayContext.Provider>, document.body);
}

export function useHomeCalendarDate() {
  const [selected, setSelected] = useState(toLocalYmd);
  const [month, setMonth] = useState(selected);
  return { selected, month, onSelect: setSelected, onMonth: (date: string) => { setMonth(date); setSelected(date); } };
}

export function HomeCalendarContents({ token, floating, onOpenJournal, onOpenRecord, onDispatchAgent, onConfigure,
  onPin, onUnpin, onClose, onPeekChange, ...date }: JournalActions & ReturnType<typeof useHomeCalendarDate> & {
  token: string;
  floating: boolean;
  onConfigure: () => void;
  onPin?: () => void;
  onUnpin?: () => void;
  onClose?: () => void;
  onPeekChange: (open: boolean) => void;
}) {
  return <>
    <div className={styles.calendarHeader}>
      <h2>迷你月历</h2>
      <div className={styles.calendarActions}>
        <AppLink to={{ kind: "calendar", date: date.selected }} onClick={onClose} aria-label="进入完整日历" title="进入完整日历"
          className={`${controls.tool} ${controls.toolIcon}`}><ExternalLinkIcon /></AppLink>
        {onPin && <IconButton type="button" className={controls.tool} aria-label="固定到右侧" title="固定到右侧" onClick={onPin}>
          <Columns2Icon />
        </IconButton>}
        {onUnpin && <IconButton type="button" className={controls.tool} aria-label="取消固定月历" title="取消固定月历" onClick={onUnpin}>
          <XIcon />
        </IconButton>}
      </div>
    </div>
    <Suspense fallback={<LoadingSkeleton variant="list" label="正在加载月历…" />}>
      <MiniCalendarPanel token={token} {...date} overPopover={floating} onPeekChange={onPeekChange}
        onOpenJournal={(day, target) => { onClose?.(); onOpenJournal(day, target); }} onOpenRecord={(record) => { onClose?.(); onOpenRecord(record); }}
        onDispatchAgent={(detail) => { onClose?.(); onDispatchAgent(detail); }} onConfigure={() => { onClose?.(); onConfigure(); }} />
    </Suspense>
  </>;
}
