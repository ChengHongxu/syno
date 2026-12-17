import assert from "node:assert/strict";
import { test } from "node:test";
import { shouldProbeHealth } from "./useShellOfflineSync.ts";

test("online probes skip fresh activity and resume at the thirty-second boundary", () => {
  const now = 100_000;
  assert.equal(shouldProbeHealth(false, false, 0, now), true);
  assert.equal(shouldProbeHealth(false, false, now, now), false);
  assert.equal(shouldProbeHealth(false, false, now - 29_999, now), false);
  assert.equal(shouldProbeHealth(false, false, now - 30_000, now), true);
});

test("recovery and browser online events probe even during the fresh window", () => {
  const now = 100_000;
  assert.equal(shouldProbeHealth(false, true, now, now), true);
  assert.equal(shouldProbeHealth(true, false, now, now), true);
  assert.equal(shouldProbeHealth(false, false, now, now), false);
});
