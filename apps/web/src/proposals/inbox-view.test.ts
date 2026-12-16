import assert from "node:assert/strict";
import { test } from "node:test";
import { buildRouteHref, parseRoute } from "../router/router.ts";
import { failedSessionRetryError, inboxCategoryTabs, inboxViewRoute, readInboxView, proposalWindowCount, recordedTrustLevel, trustScopeKey } from "./inbox-view.ts";

const read = (path: string) => readInboxView(parseRoute(new URL(path, "https://syno.test")));

test("inbox links round-trip category and space, including a cleared filter", () => {
  for (const [path, category, spaceFilter] of [
    ["/inbox/proposals", "proposals", "all"],
    ["/inbox/memories?space=notes", "memories", "notes"],
    ["/inbox/mentions", "mentions", "all"],
    ["/inbox/stale?space=notes%2Fteam", "stale", "notes/team"],
    ["/inbox/failures", "failedTasks", "all"],
  ] as const) {
    const view = read(path);
    assert.deepEqual(view, { category, spaceFilter });
    assert.equal(buildRouteHref(inboxViewRoute(view.category, view.spaceFilter)), path);
  }
  assert.equal(buildRouteHref(inboxViewRoute("stale", "all")), "/inbox/stale");
});

test("orders inbox category tabs and omits zero badges even for a truncated proposal list", () => {
  const counts = { proposals: 0, stale: 3, failedTasks: 1, memoryCandidates: 0, mentions: 0, total: 4 };
  const tabs = inboxCategoryTabs(counts, "0+");
  assert.deepEqual(tabs.map(({ value }) => value), ["proposals", "stale", "failedTasks", "memories", "mentions"]);
  assert.deepEqual(tabs.map(({ count }) => count), [undefined, 3, 1, undefined, undefined]);
  assert.equal(inboxCategoryTabs({ ...counts, proposals: 8 }, "8+")[0]?.count, "8+");
});

test("bounded proposal lists show lower bounds only when results may have been omitted", () => {
  assert.deepEqual(proposalWindowCount(50, 50, 50, 72), { truncated: true, label: "50+" });
  assert.deepEqual(proposalWindowCount(0, 50, 50, 72), { truncated: true, label: "0+" });
  assert.deepEqual(proposalWindowCount(2, 50, 50, 50), { truncated: false, label: 2 });
  assert.deepEqual(proposalWindowCount(0, 59, 60), { truncated: false, label: 0 });
  assert.deepEqual(proposalWindowCount(17, 60, 60), { truncated: true, label: "17+" });
});

test("recorded promotions apply to the matching agent and space only", () => {
  const levels = new Map([[trustScopeKey("agent", "notes"), 3]]);
  assert.equal(recordedTrustLevel(levels, "agent", "notes", 1), 3);
  assert.equal(recordedTrustLevel(levels, "agent", "vault", 1), 1);
  assert.equal(recordedTrustLevel(levels, "agent", null, 1), 1);
  assert.equal(recordedTrustLevel(levels, "other", "notes", 1), 1);
  levels.set(trustScopeKey("agent"), 2);
  assert.equal(recordedTrustLevel(levels, "agent", "notes", 1), 3);
  assert.equal(recordedTrustLevel(levels, "agent", "vault", 1), 2);
});

test("failed-session retry explains confirmed alerts, lost targets and permissions", () => {
  assert.match(failedSessionRetryError("conflict"), /已确认归档/);
  assert.match(failedSessionRetryError("not_found"), /目标已不可访问/);
  assert.match(failedSessionRetryError("bad_request"), /作用域已失效/);
  assert.match(failedSessionRetryError("forbidden"), /权限不足/);
  assert.match(failedSessionRetryError(), /请重试/);
});
