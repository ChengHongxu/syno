import { extractFiltersFromView, type QueryFilters } from "../editor/collection/FilterPanel.tsx";
import type { SavedViewSpec } from "../editor/collection/optionUtils.ts";
import type { Field } from "../editor/collection/RecordPeek.tsx";
import { completionOptions } from "./calendar-utils.ts";
import { findTodayTaskView } from "./task-collection-route.ts";

export const HOME_TASK_VIEWS = [
  { value: "board", label: "看板" },
  { value: "open", label: "全部待办" },
  { value: "today", label: "今日到期" },
] as const;

export type HomeTaskView = (typeof HOME_TASK_VIEWS)[number]["value"];

export function findHomeTaskView(views: SavedViewSpec[] | undefined, view: HomeTaskView) {
  if (view === "today") return findTodayTaskView(views);
  const layout = view === "board" ? "kanban" : "list";
  const name = HOME_TASK_VIEWS.find(({ value }) => value === view)?.label;
  return views?.find((entry) => entry.layout === layout && entry.id === view)
    ?? views?.find((entry) => entry.layout === layout && entry.name === name)
    ?? (view === "board" ? views?.find((entry) => entry.layout === layout) : undefined);
}

export function homeTaskFilters(
  view: HomeTaskView,
  saved: SavedViewSpec | null | undefined,
  status: Pick<Field, "id" | "type" | "options"> | undefined,
  dueId: string | null | undefined,
  today: string,
) {
  const { filters, combinator } = saved ? extractFiltersFromView(saved) : { filters: [], combinator: "and" as const };
  const fixedFilters: QueryFilters = [];
  if (view !== "board" && status) {
    const { completed } = completionOptions(status);
    if (completed.length) fixedFilters.push({ field: status.id, op: "not_in", value: completed.map(({ label }) => label) });
  }
  if (view === "today" && dueId) fixedFilters.push({ field: dueId, op: "eq", value: today });
  return { filters: filters.map((rule) => rule.value === "$today" ? { ...rule, value: today } : rule), combinator, fixedFilters };
}
