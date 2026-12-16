import styles from "./LoadingSkeleton.module.css";

export function LoadingSkeleton({ label, variant = "list", rows = 3 }: {
  label: string;
  variant?: "list" | "cards" | "lines";
  rows?: number;
}) {
  return (
    <div className={styles.skeleton} data-variant={variant} role="status" aria-busy="true" aria-label={label}>
      {Array.from({ length: rows }, (_, index) => <div className={styles.row} key={index} aria-hidden="true" />)}
    </div>
  );
}
