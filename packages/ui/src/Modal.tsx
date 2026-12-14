import React, { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';

export interface ModalProps {
  /** 是否打开 */
  open: boolean;
  /** 关闭回调 */
  onClose: () => void;
  /** 标题 */
  title?: string;
  /** 子元素 */
  children: React.ReactNode;
  /** 底部操作区 */
  footer?: React.ReactNode;
  /** 尺寸 */
  size?: 'sm' | 'md' | 'lg' | 'xl';
  /** 点击遮罩是否关闭 */
  closeOnOverlayClick?: boolean;
  /** 是否显示关闭按钮 */
  showCloseButton?: boolean;
  transparent?: boolean;
  className?: string;
  'aria-label'?: string;
  drawer?: boolean;
  inline?: boolean;
  /** 桌面侧栏等区域可继续操作时，使用非模态面板 */
  modal?: boolean;
}

/**
 * Modal 组件
 *
 * 基于 Syno 设计系统的模态框，支持焦点陷阱和键盘导航。
 *
 * @example
 * ```tsx
 * <Modal
 *   open={isOpen}
 *   onClose={() => setIsOpen(false)}
 *   title="确认删除"
 *   footer={
 *     <>
 *       <Button variant="default" onClick={() => setIsOpen(false)}>
 *         取消
 *       </Button>
 *       <Button variant="danger" onClick={handleDelete}>
 *         删除
 *       </Button>
 *     </>
 *   }
 * >
 *   此操作不可撤销，确定要删除吗？
 * </Modal>
 * ```
 */
export const Modal: React.FC<ModalProps> = ({
  open,
  onClose,
  title,
  children,
  footer,
  size = 'md',
  closeOnOverlayClick = true,
  showCloseButton = true,
  transparent, className, 'aria-label': label, drawer, inline, modal = true,
}) => {
  const contentRef = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;

  useEffect(() => {
    if (!open) return;

    // 关闭后把焦点还回去。不还的话，焦点随 portal 一起丢掉，键盘用户
    // 会落回 document.body，接着按 Tab 是从页面最开头走
    const previouslyFocused = document.activeElement as HTMLElement | null;
    const content = contentRef.current;

    const focusables = (): HTMLElement[] => {
      const root = contentRef.current;
      if (!root) return [];
      // 只取真的能拿到焦点的：隐藏的、disabled 的、tabindex="-1" 的都不算
      return Array.from(
        root.querySelectorAll<HTMLElement>(
          'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
        )
      ).filter((el) => el.offsetParent !== null || el === document.activeElement);
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') {
        if (!modal && e.defaultPrevented) return;
        e.preventDefault();
        close.current();
        return;
      }
      if (!modal || e.key !== 'Tab') return;

      // 焦点陷阱：弹层里没有可聚焦元素时，Tab 原地吃掉，别漏到后面的页面
      const items = focusables();
      if (items.length === 0) {
        e.preventDefault();
        return;
      }

      const first = items[0]!;
      const last = items[items.length - 1]!;
      const active = document.activeElement;
      // 焦点已经在弹层外（点过遮罩空白等），一律拉回第一个
      const inside = contentRef.current?.contains(active as Node) ?? false;

      if (!inside) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
        return;
      }
      if (e.shiftKey && active === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && active === last) {
        e.preventDefault();
        first.focus();
      }
    };

    const previousOverflow = document.body.style.overflow;
    if (modal) {
      document.addEventListener('keydown', handleKeyDown);
      document.body.style.overflow = 'hidden';
    } else {
      window.addEventListener('keydown', handleKeyDown);
    }

    // 打开时先把焦点送进弹层，否则第一次 Tab 是从页面起点走的
    const raf = requestAnimationFrame(() => {
      const items = focusables();
      (items[0] ?? contentRef.current)?.focus();
    });

    return () => {
      if (modal) {
        document.removeEventListener('keydown', handleKeyDown);
        document.body.style.overflow = previousOverflow;
      } else {
        window.removeEventListener('keydown', handleKeyDown);
      }
      cancelAnimationFrame(raf);
      const active = document.activeElement;
      if (modal || active === document.body || content?.contains(active)) previouslyFocused?.focus?.();
    };
  }, [open, modal]);

  if (!open) return null;

  const handleOverlayClick = (e: React.MouseEvent) => {
    if (closeOnOverlayClick && e.target === e.currentTarget) {
      e.preventDefault();
      onClose();
    }
  };

  const dialog = (
    <div className="modal-overlay" data-transparent={transparent || undefined} data-drawer={drawer || undefined} data-nonmodal={!modal || undefined} onMouseDown={handleOverlayClick}>
      <div
        ref={contentRef}
        className={className ?? `modal-content modal-content-${size}`} role="dialog" aria-modal={modal || undefined} aria-label={label ?? title}
        tabIndex={-1}
      >
        {(title || showCloseButton) && (
          <div className="modal-header">
            {title && <h2 className="modal-title">{title}</h2>}
            {showCloseButton && (
              <button
                className="modal-close"
                onClick={onClose}
                aria-label="关闭"
                type="button"
              >
                ✕
              </button>
            )}
          </div>
        )}

        {className ? children : <div className="modal-body">{children}</div>}

        {footer && <div className="modal-footer">{footer}</div>}
      </div>
    </div>
  );
  return inline ? dialog : createPortal(dialog, document.body);
};

Modal.displayName = 'Modal';
export const ModalShell = Modal;
export const Drawer = (props: ModalProps) => <Modal {...props} drawer />;
