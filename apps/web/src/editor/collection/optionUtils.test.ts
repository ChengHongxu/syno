import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { UNTITLED_PAGE_LABEL } from "../../lib/domain-labels.ts";
import { buildRouteHref, parseRoute } from "../../router/router.ts";
import {
  NEW_RECORD_LABEL,
  VIVID_TAG_COLORS,
  collectionPageRoute,
  appendOption,
  computeCalculation,
  createDefaultSavedViews,
  extractDateStart,
  formatDateValue,
  getOptionColor,
  getPrimaryFieldId,
  isReadOnlyField,
  isSystemField,
  normalizeOptions,
  parseDateFieldValue,
  readSavedViews,
  recordDisplayTitle,
  recordTitleValue,
  resolveCollectionView,
  serializeDateFieldValue,
  setOptionColor,
} from "./optionUtils.ts";

describe("optionUtils — 10 色板与状态分组", () => {
  it("前 4 个未显式配色的选项映射到鲜明色（blue/purple/green/orange），避免灰/棕", () => {
    const opts = ["高优", "中优", "低优", "观察"];
    assert.equal(getOptionColor(opts, "高优"), "blue");
    assert.equal(getOptionColor(opts, "中优"), "purple");
    assert.equal(getOptionColor(opts, "低优"), "green");
    assert.equal(getOptionColor(opts, "观察"), "orange");
    assert.deepEqual(VIVID_TAG_COLORS.slice(0, 4), ["blue", "purple", "green", "orange"]);
  });

  it("显式 color 与 status group 正确保留与改色", () => {
    const statusOpts = normalizeOptions(undefined, true);
    assert.equal(statusOpts.length, 3);
    assert.deepEqual(
      statusOpts.map((o) => [o.label, o.color, o.group]),
      [
        ["未开始", "gray", "todo"],
        ["进行中", "blue", "in_progress"],
        ["已完成", "green", "complete"],
      ],
    );
    const recolored = setOptionColor(statusOpts, "进行中", "purple", true);
    assert.equal(getOptionColor(recolored, "进行中", true), "purple");
    assert.equal(recolored.find((o) => o.label === "进行中")?.group, "in_progress");
  });

  it("appendOption 自动分配下一个未使用的鲜明色", () => {
    const next = appendOption(["A", "B"], "C");
    assert.equal(next.length, 3);
    assert.equal(next[2]?.label, "C");
    assert.equal(next[2]?.color, "green");
  });
});

describe("optionUtils — 日期时间与区间格式化", () => {
  it("兼容纯日期、本地日期时间、对象区间", () => {
    assert.equal(formatDateValue("2026-11-20"), "2026/11/20");
    assert.equal(formatDateValue("2026-11-20T14:30"), "2026/11/20 14:30");
    assert.equal(
      formatDateValue({ start: "2026-11-20T14:30", end: "2026-11-22T18:00", includeTime: true }),
      "2026/11/20 14:30 → 2026/11/22 18:00",
    );
    assert.equal(extractDateStart({ start: "2026-11-20T14:30", includeTime: true }), "2026-11-20");
    const parsed = parseDateFieldValue({ start: "2026-11-20T09:15", end: "2026-11-25T17:45", includeTime: true });
    assert.equal(parsed?.hasEnd, true);
    assert.equal(parsed?.includeTime, true);
    assert.equal(parsed?.startTime, "09:15");
    assert.equal(parsed?.endTime, "17:45");
  });

  it("serializeDateFieldValue 输出合法后端结构", () => {
    assert.equal(serializeDateFieldValue({ startDate: "2026-11-20" }), "2026-11-20");
    assert.deepEqual(
      serializeDateFieldValue({
        startDate: "2026-11-20",
        startTime: "14:30",
        endDate: "2026-11-22",
        endTime: "18:00",
        hasEnd: true,
        includeTime: true,
      }),
      { start: "2026-11-20T14:30", end: "2026-11-22T18:00", includeTime: true },
    );
  });
});

describe("optionUtils — 主标题列识别与列尾统计", () => {
  it("识别主标题列", () => {
    assert.equal(getPrimaryFieldId([{ id: "num", type: "number" }, { id: "title", type: "text" }]), "title");
    assert.equal(getPrimaryFieldId([{ id: "name", type: "text" }, { id: "status", type: "status" }]), "name");
  });

  it("列尾计算准确输出计数、非空、空值、百分比、求和、平均、最小、最大", () => {
    const rows = [
      { props: { num: 100 } },
      { props: { num: 250 } },
      { props: { num: 900 } },
      { props: { num: null } },
    ];
    assert.equal(computeCalculation("count", "num", rows), "计数 4");
    assert.equal(computeCalculation("not_empty", "num", rows), "非空 3");
    assert.equal(computeCalculation("empty", "num", rows), "空值 1");
    assert.equal(computeCalculation("percent_not_empty", "num", rows), "非空 75%");
    assert.equal(computeCalculation("sum", "num", rows), "求和 1,250");
    assert.equal(computeCalculation("avg", "num", rows), "平均 416.67");
    assert.equal(computeCalculation("min", "num", rows), "最小 100");
    assert.equal(computeCalculation("max", "num", rows), "最大 900");
  });
});

describe("optionUtils — Phase 1 多视图持久化与系统只读字段", () => {
  it("readSavedViews 正确解析画廊/时间线视图并过滤非法项，缺省回退默认 4 视图", () => {
    assert.equal(readSavedViews(undefined), null);
    const defaults = createDefaultSavedViews({ groupBy: "status" });
    assert.deepEqual(
      defaults.map((v) => v.layout),
      ["table", "kanban", "calendar", "list"],
    );
    assert.equal(defaults[0]?.groupBy, "status");

    const parsed = readSavedViews({
      savedViews: [
        {
          id: "v_gal",
          name: "画廊",
          layout: "gallery",
          cardCoverField: "cover_file",
          visibleFields: ["title", "status"],
        },
        {
          id: "v_tl",
          name: "时间线",
          layout: "timeline",
          dateField: "due",
          filterGroup: { combinator: "or", rules: [{ field: "status", op: "eq", value: "进行中" }] },
        },
        { id: "bad", name: "非法", layout: "unknown" },
      ],
    });
    assert.equal(parsed?.length, 2);
    assert.equal(parsed?.[0]?.cardCoverField, "cover_file");
    assert.equal(parsed?.[1]?.filterGroup?.combinator, "or");
  });

  it("识别系统元数据字段与只读派生字段", () => {
    assert.equal(isSystemField("uniqueId"), true);
    assert.equal(isSystemField("createdTime"), true);
    assert.equal(isReadOnlyField("lastEditedBy"), true);
    assert.equal(isReadOnlyField("formula"), true);
    assert.equal(isReadOnlyField("text"), false);
  });
});

describe("数据库视图 URL 与记录文案", () => {
  it("匹配当前数据库的 URL 视图优先，异步加载后生效，切换保留面板与块锚点", () => {
    const route = parseRoute(new URL("https://syno.test/spaces/s/pages/db?view=saved&panel=outline#block-b1"));
    const pageRoute = collectionPageRoute(route, "db", false);
    assert.ok(pageRoute);
    const defaults = createDefaultSavedViews();
    assert.equal(resolveCollectionView(defaults, "kanban", pageRoute.viewId).id, "kanban");
    assert.equal(resolveCollectionView(defaults, "gone", pageRoute.viewId).id, "table");
    const savedViews = [...defaults, { id: "saved", name: "排期", layout: "timeline" as const }];
    assert.equal(resolveCollectionView(savedViews, "kanban", pageRoute.viewId).id, "saved");
    assert.equal(collectionPageRoute(route, "other", false), undefined);
    assert.equal(collectionPageRoute(route, "db", true), undefined);
    const switched = new URL(buildRouteHref({ ...pageRoute, viewId: "calendar" }), "https://syno.test");
    assert.deepEqual(parseRoute(switched), { ...pageRoute, viewId: "calendar" });
  });

  it("共享空白标题与新建文案，并保留明确输入的标题", () => {
    for (const title of ["", "  ", "未命名记录", UNTITLED_PAGE_LABEL]) {
      const record = { title, props: { title: "" } };
      assert.equal(recordDisplayTitle(record), UNTITLED_PAGE_LABEL);
      assert.equal(recordTitleValue(record, "title"), "");
    }
    const named = { title: "未命名记录", props: { title: "未命名记录" } };
    assert.equal(recordDisplayTitle(named), named.title);
    assert.equal(recordTitleValue(named, "title"), named.title);
    assert.equal(recordDisplayTitle({ title: "有标题" }), "有标题");
    assert.equal(NEW_RECORD_LABEL, "+ 新建");
  });
});
