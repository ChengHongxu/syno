import assert from "node:assert/strict";
import { test } from "node:test";
import { agentDetailTab, dispatchPresets, formatAgentDisplayName } from "./agent-tasks.ts";

test("agent labels omit a trailing level already shown by the badge", () => {
  assert.equal(formatAgentDisplayName("治理巡检助手（L3）", 3), "治理巡检助手");
  assert.equal(formatAgentDisplayName("巡检 (L3) ", 3), "巡检");
  assert.equal(formatAgentDisplayName("巡检 L3", 3), "巡检");
  assert.equal(formatAgentDisplayName("巡检（T3）", 3), "巡检");
  assert.equal(formatAgentDisplayName("巡检（L3）", 2), "巡检（L3）");
  assert.equal(formatAgentDisplayName("巡检（L3)", 3), "巡检（L3)");
  assert.equal(formatAgentDisplayName("L3 巡检", 3), "L3 巡检");
  assert.equal(formatAgentDisplayName("XL3", 3), "XL3");
  assert.equal(formatAgentDisplayName("（L3）", 3), "（L3）");
});


test("agent details restore the selected tab from a deep link", () => {
  for (const tab of ["overview", "trust", "credentials", "activity"]) {
    assert.equal(agentDetailTab(tab), tab);
  }
  assert.equal(agentDetailTab(), "overview");
  assert.equal(agentDetailTab("unknown"), "overview");
});

test("task presets match the scope available to the Agent", () => {
  assert.ok(dispatchPresets("page-1").some((preset) => preset.includes("当前文档")));
  assert.ok(dispatchPresets(null).every((preset) => !preset.includes("当前文档")));
});
