import assert from "node:assert/strict";
import { test } from "node:test";
import { createSlowSyncIndicator, resolveSyncBadge } from "./useEditorCollab.ts";

test("fast acknowledgements keep repeated saves quiet during the 2000 ms persistence debounce", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let visible = false;
  const pending = createSlowSyncIndicator((next) => { visible = next; });
  for (let edit = 0; edit < 8; edit++) {
    pending(true);
    t.mock.timers.tick(30);
    pending(false);
    t.mock.timers.tick(300);
    assert.equal(resolveSyncBadge(null, "connected", true, "saving", visible), null);
  }
  t.mock.timers.tick(2000);
  assert.equal(visible, false);
});

test("an unacknowledged update shows after 1200 ms even as more edits arrive, then clears on acknowledgement or reset", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let visible = false;
  const pending = createSlowSyncIndicator((next) => { visible = next; });
  pending(true);
  t.mock.timers.tick(1000);
  pending(true);
  t.mock.timers.tick(199);
  assert.equal(visible, false);
  t.mock.timers.tick(1);
  assert.deepEqual(resolveSyncBadge(null, "connected", true, "saved", visible), { label: "同步中…", tone: "muted" });
  pending(false);
  assert.equal(visible, false);
  pending(true);
  t.mock.timers.tick(900);
  pending(false);
  pending(true);
  t.mock.timers.tick(1199);
  assert.equal(visible, false);
  t.mock.timers.tick(1);
  assert.equal(visible, true);
  pending(false);
});

test("connection and persistence errors are visible without the syncing delay", () => {
  assert.equal(resolveSyncBadge(null, "connecting", false, "saving", false)?.label, "连接中…");
  assert.equal(resolveSyncBadge(null, "error", true, "saving", false)?.label, "已离线");
  assert.equal(resolveSyncBadge(null, "connected", true, "failed", false)?.label, "同步失败，重试中");
  assert.equal(resolveSyncBadge(null, "connected", true, "failed", true)?.label, "同步失败，重试中");
  assert.equal(resolveSyncBadge("denied", "connected", true, "saving", false)?.label, "无法打开");
});
