import { useEffect, useState } from "react";
import { Button, Input, Modal } from "@syno/ui";

export interface ConfirmDialogProps {
  open: boolean;
  title: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
  /** 若提供 inputLabel 或 inputPlaceholder，则切换为带输入框的 Prompt 模式 */
  prompt?: {
    label?: string;
    placeholder?: string;
    defaultValue?: string;
  };
  onConfirm: (value: string) => void;
  onCancel: () => void;
}

/**
 * 统一确认 / 输入弹窗，替代阻塞主线程且样式割裂的浏览器原生 confirm() / prompt()。
 */
export function ConfirmDialog({
  open,
  title,
  message,
  confirmLabel = "确认",
  cancelLabel = "取消",
  danger = false,
  prompt,
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  const [value, setValue] = useState(prompt?.defaultValue ?? "");

  useEffect(() => {
    if (open) {
      setValue(prompt?.defaultValue ?? "");
    }
  }, [open, prompt?.defaultValue]);

  const submit = () => onConfirm(value);

  return (
    <Modal
      open={open}
      onClose={onCancel}
      title={title}
      size="sm"
      footer={
        <>
          <Button type="button" variant="default" onClick={onCancel}>
            {cancelLabel}
          </Button>
          <Button type="button" variant={danger ? "danger" : "primary"} onClick={submit}>
            {confirmLabel}
          </Button>
        </>
      }
    >
      <p style={{ margin: 0, whiteSpace: "pre-line", color: "var(--text-primary)", fontSize: "var(--text-sm)", lineHeight: 1.6 }}>
        {message}
      </p>
      {prompt && (
        <div style={{ marginTop: "var(--space-3)" }}>
          <Input
            label={prompt.label}
            placeholder={prompt.placeholder}
            value={value}
            onChange={(e) => setValue(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === "Enter") {
                e.preventDefault();
                submit();
              }
            }}
            autoFocus
          />
        </div>
      )}
    </Modal>
  );
}
