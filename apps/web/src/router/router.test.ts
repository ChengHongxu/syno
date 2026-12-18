import assert from "node:assert/strict";
import { test } from "node:test";
import { buildRouteHref, canonicalRootHref, isModalRoute, parseRoute, type Route } from "./router.ts";

const locationFor = (href: string) => new URL(href, "https://syno.example");

const cases: Array<[Route, string]> = [
  [{ kind: "home" }, "/home"],
  [{ kind: "home", spaceId: "space/一" }, "/home?space=space%2F%E4%B8%80"],
  [{ kind: "calendar" }, "/calendar"],
  [{ kind: "calendar", date: "2026-12-17", spaceId: "空间/a" }, "/calendar?date=2026-12-17&space=%E7%A9%BA%E9%97%B4%2Fa"],
  [{ kind: "tasks" }, "/tasks"],
  [{ kind: "tasks", viewId: "看板/1" }, "/tasks?view=%E7%9C%8B%E6%9D%BF%2F1"],
  [{ kind: "inbox" }, "/inbox"],
  ...(["proposals", "memories", "mentions", "stale", "failures"] as const).map((category): [Route, string] =>
    [{ kind: "inbox", category, spaceId: "space-a" }, `/inbox/${category}?space=space-a`]),
  [{ kind: "agents" }, "/agents"],
  [{ kind: "agents", view: "list" }, "/agents?view=list"],
  [{ kind: "agents", view: "tasks" }, "/agents/tasks"],
  [{ kind: "agents", view: "create" }, "/agents/create"],
  [{ kind: "agents", agentId: "agent-1" }, "/agents/agent-1"],
  [{ kind: "agents", agentId: "agent-1", tab: "audit" }, "/agents/agent-1/audit"],
  [{ kind: "graph" }, "/graph"],
  [{ kind: "graph", mode: "global", spaceId: "space-a" }, "/graph?space=space-a&mode=global"],
  [{ kind: "graph", mode: "local", focus: "n 1", spaceId: "space-a" }, "/graph?space=space-a&mode=local&focus=n+1"],
  [{ kind: "space", spaceId: "space-a" }, "/spaces/space-a"],
  [{ kind: "page", spaceId: "space-a", nodeId: "node/1", viewId: "table", panel: "comments", blockId: "b 1" },
    "/spaces/space-a/pages/node%2F1?view=table&panel=comments#block-b%201"],
  [{ kind: "page", spaceId: "space-a", nodeId: "node-1" }, "/spaces/space-a/pages/node-1"],
  [{ kind: "spaceSettings", spaceId: "space-a" }, "/spaces/space-a/settings"],
  [{ kind: "spaceSettings", spaceId: "space-a", section: "preferences" }, "/spaces/space-a/settings?section=preferences"],
  [{ kind: "shortPage", nodeId: "中文" }, "/p/%E4%B8%AD%E6%96%87"],
  [{ kind: "shortPage", nodeId: "board", viewId: "today" }, "/p/board?view=today"],
  [{ kind: "shortPage", nodeId: "node", blockId: "#id", panel: "outline" }, "/p/node?panel=outline#block-%23id"],
  [{ kind: "settings" }, "/settings"],
  [{ kind: "settings", section: "preferences" }, "/settings/preferences"],
  [{ kind: "settings", section: "general", spaceId: "space-a" }, "/settings/general?space=space-a"],
  [{ kind: "showcase" }, "/?showcase"],
];

for (const [route, href] of cases) {
  test(`builds and parses ${href}`, () => {
    assert.equal(buildRouteHref(route), href);
    assert.deepEqual(Object.fromEntries(Object.entries(parseRoute(locationFor(href))).filter(([, value]) => value !== undefined)), route);
  });
}

test("canonicalizes root and legacy links while retaining ancillary URL data", () => {
  assert.equal(canonicalRootHref(locationFor("/")), "/home");
  assert.equal(canonicalRootHref(locationFor("/?space=x&capture=1")), "/home?space=x&capture=1");
  const legacy = locationFor("/?n=old%2Fid&capture=1#block-a%20b");
  assert.deepEqual(parseRoute(legacy), { kind: "shortPage", nodeId: "old/id", blockId: "a b", panel: undefined });
  assert.equal(canonicalRootHref(legacy), "/p/old%2Fid?capture=1#block-a%20b");
  assert.equal(canonicalRootHref(locationFor("/?showcase&n=ignored")), undefined);
  assert.equal(canonicalRootHref(locationFor("/p/legacy#block-a")), undefined);
});

test("keeps existing Agent task queue links usable", () => {
  assert.deepEqual(parseRoute(locationFor("/agents?view=tasks")), { kind: "agents", view: "tasks" });
});

test("excludes the server's share URL and invalid route shapes", () => {
  for (const href of ["/s/public-token", "/s/public-token?n=node", "/%73/token", "/p/%GG", "/p/a/b", "/inbox/invalid", "/spaces//settings"]) {
    assert.deepEqual(parseRoute(locationFor(href)), { kind: "unknown" });
    assert.equal(canonicalRootHref(locationFor(href)), undefined);
  }
  assert.equal(parseRoute(locationFor("/agents?view=other")).kind, "agents");
  assert.equal(parseRoute(locationFor("/graph?mode=other")).kind, "graph");
});

for (const panel of ["outline", "backlinks", "comments", "activity", "history"]) {
  test(`preserves the ${panel} tab and block anchor in document links`, () => {
    const href = `/spaces/space-a/pages/node?panel=${panel}#block-anchor`;
    const route = parseRoute(locationFor(href));
    assert.equal(route.kind, "page");
    assert.equal(route.panel, panel);
    assert.equal(buildRouteHref(route), href);
  });
}

test("opens calendar and tasks as full pages", () => {
  assert.equal(isModalRoute(parseRoute(locationFor("/calendar?date=2026-12-17"))), false);
  assert.equal(isModalRoute(parseRoute(locationFor("/tasks?view=today"))), false);
  assert.equal(parseRoute(locationFor("/calendar/extra")).kind, "unknown");
  assert.equal(parseRoute(locationFor("/tasks/extra")).kind, "unknown");
});
