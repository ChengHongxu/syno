import { LoadingSkeleton } from "../components/LoadingSkeleton.tsx";
import { Badge, Button, Input, Select } from "@syno/ui";
import { lazy, Suspense, useState, type FormEvent } from "react";
import { TagInput } from "../components/TagInput.tsx";
import { callOp } from "../lib/api.ts";
import { SPACE_LABEL } from "../lib/domain-labels.ts";
import { getOpQuery, useOpQuery } from "../state/queryStore.ts";
import { SpaceLifecycleActions } from "./SpaceLifecycleActions.tsx";
import { SpaceIconField } from "./SpacesPanel.tsx";
import { ALL_SPACES, isLastActiveSpace, spaceIdentityFields, type ManagedSpace, type SpaceList } from "./space-settings.ts";
import shared from "./ManagementPanel.module.css";
import styles from "./SpaceSettingsPage.module.css";

const SpaceGuidelinesContent = lazy(() => import("../editor/SpaceGuidelinesModal.tsx").then((module) => ({ default: module.SpaceGuidelinesContent })));

export interface SpaceSettingsPageProps {
  token: string;
  spaceId: string;
  onSpaceChanged: () => void;
  onSpaceDeleted?: (deletedSpaceId: string) => void;
  onBack: () => void;
}

const SENSITIVITY_OPTIONS = [
  { value: "public", label: "公开" },
  { value: "normal", label: "常规" },
  { value: "confidential", label: "机密" },
  { value: "restricted", label: "受限" },
];

type SpaceFields = Partial<Pick<ManagedSpace, "name" | "icon" | "defaultTags" | "defaultSensitivity">>;
type FeedbackSection = "identity" | "defaults" | "lifecycle";

function SpaceSettingsSections({ token, space, lastActive, onSpaceChanged, onSpaceDeleted }: Omit<SpaceSettingsPageProps, "spaceId" | "onBack"> & {
  space: ManagedSpace;
  lastActive: boolean;
}) {
  const [identity, setIdentity] = useState<{ name: string; icon: string | null }>();
  const [defaults, setDefaults] = useState<Pick<ManagedSpace, "defaultTags" | "defaultSensitivity">>();
  const [defaultsResetKey, setDefaultsResetKey] = useState(0);
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<{ section: FeedbackSection; text: string; error?: boolean }>();
  const currentIdentity = identity ?? { name: space.name, icon: space.icon ?? null };
  const currentDefaults = defaults ?? { defaultTags: space.defaultTags ?? [], defaultSensitivity: space.defaultSensitivity ?? "normal" };
  const nextIdentity = spaceIdentityFields(currentIdentity.name, currentIdentity.icon);
  const identityChanged = nextIdentity.name !== space.name || nextIdentity.icon !== (space.icon ?? null);
  const defaultsChanged = currentDefaults.defaultSensitivity !== (space.defaultSensitivity ?? "normal") ||
    JSON.stringify(currentDefaults.defaultTags) !== JSON.stringify(space.defaultTags ?? []);

  function feedbackFor(section: FeedbackSection) {
    if (feedback?.section !== section) return null;
    return <p className={`${shared.feedback} ${feedback.error ? shared.error : ""}`} role={feedback.error ? "alert" : "status"}>{feedback.text}</p>;
  }

  async function save(event: FormEvent, section: "identity" | "defaults", fields: SpaceFields, changed: boolean, reset: () => void, message: string) {
    event.preventDefault();
    if (!changed || saving || fields.name === "") return;
    setSaving(true);
    setFeedback(undefined);
    try {
      const { space: updated } = await callOp<{ space: ManagedSpace }>("space.update", { spaceId: space.id, ...fields }, token);
      getOpQuery<SpaceList>("space.list", ALL_SPACES, token).updateData((data) => ({
        spaces: (data?.spaces ?? [updated]).map((item) => item.id === updated.id ? updated : item),
      }));
      reset();
      setFeedback({ section, text: message });
      onSpaceChanged();
    } catch (err) {
      setFeedback({ section, text: err instanceof Error ? err.message : `无法保存${SPACE_LABEL}设置。`, error: true });
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
      <section className={shared.section} aria-label="基本信息">
        <h2 className={shared.sectionTitle}>基本信息</h2>
        <form className={shared.form} onSubmit={(event) => void save(event, "identity", nextIdentity, identityChanged, () => setIdentity(undefined), "已保存基本信息。")}>
          <div className={styles.identityFields}>
            <SpaceIconField icon={currentIdentity.icon} disabled={saving} onChange={(icon) => setIdentity({ ...currentIdentity, icon })} />
            <Input label={`${SPACE_LABEL}名称`} value={currentIdentity.name} maxLength={200} required disabled={saving}
              onChange={(event) => setIdentity({ ...currentIdentity, name: event.target.value })} />
          </div>
          {identityChanged && (
            <div className={styles.formActions}>
              <Button type="button" variant="ghost" size="sm" disabled={saving} onClick={() => { setIdentity(undefined); setFeedback(undefined); }}>取消</Button>
              <Button type="submit" variant="primary" disabled={saving || !nextIdentity.name}>保存基本信息</Button>
            </div>
          )}
          {feedbackFor("identity")}
        </form>
      </section>
      <section className={shared.section} aria-label="默认属性">
        <h2 className={shared.sectionTitle}>默认属性</h2>
        <form className={shared.form} onSubmit={(event) => void save(event, "defaults", currentDefaults, defaultsChanged, () => setDefaults(undefined), "已保存默认属性。")}>
          <div className={shared.fields}>
            <div className={styles.tags}>
              <span>默认继承标签</span>
              <TagInput key={defaultsResetKey} token={token} value={currentDefaults.defaultTags} label="默认继承标签" disabled={saving}
                onChange={(defaultTags) => setDefaults({ ...currentDefaults, defaultTags })} />
            </div>
            <Select label="默认敏感度" value={currentDefaults.defaultSensitivity} options={SENSITIVITY_OPTIONS} disabled={saving}
              onChange={(value) => setDefaults({ ...currentDefaults, defaultSensitivity: value as ManagedSpace["defaultSensitivity"] })} />
          </div>
          {defaultsChanged && (
            <div className={styles.formActions}>
              <Button type="button" variant="ghost" size="sm" disabled={saving} onClick={() => {
                setDefaults(undefined);
                setDefaultsResetKey((key) => key + 1);
                setFeedback(undefined);
              }}>取消</Button>
              <Button type="submit" disabled={saving}>保存默认属性</Button>
            </div>
          )}
          {feedbackFor("defaults")}
        </form>
      </section>
      <section className={shared.section} aria-label="协作准则">
        <h2 className={shared.sectionTitle}>协作准则</h2>
        <Suspense fallback={<LoadingSkeleton variant="lines" label="正在加载协作准则…" />}>
          <SpaceGuidelinesContent token={token} spaceId={space.id} />
        </Suspense>
      </section>
      <section className={`${shared.section} ${styles.danger}`} aria-label="危险操作">
        <h2 className={shared.sectionTitle}>危险操作</h2>
        <SpaceLifecycleActions token={token} space={space} lastActive={lastActive} disabled={saving} embedded
          onChanged={onSpaceChanged} onDeleted={onSpaceDeleted} onFeedback={(text, error) => setFeedback({ section: "lifecycle", text, error })} />
        {feedbackFor("lifecycle")}
      </section>
    </>
  );
}

export function SpaceSettingsPage({ token, spaceId, onSpaceChanged, onSpaceDeleted, onBack }: SpaceSettingsPageProps) {
  const { data, error, loading, refresh } = useOpQuery<SpaceList>("space.list", ALL_SPACES, token);
  const space = data?.spaces.find((item) => item.id === spaceId);

  return (
    <div className={styles.page} aria-label={`${SPACE_LABEL}设置`} data-testid="space-settings-page">
      <div className={`${styles.body} ${shared.stack}`}>
        <header className={styles.breadcrumb}>
          <Button type="button" variant="ghost" size="sm" className={styles.backButton} onClick={onBack}>
            <span aria-hidden>←</span> {SPACE_LABEL}管理
          </Button>
          {space && <>
            <span aria-hidden>/</span>
            <h2 className={styles.spaceName}>{space.name}</h2>
            {space.archivedAt && <Badge>已归档</Badge>}
          </>}
        </header>
        {space && data ? <SpaceSettingsSections key={space.id} token={token} space={space} lastActive={isLastActiveSpace(space, data.spaces)}
          onSpaceChanged={onSpaceChanged} onSpaceDeleted={onSpaceDeleted} /> : (
          error ? <div className={shared.actions}><p role="alert" className={shared.error}>无法读取{SPACE_LABEL}设置。</p><Button type="button" onClick={() => void refresh()}>重试</Button></div>
            : !data || loading ? <LoadingSkeleton label={`正在加载${SPACE_LABEL}…`} />
            : <p role="status" className={shared.hint}>该{SPACE_LABEL}不存在或当前账号无法访问。</p>
        )}
      </div>
    </div>
  );
}

export default SpaceSettingsPage;
