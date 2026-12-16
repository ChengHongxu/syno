import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { createElement, Fragment } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { buildRouteHref, navigate, parseRoute, RouteOverrideContext, useRoute } from "../../router/router.ts";
import { closeModalRoute, getBackgroundRoute, getModalState, isModalRoute, openModalRoute, settingsTab } from "./routes.ts";

function installHistory(t: TestContext, href: string, state: unknown = null) {
  const origin = "https://syno.example";
  const entries = [{ url: new URL(href, origin), state }];
  let index = 0;
  const current = () => entries[index]!;
  const browser = {
    get location() { return current().url; },
    window: new EventTarget(),
    history: {
      get state() { return current().state; },
      get length() { return entries.length; },
      back() { if (index > 0) index--; },
      forward() { if (index + 1 < entries.length) index++; },
      pushState(state: unknown, _unused: string, href: string) {
        entries.splice(index + 1, entries.length, { url: new URL(href, origin), state });
        index++;
      },
      replaceState(state: unknown, _unused: string, href: string) {
        entries[index] = { url: new URL(href, origin), state };
      },
    },
  };
  for (const key of ["history", "window", "location"] as const) {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, get: () => browser[key] });
    t.after(() => {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
  return browser;
}

test("switching settings tabs replaces the modal entry and closing restores the anchored document", async (t) => {
  const href = "/spaces/space/pages/page?view=table&panel=outline#block-heading";
  const { history } = installHistory(t, href);
  const background = parseRoute(location);
  openModalRoute({ kind: "settings", section: "preferences" }, background);
  for (const section of ["account", "shortcuts", "spaces", "tags", "templates", "permissions"]) {
    openModalRoute({ kind: "settings", section }, parseRoute(location));
    assert.equal(location.pathname, `/settings/${section}`);
    assert.equal(location.hash, "#block-heading");
    assert.equal(getModalState().returnTo, href);
    assert.deepEqual(getBackgroundRoute(parseRoute(location)), background);
    assert.equal(history.length, 2);
  }

  closeModalRoute();
  await Promise.resolve();
  assert.equal(location.pathname + location.search + location.hash, href);
});

test("direct settings links display and close to home", async (t) => {
  const { history } = installHistory(t, "/settings");
  openModalRoute({ kind: "settings", section: "tags" }, parseRoute(location));
  assert.equal(getModalState().returnTo, undefined);
  assert.deepEqual(getBackgroundRoute(parseRoute(location)), { kind: "home" });

  closeModalRoute();
  await Promise.resolve();
  assert.equal(location.pathname, "/home");
  assert.equal(history.length, 1);
});

test("space settings and management share one modal entry over the current document", async (t) => {
  const href = "/spaces/a/pages/page?panel=outline#block-heading";
  const state = { example: "background state" };
  const { history } = installHistory(t, href, state);
  const background = parseRoute(location);
  const firstDetail = { kind: "spaceSettings", spaceId: "a" } as const;
  const secondDetail = { kind: "spaceSettings", spaceId: "b" } as const;
  const list = { kind: "settings", section: "spaces" } as const;
  assert.equal(isModalRoute(firstDetail), true);

  for (const route of [firstDetail, list, secondDetail, list, firstDetail]) {
    openModalRoute(route, parseRoute(location));
    assert.equal(location.pathname, buildRouteHref(route));
    assert.equal(location.hash, "#block-heading");
    assert.deepEqual(getBackgroundRoute(parseRoute(location)), background);
    assert.equal(getModalState().backgroundState, state);
    assert.equal(history.length, 2);
  }

  navigate({ kind: "page", spaceId: "a", nodeId: "page", panel: "comments" }, { replace: true });
  assert.equal(location.pathname, "/spaces/a/settings");

  closeModalRoute();
  await Promise.resolve();
  assert.equal(location.pathname + location.search + location.hash, href);
  assert.equal(history.state, state);

  history.forward();
  assert.equal(location.pathname, "/spaces/a/settings");
  assert.deepEqual(getBackgroundRoute(parseRoute(location)), background);
  history.back();
  assert.deepEqual(parseRoute(location), background);
});

test("a direct space settings link can return to management and close to home", async (t) => {
  const { history } = installHistory(t, "/spaces/a/settings");
  assert.equal(isModalRoute(parseRoute(location)), true);
  assert.deepEqual(getBackgroundRoute(parseRoute(location)), { kind: "home" });
  openModalRoute({ kind: "settings", section: "spaces" }, parseRoute(location));
  assert.equal(location.pathname, "/settings/spaces");
  assert.equal(getModalState().returnTo, undefined);
  closeModalRoute();
  await Promise.resolve();
  assert.equal(location.pathname, "/home");
  assert.equal(history.length, 1);
});

test("resolves the standalone shortcuts tab from its settings URL", () => {
  const route = parseRoute(new URL("https://syno.example/settings/shortcuts"));
  assert.equal(route.kind, "settings");
  assert.equal(settingsTab(route.section), "shortcuts");
  assert.equal(buildRouteHref(route), "/settings/shortcuts");
});

test("settings preserve the inbox route and its navigation state", async (t) => {
  const state = { memory: { tab: "active", memoryId: "memory" } };
  installHistory(t, "/inbox/memories?space=space", state);
  const background = parseRoute(location);
  openModalRoute({ kind: "settings", section: "spaces" }, background);
  openModalRoute({ kind: "settings", section: "members" }, parseRoute(location));
  assert.deepEqual(getBackgroundRoute(parseRoute(location)), background);
  assert.equal(getModalState().backgroundState, state);

  closeModalRoute();
  await Promise.resolve();
  assert.deepEqual(parseRoute(location), background);
  assert.equal(history.state, state);
});

test("closing a modal before opening a page leaves the page in the modal's history slot", async (t) => {
  const { history } = installHistory(t, "/home");
  openModalRoute({ kind: "settings", section: "templates" }, parseRoute(location));
  closeModalRoute();
  navigate({ kind: "page", spaceId: "space", nodeId: "new" }, { replace: true, state: {} });
  await Promise.resolve();
  assert.equal(location.pathname, "/spaces/space/pages/new");
  assert.equal(history.length, 2);
});


for (const [href, normalizedHref] of [
  ["/inbox", "/inbox/proposals"],
  ["/spaces/space/pages/database", "/spaces/space/pages/database?view=table"],
] as const) {
  test(`defers automatic URL updates from ${href} until settings closes`, async (t) => {
    const { history } = installHistory(t, href);
    openModalRoute({ kind: "settings", section: "general" }, parseRoute(location));
    openModalRoute({ kind: "settings", section: "account" }, parseRoute(location));

    navigate(normalizedHref, { replace: true });
    assert.equal(location.pathname, "/settings/account");
    assert.equal(getModalState().returnTo, href);

    closeModalRoute();
    await Promise.resolve();
    assert.equal(location.pathname + location.search, href);
    navigate(normalizedHref, { replace: true });
    assert.equal(location.pathname + location.search, normalizedHref);
    assert.equal(history.length, 2);
  });
}

test("only consumers inside the canvas provider read the settings background route", (t) => {
  installHistory(t, "/agents?view=tasks");
  openModalRoute({ kind: "settings", section: "account" }, parseRoute(location));
  const background = getBackgroundRoute(parseRoute(location));
  const ReadRoute = () => {
    const route = useRoute();
    return route.kind === "unknown" ? null : createElement("span", null, buildRouteHref(route));
  };
  const markup = renderToStaticMarkup(createElement(Fragment, null,
    createElement(RouteOverrideContext.Provider, { value: background }, createElement(ReadRoute)),
    createElement(ReadRoute),
  ));
  assert.equal(markup, "<span>/agents?view=tasks</span><span>/home</span>");
});
