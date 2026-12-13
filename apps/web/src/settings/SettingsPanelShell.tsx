import type { ComponentProps, ReactNode } from "react";
import { ModalShell } from "@syno/ui";
import styles from "./SettingsPanelShared.module.css";

interface Props {
  embedded: boolean;
  drawer?: boolean;
  label: string;
  className?: string;
  onClose: () => void;
  children: ComponentProps<typeof ModalShell>["children"];
}

export function SettingsPanelShell({ embedded, drawer, label, className, onClose, children }: Props) {
  if (embedded) return <section role="region" aria-label={label} className={className}>{children as ReactNode}</section>;
  return (
    <ModalShell open drawer={drawer} aria-label={label} className={className} onClose={onClose} showCloseButton={false}>
      {children}
    </ModalShell>
  );
}

export function SettingsPanelHeader({ title, description, actions }: {
  title: string;
  description: ReactNode;
  actions: ReactNode;
}) {
  return (
    <header className={styles.headerRow}>
      <div className={styles.intro}>
        <h2 className={styles.title}>{title}</h2>
        <p className={styles.desc}>{description}</p>
      </div>
      <div className={`${styles.actionsRow} ${styles.headerActions}`}>{actions}</div>
    </header>
  );
}
