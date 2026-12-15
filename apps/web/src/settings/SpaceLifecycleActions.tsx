import { Button } from "@syno/ui";
import { useState } from "react";
import { callOp } from "../lib/api.ts";
import { SPACE_LABEL, WORKSPACE_LABEL } from "../lib/domain-labels.ts";
import { getOpQuery } from "../state/queryStore.ts";
import { SettingsConfirmDialog } from "./SettingsConfirmDialog.tsx";
import { ALL_SPACES, type ManagedSpace, type SpaceList } from "./space-settings.ts";
import styles from "./ManagementPanel.module.css";

type Action = "archive" | "restore" | "delete";

const ACTION_LABELS: Record<Action, string> = { archive: "归档", restore: "恢复", delete: "删除" };

const CONSEQUENCES: Record<Action, string> = {
  archive: `归档后会从活跃${SPACE_LABEL}列表中隐藏，可随时恢复。`,
  restore: `恢复后会重新出现在活跃${SPACE_LABEL}列表中。`,
  delete: `删除后${SPACE_LABEL}会移入回收站。`,
};

interface Props {
  token: string;
  space: ManagedSpace;
  lastActive: boolean;
  embedded?: boolean;
  disabled?: boolean;
  onChanged?: () => void;
  onDeleted?: (spaceId: string) => void;
  onFeedback: (text: string, error?: boolean) => void;
}

export function SpaceLifecycleActions({ token, space, lastActive, embedded, disabled, onChanged, onDeleted, onFeedback }: Props) {
  const [pending, setPending] = useState<Action>();
  const [busy, setBusy] = useState(false);
  const availability = space.archivedAt ? "restore" : "archive";
  const reason = `${WORKSPACE_LABEL}必须至少保留一个活跃${SPACE_LABEL}。`;

  async function apply(action: Action) {
    if (busy || disabled || (lastActive && action !== "restore")) return;
    setPending(undefined);
    setBusy(true);
    try {
      const { space: updated } = await callOp<{ space: ManagedSpace }>(`space.${action}`, { spaceId: space.id }, token);
      getOpQuery<SpaceList>("space.list", ALL_SPACES, token).updateData((data) => ({
        spaces: action === "delete" ? (data?.spaces ?? []).filter((item) => item.id !== space.id)
          : (data?.spaces ?? [updated]).map((item) => item.id === space.id ? updated : item),
      }));
      onFeedback(`已${ACTION_LABELS[action]}「${space.name}」。`);
      onChanged?.();
      if (action === "delete") onDeleted?.(space.id);
    } catch (err) {
      onFeedback(err instanceof Error ? err.message : `无法${ACTION_LABELS[action]}${SPACE_LABEL}。`, true);
      void getOpQuery<SpaceList>("space.list", ALL_SPACES, token).refresh({ fresh: true });
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <div className={styles.actions}>
        <Button type="button" size="sm" variant="danger" disabled={disabled || busy || (lastActive && availability === "archive")}
          title={lastActive ? reason : undefined} onClick={() => setPending(availability)}>{ACTION_LABELS[availability]}{SPACE_LABEL}</Button>
        <Button type="button" size="sm" variant="danger" disabled={disabled || busy || lastActive}
          title={lastActive ? reason : undefined} onClick={() => setPending("delete")}>{ACTION_LABELS.delete}{SPACE_LABEL}</Button>
      </div>
      {lastActive && <p className={styles.hint}>{reason}</p>}
      {pending && (
        <SettingsConfirmDialog embedded={embedded} danger title={`${ACTION_LABELS[pending]}${SPACE_LABEL}`} confirmLabel={`${ACTION_LABELS[pending]}${SPACE_LABEL}`}
          message={`确认${ACTION_LABELS[pending]}「${space.name}」？${CONSEQUENCES[pending]}`}
          onCancel={() => setPending(undefined)} onConfirm={() => void apply(pending)} />
      )}
    </>
  );
}
