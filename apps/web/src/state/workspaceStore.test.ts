import assert from "node:assert/strict";
import { test } from "node:test";
import { callOp, resetPrincipalCache } from "../lib/api.ts";
import { buildRouteHref, parseRoute } from "../router/router.ts";
import { getOpQuery } from "./queryStore.ts";
import { createWorkspaceSpace, normalizeWorkspaceRoute, resolveWorkspaceSpace } from "./workspaceStore.ts";

const spaces = [{ id: "first", name: "First" }, { id: "second", name: "Second" }];
const routeFor = (href: string) => parseRoute(new URL(href, "https://syno.example"));

test("uses the first valid space for invalid route and stored space IDs", () => {
  const query = { data: { spaces }, loading: false };
  assert.equal(resolveWorkspaceSpace(query, "gone").space, spaces[0]);
  assert.equal(resolveWorkspaceSpace(query, undefined, "gone").space, spaces[0]);
  assert.equal(resolveWorkspaceSpace(query, "second").space, spaces[1]);
  assert.equal(resolveWorkspaceSpace({ loading: true }, "gone").space, undefined);
});

test("normalizes invalid spaces while preserving the requested view", () => {
  for (const [old, expected] of [
    ["/home?space=gone", "/home"],
    ["/inbox/stale?space=gone", "/inbox/stale"],
    ["/graph?space=gone&mode=local&focus=node", "/graph?mode=local&focus=node"],
    ["/settings/preferences?space=gone", "/settings/preferences?space=first"],
  ] as const) {
    const normalized = normalizeWorkspaceRoute(routeFor(old), spaces);
    assert.ok(normalized);
    assert.equal(buildRouteHref(normalized), expected);
  }
  assert.equal(normalizeWorkspaceRoute(routeFor("/spaces/archived/settings"), spaces), undefined);
  assert.equal(normalizeWorkspaceRoute(routeFor("/home?space=second"), spaces), undefined);
  assert.deepEqual(normalizeWorkspaceRoute(routeFor("/home?space=gone"), []), { kind: "home", spaceId: undefined });
});

test("waits for page lookup before correcting an invalid space segment", () => {
  const route = routeFor("/spaces/gone/pages/doc?panel=comments#block-block");
  assert.equal(normalizeWorkspaceRoute(route, spaces), undefined);
  const normalized = normalizeWorkspaceRoute(route, spaces, { spaceId: "second" });
  assert.ok(normalized);
  assert.equal(buildRouteHref(normalized), "/spaces/second/pages/doc?panel=comments#block-block");
  assert.deepEqual(normalizeWorkspaceRoute(route, spaces, null), { kind: "home" });
});

test("preserves the inspector tab when a document is accessible through a direct grant only", () => {
  const route = routeFor("/spaces/gone/pages/doc?panel=history#block-heading");
  const normalized = normalizeWorkspaceRoute(route, spaces, { spaceId: "unlisted" });
  assert.ok(normalized);
  assert.equal(buildRouteHref(normalized), "/p/doc?panel=history#block-heading");
});

test("creates a document in the newly confirmed space while space.list is still refreshing", async (t) => {
  resetPrincipalCache();
  t.after(resetPrincipalCache);
  const token = "create-space-test";
  const newSpace = { id: "new", name: "New space" };
  let finishRefresh!: (response: Response) => void;
  let spaceReads = 0;
  const documentSpaceIds: string[] = [];
  t.mock.method(globalThis, "fetch", (url: string, options: RequestInit) => {
    if (url.endsWith("space.list")) {
      if (++spaceReads === 1) return Promise.resolve(Response.json({ spaces }));
      return new Promise<Response>((resolve) => { finishRefresh = resolve; });
    }
    if (url.endsWith("space.create")) {
      return Promise.resolve(Response.json({ space: newSpace }, { headers: { "x-syno-op-mutated": "1" } }));
    }
    assert.ok(url.endsWith("node.create"));
    documentSpaceIds.push(JSON.parse(String(options.body)).spaceId);
    return Promise.resolve(Response.json({ node: { id: "doc" } }));
  });

  const query = getOpQuery<{ spaces: typeof spaces }>("space.list", {}, token);
  t.after(query.subscribe(() => {}));
  await query.refresh();
  const space = await createWorkspaceSpace(token, newSpace.name);
  const pending = query.getSnapshot();
  assert.equal(pending.loading, true);
  assert.equal(resolveWorkspaceSpace(pending, "unknown", "first").space, undefined);
  const context = resolveWorkspaceSpace(pending, space.id, "first");
  assert.deepEqual(context.spaces, [...spaces, newSpace]);
  assert.ok(context.space);
  await callOp("node.create", { spaceId: context.space.id, type: "doc", title: "" }, token);
  assert.deepEqual(documentSpaceIds, [newSpace.id]);

  const refreshed = query.refresh();
  finishRefresh(Response.json({ spaces: [...spaces, newSpace] }));
  await refreshed;
  assert.deepEqual(query.getSnapshot().data?.spaces, [...spaces, newSpace]);
  assert.equal(spaceReads, 2);
});
