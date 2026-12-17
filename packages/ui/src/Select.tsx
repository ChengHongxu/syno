import React, { useContext, useEffect, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { OverlayContext } from './overlayContext';
import { dismissOverlayOnEscape, isTopOverlay, registerOverlay } from './overlayStack';

export interface SelectOption {
  value: string;
  label: string;
  disabled?: boolean;
}

export interface SelectProps {
  /** 标签文字 */
  label?: string;
  /** 必填标记 */
  required?: boolean;
  /** 错误提示 */
  error?: string;
  /** 辅助文字 */
  helperText?: string;
  /** 选项列表 */
  options: SelectOption[];
  /** 单选时的当前值。多选请用 values */
  value?: string;
  /** 多选时的当前值集合 */
  values?: string[];
  /** 占位文字 */
  placeholder?: string;
  /** 多选模式：已选项以 chip 显示在触发器里 */
  multiple?: boolean;
  /** 禁用状态 */
  disabled?: boolean;
  /** 选择变化回调。多选时给数组 */
  onChange?: (value: string | string[]) => void;
  /** 尺寸 */
  size?: 'sm' | 'md' | 'lg';
  /** 包裹容器的类名 */
  wrapperClassName?: string;
  /** trigger 类名 */
  className?: string;
  /** 搜索框占位文字 */
  searchPlaceholder?: string;
}

/** 每行高度。虚拟滚动按它算可见窗口，改动要同步 Select.css 的 .option 高度 */
const ROW_H = 36;
/** 一次渲染的行数上限：低于这个数不做虚拟化，窗口外的行就照常渲染 */
const WINDOW_ROWS = 8;

/**
 * Select 组件
 *
 * 自绘 combobox（不是原生 `<select>`）：支持搜索过滤、多选、虚拟滚动与
 * 完整键盘导航（↑↓ 移动、Enter 选中、Esc 关闭、Backspace 退掉最后一个 chip）。
 *
 * 为什么不用原生：搜索、多选、自定义渲染都做不到，而原生下拉的键盘逻辑
 * 在浏览器手里，没法在同一套 ARIA 里和过滤后的列表对齐。
 *
 * @example
 * ```tsx
 * <Select label="优先级" options={opts} value={p} onChange={setP} />
 * <Select label="标签" multiple values={tags} onChange={setTags} options={opts} />
 * ```
 */
export const Select = React.forwardRef<HTMLButtonElement, SelectProps>(
  (
    {
      label,
      required,
      error,
      helperText,
      options,
      value,
      values,
      placeholder = '请选择',
      multiple = false,
      disabled = false,
      onChange,
      size = 'md',
      wrapperClassName = '',
      className = '',
      searchPlaceholder = '搜索…',
    },
    ref
  ) => {
    const autoId = useId();
    const parentId = useContext(OverlayContext);
    const selectId = `select-${autoId}`;
    const listId = `${selectId}-list`;
    const errorId = error ? `${selectId}-error` : undefined;
    const helperId = helperText ? `${selectId}-helper` : undefined;

    const [open, setOpen] = useState(false);
    const [query, setQuery] = useState('');
    const [active, setActive] = useState(0);
    const [scrollTop, setScrollTop] = useState(0);

    const rootRef = useRef<HTMLDivElement>(null);
    const triggerRef = useRef<HTMLButtonElement | null>(null);
    const searchRef = useRef<HTMLInputElement>(null);
    const popRef = useRef<HTMLDivElement>(null);
    const listRef = useRef<HTMLDivElement>(null);

    // 外部 ref 与内部 triggerRef 指向同一个按钮：内部要它来归还焦点
    useImperativeHandle(ref, () => triggerRef.current as HTMLButtonElement, []);
    const mergedRef = (node: HTMLButtonElement | null) => {
      triggerRef.current = node;
    };

    const selected = useMemo(() => {
      if (multiple) return new Set(values ?? []);
      return new Set(value ? [value] : []);
    }, [multiple, value, values]);

    const filtered = useMemo(() => {
      const q = query.trim().toLowerCase();
      if (!q) return options;
      return options.filter((o) => o.label.toLowerCase().includes(q));
    }, [options, query]);

    // 过滤后列表变了，高亮回到第一项。不重置的话高亮会停在一个
    // 已经不在列表里的下标上，Enter 选到空的
    useEffect(() => {
      setActive(0);
      setScrollTop(0);
      if (listRef.current) listRef.current.scrollTop = 0;
    }, [query]);

    // 关闭时清掉搜索词，下次打开是全量列表
    useEffect(() => {
      if (open) {
        const id = requestAnimationFrame(() => searchRef.current?.focus());
        return () => cancelAnimationFrame(id);
      }
      setQuery('');
      return undefined;
    }, [open]);

    useLayoutEffect(() => {
      const content = popRef.current;
      const opener = triggerRef.current;
      if (!open || !content || !opener) return;
      const unregister = registerOverlay({ id: listId, parentId, content, opener });
      const onDown = (e: PointerEvent) => {
        if (isTopOverlay(listId) && !rootRef.current?.contains(e.target as Node)) setOpen(false);
      };
      const onKey = (e: KeyboardEvent) => dismissOverlayOnEscape(listId, e, () => {
        setOpen(false);
        opener.focus({ preventScroll: true });
      });
      document.addEventListener('pointerdown', onDown, true);
      document.addEventListener('keydown', onKey);
      return () => {
        document.removeEventListener('pointerdown', onDown, true);
        document.removeEventListener('keydown', onKey);
        unregister();
      };
    }, [open, listId, parentId]);

    const commit = (opt: SelectOption) => {
      if (opt.disabled) return;
      if (multiple) {
        const next = new Set(selected);
        if (next.has(opt.value)) next.delete(opt.value);
        else next.add(opt.value);
        onChange?.([...next]);
        // 多选不关闭，方便连续勾选
        return;
      }
      onChange?.(opt.value);
      setOpen(false);
      triggerRef.current?.focus();
    };

    const moveActive = (delta: number) => {
      if (filtered.length === 0) return;
      let next = active;
      // 跳过 disabled 项，别让高亮停在点不动的行上
      for (let i = 0; i < filtered.length; i++) {
        next = (next + delta + filtered.length) % filtered.length;
        if (!filtered[next]?.disabled) break;
      }
      setActive(next);
      ensureVisible(next);
    };

    /** 高亮行滚进可见窗口。虚拟化之后它可能还没渲染，所以按行号算偏移 */
    const ensureVisible = (index: number) => {
      const el = listRef.current;
      if (!el) return;
      const top = index * ROW_H;
      const bottom = top + ROW_H;
      if (top < el.scrollTop) el.scrollTop = top;
      else if (bottom > el.scrollTop + el.clientHeight) el.scrollTop = bottom - el.clientHeight;
      setScrollTop(el.scrollTop);
    };

    const onKeyDown = (e: React.KeyboardEvent) => {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        if (!open) setOpen(true);
        else moveActive(1);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        if (!open) setOpen(true);
        else moveActive(-1);
        return;
      }
      if (e.key === 'Enter' || (e.key === ' ' && e.target !== searchRef.current)) {
        e.preventDefault();
        if (!open) {
          setOpen(true);
          return;
        }
        const opt = filtered[active];
        if (opt) commit(opt);
        return;
      }
      if (e.key === 'Backspace' && multiple && !query && (values ?? []).length > 0) {
        // 搜索框空着时退格退掉最后一个 chip，和常见标签输入一致
        e.preventDefault();
        const last = (values ?? [])[(values ?? []).length - 1];
        if (last) onChange?.((values ?? []).filter((v) => v !== last));
        return;
      }
      if (e.key === 'Tab') setOpen(false);
    };

    const labelOf = (v: string) => options.find((o) => o.value === v)?.label ?? v;

    // 选中值的展示：单选显示文字，多选显示 chip
    const triggerText = (() => {
      if (multiple) {
        const picked = values ?? [];
        if (picked.length === 0) return null;
        return (
          <>
            {picked.map((v) => (
              <span key={v} className="select-chip">
                {labelOf(v)}
              </span>
            ))}
          </>
        );
      }
      return value ? labelOf(value) : null;
    })();

    const virtual = filtered.length > WINDOW_ROWS;
    const viewH = Math.min(filtered.length, WINDOW_ROWS) * ROW_H;
    const start = virtual ? Math.max(0, Math.floor(scrollTop / ROW_H) - 1) : 0;
    const end = virtual ? Math.min(filtered.length, start + WINDOW_ROWS + 2) : filtered.length;
    const rows = filtered.slice(start, end);

    const wrapperClasses = [
      'select',
      `select-${size}`,
      disabled ? 'select-disabled' : '',
      error ? 'select-error' : '',
      wrapperClassName,
    ]
      .filter(Boolean)
      .join(' ');

    return (
      <div className={wrapperClasses} ref={rootRef}>
        {label && (
          <label htmlFor={selectId} className={`select-label ${required ? 'select-label-required' : ''}`}>
            {label}
          </label>
        )}

        <button
          ref={mergedRef}
          id={selectId}
          type="button"
          className={`select-trigger ${open ? 'select-trigger-open' : ''} ${className}`}
          disabled={disabled}
          onClick={() => setOpen((v) => !v)}
          onKeyDown={onKeyDown}
          aria-haspopup="listbox"
          aria-expanded={open}
          aria-controls={listId}
          aria-invalid={!!error}
          aria-describedby={[errorId, helperId].filter(Boolean).join(' ') || undefined}
        >
          <span className={`select-value ${triggerText === null ? 'select-placeholder' : ''}`}>
            {triggerText ?? placeholder}
          </span>
          <span className="select-icon" aria-hidden="true">
            ▾
          </span>
        </button>

        {open && (
          <div ref={popRef} className="select-pop" onKeyDown={onKeyDown}>
            <input
              ref={searchRef}
              className="select-search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={searchPlaceholder}
              aria-label="搜索选项"
              aria-controls={listId}
              autoComplete="off"
            />
            <div
              ref={listRef}
              id={listId}
              className="select-list"
              role="listbox"
              aria-label={label ?? '选项'}
              aria-multiselectable={multiple || undefined}
              style={virtual ? { height: viewH } : undefined}
              onScroll={(e) => {
                if (virtual) setScrollTop((e.target as HTMLDivElement).scrollTop);
              }}
            >
              {filtered.length === 0 && <p className="select-empty">没有匹配的选项</p>}
              {virtual && <div style={{ height: start * ROW_H }} aria-hidden />}
              {rows.map((opt, i) => {
                const index = start + i;
                const isSel = selected.has(opt.value);
                return (
                  <button
                    key={opt.value}
                    type="button"
                    role="option"
                    aria-selected={isSel}
                    disabled={opt.disabled}
                    className={`select-option ${index === active ? 'select-option-active' : ''} ${
                      isSel ? 'select-option-selected' : ''
                    }`}
                    onMouseEnter={() => setActive(index)}
                    onClick={() => commit(opt)}
                  >
                    <span className="select-option-label">{opt.label}</span>
                    {isSel && (
                      <span className="select-check" aria-hidden="true">
                        ✓
                      </span>
                    )}
                  </button>
                );
              })}
              {virtual && <div style={{ height: (filtered.length - end) * ROW_H }} aria-hidden />}
            </div>
          </div>
        )}

        {error && (
          <span id={errorId} className="select-error-text" role="alert">
            {error}
          </span>
        )}

        {helperText && !error && (
          <span id={helperId} className="select-helper">
            {helperText}
          </span>
        )}
      </div>
    );
  }
);

Select.displayName = 'Select';
