import { toInboxCategory, toInboxTab } from "../layout/shell/routes.ts";
import type { ParsedRoute, Route } from "../router/router.ts";
import type { InboxCountsLike } from "./inbox-space.ts";
import type { CategoryTab } from "./ProposalInbox.tsx";

export const ALL_SPACES = "all";

export function readInboxView(route: ParsedRoute, initialTab?: CategoryTab) {
  return route.kind === "inbox"
    ? { category: toInboxTab(route.category) ?? "proposals", spaceFilter: route.spaceId ?? ALL_SPACES }
    : { category: initialTab ?? "proposals", spaceFilter: ALL_SPACES };
}

export function inboxViewRoute(category: CategoryTab, spaceFilter: string): Route {
  return {
    kind: "inbox",
    category: toInboxCategory(category),
    spaceId: spaceFilter === ALL_SPACES ? undefined : spaceFilter,
  };
}

export function inboxCategoryTabs(counts: InboxCountsLike, openCount: number | string = counts.proposals) {
  return [
    { value: "proposals", label: "待批提案", count: counts.proposals > 0 ? openCount : undefined },
    { value: "stale", label: "过期知识", count: counts.stale || undefined },
    { value: "failedTasks", label: "异常执行", count: counts.failedTasks || undefined },
    { value: "memories", label: "记忆", count: counts.memoryCandidates || undefined },
    { value: "mentions", label: "提及", count: counts.mentions || undefined },
  ] satisfies Array<{ value: CategoryTab; label: string; count?: number | string }>;
}

export function firstPendingCategory(counts: InboxCountsLike): CategoryTab {
  if (counts.proposals > 0) return "proposals";
  if (counts.memoryCandidates) return "memories";
  if (counts.mentions > 0) return "mentions";
  if (counts.stale > 0) return "stale";
  if (counts.failedTasks > 0) return "failedTasks";
  return "proposals";
}

export function proposalWindowCount(matches: number, pageSize: number, limit: number, total?: number) {
  const truncated = pageSize >= limit && (total === undefined || total > pageSize);
  return { truncated, label: truncated ? `${matches}+` : matches };
}

export function trustScopeKey(agentId: string, spaceId?: string | null) {
  return JSON.stringify([agentId, spaceId ?? null]);
}

export function recordedTrustLevel(levels: ReadonlyMap<string, number> | undefined, agentId: string, spaceId?: string | null, globalLevel?: number) {
  return levels?.get(trustScopeKey(agentId, spaceId)) ?? levels?.get(trustScopeKey(agentId)) ?? globalLevel;
}

export function failedSessionRetryError(code?: string) {
  switch (code) {
    case "conflict": return "这条异常告警已确认归档，无法再次重试。";
    case "not_found": return "原会话、Agent 或目标已不可访问，无法派发复查。";
    case "bad_request": return "原任务目标或作用域已失效，无法派发复查。";
    case "forbidden": return "当前权限不足，无法在原任务作用域派发复查。";
    default: return "派发复查失败，请重试。";
  }
}
