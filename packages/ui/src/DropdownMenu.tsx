import React, { useContext, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Button, type ButtonProps } from './Button';
import { getMenuItems, Menu } from './Menu';
import { OverlayContext } from './overlayContext';
import { dismissOverlayOnEscape, isTopOverlay, registerOverlay } from './overlayStack';

export interface DropdownMenuProps {
  trigger: React.ReactNode;
  triggerProps?: ButtonProps;
  children: React.ReactNode;
}

export function DropdownMenu({ trigger, triggerProps, children }: DropdownMenuProps) {
  const id = useId();
  const parentId = useContext(OverlayContext);
  const triggerId = triggerProps?.id ?? `${id}-trigger`;
  const anchor = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const [opening, setOpening] = useState<'first' | 'last' | null>(null);
  const open = opening !== null;

  function close(restoreFocus = true) {
    setOpening(null);
    if (restoreFocus) anchor.current?.focus();
  }

  useLayoutEffect(() => {
    const button = anchor.current;
    const popup = menu.current;
    if (!opening || !button || !popup) return;
    const unregister = registerOverlay({ id, parentId, content: popup, opener: button });

    const reposition = () => {
      const rect = button.getBoundingClientRect();
      const { width, height } = popup.getBoundingClientRect();
      const margin = Number.parseFloat(getComputedStyle(popup).getPropertyValue('--space-sm')) || 0;
      const { clientWidth, clientHeight } = document.documentElement;
      const below = rect.bottom + margin;
      const above = rect.top - margin - height;
      const top = below + height <= clientHeight - margin || above < margin ? below : above;
      popup.style.left = `${Math.max(margin, Math.min(rect.left, clientWidth - width - margin))}px`;
      popup.style.top = `${Math.max(margin, Math.min(top, clientHeight - height - margin))}px`;
    };

    function onKeyDown(event: KeyboardEvent) {
      dismissOverlayOnEscape(id, event, () => close());
    }

    const onPointerDown = (event: PointerEvent) => {
      if (!isTopOverlay(id)) return;
      const target = event.target as Node;
      if (!button.contains(target) && !popup.contains(target)) close(false);
    };

    reposition();
    const items = getMenuItems(popup);
    if (isTopOverlay(id)) {
      const item = items[opening === 'last' ? items.length - 1 : 0];
      (item ?? popup).focus({ preventScroll: true });
      item?.scrollIntoView({ block: 'nearest' });
    }
    const observer = new ResizeObserver(reposition);
    observer.observe(button);
    observer.observe(popup);
    window.addEventListener('resize', reposition);
    window.addEventListener('scroll', reposition, true);
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', reposition);
      window.removeEventListener('scroll', reposition, true);
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown);
      unregister();
    };
  }, [id, opening, parentId]);

  return (
    <>
      <Button type="button" {...triggerProps} ref={anchor} id={triggerId}
        aria-haspopup="menu" aria-expanded={open} aria-controls={open ? id : undefined}
        onClick={event => {
          triggerProps?.onClick?.(event);
          if (event.defaultPrevented) return;
          if (open) close();
          else setOpening('first');
        }}
        onKeyDown={event => {
          triggerProps?.onKeyDown?.(event);
          if (event.defaultPrevented || open || (event.key !== 'ArrowDown' && event.key !== 'ArrowUp')) return;
          event.preventDefault();
          setOpening(event.key === 'ArrowDown' ? 'first' : 'last');
        }}>{trigger}</Button>
      {open && createPortal(
        <OverlayContext.Provider value={id}>
          <Menu ref={menu} id={id} tabIndex={-1} className="ui-dropdown-menu" aria-labelledby={triggerId}
            onKeyDown={event => {
              if (event.key === 'Tab' && isTopOverlay(id)) close();
            }}
            onClick={event => {
              const item = (event.target as Element).closest('[role="menuitem"]:not([aria-disabled="true"])');
              if (!event.defaultPrevented && item && event.currentTarget.contains(item)) close();
            }}>
            {children}
          </Menu>
        </OverlayContext.Provider>, document.body,
      )}
    </>
  );
}
