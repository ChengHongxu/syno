import { Button, DialogFooter } from "@syno/ui";
import { useEffect, useId, useRef } from "react";
import { ConfirmDialog, type ConfirmDialogProps } from "../components/ConfirmDialog.tsx";
import styles from "./ManagementPanel.module.css";

type Props = Omit<ConfirmDialogProps, "open" | "prompt" | "onConfirm"> & {
  embedded?: boolean;
  onConfirm: () => void;
};

export function SettingsConfirmDialog({ embedded, ...props }: Props) {
  const labelId = useId();
  const cancelRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!embedded) return;
    const opener = document.activeElement;
    cancelRef.current?.focus();
    return () => {
      if (opener instanceof HTMLElement && opener.isConnected && document.activeElement === document.body) opener.focus();
    };
  }, [embedded]);

  if (!embedded) return <ConfirmDialog open {...props} />;

  return (
    <section className={styles.confirm} aria-labelledby={labelId} onKeyDown={(event) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      props.onCancel();
    }}>
      <h4 id={labelId} className={styles.sectionTitle}>{props.title}</h4>
      <p className={styles.hint}>{props.message}</p>
      <DialogFooter>
        <Button ref={cancelRef} type="button" onClick={props.onCancel}>{props.cancelLabel ?? "取消"}</Button>
        <Button type="button" variant={props.danger ? "danger" : "primary"} onClick={props.onConfirm}>{props.confirmLabel ?? "确认"}</Button>
      </DialogFooter>
    </section>
  );
}
