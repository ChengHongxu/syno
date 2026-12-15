import assert from "node:assert/strict";
import test from "node:test";
import { filterSettingsGroups, normalizeSettingsTab, settingsSection, singleMatchingSettingsTab } from "./settings-navigation.ts";

test("settings has four ordered groups and no Agent or duplicate portability tabs", () => {
  const groups = filterSettingsGroups("  ");
  assert.deepEqual(groups.map(({ label }) => label), ["个人账户", "工作区", "扩展与自动化", "开发者与运维"]);
  assert.deepEqual(groups.map(({ items }) => items.map(({ id }) => id)), [
    ["account", "preferences"], ["general", "spaces", "members", "tags", "permissions"],
    ["templates", "automations", "mcpApps"], ["webhooks", "portability", "audit", "ops"],
  ]);
});

test("filters by tab label, group or case-insensitive keywords and selects a single result", () => {
  assert.equal(singleMatchingSettingsTab(filterSettingsGroups("  主题  ")), "preferences");
  assert.equal(singleMatchingSettingsTab(filterSettingsGroups("WEBHOOK")), "webhooks");
  assert.equal(singleMatchingSettingsTab(filterSettingsGroups("审计 导出")), "audit");
  assert.equal(singleMatchingSettingsTab(filterSettingsGroups("归档")), "spaces");
  assert.equal(singleMatchingSettingsTab(filterSettingsGroups("工作区")), undefined);
  assert.equal(singleMatchingSettingsTab(filterSettingsGroups("导出")), undefined);
  assert.deepEqual(filterSettingsGroups("Agent 管理"), []);
});

test("preserves legacy entry points and highlights the combined portability section", () => {
  assert.equal(normalizeSettingsTab(undefined), "general");
  assert.equal(normalizeSettingsTab("invalid"), "general");
  assert.equal(normalizeSettingsTab("agents"), "agents");
  assert.equal(normalizeSettingsTab("spaces"), "spaces");
  for (const tab of ["import", "export"] as const) {
    assert.equal(normalizeSettingsTab(tab), tab);
    assert.equal(settingsSection(tab), "portability");
  }
});
