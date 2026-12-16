import { ModalShell } from "@syno/ui";
import { WORKSPACE_LABEL } from "../lib/domain-labels.ts";
import { SettingsPage, type SettingsPageProps, type SettingsTab } from "./SettingsPage.tsx";
import styles from "./WorkspaceSettingsModal.module.css";

export type { SettingsTab } from "./SettingsPage.tsx";

export interface WorkspaceSettingsModalProps extends Omit<SettingsPageProps, "initialTab"> {
  spaceId: string | null;
  spaceName: string;
  initialTab?: SettingsTab;
  onClose: () => void;
  onNavigateNode: (nodeId: string) => void;
  onDataChanged: () => void;
  onImported: (rootNodeId: string | null, targetSpaceId: string) => void;
}

export default function WorkspaceSettingsModal(props: WorkspaceSettingsModalProps) {
  return (
    <ModalShell open onClose={props.onClose} showCloseButton={false} className={styles.frame} aria-label={`${WORKSPACE_LABEL}设置`}>
      <SettingsPage {...props} />
    </ModalShell>
  );
}
