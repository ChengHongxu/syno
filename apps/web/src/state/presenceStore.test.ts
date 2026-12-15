import assert from "node:assert/strict";
import { test } from "node:test";
import { resetPrincipalCache } from "../lib/api.ts";
import { createPresenceStore, PRESENCE_POLL_MS } from "./presenceStore.ts";

class Page extends EventTarget {
  hidden = false;

  setHidden(hidden: boolean) {
    this.hidden = hidden;
    this.dispatchEvent(new Event("visibilitychange"));
  }
}

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

test("shares the in-flight request and throttles remount, timer and visibility changes", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: new Date() });
  let requests = 0;
  let reply!: (response: Response) => void;
  t.mock.method(globalThis, "fetch", (url: string) => {
    assert.equal(url, "/api/presence");
    requests++;
    return new Promise<Response>((resolve) => { reply = resolve; });
  });
  const page = new Page();
  const store = createPresenceStore("presence-test", page);
  const first = store.subscribe(() => {});
  const second = store.subscribe(() => {});
  assert.equal(requests, 1);
  first();
  second();
  const third = store.subscribe(() => {});
  let notifications = 0;
  const fourth = store.subscribe(() => { notifications++; });
  t.after(third);
  t.after(fourth);
  assert.equal(requests, 1);
  const entries = [{ principalId: "a", kind: "agent", displayName: "A", activity: "viewing" }];
  reply(Response.json({ entries }));
  await flush();
  assert.equal(notifications, 1);
  assert.deepEqual(store.getSnapshot(), entries);
  page.setHidden(true);
  t.mock.timers.tick(2000);
  page.setHidden(false);
  assert.equal(requests, 1);
  page.setHidden(true);
  t.mock.timers.tick(PRESENCE_POLL_MS);
  assert.equal(requests, 1);
  page.setHidden(false);
  assert.equal(requests, 2);
  reply(Response.json({ entries: [] }));
  await flush();
  t.mock.timers.tick(PRESENCE_POLL_MS - 1);
  assert.equal(requests, 2);
  t.mock.timers.tick(1);
  assert.equal(requests, 3);
});

test("does not publish a response from a previous auth epoch", async (t) => {
  resetPrincipalCache();
  let reply!: (response: Response) => void;
  t.mock.method(globalThis, "fetch", () => new Promise<Response>((resolve) => { reply = resolve; }));
  const store = createPresenceStore("presence-test", new Page());
  const stop = store.subscribe(() => assert.fail("old login published presence"));
  t.after(stop);
  resetPrincipalCache();
  reply(Response.json({ entries: [{ principalId: "old" }] }));
  await flush();
  assert.deepEqual(store.getSnapshot(), []);
});

test("expires cached HTTP entries on schedule while polls fail or the tab is hidden", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: new Date() });
  const start = Date.now();
  const first = { principalId: "a", kind: "agent", activity: "editing", expiresAt: start + 5_000 };
  const second = { principalId: "b", kind: "human", activity: "viewing", expiresAt: start + 9_000 };
  let requests = 0;
  t.mock.method(globalThis, "fetch", async () => {
    if (++requests === 1) return Response.json({ entries: [first, second] });
    if (requests === 2) return new Response(null, { status: 503 });
    throw new TypeError("failed to fetch");
  });
  const page = new Page();
  const store = createPresenceStore("presence-test", page);
  const snapshots: string[][] = [];
  const stop = store.subscribe(() => snapshots.push(store.getSnapshot().map((entry) => entry.principalId)));
  t.after(stop);
  await flush();
  t.mock.timers.tick(4_000);
  await flush();
  assert.equal(requests, 2);
  assert.deepEqual(store.getSnapshot(), [first, second]);
  t.mock.timers.tick(1_000);
  assert.deepEqual(store.getSnapshot(), [second]);
  t.mock.timers.tick(3_000);
  await flush();
  assert.equal(requests, 3);
  page.setHidden(true);
  t.mock.timers.tick(1_000);
  assert.deepEqual(snapshots, [["a", "b"], ["b"], []]);
});
