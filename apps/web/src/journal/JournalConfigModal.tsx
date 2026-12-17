import { Button, Checkbox, DialogFooter, Input, Modal, Select, toast } from "@syno/ui";
import { useId, useState } from "react";
import { LoadingSkeleton } from "../components/LoadingSkeleton.tsx";
import { displayNavTitle, errText, type NavNode, type SpaceRow } from "../layout/shell/types.ts";
import { callOp } from "../lib/api.ts";
import { useOpQuery } from "../state/queryStore.ts";
import type { JournalConfigView } from "./calendar-utils.ts";
import { useJournalConfig } from "./useJournalData.ts";
import styles from "./JournalConfigModal.module.css";

const TITLE = "日记、日历与任务";
type Props = { token: string; spaces: SpaceRow[]; nodes: NavNode[]; onClose: () => void; embedded?: boolean };
type ConfigPatch = Partial<Omit<JournalConfigView, "taskCollectionSpaceId" | "taskCollectionTitle">>;

export default function JournalConfigModal({ token, spaces, nodes, onClose, embedded }: Props) {
  const config = useJournalConfig(token);
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState<ConfigPatch>({});
  const [error, setError] = useState<string | null>(null);
  const formId = useId();
  const draft = config.data ? { ...config.data, ...dirty } : undefined;
  const spaceId = draft?.journalSpaceId ?? undefined;
  const templates = useOpQuery<{ templates: { id: string; name: string }[] }>("template.list", { spaceId }, draft ? token : null);
  const patch = (value: ConfigPatch) => setDirty((previous) => ({ ...previous, ...value }));
  const defaultOption = (label: string) => ({ value: "", label });
  const nodeOption = (node: NavNode) => ({ value: node.id, label: displayNavTitle(node) });
  const parents = nodes.filter((node) => node.type === "doc" && (!spaceId || node.spaceId === spaceId));
  const collections = nodes.filter((node) => node.type === "collection");

  async function run(create: boolean) {
    if (saving || !draft) return;
    setSaving(true);
    setError(null);
    try {
      if (create) {
        const result = await callOp<{ config: JournalConfigView }>("journal.initTaskBoard", { spaceId }, token);
        // Keep other unsaved edits and select the board the server just bound.
        patch({ taskCollectionId: result.config.taskCollectionId });
        toast.success("已创建任务数据库");
      } else {
        await callOp("journal.updateConfig", dirty, token);
        toast.success("已保存日记、日历与任务设置");
        onClose();
      }
    } catch (error) {
      setError(errText(error));
    } finally {
      setSaving(false);
    }
  }

  const footer = <DialogFooter>
    <Button type="button" variant="ghost" disabled={saving} onClick={onClose}>取消</Button>
    <Button type="submit" form={formId} variant="primary" disabled={!draft || Boolean(config.error)} loading={saving}>保存</Button>
  </DialogFooter>;
  const content = config.error ? <div className={styles.form}>
    <p role="alert">{errText(config.error)}</p>
    <Button onClick={() => void config.refresh({ fresh: true })}>重试</Button>
  </div> : !draft ? <LoadingSkeleton label="正在读取日记、日历与任务设置" /> : (
    <form id={formId} className={styles.form} onSubmit={(event) => { event.preventDefault(); void run(false); }}>
      <fieldset disabled={saving}>
        <legend>日记</legend>
        <Select label="默认日记空间" placeholder="自动选择空间" size="sm" value={draft.journalSpaceId ?? ""} options={[
          defaultOption("自动选择空间"), ...spaces.map(({ id, name }) => ({ value: id, label: name })),
        ]} onChange={(value) => {
          if (value === draft.journalSpaceId) return;
          patch({ journalSpaceId: String(value) || null, journalParentId: null });
        }} />
        <Select label="父页面" placeholder="默认归档（日记 / 年 / 月）" size="sm" value={draft.journalParentId ?? ""} options={[
          defaultOption("默认归档（日记 / 年 / 月）"), ...parents.map(nodeOption),
        ]} onChange={(value) => {
          const target = parents.find(({ id }) => id === value);
          patch({ journalParentId: String(value) || null, journalSpaceId: target?.spaceId ?? draft.journalSpaceId });
        }} />
        <Select label="日记模板" placeholder="空白日记" size="sm" value={draft.journalTemplateId ?? ""} options={[
          defaultOption("空白日记"), ...(templates.data?.templates ?? []).map(({ id, name }) => ({ value: id, label: name })),
          ...(draft.journalTemplateId && !templates.data?.templates.some(({ id }) => id === draft.journalTemplateId)
            ? [{ value: draft.journalTemplateId, label: "当前模板" }] : []),
        ]} onChange={(value) => patch({ journalTemplateId: String(value) || null })} />
        {Boolean(templates.error) && <p role="alert">模板加载失败。<Button type="button" size="sm" variant="ghost" onClick={() => void templates.refresh()}>重试</Button></p>}
        <Input label="默认日记标签" size="sm" value={draft.journalTag} placeholder="留空则不自动打标签"
          onChange={(event) => patch({ journalTag: event.target.value })} />
      </fieldset>
      <fieldset disabled={saving}>
        <legend>任务</legend>
        <Select label="主任务数据库" placeholder="未绑定" size="sm" value={draft.taskCollectionId ?? ""} options={[
          defaultOption("未绑定"), ...collections.map((node) => ({
            ...nodeOption(node), label: [displayNavTitle(node), spaces.find(({ id }) => id === node.spaceId)?.name].filter(Boolean).join(" · "),
          })),
          ...(draft.taskCollectionId && !collections.some(({ id }) => id === draft.taskCollectionId)
            ? [{ value: draft.taskCollectionId, label: draft.taskCollectionTitle ?? "当前任务数据库" }] : []),
        ]} onChange={(value) => patch({ taskCollectionId: String(value) || null })} />
        <Button type="button" size="sm" onClick={() => void run(true)}>一键新建默认任务数据库</Button>
      </fieldset>
      <fieldset disabled={saving}>
        <legend>日历显示</legend>
        <label className={styles.check}><Checkbox checked={draft.calendarShowLunar} onChange={(event) => patch({ calendarShowLunar: event.target.checked })} />显示农历与节气</label>
        <label className={styles.check}><Checkbox checked={draft.calendarShowWeekNumbers} onChange={(event) => patch({ calendarShowWeekNumbers: event.target.checked })} />显示 ISO 周数</label>
      </fieldset>
      {error && <p className={styles.error} role="alert">{error}</p>}
    </form>
  );

  return embedded ? <div>{content}{footer}</div> : (
    <Modal open onClose={() => { if (!saving) onClose(); }} title={TITLE} footer={footer} size="md">{content}</Modal>
  );
}
