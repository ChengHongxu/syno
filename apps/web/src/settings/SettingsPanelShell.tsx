import type { ReactNode } from "react";
import { ModalShell } from "@syno/ui";

interface Props {
  embedded: boolean;
  drawer?: boolean;
  label: string;
  className: string;
  onClose: () => void;
  children: ReactNode;
}

export function SettingsPanelShell({ embedded, drawer, label, className, onClose, children }: Props) {
  if (embedded) return <section role="region" aria-label={label} className={className}>{children}</section>;
  return (
    <ModalShell open drawer={drawer} aria-label={label} className={className} onClose={onClose} showCloseButton={false}>
      {children}
    </ModalShell>
  );
}
