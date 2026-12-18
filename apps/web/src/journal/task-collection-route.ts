import type { SavedViewFilterGroup, SavedViewFilterRule, SavedViewSpec } from "../editor/collection/optionUtils.ts";
import type { PageRoute } from "../router/router.ts";
import type { JournalConfigView } from "./calendar-utils.ts";

function usesToday(rule: SavedViewFilterRule | SavedViewFilterGroup): boolean {
  return "rules" in rule ? rule.rules.some(usesToday) : rule.value === "$today";
}

export function findTodayTaskView(views: SavedViewSpec[] | undefined) {
  return views?.find(({ id }) => id === "today")
    ?? views?.find(({ name, filterGroup, filters }) => name === "今日到期" || (filterGroup?.rules ?? filters)?.some(usesToday));
}

export function taskCollectionRoute(config?: JournalConfigView, viewId?: string, views?: SavedViewSpec[]): PageRoute | undefined {
  const nodeId = config?.taskCollectionId;
  if (!nodeId) return undefined;
  const spaceId = config.taskCollectionSpaceId;
  const view = viewId === "today" ? findTodayTaskView(views)?.id ?? viewId : viewId;
  return spaceId ? { kind: "page", spaceId, nodeId, viewId: view } : { kind: "shortPage", nodeId, viewId: view };
}
