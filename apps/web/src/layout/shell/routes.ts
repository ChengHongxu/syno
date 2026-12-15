import { navigate, parseRoute, type PageRoute, type ParsedRoute, type Route } from "../../router/router.ts";
import type { CategoryTab } from "../../proposals/ProposalInbox.tsx";
import type { NavNode, SettingsTarget } from "./types.ts";

const SETTINGS_TABS = [
  "preferences", "general", "members", "agents", "permissions", "webhooks", "automations",
  "templates", "mcpApps", "import", "export", "ops", "audit",
] as const;

export function settingsTab(section?: string) {
  return SETTINGS_TABS.find((tab) => tab === section) ?? "general";
}

export function toInboxCategory(tab: CategoryTab | undefined) {
  return tab === "failedTasks" ? "failures" : tab;
}

export function toInboxTab(category: Extract<Route, { kind: "inbox" }>["category"]): CategoryTab | undefined {
  return category === "failures" ? "failedTasks" : category;
}

export function pageRoute(node: Pick<NavNode, "id" | "spaceId">, blockId?: string | null): PageRoute {
  const { id: nodeId, spaceId } = node;
  return spaceId ? { kind: "page", nodeId, spaceId, blockId: blockId ?? undefined }
    : { kind: "shortPage", nodeId, blockId: blockId ?? undefined };
}

type ModalRoute = Extract<Route, { kind: "settings" | "spaceSettings" | "graph" }>;
type ModalState = { returnTo?: string; settings?: SettingsTarget };

export function isModalRoute(route: ParsedRoute): route is ModalRoute {
  return route.kind === "settings" || route.kind === "spaceSettings" || route.kind === "graph";
}

export function getModalState(): ModalState {
  return typeof history === "undefined" ? {} : history.state ?? {};
}

export function getBackgroundRoute(route: ParsedRoute): ParsedRoute {
  if (!isModalRoute(route)) return route;
  const returnTo = getModalState().returnTo;
  return returnTo ? parseRoute(new URL(returnTo, location.origin)) : { kind: "home", spaceId: route.spaceId };
}

export function openModalRoute(route: ModalRoute, current: ParsedRoute, settings?: SettingsTarget) {
  const replace = isModalRoute(current);
  const returnTo = replace ? getModalState().returnTo : `${location.pathname}${location.search}${location.hash}`;
  navigate(route, { replace, state: { returnTo, settings } });
}

export function closeModalRoute(spaceId: string | null) {
  const href = location.href;
  queueMicrotask(() => {
    // A modal may dismiss itself immediately before navigating to a page.
    if (location.href !== href) return;
    if (getModalState().returnTo) history.back();
    else navigate({ kind: "home", spaceId: spaceId ?? undefined }, { replace: true, state: {} });
  });
}
