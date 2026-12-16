import { LoadingSkeleton } from "../components/LoadingSkeleton.tsx";
import { Button, Input } from "@syno/ui";
import { useState, type FormEvent } from "react";
import { callOp } from "../lib/api.ts";
import { formatWorkspaceActorCounts, SPACE_LABEL, WORKSPACE_LABEL } from "../lib/domain-labels.ts";
import { getOpQuery, useOpQuery } from "../state/queryStore.ts";
import type { SpaceList } from "./space-settings.ts";
import { useSettingsIdentity } from "./useSettingsIdentity.ts";
import styles from "./ManagementPanel.module.css";

interface WorkspaceInfo {
  id: string;
  name: string;
}

export default function WorkspaceGeneralPanel({ token }: { token: string }) {
  const { data: workspace, error, refresh } = useOpQuery<WorkspaceInfo>("workspace.get", {}, token);
  const { data: spaces } = useOpQuery<SpaceList>("space.list", { includeArchived: true }, token);
  const { data: directory } = useOpQuery<{ principals: Array<{ kind: string }> }>("principal.list", {}, token);
  const { identity, error: identityError, retry: retryIdentity } = useSettingsIdentity(token);
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<{ text: string; error?: boolean }>();

  async function save(event: FormEvent) {
    event.preventDefault();
    const name = draft?.trim();
    if (!identity?.canManageWorkspace || !name || name === workspace?.name || saving) return;
    setSaving(true);
    setFeedback(undefined);
    try {
      const next = await callOp<WorkspaceInfo>("workspace.update", { name }, token);
      getOpQuery<WorkspaceInfo>("workspace.get", {}, token).updateData(() => next);
      setDraft(null);
      setFeedback({ text: `已保存${WORKSPACE_LABEL}名称。` });
    } catch (err) {
      setFeedback({ text: err instanceof Error ? err.message : `无法更新${WORKSPACE_LABEL}名称。`, error: true });
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className={`${styles.panel} ${styles.stack}`} aria-label={`${WORKSPACE_LABEL}概览`}>
      <h2 className={styles.title}>{WORKSPACE_LABEL}概览</h2>
      {Boolean(error) && <div className={styles.actions}><p role="alert" className={styles.error}>无法加载{WORKSPACE_LABEL}名称。</p><Button type="button" onClick={() => void refresh()}>重试</Button></div>}
      {identityError && <div className={styles.actions}><p role="alert" className={styles.error}>无法读取{WORKSPACE_LABEL}管理权限。</p><Button type="button" onClick={retryIdentity}>重试权限查询</Button></div>}
      {workspace && (
        <form className={styles.form} onSubmit={(event) => void save(event)}>
          <Input label={`${WORKSPACE_LABEL}名称`} value={draft ?? workspace.name} maxLength={200} readOnly={!identity?.canManageWorkspace}
            disabled={saving} onChange={(event) => setDraft(event.target.value)} />
          {identity?.canManageWorkspace && (
            <Button type="submit" variant="primary" loading={saving} disabled={!draft?.trim() || draft.trim() === workspace.name}>保存名称</Button>
          )}
          {feedback && <p className={`${styles.feedback} ${feedback.error ? styles.error : ""}`} role={feedback.error ? "alert" : "status"}>{feedback.text}</p>}
        </form>
      )}
      {!workspace && !error && <LoadingSkeleton variant="lines" rows={2} label={`正在加载${WORKSPACE_LABEL}…`} />}
      <dl className={styles.details}>
        <dt>成员与 Agent</dt>
        <dd>{directory ? formatWorkspaceActorCounts(directory.principals.filter((principal) => principal.kind === "human").length,
          directory.principals.filter((principal) => principal.kind === "agent").length) : "—"}</dd>
        <dt>{SPACE_LABEL}总数</dt><dd>{spaces?.spaces.length ?? "—"}</dd>
      </dl>
    </section>
  );
}
