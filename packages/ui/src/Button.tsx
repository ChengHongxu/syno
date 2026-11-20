import React from 'react';

export interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  /** 按钮样式变体 */
  variant?: 'default' | 'secondary' | 'ghost' | 'primary' | 'danger';
  /** 按钮尺寸 */
  size?: 'sm' | 'md' | 'lg';
  /** 加载状态 */
  loading?: boolean;
  /** 图标（左侧） */
  iconLeft?: React.ReactNode;
  /** 图标（右侧） */
  iconRight?: React.ReactNode;
}

/**
 * Button 组件
 *
 * 基于 Syno 设计系统的按钮组件，支持三种样式、三种尺寸和完整的五态。
 *
 * @example
 * ```tsx
 * <Button variant="primary" onClick={handleClick}>
 *   保存
 * </Button>
 *
 * <Button variant="default" iconLeft={<Icon />}>
 *   编辑
 * </Button>
 *
 * <Button variant="danger" loading>
 *   删除中...
 * </Button>
 * ```
 */
export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  (
    {
      variant = 'secondary',
      size = 'md',
      loading = false,
      iconLeft,
      iconRight,
      disabled,
      className = '',
      children,
      ...props
    },
    ref
  ) => {
    const baseClass = 'btn';
    const variantClass = `btn-${variant}`;
    const sizeClass = `btn-${size}`;
    const loadingClass = loading ? 'btn-loading' : '';

    const classes = [baseClass, variantClass, sizeClass, loadingClass, className]
      .filter(Boolean)
      .join(' ');

    return (
      <button
        ref={ref}
        className={classes}
        disabled={disabled || loading}
        {...props}
      >
        {loading && <span className="btn-spinner" aria-hidden="true" />}
        {!loading && iconLeft && <span className="btn-icon-left">{iconLeft}</span>}
        {children}
        {!loading && iconRight && <span className="btn-icon-right">{iconRight}</span>}
      </button>
    );
  }
);

Button.displayName = 'Button';

export const IconButton = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({className = '', variant = 'ghost', ...props}, ref) => (
    <Button ref={ref} variant={variant} className={`ui-icon-button ${className}`} {...props} />
  )
);
