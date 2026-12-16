import assert from "node:assert/strict";
import test from "node:test";
import { filterSettingsGroups, normalizeSettingsTab, settingsSection, singleMatchingSettingsTab } from "./settings-navigation.ts";

test("settings has four ordered groups with scope descriptions and no Agent or duplicate portability tabs", () => {
  const groups = filterSettingsGroups("  ");
  assert.deepEqual(groups.map(({ label, scope }) => [label, scope]), [
    ["个人账户", "仅影响当前登录账号"],
    ["工作区", "影响整个工作区的成员、空间与默认配置"],
    ["扩展与自动化", "模板、自动化规则与沙箱扩展"],
    ["开发者与运维", "集成订阅、数据迁移、审计与运维"],
  ]);
  assert.deepEqual(groups.map(({ items }) => items.map(({ id }) => id)), [
    ["account", "preferences", "shortcuts"], ["general", "spaces", "members", "tags", "permissions"],
    ["templates", "automations", "mcpApps"], ["webhooks", "portability", "audit", "ops"],
  ]);
});

test("filters by tab label, group or case-insensitive keywords and selects a single result", () => {
  assert.equal(singleMatchingSettingsTab(filterSettingsGroups("  主题  ")), "preferences");
  assert.equal(singleMatchingSettingsTab(filterSettingsGroups("外观")), "preferences");
  assert.equal(singleMatchingSettingsTab(filterSettingsGroups("快捷键")), "shortcuts");
  assert.equal(singleMatchingSettingsTab(filterSettingsGroups("shortcut")), "shortcuts");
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
  assert.equal(normalizeSettingsTab("shortcuts"), "shortcuts");
  for (const tab of ["import", "export"] as const) {
    assert.equal(normalizeSettingsTab(tab), tab);
    assert.equal(settingsSection(tab), "portability");
  }
});
