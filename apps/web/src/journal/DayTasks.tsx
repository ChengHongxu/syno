import { Button, Checkbox, IconButton, toast } from "@syno/ui";
import { useRef, useState } from "react";
import { AgentIcon } from "../components/icons.tsx";
import type { RecordRow } from "../editor/collection/RecordPeek.tsx";
import { LazyRecordPeek } from "../editor/collection/LazyRecordPeek.tsx";
import { recordDisplayTitle } from "../editor/collection/optionUtils.ts";
import { callOp } from "../lib/api.ts";
import { DISPATCH_TASK_LABEL } from "../lib/domain-labels.ts";
import { PlusIcon } from "../layout/shell/icons.tsx";
import { errText } from "../layout/shell/types.ts";
import { shiftDateValue, type JournalConfigView } from "./calendar-utils.ts";
import type { DatedTasks, JournalActions } from "./useJournalData.ts";
import styles from "./JournalCalendar.module.css";

const NO_FIELDS: NonNullable<DatedTasks["data"]>["fields"] = [];

export function useDayTaskActions(token: string, config: JournalConfigView | undefined, data: DatedTasks, actions: JournalActions, overModal = false) {
  const [selection, setSelection] = useState<RecordRow | null>(null);
  const active = selection?.collectionId === config?.taskCollectionId ? selection : null;
  const selectionRef = useRef(active?.id);
  selectionRef.current = active?.id;
  const writes = useRef(new Set<string>());
  const [pending, setPending] = useState(new Set<string>());
  const open = setSelection;
  const busy = (id: string) => pending.has(id);
  const dispatch = (detail: Parameters<JournalActions["onDispatchAgent"]>[0]) =>
    actions.onDispatchAgent({ ...detail, spaceId: config?.taskCollectionSpaceId ?? undefined });

  async function write(key: string, run: () => Promise<void>) {
    if (writes.current.has(key)) return;
    writes.current.add(key);
    setPending(new Set(writes.current));
    try {
      await run();
    } catch (error) {
      toast.error("任务操作失败", errText(error));
    } finally {
      writes.current.delete(key);
      setPending(new Set(writes.current));
    }
  }

  function setValue(record: RecordRow, field: string, value: unknown) {
    return write(record.id, async () => {
      const result = await callOp<{ record: RecordRow }>("record.update", { recordId: record.id, values: { [field]: value } }, token);
      if (selectionRef.current === record.id) setSelection(result.record);
    });
  }

  function create(day: string) {
    const field = data.dueField;
    if (!field || !config?.taskCollectionId) return;
    void write("create", async () => {
      const result = await callOp<{ record: RecordRow }>("record.create", {
        collectionId: config.taskCollectionId, values: { [field.id]: day },
      }, token);
      open(result.record);
    });
  }

  function move(id: string, day: string) {
    const record = data.rows.find((entry) => entry.id === id);
    if (record && data.dueField) void setValue(record, data.dueField.id, shiftDateValue(record.props[data.dueField.id], day));
  }

  const status = data.statusField;
  const { completed, incomplete } = data;
  function toggle(record: RecordRow, done: boolean) {
    if (status && completed.length) void setValue(record, status.id, done ? completed[0]!.label : incomplete?.label ?? null);
  }

  const fromQuery = data.rows.find(({ id }) => id === active?.id);
  const current = fromQuery && active && (fromQuery.updatedAt ?? "") > (active.updatedAt ?? "") ? fromQuery : active;
  const peek = current && <LazyRecordPeek overModal={overModal} record={current} token={token} fields={data.data?.fields ?? NO_FIELDS}
    relationTitles={data.relationTitles} onSchemaChanged={() => void data.refresh({ fresh: true })}
    onClose={() => setSelection(null)} onSaved={(updated) => {
      if (selectionRef.current === updated.id) setSelection(updated);
    }} onOpenFullPage={actions.onOpenRecord} onDispatchAgent={dispatch}
    onError={(error) => { if (error) toast.error("任务操作失败", error); }} />;
  return { open, busy, create, move, toggle, dispatch, canComplete: completed.length > 0, peek };
}

export type DayTaskActions = ReturnType<typeof useDayTaskActions>;

export function DayTasks({ rows, data, actions, date, allowCreate = false, showEmpty = true, emptyLabel = "没有到期任务" }: {
  rows: RecordRow[];
  data: DatedTasks;
  actions: DayTaskActions;
  date: string;
  allowCreate?: boolean;
  showEmpty?: boolean;
  emptyLabel?: string;
}) {
  return <>
    {Boolean(data.error) && <p className={styles.error} role="alert">{errText(data.error)} <Button variant="ghost" size="sm" onClick={() => void data.refresh({ fresh: true })}>重试</Button></p>}
    {showEmpty && !rows.length && !data.error && <p className={styles.empty}>{data.loading ? "正在加载任务…" : emptyLabel}</p>}
    {rows.length > 0 && <ul className={styles.taskList}>
      {rows.map((record) => {
        const done = data.isComplete(record);
        const title = recordDisplayTitle(record);
        return <li key={record.id} className={styles.taskRow}>
          {actions.canComplete && <Checkbox checked={done} disabled={actions.busy(record.id)}
            aria-label={`${done ? "重新打开" : "完成"} ${title}`} onChange={(event) => actions.toggle(record, event.target.checked)} />}
          <button type="button" className={styles.taskTitle} data-done={done || undefined} title={title} onClick={() => actions.open(record)}>{title}</button>
          {allowCreate && <IconButton size="sm" aria-label={`${DISPATCH_TASK_LABEL}：${title}`} title={DISPATCH_TASK_LABEL}
            onClick={() => actions.dispatch({ nodeId: record.id, nodeTitle: title })}><AgentIcon /></IconButton>}
        </li>;
      })}
    </ul>}
    {allowCreate && data.dueField && <Button variant="secondary" size="sm" className={styles.createTask} iconLeft={<PlusIcon />} loading={actions.busy("create")}
      onClick={() => actions.create(date)}>新建当日任务</Button>}
  </>;
}
