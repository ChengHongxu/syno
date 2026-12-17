import assert from "node:assert/strict";
import test from "node:test";
import type { Field } from "../editor/collection/RecordPeek.tsx";
import { addDaysYmd, buildMonthGrid, completionOptions, getIsoWeekNumber,
  monthDate, monthGridRange, parseYmd, shiftDateValue, taskDueYmd, toLocalYmd } from "./calendar-utils.ts";
import { formatLunarDay, getSolarTerm } from "./lunar.ts";

test("uses local dates across month, year and daylight-saving boundaries", () => {
  assert.equal(toLocalYmd(new Date(2026, 11, 17, 23, 59)), "2026-12-17");
  assert.equal(addDaysYmd("2024-02-28", 2), "2024-03-01");
  assert.equal(addDaysYmd("2026-01-01", -1), "2025-12-31");
  assert.equal(addDaysYmd("2026-03-07", 2), "2026-03-09");
  assert.equal(addDaysYmd("2026-11-02", -2), "2026-10-31");
  assert.equal(monthDate(26, 1, 1), "0026-02-01");
  for (const date of ["2025-02-29", "2026-02-30", "2026-00-01", "26-12-17", "2026-2-01", "0000-01-01"]) {
    assert.equal(parseYmd(date), null);
  }
});

test("builds Monday-first month grids with ISO week numbers across year boundaries", () => {
  assert.equal(getIsoWeekNumber(parseYmd("2021-01-01")!), 53);
  assert.equal(getIsoWeekNumber(parseYmd("2021-01-04")!), 1);
  assert.equal(getIsoWeekNumber(parseYmd("2018-12-31")!), 1);
  assert.deepEqual(monthGridRange(2026, 11), { from: "2026-11-30", to: "2027-01-03" });
  const weeks = buildMonthGrid(2026, 11, "2026-12-17");
  assert.equal(weeks.length, 5);
  assert.equal(weeks[0]?.days[0]?.weekdayLabel, "一");
  assert.equal(weeks[4]?.week, 53);
  assert.equal(weeks[4]?.days[6]?.ymd, "2027-01-03");
  assert.equal(weeks[4]?.days[6]?.outside, true);
  assert.deepEqual(weeks.flatMap(({ days }) => days).filter(({ isToday }) => isToday).map(({ ymd }) => ymd), ["2026-12-17"]);
});

test("formats Chinese lunar dates and solar terms locally", () => {
  const chineseSupported = new Intl.DateTimeFormat("zh-CN-u-ca-chinese").resolvedOptions().calendar === "chinese";
  assert.equal(formatLunarDay("2026-02-17"), chineseSupported ? "正月" : "");
  assert.equal(formatLunarDay("2026-03-03"), chineseSupported ? "十五" : "");
  assert.equal(formatLunarDay("2026-01-19"), chineseSupported ? "腊月" : "");
  assert.equal(formatLunarDay("2026-02-30"), "");
  assert.equal(getSolarTerm("2026-04-05"), "清明");
  assert.equal(getSolarTerm("2026-06-21"), "夏至");
  assert.equal(getSolarTerm("2026-12-22"), "冬至");
  assert.equal(getSolarTerm("2026-12-17"), "");
});

test("recognizes completion groups and extracts task due dates", () => {
  const status: Field = { id: "status", name: "状态", type: "status", options: [
    { label: "待办", color: "gray", group: "todo" }, { label: "已交付", color: "green", group: "complete" },
  ] };
  const { completed, incomplete } = completionOptions(status);
  assert.deepEqual(completed.map(({ label }) => label), ["已交付"]);
  assert.equal(incomplete?.label, "待办");
  assert.equal(taskDueYmd("2026-12-17T09:00"), "2026-12-17");
  assert.equal(taskDueYmd({ start: "2026-12-17T09:00", end: "2026-12-19T18:00" }), "2026-12-17");
  assert.equal(taskDueYmd("2026-02-30"), null);
});

test("moves date-only deadlines without changing their representation", () => {
  assert.equal(shiftDateValue("2026-12-17", "2026-12-18"), "2026-12-18");
  assert.deepEqual(shiftDateValue({ start: "2026-12-17", includeTime: false }, "2026-12-18"),
    { start: "2026-12-18", includeTime: false });
});

test("moves explicit UTC midnight deadlines without adding or changing the time", () => {
  const value = { start: "2026-12-17T00:00:00.000Z", includeTime: true };
  assert.deepEqual(shiftDateValue(value, "2027-01-01"), { start: "2027-01-01T00:00:00.000Z", includeTime: true });
});

test("moves timed single dates with seconds, milliseconds and their original offset", () => {
  assert.equal(shiftDateValue("2026-12-17T09:23:42.391+05:30", "2027-01-01"), "2027-01-01T09:23:42.391+05:30");
  assert.deepEqual(shiftDateValue({ start: "2026-12-17T09:23:42-07:00" }, "2027-01-01"),
    { start: "2027-01-01T09:23:42-07:00" });
});

test("shifts both ends of timed intervals by equal calendar days across DST and year boundaries", () => {
  const value = { start: "2026-03-07T09:23:42.123-07:00", end: "2026-03-09T18:41:59.987-06:00", includeTime: true };
  assert.deepEqual(shiftDateValue(value, "2026-12-31"), {
    start: "2026-12-31T09:23:42.123-07:00", end: "2027-01-02T18:41:59.987-06:00", includeTime: true,
  });
});
