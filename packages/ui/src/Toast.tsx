import React, { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';

export interface ToastProps {
  /** Toast ID（用于移除） */
  id: string;
  /** 标题 */
  title?: string;
  /** 描述 */
  description?: string;
  /** 类型 */
  variant?: 'info' | 'success' | 'warning' | 'error';
  /** 持续时间（毫秒），0 表示不自动关闭 */
  duration?: number;
  /** 关闭回调 */
  onClose: (id: string) => void;
}

export const Toast: React.FC<ToastProps> = ({
  id,
  title,
  description,
  variant = 'info',
  duration = 4000,
  onClose,
}) => {
  const [isExiting, setIsExiting] = useState(false);

  useEffect(() => {
    if (duration > 0) {
      const timer = setTimeout(() => {
        handleClose();
      }, duration);

      return () => clearTimeout(timer);
    }
  }, [duration]);

  const handleClose = () => {
    setIsExiting(true);
    setTimeout(() => {
      onClose(id);
    }, 150); // 动画时长
  };

  const icons = {
    info: 'ℹ',
    success: '✓',
    warning: '⚠',
    error: '✕',
  };

  return (
    <div
      className={`toast toast-${variant} ${isExiting ? 'toast-exiting' : ''}`}
      role="alert"
      aria-live={variant === 'error' ? 'assertive' : 'polite'}
    >
      <span className="toast-icon" aria-hidden="true">
        {icons[variant]}
      </span>

      <div className="toast-content">
        {title && <div className="toast-title">{title}</div>}
        {description && <div className="toast-description">{description}</div>}
      </div>

      <button
        className="toast-close"
        onClick={handleClose}
        aria-label="关闭"
        type="button"
      >
        ✕
      </button>
    </div>
  );
};

Toast.displayName = 'Toast';

/* === Toast 容器和管理 Hook === */

interface ToastItem extends Omit<ToastProps, 'onClose'> {
  id: string;
}

let toastId = 0;
const listeners: Array<(toasts: ToastItem[]) => void> = [];
let toastsState: ToastItem[] = [];

function emitChange() {
  listeners.forEach((listener) => listener(toastsState));
}

export const toast = {
  show: (
    options: Omit<ToastProps, 'id' | 'onClose'>
  ): string => {
    const id = `toast-${++toastId}`;
    toastsState = [...toastsState, { id, ...options }];
    emitChange();
    return id;
  },

  dismiss: (id: string) => {
    toastsState = toastsState.filter((t) => t.id !== id);
    emitChange();
  },

  info: (title: string, description?: string) =>
    toast.show({ title, description, variant: 'info' }),

  success: (title: string, description?: string) =>
    toast.show({ title, description, variant: 'success' }),

  warning: (title: string, description?: string) =>
    toast.show({ title, description, variant: 'warning' }),

  error: (title: string, description?: string) =>
    toast.show({ title, description, variant: 'error' }),
};

export const ToastContainer: React.FC = () => {
  const [toasts, setToasts] = useState<ToastItem[]>([]);

  useEffect(() => {
    listeners.push(setToasts);
    return () => {
      const index = listeners.indexOf(setToasts);
      if (index > -1) {
        listeners.splice(index, 1);
      }
    };
  }, []);

  if (toasts.length === 0) return null;

  return createPortal(
    <div className="toast-container">
      {toasts.map((t) => (
        <Toast key={t.id} {...t} onClose={toast.dismiss} />
      ))}
    </div>,
    document.body
  );
};

ToastContainer.displayName = 'ToastContainer';
