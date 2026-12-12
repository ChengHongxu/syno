import assert from "node:assert/strict";
import { test } from "node:test";
import { formatRelativeTimeZh } from "./page-identity.ts";

test("relative edit times share the same thresholds and optional suffix", (t) => {
  const now = new Date(2026, 11, 13, 12).getTime();
  t.mock.method(Date, "now", () => now);
  const before = (minutes: number) => new Date(now - minutes * 60_000).toISOString();

  assert.equal(formatRelativeTimeZh(undefined), "");
  assert.equal(formatRelativeTimeZh("not a date", "编辑"), "");
  assert.equal(formatRelativeTimeZh(before(-1), "编辑"), "刚刚编辑");
  assert.equal(formatRelativeTimeZh(before(0.99)), "刚刚");
  assert.equal(formatRelativeTimeZh(before(1), "编辑"), "1 分钟前编辑");
  assert.equal(formatRelativeTimeZh(before(60)), "1 小时前");
  assert.equal(formatRelativeTimeZh(before(24 * 60)), "1 天前");
  assert.equal(formatRelativeTimeZh(before(6 * 24 * 60)), "6 天前");
  assert.equal(formatRelativeTimeZh(before(7 * 24 * 60)), "12月6日");
  assert.equal(formatRelativeTimeZh(new Date(2025, 11, 13, 12).toISOString()), "2025年12月13日");
});
