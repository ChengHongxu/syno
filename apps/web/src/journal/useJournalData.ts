import { useEffect, useMemo, useState } from "react";
import { appendUniqueRows } from "../editor/collection/appendUniqueRows.ts";
import { buildFilterQueryParams, toQueryFilters } from "../editor/collection/FilterPanel.tsx";
import { callOp } from "../lib/api.ts";
import { useOpQuery } from "../state/queryStore.ts";
import type { AgentDispatchDetail } from "../layout/shell/types.ts";
import type { Field, RecordRow } from "../editor/collection/RecordPeek.tsx";
import type { SavedViewSpec } from "../editor/collection/optionUtils.ts";
import { addDaysYmd, completionOptions, taskDueYmd, type JournalConfigView, type JournalListItem } from "./calendar-utils.ts";
import { findHomeTaskView, homeTaskFilters } from "./home-task-filters.ts";

export { useJournalConfig } from "./useJournalConfig.ts";

export type OpenJournal = (date: string, target?: { spaceId?: string; collectionId?: string }) => void;
export interface JournalActions {
  onOpenJournal: OpenJournal;
  onOpenRecord: (id: string) => void;
  onDispatchAgent: (detail: AgentDispatchDetail) => void;
}

export interface TaskCollectionPage {
  fields: Field[];
  rows: RecordRow[];
  savedViews?: SavedViewSpec[];
  relationTitles?: Record<string, string>;
  nextCursor: string | null;
}

const NO_TASKS: RecordRow[] = [];
const NO_JOURNALS: JournalListItem[] = [];

export function useJournalRange(token: string | null, from: string, to: string, spaceId?: string, includeExcerpt = false) {
  const query = useOpQuery<{ items: JournalListItem[] }>("journal.listRange", { from, to, spaceId, includeExcerpt, limit: 400 }, token);
  return { ...query, items: query.error ? NO_JOURNALS : query.data?.items ?? NO_JOURNALS };
}

export function useTaskCollectionPage(token: string, collectionId: string | null | undefined) {
  return useOpQuery<TaskCollectionPage>("collection.query", { collectionId, limit: 1 }, collectionId ? token : null);
}

export function useDailyTaskCount(token: string, config: JournalConfigView | undefined, date: string) {
  const collectionId = config?.taskCollectionId;
  const dueFieldId = config?.taskDueDateFieldId;
  const { data: details } = useTaskCollectionPage(token, dueFieldId ? collectionId : null);
  const saved = findHomeTaskView(details?.savedViews, "today");
  const conditions = useMemo(() => {
    if (!details || !dueFieldId) return;
    const status = details.fields.find(({ id }) => id === config?.taskStatusFieldId);
    const { filters, combinator, fixedFilters } = homeTaskFilters("today", saved, status, dueFieldId, date);
    return buildFilterQueryParams(toQueryFilters(filters, details.fields), combinator, fixedFilters);
  }, [details, saved, config?.taskStatusFieldId, dueFieldId, date]);
  const { data } = useOpQuery<{ total: number }>("collection.query", {
    collectionId, limit: 1, ...conditions,
  }, conditions ? token : null);
  return { count: data?.total ?? 0, viewId: saved?.id };
}

export function useDatedTasks(token: string, config: JournalConfigView | undefined, from: string, to: string) {
  const collectionId = config?.taskCollectionId;
  const dueFieldId = config?.taskDueDateFieldId;
  const body = useMemo(() => ({
    collectionId,
    limit: 200,
    filters: from === to ? [{ field: dueFieldId, op: "eq", value: from }] : [
      { field: dueFieldId, op: "gte", value: from }, { field: dueFieldId, op: "lt", value: addDaysYmd(to, 1) },
    ],
  }), [collectionId, dueFieldId, from, to]);
  const query = useOpQuery<TaskCollectionPage>("collection.query", body, collectionId && dueFieldId ? token : null);
  const first = query.data;
  const [remaining, setRemaining] = useState<{
    first: TaskCollectionPage;
    rows?: RecordRow[];
    relationTitles?: Record<string, string>;
    error?: unknown;
  }>();

  useEffect(() => {
    if (!first?.nextCursor) return;
    let active = true;
    async function loadRemaining(firstPage: TaskCollectionPage) {
      let rows = firstPage.rows;
      const relationTitles: Record<string, string> = {};
      for (let cursor = firstPage.nextCursor; cursor && active;) {
        const page = await callOp<TaskCollectionPage>("collection.query", { ...body, cursor }, token);
        rows = appendUniqueRows(rows, page.rows);
        Object.assign(relationTitles, page.relationTitles);
        cursor = cursor === page.nextCursor ? null : page.nextCursor;
      }
      if (active) setRemaining({ first: firstPage, rows, relationTitles });
    }
    void loadRemaining(first).catch((error: unknown) => { if (active) setRemaining({ first, error }); });
    return () => { active = false; };
  }, [first, body, token]);

  const extra = remaining?.first === first ? remaining : undefined;
  const statusField = first?.fields.find(({ id }) => id === config?.taskStatusFieldId);
  const { completed, incomplete } = useMemo(() => completionOptions(statusField), [statusField]);
  const completeLabels = useMemo(() => new Set<unknown>(completed.map(({ label }) => label)), [completed]);
  const isComplete = (record: RecordRow) => Boolean(statusField && completeLabels.has(record.props[statusField.id]));
  const dueField = first?.fields.find(({ id }) => id === dueFieldId && dueFieldId);
  const rows = query.error ? NO_TASKS : extra?.rows ?? first?.rows ?? NO_TASKS;
  const byDate = new Map<string, RecordRow[]>();
  if (dueField?.id) {
    for (const row of rows) {
      const date = taskDueYmd(row.props[dueField.id]);
      if (!date || date < from || date > to) continue;
      const day = byDate.get(date);
      if (day) day.push(row);
      else byDate.set(date, [row]);
    }
  }
  return {
    ...query, rows, byDate, statusField, dueField, completed, incomplete, isComplete,
    relationTitles: { ...first?.relationTitles, ...extra?.relationTitles },
    loading: query.loading || Boolean(first?.nextCursor && !extra && !query.error),
    error: query.error ?? extra?.error,
  };
}

export type DatedTasks = ReturnType<typeof useDatedTasks>;
