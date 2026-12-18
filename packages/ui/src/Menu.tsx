import React from 'react';
import { Button, type ButtonProps } from './Button';

export function getMenuItems(menu: HTMLElement) {
  return Array.from(menu.querySelectorAll<HTMLElement>(
    ':is([role="menuitem"], [role="menuitemcheckbox"]):not(:disabled):not([aria-disabled="true"])',
  ));
}

export const Menu = React.forwardRef<HTMLDivElement, React.HTMLAttributes<HTMLDivElement>>(
  ({ children, className, onKeyDown, ...props }, ref) => (
    <div {...props} ref={ref} role="menu" className={className ? `ui-menu ${className}` : 'ui-menu'} onKeyDown={event => {
      onKeyDown?.(event);
      if (event.defaultPrevented || !event.currentTarget.contains(event.target as Node)) return;
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
      const items = getMenuItems(event.currentTarget);
      if (!items.length) return;
      event.preventDefault();
      const current = items.findIndex(item => item === document.activeElement);
      if (event.key === 'Home' || (current === -1 && event.key === 'ArrowDown')) items[0]?.focus();
      else if (event.key === 'End' || current === -1) items[items.length - 1]?.focus();
      else {
        const step = event.key === 'ArrowDown' ? 1 : -1;
        items[(current + step + items.length) % items.length]?.focus();
      }
    }}>{children}</div>
  ),
);
Menu.displayName = 'Menu';

export interface MenuItemProps extends ButtonProps {
  icon?: React.ReactNode;
  shortcut?: string;
  danger?: boolean;
  active?: boolean;
}

export function MenuItem({ icon, shortcut, danger, active, className, iconLeft, children, ...props }: MenuItemProps) {
  return (
    <Button type="button" variant={danger ? 'danger' : 'ghost'} role="menuitem"
      {...props} className={className ? `ui-menu-item ${className}` : 'ui-menu-item'}
      iconLeft={icon ?? iconLeft} data-danger={danger || props.variant === 'danger' || undefined}
      data-active={active || undefined}>
      {children}
      {shortcut && <kbd className="ui-shortcut-hint ui-menu-shortcut">{shortcut}</kbd>}
    </Button>
  );
}
export const MenuSeparator = () => <hr role="separator" className="ui-menu-separator" />;
export const MenuLabel = ({children}: React.PropsWithChildren) => <span className="ui-caption ui-menu-label">{children}</span>;
