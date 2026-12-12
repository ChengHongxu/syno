import assert from "node:assert/strict";
import { test } from "node:test";
import { formatAgentDisplayName } from "./agent-tasks.ts";

test("agent labels omit a trailing level already shown by the badge", () => {
  assert.equal(formatAgentDisplayName("治理巡检助手（L3）", 3), "治理巡检助手");
  assert.equal(formatAgentDisplayName("巡检 (L3) ", 3), "巡检");
  assert.equal(formatAgentDisplayName("巡检 L3", 3), "巡检");
  assert.equal(formatAgentDisplayName("巡检（L3）", 2), "巡检（L3）");
  assert.equal(formatAgentDisplayName("巡检（L3)", 3), "巡检（L3)");
  assert.equal(formatAgentDisplayName("L3 巡检", 3), "L3 巡检");
  assert.equal(formatAgentDisplayName("XL3", 3), "XL3");
  assert.equal(formatAgentDisplayName("（L3）", 3), "（L3）");
});
