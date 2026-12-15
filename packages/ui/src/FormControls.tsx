import React, { useId } from 'react';
import { Button } from './Button';

type GroupLabel = Pick<React.AriaAttributes, 'aria-label' | 'aria-labelledby'>;

export interface RadioOption<Value extends string = string> {
  value: Value;
  label: React.ReactNode;
  disabled?: boolean;
}

export interface RadioGroupProps<Value extends string = string> extends GroupLabel {
  name?: string;
  options: readonly RadioOption<Value>[];
  value: Value;
  onChange: (value: Value) => void;
  disabled?: boolean;
}

export function RadioGroup<Value extends string>({ name, options, value, onChange, disabled, ...label }: RadioGroupProps<Value>) {
  const id = useId();
  return (
    <div {...label} className="ui-radio-group" role="radiogroup" aria-disabled={disabled || undefined}>
      {options.map(option => (
        <label className="ui-radio-label" key={option.value}>
          <input className="ui-radio" type="radio" name={name ?? id} value={option.value}
            checked={value === option.value} disabled={disabled || option.disabled}
            onChange={() => onChange(option.value)} />
          {option.label}
        </label>
      ))}
    </div>
  );
}

export type BadgeTone = 'neutral' | 'info' | 'success' | 'warning' | 'danger' | 'agent';

export interface BadgeProps extends React.HTMLAttributes<HTMLSpanElement> {
  tone?: BadgeTone;
}

export function Badge({ tone = 'neutral', className, ...props }: BadgeProps) {
  return <span {...props} data-tone={tone} className={className ? `ui-badge ${className}` : 'ui-badge'} />;
}

export interface TabOption<Value extends string = string> {
  value: Value;
  label: React.ReactNode;
  count?: number;
  content?: React.ReactNode;
  disabled?: boolean;
}

export interface TabsProps<Value extends string = string> extends GroupLabel {
  options: readonly TabOption<Value>[];
  value: Value;
  onChange: (value: Value) => void;
}

export function Tabs<Value extends string>({ options, value, onChange, ...label }: TabsProps<Value>) {
  const id = useId();
  const available = options.filter(option => !option.disabled);
  const tabStop = available.find(option => option.value === value) ?? available[0];

  function onKeyDown(event: React.KeyboardEvent<HTMLButtonElement>, current: TabOption<Value>) {
    const { key } = event;
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(key)) return;
    event.preventDefault();
    const index = available.indexOf(current);
    const step = key === 'ArrowRight' ? 1 : -1;
    const nextIndex = key === 'Home' ? 0 : key === 'End' ? available.length - 1
      : (index + step + available.length) % available.length;
    const next = available[nextIndex];
    if (next && next !== current) {
      document.getElementById(`${id}-tab-${next.value}`)?.focus();
      onChange(next.value);
    }
  }

  return (
    <>
      <div {...label} className="ui-tabs" role="tablist">
        {options.map(option => (
          <button key={option.value} id={`${id}-tab-${option.value}`} type="button" role="tab" className="ui-tab"
            aria-selected={value === option.value} aria-controls={option.content == null ? undefined : `${id}-panel-${option.value}`}
            tabIndex={tabStop === option ? 0 : -1} disabled={option.disabled}
            onClick={() => onChange(option.value)} onKeyDown={event => onKeyDown(event, option)}>
            {option.label}
            {option.count != null && <Badge>{option.count}</Badge>}
          </button>
        ))}
      </div>
      {options.map(option => option.content == null ? null : (
        <div key={option.value} id={`${id}-panel-${option.value}`} role="tabpanel" tabIndex={0}
          aria-labelledby={`${id}-tab-${option.value}`} hidden={value !== option.value}>
          {option.content}
        </div>
      ))}
    </>
  );
}

export interface SpaceFilterOption {
  id: string;
  name: string;
}

export interface SpaceFilterControlProps {
  spaces: readonly SpaceFilterOption[];
  value: string | null;
  onChange: (value: string | null) => void;
  'aria-label'?: string;
}

export function SpaceFilterControl({ spaces, value, onChange, 'aria-label': label = '空间筛选' }: SpaceFilterControlProps) {
  return (
    <div className="ui-space-filter" role="group" aria-label={label}>
      <Button type="button" size="sm" variant="ghost" aria-pressed={value === null} onClick={() => onChange(null)}>全部空间</Button>
      {spaces.map(space => (
        <Button key={space.id} type="button" size="sm" variant="ghost" aria-pressed={value === space.id}
          onClick={() => onChange(space.id)}>{space.name}</Button>
      ))}
    </div>
  );
}
