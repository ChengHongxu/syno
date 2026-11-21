import type { ComponentPropsWithoutRef } from "react";
import { Drawer } from "@syno/ui";
import styles from "./Shell.module.css";

type Props = ComponentPropsWithoutRef<"aside"> & { narrow: boolean; onClose: () => void };

export function DocumentPanel({ narrow, onClose, ...props }: Props) {
  if (!narrow) return <aside {...props} onKeyDown={(event) => {
    if (event.key === "Escape" && !event.defaultPrevented) onClose();
  }} />;

  return (
    <Drawer open onClose={onClose} aria-label={props["aria-label"]} showCloseButton={false} className={styles.documentDrawer}>
      <aside {...props} />
    </Drawer>
  );
}
