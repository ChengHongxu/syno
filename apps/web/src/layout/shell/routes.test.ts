import assert from "node:assert/strict";
import { test } from "node:test";
import { navigate } from "../../router/router.ts";
import { closeModalRoute } from "./routes.ts";

test("closing a modal before opening a page leaves the page in the modal's history slot", async (t) => {
  let location = new URL("https://syno.example/settings/templates");
  let backs = 0;
  const history = {
    state: { returnTo: "/home" } as unknown,
    back: () => { backs++; },
    replaceState(state: unknown, _unused: string, href: string) {
      history.state = state;
      location = new URL(href, location);
    },
  };
  const browser = { history, window: new EventTarget() };
  for (const key of ["history", "window", "location"] as const) {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, get: () => key === "location" ? location : browser[key] });
    t.after(() => {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
  closeModalRoute("space");
  navigate({ kind: "page", spaceId: "space", nodeId: "new" }, { replace: true, state: {} });
  await Promise.resolve();
  assert.equal(backs, 0);
  assert.equal(location.pathname, "/spaces/space/pages/new");

  history.replaceState({ returnTo: "/home" }, "", "/settings/permissions");
  closeModalRoute("space");
  await Promise.resolve();
  assert.equal(backs, 1);

  history.replaceState(null, "", "/settings/preferences");
  closeModalRoute("space");
  await Promise.resolve();
  assert.equal(location.pathname + location.search, "/home?space=space");
});
