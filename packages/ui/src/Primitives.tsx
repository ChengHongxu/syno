import React, { useId, useState } from 'react';
import { Button } from './Button';

export const focusVisible = 'ui-focus-visible';
export const reducedMotion = 'ui-reduced-motion';

export function Popover({label, children, side = 'bottom', arrow = true}: React.PropsWithChildren<{label: string; side?: 'top' | 'bottom'; arrow?: boolean}>) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const trigger = React.useRef<HTMLButtonElement>(null);
  return <span className="ui-anchor" onBlur={event => {
    if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
  }} onKeyDown={event => {
    if (event.key === 'Escape' && open) { event.stopPropagation(); setOpen(false); trigger.current?.focus(); }
  }}><Button ref={trigger} aria-expanded={open} aria-controls={id} onClick={()=>setOpen(!open)}>{label}</Button>
    {open && <span id={id} className="ui-pop" data-side={side} data-arrow={arrow}>{children}</span>}
  </span>;
}

export function Tooltip({label, children}: {label: string; children: React.ReactElement<{'aria-describedby'?: string}>}) {
  const id = useId();
  return <span className="ui-anchor ui-tooltip">{React.cloneElement(children, {'aria-describedby': id})}<span id={id} role="tooltip" className="ui-pop" data-side="top">{label}</span></span>;
}

export const Textarea = React.forwardRef<HTMLTextAreaElement, React.TextareaHTMLAttributes<HTMLTextAreaElement>>((props, ref) => <textarea {...props} ref={ref} className={`input ui-textarea ${props.className ?? ''}`} />);
export const tagColors = ['gray','brown','orange','yellow','green','teal','blue','purple','pink','red'] as const;
export function Tag({color='gray', size='md', children}: React.PropsWithChildren<{color?: typeof tagColors[number]; size?: 'sm'|'md'}>) {
  return <span className="ui-tag" data-size={size} style={{background:`var(--tag-${color}-bg)`,color:`var(--tag-${color}-ink)`}}>{children}</span>;
}
export const EmptyState = ({children, className}: React.PropsWithChildren<{className?: string}>) => <div className={['ui-empty', className].filter(Boolean).join(' ')}>{children}</div>;
