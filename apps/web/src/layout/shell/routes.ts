import { buildRouteHref, navigate, parseRoute, type PageRoute, type ParsedRoute, type Route } from "../../router/router.ts";
import type { InspectorTab } from "../DocumentInspector.tsx";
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
    case "outline": case "backlinks": case "comments": case "activity": case "history": return panel;
    case "audit": return "activity";
    case "revisions": return "history";
    default: return null;
  }
}

export function pageRoute(node: Pick<NavNode, "id" | "spaceId">, blockId?: string | null): PageRoute {
  const { id: nodeId, spaceId } = node;
  return spaceId ? { kind: "page", nodeId, spaceId, blockId: blockId ?? undefined }
    : { kind: "shortPage", nodeId, blockId: blockId ?? undefined };
}

type ModalRoute = Extract<Route, { kind: "settings" | "spaceSettings" }>;
type ModalState = { returnTo?: string; backgroundState?: unknown; settings?: SettingsTarget };

export function isModalRoute(route: ParsedRoute): route is ModalRoute {
  return route.kind === "settings" || route.kind === "spaceSettings";
}

export function getModalState(): ModalState {
  return typeof history === "undefined" ? {} : history.state ?? {};
}

export function getBackgroundRoute(route: ParsedRoute): ParsedRoute {
  if (!isModalRoute(route)) return route;
  const returnTo = getModalState().returnTo;
  return returnTo ? parseRoute(new URL(returnTo, location.origin)) : { kind: "home" };
}

export function openModalRoute(route: ModalRoute, current: ParsedRoute, settings?: SettingsTarget) {
  const replace = isModalRoute(current);
  const { returnTo, backgroundState } = replace ? getModalState() : {
    returnTo: `${location.pathname}${location.search}${location.hash}`,
    backgroundState: history.state,
  };
  // A hash change on close would make the editor jump back to its original anchor.
  navigate(`${buildRouteHref(route)}${location.hash}`, { replace, state: { returnTo, backgroundState, settings } });
}

export function closeModalRoute() {
  const href = location.href;
  queueMicrotask(() => {
    // A modal may dismiss itself immediately before navigating to a page.
    if (location.href !== href) return;
    if (getModalState().returnTo) history.back();
    else navigate({ kind: "home" }, { replace: true, state: {} });
  });
}
