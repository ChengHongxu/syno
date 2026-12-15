import { ModalShell } from "@syno/ui";
import GraphPage from "./GraphPage.tsx";
import styles from "./GraphViewModal.module.css";

export interface GraphViewModalProps {
  open: boolean;
  token: string;
  spaceId: string | null;
  activeNodeId: string | null;
  initialMode?: "global" | "local";
  onOpenNode: (nodeId: string) => void;
  onClose: () => void;
}

export default function GraphViewModal({ open, onClose, onOpenNode, ...graph }: GraphViewModalProps) {
  return (
    <ModalShell open={open} onClose={onClose} showCloseButton={false} className={styles.frame} aria-label="知识图谱">
      <div className={styles.content} data-testid="graph-view-modal">
        <GraphPage {...graph} onClose={onClose} onOpenNode={(nodeId) => {
          onClose();
          onOpenNode(nodeId);
        }} />
      </div>
    </ModalShell>
  );
}
