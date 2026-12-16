import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { createElement, Fragment } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { buildRouteHref, navigate, parseRoute, RouteOverrideContext, useRoute } from "../../router/router.ts";
import { closeModalRoute, getBackgroundRoute, getModalState, isModalRoute, openModalRoute, replaceModalBackground, settingsTab } from "./routes.ts";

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
  openModalRoute({ kind: "settings", section: "preferences" });
  for (const section of ["account", "shortcuts", "spaces", "tags", "templates", "permissions"]) {
    openModalRoute({ kind: "settings", section });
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
  openModalRoute({ kind: "settings", section: "tags" });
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
    openModalRoute(route);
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
  openModalRoute({ kind: "settings", section: "spaces" });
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

test("inbox and Agent subroutes share one modal entry with settings", async (t) => {
  const href = "/spaces/space/pages/doc?panel=outline#block-heading";
  const state = { example: "background state" };
  const { history } = installHistory(t, href, state);
  const background = parseRoute(location);
  const memory = { tab: "active", memoryId: "memory" } as const;
  openModalRoute({ kind: "inbox" }, { memory });
  const inboxState = history.state;
  for (const path of ["/inbox/proposals", "/inbox/stale", "/inbox/failures", "/inbox/memories?space=space"]) {
    navigate(path, { replace: true });
    assert.equal(location.pathname + location.search, path);
    assert.equal(location.hash, "#block-heading");
    assert.equal(history.state, inboxState);
    assert.equal(getModalState().memory, memory);
  }

  for (const path of ["/agents/tasks", "/agents", "/agents/create", "/agents/agent", "/agents/agent/audit"]) {
    navigate(path);
    assert.equal(location.pathname, path);
    assert.equal(getModalState().returnTo, href);
    assert.equal(getModalState().memory, undefined);
    assert.equal(history.length, 2);
  }
  const settings = { tab: "permissions", object: null, principalId: "agent" } as const;
  openModalRoute({ kind: "settings", section: "permissions" }, { settings });
  assert.equal(getModalState().settings, settings);
  assert.equal(getModalState().backgroundState, state);
  assert.deepEqual(getBackgroundRoute(parseRoute(location)), background);

  closeModalRoute();
  await Promise.resolve();
  assert.deepEqual(parseRoute(location), background);
  assert.equal(history.state, state);
});

for (const modalHref of ["/inbox", "/agents", "/graph"]) {
  test(`direct ${modalHref} links display and close to home`, async (t) => {
    const { history } = installHistory(t, modalHref);
    const route = parseRoute(location);
    assert.equal(isModalRoute(route), true);
    assert.deepEqual(getBackgroundRoute(route), { kind: "home" });
    closeModalRoute();
    await Promise.resolve();
    assert.equal(location.pathname, "/home");
    assert.equal(history.length, 1);
  });
}

for (const modalHref of ["/inbox/proposals", "/agents/tasks", "/graph", "/settings/templates"]) {
  test(`a foreground link from ${modalHref} takes the modal's history slot`, async (t) => {
    const { history } = installHistory(t, "/p/current");
    navigate(modalHref);
    closeModalRoute();
    navigate({ kind: "page", spaceId: "space", nodeId: "new" });
    await Promise.resolve();
    assert.equal(location.pathname, "/spaces/space/pages/new");
    assert.equal(history.length, 2);
    assert.equal(getModalState().returnTo, undefined);
    history.back();
    assert.equal(location.pathname, "/p/current");
  });
}

for (const modalHref of ["/inbox", "/agents", "/graph", "/settings/general", "/spaces/space/settings"]) {
  test(`defers background URL updates while ${modalHref} is open`, async (t) => {
    const href = "/spaces/space/pages/database";
    const normalizedHref = `${href}?view=table`;
    const { history } = installHistory(t, href);
    navigate(modalHref);

    navigate(normalizedHref, { replace: true });
    const otherModalHref = modalHref === "/inbox" ? "/graph" : "/inbox/proposals";
    navigate(otherModalHref, { replace: true });
    assert.equal(location.pathname, modalHref);
    assert.equal(getModalState().returnTo, href);

    closeModalRoute();
    await Promise.resolve();
    assert.equal(location.pathname + location.search, href);
    navigate(normalizedHref, { replace: true });
    assert.equal(location.pathname + location.search, normalizedHref);
    assert.equal(history.length, 2);
  });
}

test("an intentional replacement of settings with Agents retains the document", (t) => {
  const { history } = installHistory(t, "/p/current");
  navigate("/settings/agents");
  navigate({ kind: "agents" }, { replace: true, state: {} });
  assert.equal(location.pathname, "/agents");
  assert.equal(getModalState().returnTo, "/p/current");
  assert.equal(history.length, 2);
});

for (const fallback of [{ kind: "shortPage", nodeId: "next" }, { kind: "home" }] as const) {
  test(`a deleted background can fall back to ${fallback.kind} while keeping the modal open`, async (t) => {
    const { history } = installHistory(t, "/p/deleted");
    const settings = { tab: "permissions", object: null, principalId: "agent" } as const;
    openModalRoute({ kind: "settings", section: "permissions" }, { settings });
    replaceModalBackground(fallback);
    const fallbackHref = buildRouteHref(fallback);
    assert.equal(location.pathname, "/settings/permissions");
    assert.equal(history.length, 2);
    assert.equal(getModalState().settings, settings);
    assert.equal(getModalState().returnTo, fallbackHref);
    assert.deepEqual(getBackgroundRoute(parseRoute(location)), parseRoute(new URL(fallbackHref, location.origin)));

    openModalRoute({ kind: "agents", view: "tasks" });
    assert.equal(getModalState().returnTo, fallbackHref);
    closeModalRoute();
    await Promise.resolve();
    assert.equal(location.pathname, fallbackHref);
    assert.equal(getModalState().returnTo, undefined);
  });
}

test("only consumers inside the canvas provider read the modal background route", (t) => {
  installHistory(t, "/p/background");
  openModalRoute({ kind: "agents", view: "tasks" });
  const background = getBackgroundRoute(parseRoute(location));
  const ReadRoute = () => {
    const route = useRoute();
    return route.kind === "unknown" ? null : createElement("span", null, buildRouteHref(route));
  };
  const markup = renderToStaticMarkup(createElement(Fragment, null,
    createElement(RouteOverrideContext.Provider, { value: background }, createElement(ReadRoute)),
    createElement(ReadRoute),
  ));
  assert.equal(markup, "<span>/p/background</span><span>/home</span>");
});
