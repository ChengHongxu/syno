import { LoadingSkeleton } from "../components/LoadingSkeleton.tsx";
import { Badge, Button, Input } from "@syno/ui";
import { useState, type FormEvent } from "react";
import { callOp } from "../lib/api.ts";
import { SPACE_LABEL } from "../lib/domain-labels.ts";
import { AppLink } from "../router/AppLink.tsx";
import { getOpQuery, useOpQuery } from "../state/queryStore.ts";
import { SpaceLifecycleActions } from "./SpaceLifecycleActions.tsx";
import { ALL_SPACES, groupSpaces, isLastActiveSpace, spaceIdentityFields, type ManagedSpace, type SpaceList } from "./space-settings.ts";
import styles from "./ManagementPanel.module.css";

interface Props {
  token: string;
  spaceId: string | null;
  embedded?: boolean;
  onNavigate?: () => void;
  onSpaceChanged?: () => void;
}

export default function SpacesPanel({ token, spaceId, embedded, onNavigate, onSpaceChanged }: Props) {
  const { data, error, refresh } = useOpQuery<SpaceList>("space.list", ALL_SPACES, token);
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const [icon, setIcon] = useState("");
  const [feedback, setFeedback] = useState<{ text: string; error?: boolean }>();
  const spaces = data?.spaces ?? [];
  const { active, archived } = groupSpaces(spaces);

  async function create(event: FormEvent) {
    event.preventDefault();
    const fields = spaceIdentityFields(name, icon);
    if (!fields.name || creating) return;
    setCreating(true);
    setFeedback(undefined);
    try {
      const { space } = await callOp<{ space: ManagedSpace }>("space.create", fields, token);
      getOpQuery<SpaceList>("space.list", ALL_SPACES, token).updateData((current) =>
        current?.spaces.some((item) => item.id === space.id) ? current : { spaces: [...(current?.spaces ?? []), space] },
      );
      setName("");
      setIcon("");
      setFeedback({ text: `已创建${SPACE_LABEL}「${space.name}」。` });
      onSpaceChanged?.();
    } catch (err) {
      setFeedback({ text: err instanceof Error ? err.message : `无法创建${SPACE_LABEL}。`, error: true });
    } finally {
      setCreating(false);
    }
  }

  return (
    <section className={`${styles.panel} ${styles.stack}`} aria-label={`${SPACE_LABEL}管理`}>
      <h2 className={styles.title}>{SPACE_LABEL}管理</h2>
      <form className={styles.form} onSubmit={(event) => void create(event)}>
        <div className={styles.fields}>
          <Input label={`新${SPACE_LABEL}名称`} value={name} maxLength={200} required disabled={creating} onChange={(event) => setName(event.target.value)} />
          <Input label="图标（可选）" value={icon} maxLength={16} disabled={creating} onChange={(event) => setIcon(event.target.value)} />
        </div>
        <Button type="submit" variant="primary" loading={creating} disabled={!name.trim()}>新建{SPACE_LABEL}</Button>
      </form>
      {feedback && <p className={`${styles.feedback} ${feedback.error ? styles.error : ""}`} role={feedback.error ? "alert" : "status"}>{feedback.text}</p>}
      {Boolean(error) && <div className={styles.actions}><p className={styles.error} role="alert">无法读取{SPACE_LABEL}列表。</p><Button type="button" onClick={() => void refresh()}>重试</Button></div>}
      {!data && !error && <LoadingSkeleton label={`正在加载${SPACE_LABEL}…`} />}
      {data && [
        { title: `活跃${SPACE_LABEL}`, rows: active },
        { title: `已归档${SPACE_LABEL}`, rows: archived },
      ].map(({ title, rows }) => (
        <section className={styles.section} key={title} aria-label={title}>
          <h3 className={styles.sectionTitle}>{title}</h3>
          {rows.length ? (
            <ul className={styles.list}>
              {rows.map((space) => (
                <li className={styles.row} key={space.id}>
                  <div className={styles.rowTitle}>
                    {space.icon && <span aria-hidden="true">{space.icon}</span>}
                    <strong>{space.name}</strong>
                    {space.id === spaceId && !space.archivedAt && <Badge>当前{SPACE_LABEL}</Badge>}
                  </div>
                  <AppLink className={styles.link} to={{ kind: "spaceSettings", spaceId: space.id }} onClick={onNavigate}
                    aria-label={`${space.name}的${SPACE_LABEL}设置`}>{SPACE_LABEL}设置</AppLink>
                  <SpaceLifecycleActions token={token} space={space} lastActive={isLastActiveSpace(space, spaces)} embedded={embedded}
                    onChanged={onSpaceChanged} onFeedback={(text, failed) => setFeedback({ text, error: failed })} />
                </li>
              ))}
            </ul>
          ) : <p className={styles.hint}>暂无{title}。</p>}
        </section>
      ))}
    </section>
  );
}
