import { ModalShell } from "@syno/ui";
import { WORKSPACE_LABEL } from "../lib/domain-labels.ts";
import { SettingsPage, type SettingsPageProps, type SettingsTab } from "./SettingsPage.tsx";
import styles from "./WorkspaceSettingsModal.module.css";

export type { SettingsTab } from "./SettingsPage.tsx";

export interface WorkspaceSettingsModalProps extends Omit<SettingsPageProps, "embedded" | "onSelectTab" | "initialTab" | "onPickVault"> {
  spaceId: string | null;
  spaceName: string;
  initialTab?: SettingsTab;
  onClose: () => void;
  /** 兼容旧 Shell 的文件夹选择回调，设置面板使用自己的目标空间选择器。 */
  onPickVault: () => void;
  onNavigateNode: (nodeId: string) => void;
  onDataChanged: () => void;
  onImported: (rootNodeId: string | null, targetSpaceId: string) => void;
}

export default function WorkspaceSettingsModal({ onPickVault: _legacyPickVault, ...props }: WorkspaceSettingsModalProps) {
  return (
    <ModalShell open onClose={props.onClose} showCloseButton={false} className={styles.frame} aria-label={`${WORKSPACE_LABEL}设置`}>
      <SettingsPage {...props} embedded />
    </ModalShell>
  );
}
