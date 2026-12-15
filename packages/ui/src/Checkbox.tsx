import type React from 'react';

export interface CheckboxProps extends Omit<React.InputHTMLAttributes<HTMLInputElement>, 'type' | 'defaultChecked'> {
  checked: boolean;
  indeterminate?: boolean;
}

export function Checkbox({ checked, indeterminate = false, className, onChange, ...props }: CheckboxProps) {
  return (
    <input {...props} className={className ? `ui-checkbox ${className}` : 'ui-checkbox'} type="checkbox" checked={checked}
      aria-checked={indeterminate ? 'mixed' : checked}
      ref={input => { if (input) input.indeterminate = indeterminate; }}
      onChange={event => {
        event.currentTarget.indeterminate = indeterminate;
        onChange?.(event);
      }} />
  );
}
