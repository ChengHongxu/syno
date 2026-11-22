import type { ComponentProps } from "react";
import { ModalShell } from "@syno/ui";

interface Props {
  embedded: boolean;
  drawer?: boolean;
  label: string;
  className?: string;
  onClose: () => void;
  children: ComponentProps<typeof ModalShell>["children"];
}

export function SettingsPanelShell({ embedded, drawer, label, className, onClose, children }: Props) {
  if (embedded) return <section role="region" aria-label={label} className={className}>{children as React.ReactNode}</section>;
  return (
    <ModalShell open drawer={drawer} aria-label={label} className={className} onClose={onClose} showCloseButton={false}>
      {children}
    </ModalShell>
  );
}
