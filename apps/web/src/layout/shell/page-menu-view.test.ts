import assert from "node:assert/strict";
import test from "node:test";
import { getPageMenuTrigger } from "./page-menu-view.ts";

test("验证徽章打开治理视图后，返回主菜单会把展开状态交还给更多按钮", () => {
  const opener = "governance";
  assert.equal(getPageMenuTrigger("governance", opener), "governance");
  assert.equal(getPageMenuTrigger("root", opener), "root");
  assert.equal(getPageMenuTrigger("governance", opener), "governance");
  assert.equal(getPageMenuTrigger(null, opener), null);
});

test("从更多菜单进入外观或治理仍保持更多按钮的展开状态", () => {
  assert.equal(getPageMenuTrigger("root", "root"), "root");
  assert.equal(getPageMenuTrigger("appearance", "root"), "root");
  assert.equal(getPageMenuTrigger("governance", "root"), "root");
});
