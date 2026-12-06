import React from 'react';

export interface InputProps extends Omit<React.InputHTMLAttributes<HTMLInputElement>, 'size'> {
  /** 标签文字 */
  label?: string;
  /** 必填标记 */
  required?: boolean;
  /** 错误提示 */
  error?: string;
  /** 辅助文字 */
  helperText?: string;
  /** 输入框尺寸 */
  size?: 'sm' | 'md' | 'lg';
  /** 左侧图标 */
  iconLeft?: React.ReactNode;
  /** 右侧图标（可交互） */
  iconRight?: React.ReactNode;
  /** 包裹容器的类名 */
  wrapperClassName?: string;
}

/**
 * Input 组件
 *
 * 基于 Syno 设计系统的输入框，支持标签、错误提示、图标槽位和完整的五态。
 *
 * @example
 * ```tsx
 * <Input
 *   label="邮箱地址"
 *   required
 *   type="email"
 *   placeholder="your@email.com"
 *   error={errors.email}
 * />
 *
 * <Input
 *   label="搜索"
 *   iconLeft={<SearchIcon />}
 *   placeholder="搜索文档..."
 * />
 * ```
 */
export const Input = React.forwardRef<HTMLInputElement, InputProps>(
  (
    {
      label,
      required,
      error,
      helperText,
      size = 'md',
      iconLeft,
      iconRight,
      wrapperClassName = '',
      className = '',
      disabled,
      id,
      ...props
    },
    ref
  ) => {
    const autoId = React.useId();
    const inputId = id || `input-${autoId}`;
    const errorId = error ? `${inputId}-error` : undefined;
    const helperId = helperText ? `${inputId}-helper` : undefined;

    const inputClasses = [
      'input',
      `input-${size}`,
      error ? 'input-error' : '',
      iconLeft ? 'input-has-icon-left' : '',
      iconRight ? 'input-has-icon-right' : '',
      className,
    ]
      .filter(Boolean)
      .join(' ');

    return (
      <div className={`input-wrapper ${wrapperClassName}`}>
        {label && (
          <label
            htmlFor={inputId}
            className={`input-label ${required ? 'input-label-required' : ''}`}
          >
            {label}
          </label>
        )}

        <div className="input-container">
          {iconLeft && <span className="input-icon-left">{iconLeft}</span>}

          <input
            ref={ref}
            id={inputId}
            className={inputClasses}
            disabled={disabled}
            aria-invalid={!!error}
            aria-describedby={[errorId, helperId].filter(Boolean).join(' ') || undefined}
            {...props}
          />

          {iconRight && <span className="input-icon-right">{iconRight}</span>}
        </div>

        {error && (
          <span id={errorId} className="input-error-text" role="alert">
            {error}
          </span>
        )}

        {helperText && !error && (
          <span id={helperId} className="input-helper">
            {helperText}
          </span>
        )}
      </div>
    );
  }
);

Input.displayName = 'Input';
