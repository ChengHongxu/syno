import { Button, Checkbox, DialogFooter, Input, Modal, Select, toast } from "@syno/ui";
import { useId, useState } from "react";
import { LoadingSkeleton } from "../components/LoadingSkeleton.tsx";
import { displayNavTitle, errText, type NavNode, type SpaceRow } from "../layout/shell/types.ts";
import { callOp } from "../lib/api.ts";
import { getOpQuery, useOpQuery } from "../state/queryStore.ts";
import type { JournalConfigView } from "./calendar-utils.ts";
import { useJournalConfig } from "./useJournalConfig.ts";
import { useLegacyJournalMigration } from "./useLegacyJournalMigration.ts";
import styles from "./JournalConfigModal.module.css";

const TITLE = "日记、日历与任务";
const UNBOUND_JOURNAL = "未绑定（首次记日记时自动创建）";
type Props = { token: string; spaces: SpaceRow[]; nodes: NavNode[]; onClose: () => void; embedded?: boolean };
type ConfigPatch = Partial<Pick<JournalConfigView, "journalCollectionId" | "journalSpaceId" | "journalTemplateId" |
  "journalTag" | "taskCollectionId" | "calendarShowLunar" | "calendarShowWeekNumbers">>;
type Action = "save" | "journal" | "task";

const defaultOption = (label: string) => ({ value: "", label });

export default function JournalConfigModal({ token, spaces, nodes, onClose, embedded }: Props) {
  const config = useJournalConfig(token);
  const { migrate, migrating } = useLegacyJournalMigration(token);
  const [action, setAction] = useState<Action | null>(null);
  const [dirty, setDirty] = useState<ConfigPatch>({});
  const [error, setError] = useState<string | null>(null);
  const formId = useId();
  const busy = action !== null || migrating;
  const destinationDirty = dirty.journalCollectionId !== undefined || dirty.journalSpaceId !== undefined;
  const draft = config.data ? { ...config.data, ...dirty } : undefined;
  const collections = nodes.filter((node) => node.type === "collection");
  const journalSpaceId = (draft?.journalCollectionId
    ? collections.find(({ id }) => id === draft.journalCollectionId)?.spaceId ?? draft.journalCollectionSpaceId
    : draft?.journalSpaceId) ?? undefined;
  const templates = useOpQuery<{ templates: { id: string; name: string }[] }>("template.list", { spaceId: journalSpaceId }, draft ? token : null);
  const patch = (value: ConfigPatch) => setDirty((previous) => ({ ...previous, ...value }));
  const collectionOptions = (empty: string, currentId?: string | null, currentLabel?: string | null) => [
    defaultOption(empty), ...collections.map((node) => ({
      value: node.id, label: [displayNavTitle(node), spaces.find(({ id }) => id === node.spaceId)?.name].filter(Boolean).join(" · "),
    })),
    ...(currentId && !collections.some(({ id }) => id === currentId)
      ? [{ value: currentId, label: currentLabel ?? "当前数据库" }] : []),
  ];

  function clearChanges(...keys: (keyof ConfigPatch)[]) {
    setDirty((previous) => {
      const next = { ...previous };
      for (const key of keys) delete next[key];
      return next;
    });
  }

  async function run(nextAction: Action) {
    if (busy || !draft) return;
    setAction(nextAction);
    setError(null);
    try {
      if (nextAction === "save") {
        await callOp("journal.updateConfig", dirty, token);
        toast.success("已保存日记、日历与任务设置");
        onClose();
        return;
      }
      const isJournal = nextAction === "journal";
      const { config: updated } = await callOp<{ config: JournalConfigView }>(
        isJournal ? "journal.initJournalDb" : "journal.initTaskBoard", { spaceId: journalSpaceId }, token,
      );
      getOpQuery<JournalConfigView>("journal.getConfig", {}, token).updateData(() => updated);
      if (isJournal) clearChanges("journalCollectionId", "journalSpaceId");
      else clearChanges("taskCollectionId");
      toast.success(isJournal ? "已创建日记数据库" : "已创建任务数据库");
    } catch (error) {
      setError(errText(error));
    } finally {
      setAction(null);
    }
  }

  async function migrateDraft() {
    if (busy || destinationDirty || !config.data) return;
    setError(null);
    await migrate(config.data.journalCollectionId ?? undefined);
  }

  const footer = <DialogFooter>
    <Button type="button" variant="ghost" disabled={busy} onClick={onClose}>取消</Button>
    <Button type="submit" form={formId} variant="primary" disabled={busy || !draft || Boolean(config.error)} loading={action === "save"}>保存</Button>
  </DialogFooter>;
  const content = config.error && !draft ? <div className={styles.form}>
    <p role="alert">{errText(config.error)}</p>
    <Button onClick={() => void config.refresh({ fresh: true })}>重试</Button>
  </div> : !draft ? <LoadingSkeleton label="正在读取日记、日历与任务设置" /> : (
    <form id={formId} className={styles.form} onSubmit={(event) => { event.preventDefault(); void run("save"); }}>
      <fieldset disabled={busy}>
        <legend>日记数据库</legend>
        <Select label="主日记数据库" placeholder={UNBOUND_JOURNAL} size="sm" value={draft.journalCollectionId ?? ""}
          options={collectionOptions(UNBOUND_JOURNAL, draft.journalCollectionId, draft.journalCollectionTitle)}
          onChange={(value) => patch({ journalCollectionId: String(value) || null })} />
        {!draft.journalCollectionId && <Select label="默认新建空间" placeholder="自动选择空间" size="sm" value={draft.journalSpaceId ?? ""} options={[
          defaultOption("自动选择空间"), ...spaces.map(({ id, name }) => ({ value: id, label: name })),
        ]} onChange={(value) => patch({ journalSpaceId: String(value) || null })} />}
        <Button type="button" size="sm" loading={action === "journal"} onClick={() => void run("journal")}>一键新建默认日记数据库</Button>
        <Select label="日记模板" placeholder="空白日记" size="sm" value={draft.journalTemplateId ?? ""} options={[
          defaultOption("空白日记"), ...(templates.data?.templates ?? []).map(({ id, name }) => ({ value: id, label: name })),
          ...(draft.journalTemplateId && !templates.data?.templates.some(({ id }) => id === draft.journalTemplateId)
            ? [{ value: draft.journalTemplateId, label: "当前模板" }] : []),
        ]} onChange={(value) => patch({ journalTemplateId: String(value) || null })} />
        {Boolean(templates.error) && <p role="alert">模板加载失败。<Button type="button" size="sm" variant="ghost" onClick={() => void templates.refresh()}>重试</Button></p>}
        <Input label="默认日记标签" size="sm" value={draft.journalTag} placeholder="留空则不自动打标签"
          onChange={(event) => patch({ journalTag: event.target.value })} />
        {draft.legacyJournalCount > 0 && <div className={styles.migration}>
          <p>发现 {draft.legacyJournalCount} 篇旧版文档日记</p>
          <Button type="button" size="sm" disabled={destinationDirty} loading={migrating} onClick={() => void migrateDraft()}>一键迁入日记库</Button>
          {destinationDirty && <p>请先保存日记数据库设置后再迁移</p>}
        </div>}
      </fieldset>
      <fieldset disabled={busy}>
        <legend>任务数据库</legend>
        <Select label="主任务数据库" placeholder="未绑定" size="sm" value={draft.taskCollectionId ?? ""}
          options={collectionOptions("未绑定", draft.taskCollectionId, draft.taskCollectionTitle)}
          onChange={(value) => patch({ taskCollectionId: String(value) || null })} />
        <Button type="button" size="sm" loading={action === "task"} onClick={() => void run("task")}>一键新建默认任务数据库</Button>
      </fieldset>
      <fieldset disabled={busy}>
        <legend>日历显示</legend>
        <p className={styles.description}>日历统一聚合日记库与任务库的日期项</p>
        <label className={styles.check}><Checkbox checked={draft.calendarShowLunar} onChange={(event) => patch({ calendarShowLunar: event.target.checked })} />显示农历与节气</label>
        <label className={styles.check}><Checkbox checked={draft.calendarShowWeekNumbers} onChange={(event) => patch({ calendarShowWeekNumbers: event.target.checked })} />显示 ISO 周数</label>
      </fieldset>
      {error && <p className={styles.error} role="alert">{error}</p>}
      {Boolean(config.error) && <p className={styles.error} role="alert">{errText(config.error)} <Button type="button" size="sm" onClick={() => void config.refresh({ fresh: true })}>重试</Button></p>}
    </form>
  );

  return embedded ? <div>{content}{footer}</div> : (
    <Modal open onClose={() => { if (!busy) onClose(); }} title={TITLE} footer={footer} size="md">{content}</Modal>
  );
}
