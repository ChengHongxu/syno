import { buildRouteHref, isModalRoute, navigate, parseRoute, replaceRouteState, type ModalRoute, type PageRoute, type ParsedRoute, type Route } from "../../router/router.ts";
import type { InspectorTab } from "../DocumentInspector.tsx";
import type { InitialMemoryState } from "../../proposals/memory-inbox.ts";
import type { CategoryTab } from "../../proposals/ProposalInbox.tsx";
import type { NavNode, SettingsTarget } from "./types.ts";

const SETTINGS_TABS = [
  "account", "preferences", "shortcuts", "general", "spaces", "members", "tags", "agents",
  "permissions", "templates", "automations", "mcpApps", "webhooks",
  "portability", "import", "export", "audit", "ops",
] as const;

export function settingsTab(section?: string) {
  return SETTINGS_TABS.find((tab) => tab === section) ?? "preferences";
}

export function toInboxCategory(tab: CategoryTab | undefined) {
  return tab === "failedTasks" ? "failures" : tab;
}

export function toInboxTab(category: Extract<Route, { kind: "inbox" }>["category"]): CategoryTab | undefined {
  return category === "failures" ? "failedTasks" : category;
}

export function readInspectorTab(panel?: string): InspectorTab | null {
  switch (panel) {
    case "outline": case "backlinks": case "comments": case "activity": return panel;
    case "audit": return "activity";
    default: return null;
  }
}

export function isRevisionHistoryPanel(panel?: string): boolean {
  return panel === "history" || panel === "revisions";
}

export function pageRoute(node: Pick<NavNode, "id" | "spaceId">, blockId?: string | null): PageRoute {
  const { id: nodeId, spaceId } = node;
  return spaceId ? { kind: "page", nodeId, spaceId, blockId: blockId ?? undefined }
    : { kind: "shortPage", nodeId, blockId: blockId ?? undefined };
}

export { isModalRoute };
export type { ModalRoute };

export const WORKSPACE_OVERLAY_TITLES = { inbox: "收件箱", agents: "Agents", graph: "知识图谱" };

type ModalState = {
  returnTo?: string;
  returnToReplaced?: boolean;
  backgroundState?: unknown;
  settings?: SettingsTarget;
  memory?: InitialMemoryState;
};

export function getModalState(): ModalState {
  return typeof history === "undefined" ? {} : history.state ?? {};
}

function readModalBackground() {
  const { returnTo } = getModalState();
  if (!returnTo) return;
  const route = parseRoute(new URL(returnTo, location.origin));
  if (!isModalRoute(route) && route.kind !== "unknown") return route;
}

export function getBackgroundRoute(route: ParsedRoute): ParsedRoute {
  return isModalRoute(route) ? readModalBackground() ?? { kind: "home" } : route;
}

export function openModalRoute(route: ModalRoute, state?: Pick<ModalState, "settings" | "memory">) {
  navigate(route, { state });
}

export function replaceModalBackground(route: PageRoute | Extract<Route, { kind: "home" }>) {
  replaceRouteState({ ...getModalState(), returnTo: buildRouteHref(route), returnToReplaced: true });
}

export function closeModalRoute() {
  const href = location.href;
  const state = history.state;
  queueMicrotask(() => {
    // A modal may dismiss itself immediately before navigating to a page.
    if (location.href !== href || history.state !== state || !isModalRoute(parseRoute(location))) return;
    const { returnTo, returnToReplaced } = getModalState();
    // The previous history entry still points to the deleted page.
    if (returnTo && returnToReplaced) navigate(returnTo, { replace: true, state: {} });
    else if (readModalBackground()) history.back();
    else navigate({ kind: "home" }, { replace: true, state: {} });
  });
}
