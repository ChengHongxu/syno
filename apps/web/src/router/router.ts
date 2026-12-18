import { createContext, useContext, useEffect, useSyncExternalStore } from "react";

const inboxCategories = ["proposals", "memories", "mentions", "stale", "failures"] as const;
export type InboxCategory = typeof inboxCategories[number];

type SpaceQuery = { spaceId?: string };
type PageQuery = { blockId?: string; panel?: string; viewId?: string };
export type PageRoute =
  | ({ kind: "page"; spaceId: string; nodeId: string } & PageQuery)
  | ({ kind: "shortPage"; nodeId: string } & PageQuery);
export type Route =
  | ({ kind: "home" } & SpaceQuery)
  | ({ kind: "inbox"; category?: InboxCategory } & SpaceQuery)
  | { kind: "agents"; view?: "list" | "tasks" | "create"; agentId?: never; tab?: never }
  | { kind: "agents"; agentId: string; tab?: string; view?: never }
  | ({ kind: "graph"; mode?: "global" | "local"; focus?: string } & SpaceQuery)
  | ({ kind: "calendar"; date?: string } & SpaceQuery)
  | { kind: "tasks"; viewId?: string }
  | { kind: "space"; spaceId: string }
  | PageRoute
  | { kind: "spaceSettings"; spaceId: string; section?: string }
  | ({ kind: "settings"; section?: string } & SpaceQuery)
  | { kind: "showcase" };

export type ParsedRoute = Route | { kind: "unknown" };
export type ModalRoute = Extract<Route, { kind: "settings" | "spaceSettings" | "inbox" | "agents" | "graph" }>;

export function isModalRoute(route: ParsedRoute): route is ModalRoute {
  return route.kind === "settings" || route.kind === "spaceSettings" || route.kind === "inbox" ||
    route.kind === "agents" || route.kind === "graph";
}

export const RouteOverrideContext = createContext<ParsedRoute | null>(null);
type RouteLocation = Pick<Location, "pathname" | "search" | "hash">;

export function parseRoute({ pathname, search, hash }: RouteLocation): ParsedRoute {
  const query = new URLSearchParams(search);
  const read = (name: string) => query.get(name) || undefined;
  const spaceId = read("space");
  const panel = read("panel");
  try {
    const blockId = hash.startsWith("#block-") ? decodeURIComponent(hash.slice(7)) || undefined : undefined;
    if (pathname === "/") {
      if (query.has("showcase")) return { kind: "showcase" };
      const nodeId = read("n")?.trim();
      return nodeId ? { kind: "shortPage", nodeId, blockId, panel } : { kind: "home", spaceId };
    }
    const [root, id, sub, detail, ...rest] = pathname.replace(/\/$/, "").slice(1).split("/").map(decodeURIComponent);
    if (rest.length || id === "" || sub === "" || detail === "") return { kind: "unknown" };
    switch (root) {
      case "calendar": if (!id) return { kind: "calendar", date: read("date"), spaceId }; break;
      case "tasks": if (!id) return { kind: "tasks", viewId: read("view") }; break;
      case "home": if (!id) return { kind: "home", spaceId }; break;
      case "inbox":
        if (!sub && (!id || inboxCategories.includes(id as InboxCategory))) {
          return { kind: "inbox", spaceId, category: id as InboxCategory | undefined };
        }
        break;
      case "agents": {
        const view = read("view");
        if (!sub && (id === "tasks" || id === "create")) return { kind: "agents", view: id };
        if (!detail) return id ? { kind: "agents", agentId: id, tab: sub }
          : { kind: "agents", view: view === "list" || view === "tasks" ? view : undefined };
        break;
      }
      case "graph": {
        const mode = read("mode");
        if (!id) return { kind: "graph", spaceId, focus: read("focus"), mode: mode === "global" || mode === "local" ? mode : undefined };
        break;
      }
      case "spaces":
        if (id && !sub) return { kind: "space", spaceId: id };
        if (id && sub === "settings" && !detail) return { kind: "spaceSettings", spaceId: id, section: read("section") };
        if (id && sub === "pages" && detail) {
          return { kind: "page", spaceId: id, nodeId: detail, viewId: read("view"), panel, blockId };
        }
        break;
      case "p": if (id && !sub) return { kind: "shortPage", nodeId: id, blockId, panel, ...(query.has("view") ? { viewId: read("view") } : {}) }; break;
      case "settings": if (!sub) return { kind: "settings", section: id, spaceId }; break;
    }
  } catch {
    // Invalid percent-encoding in a pasted URL is not a route.
  }
  return { kind: "unknown" };
}

export function buildRouteHref(route: Route): string {
  const query = new URLSearchParams();
  const put = (key: string, value?: string) => { if (value) query.set(key, value); };
  const segment = (value?: string) => value ? `/${encodeURIComponent(value)}` : "";
  const block = (value?: string) => value ? `#block-${encodeURIComponent(value)}` : "";
  let path: string;
  let hash = "";
  switch (route.kind) {
    case "calendar": path = "/calendar"; put("date", route.date); put("space", route.spaceId); break;
    case "tasks": path = "/tasks"; put("view", route.viewId); break;
    case "home": path = "/home"; put("space", route.spaceId); break;
    case "inbox": path = `/inbox${segment(route.category)}`; put("space", route.spaceId); break;
    case "agents":
      path = `/agents${segment(route.view === "list" ? undefined : route.view ?? route.agentId)}${segment(route.tab)}`;
      if (route.view === "list") put("view", route.view);
      break;
    case "graph": path = "/graph"; put("space", route.spaceId); put("mode", route.mode); put("focus", route.focus); break;
    case "space": path = `/spaces${segment(route.spaceId)}`; break;
    case "page":
      path = `/spaces${segment(route.spaceId)}/pages${segment(route.nodeId)}`;
      put("view", route.viewId);
      put("panel", route.panel);
      hash = block(route.blockId);
      break;
    case "shortPage": path = `/p${segment(route.nodeId)}`; put("view", route.viewId); put("panel", route.panel); hash = block(route.blockId); break;
    case "spaceSettings": path = `/spaces${segment(route.spaceId)}/settings`; put("section", route.section); break;
    case "settings": path = `/settings${segment(route.section)}`; put("space", route.spaceId); break;
    case "showcase": return "/?showcase";
  }
  return `${path}${query.size ? `?${query}` : ""}${hash}`;
}

const ROUTE_EVENT = "syno:navigate";
const currentHref = () => `${location.pathname}${location.search}${location.hash}`;

export function navigate(to: Route | string, options?: { replace?: boolean; state?: unknown }): void {
  const before = location.href;
  const url = new URL(typeof to === "string" ? to : buildRouteHref(to), before);
  const target = parseRoute(url);
  if (url.origin !== location.origin || target.kind === "unknown") return;
  const current = parseRoute(location);
  const currentIsModal = isModalRoute(current);
  const targetIsModal = isModalRoute(target);
  // Background pages retry their automatic URL updates when the modal closes.
  if (options?.replace && options.state === undefined && currentIsModal && target.kind !== current.kind) return;

  // Preserve the background anchor so that going back won't jump to it again.
  if (targetIsModal) url.hash = location.hash;
  const href = `${url.pathname}${url.search}${url.hash}`;
  const previousHref = currentHref();
  if (href === previousHref && options?.state === undefined) return;

  // One history entry covers all modal views. Foreground links can take its place.
  const replace = currentIsModal || (!targetIsModal && (options?.replace || href === previousHref));
  let state = options?.state ?? (replace && !currentIsModal ? history.state : null);
  if (targetIsModal) {
    const payload = typeof options?.state === "object" ? options.state : undefined;
    if (!currentIsModal) {
      state = { ...payload, returnTo: previousHref, backgroundState: history.state };
    } else if (current.kind === target.kind && options?.state === undefined) {
      state = history.state;
    } else {
      const { returnTo, backgroundState, returnToReplaced } = history.state ?? {};
      state = { ...payload, returnTo, backgroundState, returnToReplaced };
    }
  }
  if (replace) history.replaceState(state, "", href);
  else history.pushState(state, "", href);
  window.dispatchEvent(new Event(ROUTE_EVENT));
  if (new URL(before).hash !== url.hash) window.dispatchEvent(new HashChangeEvent("hashchange", { oldURL: before, newURL: url.href }));
}

export function replaceRouteState(state: unknown) {
  history.replaceState(state, "", currentHref());
  window.dispatchEvent(new Event(ROUTE_EVENT));
}

function subscribe(listener: () => void) {
  window.addEventListener(ROUTE_EVENT, listener);
  window.addEventListener("popstate", listener);
  window.addEventListener("hashchange", listener);
  return () => {
    window.removeEventListener(ROUTE_EVENT, listener);
    window.removeEventListener("popstate", listener);
    window.removeEventListener("hashchange", listener);
  };
}

let routeHref: string | undefined;
let routeState: unknown;
let routeSnapshot: ParsedRoute;
function getRoute(): ParsedRoute {
  const href = currentHref();
  if (href !== routeHref || history.state !== routeState) {
    routeHref = href;
    routeState = history.state;
    routeSnapshot = parseRoute(location);
  }
  return routeSnapshot;
}

export function canonicalRootHref(current: RouteLocation): string | undefined {
  if (current.pathname !== "/") return undefined;
  const route = parseRoute(current);
  if (route.kind !== "home" && route.kind !== "shortPage") return undefined;
  const search = new URLSearchParams(current.search);
  search.delete("n");
  const pathname = route.kind === "home" ? "/home" : `/p/${encodeURIComponent(route.nodeId)}`;
  return `${pathname}${search.size ? `?${search}` : ""}${current.hash}`;
}

export function useRoute(): ParsedRoute {
  const override = useContext(RouteOverrideContext);
  const route = useSyncExternalStore(subscribe, getRoute, () => HOME);
  useEffect(() => {
    if (override) return;
    const href = canonicalRootHref(location);
    if (href) navigate(href, { replace: true });
  }, [override, route]);
  return override ?? route;
}

const HOME: Route = { kind: "home" };
