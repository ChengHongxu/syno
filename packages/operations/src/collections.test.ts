/**
 * 集合字段校验测试。
 *
 * 只用纯函数（normalizeFieldValue / normalizeRecordProps），不连数据库：
 * 落库路径交给集成测试，这里盯的是「坏数据不能被接受」这条线。
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  compareValues,
  computeRollupValue,
  convertFieldValue,
  DEFAULT_STATUS_OPTIONS,
  evalFormula,
  evalFormulaWithDiagnostics,
  evaluateFormulaFields,
  extractDateStart,
  extractRelationIds,
  formatDateFieldValue,
  getOptionLabel,
  getOptionLabels,
  hasOptionStyleDiff,
  isReadOnlyFieldType,
  isSystemFieldType,
  matchesFilter,
  matchesFilterGroup,
  normalizeFieldValue,
  normalizeOptionItem,
  normalizeRecordProps,
  OptionItemSchema,
  populateSystemFields,
  sameFieldValueShape,
  type CollectionField,
  type RecordView,
} from "./ops/collections.js";

const F = {
  text: { id: "name", name: "名称", type: "text" as const },
  num: { id: "score", name: "分数", type: "number" as const },
  sel: { id: "status", name: "状态", type: "select" as const, options: ["待办", "进行中", "完成"] },
  multi: { id: "tags", name: "标签", type: "multiSelect" as const, options: ["a", "b", "c"] },
  date: { id: "due", name: "截止", type: "date" as const },
  box: { id: "done", name: "完成", type: "checkbox" as const },
  url: { id: "link", name: "链接", type: "url" as const },
  who: { id: "owner", name: "负责人", type: "person" as const },
};

const ALL = Object.values(F);

test("字段：空值统一归一为 undefined（不写进 props）", () => {
  for (const f of ALL) {
    assert.equal(normalizeFieldValue(f, null), undefined, `${f.id} null`);
    assert.equal(normalizeFieldValue(f, undefined), undefined, `${f.id} undefined`);
    assert.equal(normalizeFieldValue(f, ""), undefined, `${f.id} 空串`);
  }
});

test("字段：数字接受数字字符串，拒绝非有限值", () => {
  assert.equal(normalizeFieldValue(F.num, "42"), 42);
  assert.equal(normalizeFieldValue(F.num, 3.5), 3.5);
  assert.throws(() => normalizeFieldValue(F.num, "abc"));
  assert.throws(() => normalizeFieldValue(F.num, Infinity));
});

test("字段：select 只接受 options 里的值", () => {
  assert.equal(normalizeFieldValue(F.sel, "进行中"), "进行中");
  assert.throws(() => normalizeFieldValue(F.sel, "doing"), /不在可选值里/);
});

test("字段：multiSelect 去重并保持首次顺序", () => {
  assert.deepEqual(normalizeFieldValue(F.multi, ["b", "a", "b"]), ["b", "a"]);
  assert.throws(() => normalizeFieldValue(F.multi, ["a", "zzz"]), /不在可选值里/);
  assert.throws(() => normalizeFieldValue(F.multi, "a"), /字符串数组/);
});

test("字段：date 接受可解析字符串，输出统一 ISO", () => {
  const out = normalizeFieldValue(F.date, "2026-03-05T10:00:00+08:00");
  assert.equal(out, "2026-03-05T02:00:00.000Z");
  assert.throws(() => normalizeFieldValue(F.date, "不是日期"));
});

test("字段：url 只接受 http/https", () => {
  assert.equal(normalizeFieldValue(F.url, "https://example.com/a"), "https://example.com/a");
  assert.throws(() => normalizeFieldValue(F.url, "javascript:alert(1)"));
  assert.throws(() => normalizeFieldValue(F.url, "not a url"));
});

test("字段：checkbox 必须是布尔值，不接受 'true' 字符串", () => {
  assert.equal(normalizeFieldValue(F.box, true), true);
  assert.equal(normalizeFieldValue(F.box, false), false);
  assert.throws(() => normalizeFieldValue(F.box, "true"));
});

test("记录：未知字段报错，不静默丢弃", () => {
  assert.throws(() => normalizeRecordProps(ALL, { nonexistent: 1 }), /不在集合定义里/);
});

test("记录：整包校验同时处理多字段并剔除空值", () => {
  const props = normalizeRecordProps(ALL, {
    name: "写周报",
    score: "7",
    status: "进行中",
    tags: ["a", "a", "c"],
    due: "2026-03-05",
    done: false,
    link: "https://example.com",
    owner: "human:alice",
  });
  assert.equal(props["name"], "写周报");
  assert.equal(props["score"], 7);
  assert.deepEqual(props["tags"], ["a", "c"]);
  assert.equal(props["done"], false);
  assert.equal("missing" in props, false);
});

test("记录：空的 select 被剔除而不是写成空串", () => {
  const props = normalizeRecordProps(ALL, { status: "" });
  assert.equal("status" in props, false);
});


test("筛选：文本包含 / 不包含，空值对不包含算命中", () => {
  assert.equal(matchesFilter({ name: "写周报" }, { field: "name", op: "contains", value: "周报" }), true);
  assert.equal(matchesFilter({ name: "写周报" }, { field: "name", op: "notContains", value: "月报" }), true);
  assert.equal(matchesFilter({ name: "写周报" }, { field: "name", op: "contains", value: "月报" }), false);
  assert.equal(matchesFilter({}, { field: "name", op: "notContains", value: "周报" }), true);
  assert.equal(matchesFilter({}, { field: "name", op: "contains", value: "周报" }), false);
});

test("筛选：多选按成员包含，选项相等用 eq", () => {
  assert.equal(matchesFilter({ tags: ["a", "b"] }, { field: "tags", op: "contains", value: "b" }), true);
  assert.equal(matchesFilter({ tags: ["a", "b"] }, { field: "tags", op: "notContains", value: "c" }), true);
  assert.equal(matchesFilter({ status: "进行中" }, { field: "status", op: "eq", value: "进行中" }), true);
  assert.equal(matchesFilter({ status: "进行中" }, { field: "status", op: "neq", value: "完成" }), true);
  assert.equal(matchesFilter({}, { field: "status", op: "empty" }), true);
  assert.equal(matchesFilter({ status: "进行中" }, { field: "status", op: "notEmpty" }), true);
});

test("筛选：数字与日期都能 gt / lt，纯数字字符串不当日期", () => {
  assert.equal(matchesFilter({ score: 7 }, { field: "score", op: "gt", value: 3 }), true);
  assert.equal(matchesFilter({ score: 7 }, { field: "score", op: "lt", value: 3 }), false);
  assert.equal(matchesFilter({ score: "12" }, { field: "score", op: "gt", value: 3 }), true);
  assert.equal(matchesFilter({ score: "12" }, { field: "score", op: "lt", value: 100 }), true);
  assert.equal(
    matchesFilter({ due: "2026-11-20T00:00:00.000Z" }, { field: "due", op: "gt", value: "2026-11-15" }),
    true,
  );
  assert.equal(
    matchesFilter({ due: "2026-11-10T00:00:00.000Z" }, { field: "due", op: "lt", value: "2026-11-15" }),
    true,
  );
  assert.equal(matchesFilter({}, { field: "due", op: "gt", value: "2026-11-15" }), false);
});

test("关联与汇总（relation + rollup）：支持多条关联记录与全部聚合函数", () => {
  const relField = { id: "tasks", name: "关联任务", type: "relation" as const, relationTarget: "col_tasks" };
  const rollField = {
    id: "hours_sum",
    name: "总工时",
    type: "rollup" as const,
    rollupRelation: "tasks",
    rollupTargetField: "hours",
    rollupFn: "sum" as const,
  };

  assert.equal(normalizeFieldValue(relField, "rec_1"), "rec_1");
  assert.deepEqual(normalizeFieldValue(relField, ["rec_1", "rec_2", "rec_1"]), ["rec_1", "rec_2"]);
  assert.deepEqual(normalizeFieldValue(relField, "rec_1, rec_2"), ["rec_1", "rec_2"]);
  assert.deepEqual(extractRelationIds(["rec_1", "rec_2"]), ["rec_1", "rec_2"]);
  assert.throws(() => normalizeRecordProps([relField, rollField], { hours_sum: 10 }), /只读派生字段/);

  const targets = [
    { title: "实现日历视图", props: { hours: 6, done: true, tag: "前端" } },
    { title: "补齐汇总字段", props: { hours: 4, done: false, tag: "后端" } },
    { title: "编写浏览器验收", props: { hours: 2, done: true, tag: "前端" } },
  ];
  assert.equal(computeRollupValue("count", targets), 3);
  assert.equal(computeRollupValue("sum", targets, "hours"), 12);
  assert.equal(computeRollupValue("avg", targets, "hours"), 4);
  assert.equal(computeRollupValue("min", targets, "hours"), 2);
  assert.equal(computeRollupValue("max", targets, "hours"), 6);
  assert.equal(computeRollupValue("checked", targets, "done"), 2);
  assert.equal(computeRollupValue("values", targets, "tag"), "前端, 后端");
  assert.equal(computeRollupValue("values", targets, "title"), "实现日历视图, 补齐汇总字段, 编写浏览器验收");
});

test("N4: OptionItem（字符串与带 color/group 对象）解析与 sameFieldValueShape 优化", () => {
  assert.equal(OptionItemSchema.parse("P0"), "P0");
  assert.deepEqual(OptionItemSchema.parse({ label: "进行中", color: "blue", group: "in_progress" }), {
    label: "进行中",
    color: "blue",
    group: "in_progress",
  });
  assert.throws(() => OptionItemSchema.parse({ label: "非法分组", group: "unknown" as never }));

  const mixed = ["待办", { label: "进行中", color: "blue", group: "in_progress" as const }];
  assert.equal(getOptionLabel(mixed[0]!), "待办");
  assert.equal(getOptionLabel(mixed[1]!), "进行中");
  assert.deepEqual(getOptionLabels(mixed), ["待办", "进行中"]);
  assert.deepEqual(normalizeOptionItem("待办"), { label: "待办" });
  assert.deepEqual(normalizeOptionItem(mixed[1]!), { label: "进行中", color: "blue", group: "in_progress" });

  // 仅修改选项颜色或分组时，sameFieldValueShape 返回 true，不触发记录迁移或风控升级
  const before = {
    id: "st",
    name: "状态",
    type: "status" as const,
    options: [
      { label: "未开始", color: "gray", group: "todo" as const },
      { label: "进行中", color: "blue", group: "in_progress" as const },
      { label: "已完成", color: "green", group: "complete" as const },
    ],
  };
  const recolored = {
    id: "st",
    name: "状态",
    type: "status" as const,
    options: [
      { label: "未开始", color: "purple", group: "todo" as const },
      { label: "进行中", color: "orange", group: "in_progress" as const },
      { label: "已完成", color: "green", group: "complete" as const },
    ],
  };
  const renamedOption = {
    ...before,
    options: [
      { label: "待启动", color: "gray", group: "todo" as const },
      { label: "进行中", color: "blue", group: "in_progress" as const },
      { label: "已完成", color: "green", group: "complete" as const },
    ],
  };

  assert.equal(sameFieldValueShape(before, recolored), true);
  assert.equal(hasOptionStyleDiff(before, recolored), true);
  assert.equal(sameFieldValueShape(before, renamedOption), false);
});

test("N4: status 属性校验、默认选项、筛选（eq/neq/in/not_in/is_empty/is_not_empty）与类型转换", () => {
  const defaultStatusField = { id: "st", name: "状态", type: "status" as const };
  assert.equal(DEFAULT_STATUS_OPTIONS.length, 3);
  assert.equal(normalizeFieldValue(defaultStatusField, "未开始"), "未开始");
  assert.equal(normalizeFieldValue(defaultStatusField, "进行中"), "进行中");
  assert.equal(normalizeFieldValue(defaultStatusField, "已完成"), "已完成");
  assert.throws(() => normalizeFieldValue(defaultStatusField, "已归档"), /不在可选值里/);

  const customStatusField = {
    id: "st",
    name: "状态",
    type: "status" as const,
    options: [
      { label: "规划中", color: "gray", group: "todo" as const },
      { label: "开发中", color: "blue", group: "in_progress" as const },
      { label: "已发布", color: "green", group: "complete" as const },
    ],
  };
  assert.equal(normalizeFieldValue(customStatusField, "开发中"), "开发中");
  assert.throws(() => normalizeFieldValue(customStatusField, "未开始"), /不在可选值里/);

  // 筛选操作符全覆盖
  assert.equal(matchesFilter({ st: "开发中" }, { field: "st", op: "eq", value: "开发中" }), true);
  assert.equal(matchesFilter({ st: "开发中" }, { field: "st", op: "neq", value: "已发布" }), true);
  assert.equal(matchesFilter({ st: "开发中" }, { field: "st", op: "in", value: ["规划中", "开发中"] }), true);
  assert.equal(matchesFilter({ st: "开发中" }, { field: "st", op: "not_in", value: ["规划中", "已发布"] }), true);
  assert.equal(matchesFilter({}, { field: "st", op: "is_empty" }), true);
  assert.equal(matchesFilter({ st: "开发中" }, { field: "st", op: "is_not_empty" }), true);
  assert.equal(matchesFilter({}, { field: "st", op: "not_in", value: ["已发布"] }), true);

  // select <-> status 互转保值
  const selField = { id: "st", name: "状态", type: "select" as const, options: [{ label: "开发中", color: "blue" }] };
  assert.equal(convertFieldValue(selField, customStatusField, "开发中"), "开发中");
  assert.equal(convertFieldValue(customStatusField, selField, "已发布"), undefined);
});

test("N4: date 兼容纯日期、含时间字符串与区间对象，支持筛选/排序/公式/汇总", () => {
  // 1. 纯日期与含时间字符串
  assert.equal(normalizeFieldValue(F.date, "2026-11-20"), "2026-11-20");
  assert.equal(normalizeFieldValue(F.date, "2026-11-20T14:30"), "2026-11-20T14:30");
  assert.equal(normalizeFieldValue(F.date, "2026-11-20T14:30:00Z"), "2026-11-20T14:30:00.000Z");
  assert.throws(() => normalizeFieldValue(F.date, "2026-02-30"), /无法解析/);
  assert.throws(() => normalizeFieldValue(F.date, "2026-11-20T25:99"), /无法解析/);

  // 2. 区间/时间对象
  const rangeObj = normalizeFieldValue(F.date, {
    start: "2026-11-20T14:30",
    end: "2026-11-22T18:00",
    includeTime: true,
  });
  assert.deepEqual(rangeObj, {
    start: "2026-11-20T14:30",
    end: "2026-11-22T18:00",
    includeTime: true,
  });
  assert.equal(extractDateStart(rangeObj), "2026-11-20T14:30");
  assert.equal(formatDateFieldValue(rangeObj), "2026-11-20 14:30 → 2026-11-22 18:00");
  assert.equal(formatDateFieldValue({ start: "2026-11-20", end: "2026-11-22" }), "2026-11-20 → 2026-11-22");
  assert.equal(normalizeFieldValue(F.date, { start: "" }), undefined);
  assert.throws(
    () => normalizeFieldValue(F.date, { start: "2026-11-25", end: "2026-11-20" }),
    /结束日期不能早于开始日期/,
  );

  // 3. 筛选（eq 前缀兼容 + gt/lt/gte/lte + is_empty）
  assert.equal(matchesFilter({ due: rangeObj }, { field: "due", op: "eq", value: "2026-11-20" }), true);
  assert.equal(matchesFilter({ due: rangeObj }, { field: "due", op: "neq", value: "2026-11-21" }), true);
  assert.equal(matchesFilter({ due: rangeObj }, { field: "due", op: "gt", value: "2026-11-19" }), true);
  assert.equal(matchesFilter({ due: rangeObj }, { field: "due", op: "gte", value: "2026-11-20T14:30" }), true);
  assert.equal(matchesFilter({ due: rangeObj }, { field: "due", op: "lte", value: "2026-11-20T14:30" }), true);
  assert.equal(matchesFilter({ due: rangeObj }, { field: "due", op: "lt", value: "2026-11-21" }), true);
  assert.equal(matchesFilter({ due: { start: "" } }, { field: "due", op: "is_empty" }), true);

  // 4. 混合日期格式排序
  const mixedDates = [
    { start: "2026-11-22", end: "2026-11-25" },
    "2026-11-20T09:00",
    { start: "2026-11-20T14:30", end: "2026-11-22T18:00", includeTime: true },
    "2026-11-18",
    null,
  ];
  const sorted = [...mixedDates].sort(compareValues);
  assert.deepEqual(
    sorted.map((v) => extractDateStart(v)),
    ["2026-11-18", "2026-11-20T09:00", "2026-11-20T14:30", "2026-11-22", null],
  );

  // 5. 公式与汇总不输出 [object Object]
  const formulaOut = evalFormula('concat("排期：", prop("due"))', (id) => (id === "due" ? rangeObj : null));
  assert.equal(formulaOut, "排期：2026-11-20 14:30 → 2026-11-22 18:00");
  assert.equal(evalFormula('prop("due")', () => rangeObj), "2026-11-20 14:30 → 2026-11-22 18:00");

  const dateTargets = [
    { title: "A", props: { due: rangeObj } },
    { title: "B", props: { due: "2026-11-18" } },
    { title: "C", props: { due: { start: "2026-11-25T09:00", includeTime: true } } },
  ];
  assert.equal(computeRollupValue("min", dateTargets, "due"), "2026-11-18");
  assert.equal(computeRollupValue("max", dateTargets, "due"), "2026-11-25T09:00");
  const valuesOut = computeRollupValue("values", dateTargets, "due");
  assert.equal(typeof valuesOut, "string");
  assert.ok(!(valuesOut as string).includes("[object Object]"));
  assert.match(valuesOut as string, /2026-11-20 14:30 → 2026-11-22 18:00/);
});

test("evalFormula：括号分组、字符串内运算符、一元负号、比较运算与函数嵌套", () => {
  const props: Record<string, unknown> = { a: 2, b: 3, c: 4, tag: "a+b", done: false };
  const get = (id: string) => props[id];

  assert.equal(evalFormula('(prop("a") + prop("b")) * prop("c")', get), 20);
  assert.equal(evalFormula('prop("a") + prop("b") * prop("c")', get), 14);
  assert.equal(evalFormula('((10 - 2) / (1 + 3)) * 5', get), 10);
  assert.equal(evalFormula('-prop("a") + 5', get), 3);
  assert.equal(evalFormula('1 + -2', get), -1);
  assert.equal(evalFormula('concat("a+b=", (prop("a") + prop("b")))', get), "a+b=5");
  assert.equal(evalFormula('"a+b-c*d/e"', get), "a+b-c*d/e");
  assert.equal(evalFormula('if(prop("c") > prop("b"), "高", "低")', get), "高");
  assert.equal(evalFormula('if(prop("tag") == "a+b", "命中", "未中")', get), "命中");
  assert.equal(evalFormula('if(!prop("done"), "未完成", "已完成")', get), "未完成");
  assert.equal(evalFormula('prop("a") / 0', get), null);
});

test("Phase 1 Formula：逻辑运算、取模、字符串拼接 +、日期/文本/数学内置函数与短路求值", () => {
  const fixedNow = new Date("2026-06-15T10:30:00.000Z");
  const props: Record<string, unknown> = {
    a: 10,
    b: 3,
    zero: 0,
    flag: true,
    name: "Syno Workspace",
    start: "2026-06-01",
    end: "2026-06-15",
    tags: ["前端", "数据库"],
  };
  const get = (id: string) => props[id];

  // && / || / % / string +
  assert.equal(evalFormula('prop("a") % prop("b")', get, fixedNow), 1);
  assert.equal(evalFormula('prop("a") > 5 && prop("b") < 5', get, fixedNow), true);
  assert.equal(evalFormula('prop("a") < 5 || prop("flag")', get, fixedNow), true);
  assert.equal(evalFormula('false && (1 / 0)', get, fixedNow), false);
  assert.equal(evalFormula('true || (1 / 0)', get, fixedNow), true);
  assert.equal(evalFormula('if(prop("zero") == 0, 0, prop("a") / prop("zero"))', get, fixedNow), 0);
  assert.equal(evalFormula('"总计：" + prop("a") + "分"', get, fixedNow), "总计：10分");

  // and / or / not
  assert.equal(evalFormula('and(prop("flag"), prop("a") == 10, prop("b") == 3)', get, fixedNow), true);
  assert.equal(evalFormula('and(prop("flag"), prop("a") == 99)', get, fixedNow), false);
  assert.equal(evalFormula('or(prop("zero"), prop("b") == 3)', get, fixedNow), true);
  assert.equal(evalFormula('not(prop("zero"))', get, fixedNow), true);

  // now / today / dateBetween / dateAdd / formatDate
  assert.equal(evalFormula("now()", get, fixedNow), "2026-06-15T10:30:00.000Z");
  assert.equal(evalFormula("today()", get, fixedNow), "2026-06-15");
  assert.equal(evalFormula('dateBetween(prop("end"), prop("start"), "days")', get, fixedNow), 14);
  assert.equal(evalFormula('dateBetween(today(), prop("start"), "weeks")', get, fixedNow), 2);
  assert.equal(evalFormula('dateAdd(prop("start"), 7, "days")', get, fixedNow), "2026-06-08");
  assert.equal(evalFormula('dateAdd("2026-06-15T10:00:00Z", 2, "hours")', get, fixedNow), "2026-06-15T12:00:00.000Z");
  assert.equal(evalFormula('formatDate(now(), "YYYY/MM/DD HH:mm")', get, fixedNow), "2026/06/15 10:30");

  // length / lower / upper / contains / replace
  assert.equal(evalFormula('length(prop("name"))', get, fixedNow), 14);
  assert.equal(evalFormula('length(prop("tags"))', get, fixedNow), 2);
  assert.equal(evalFormula('lower(prop("name"))', get, fixedNow), "syno workspace");
  assert.equal(evalFormula('upper(prop("name"))', get, fixedNow), "SYNO WORKSPACE");
  assert.equal(evalFormula('contains(prop("name"), "Work")', get, fixedNow), true);
  assert.equal(evalFormula('contains(prop("tags"), "数据库")', get, fixedNow), true);
  assert.equal(evalFormula('replace(prop("name"), "Workspace", "DB")', get, fixedNow), "Syno DB");

  // round / floor / ceil / abs / min / max
  assert.equal(evalFormula("round(3.14159, 2)", get, fixedNow), 3.14);
  assert.equal(evalFormula("round(3.6)", get, fixedNow), 4);
  assert.equal(evalFormula("floor(3.9)", get, fixedNow), 3);
  assert.equal(evalFormula("ceil(3.1)", get, fixedNow), 4);
  assert.equal(evalFormula("abs(-42)", get, fixedNow), 42);
  assert.equal(evalFormula('min(prop("a"), prop("b"), 7)', get, fixedNow), 3);
  assert.equal(evalFormula('max(prop("a"), prop("b"), 25)', get, fixedNow), 25);
});

test("Phase 1 Formula：显示名查找、4 轮链式公式、循环引用保护与错误诊断", () => {
  const fields: CollectionField[] = [
    { id: "price", name: "单价", type: "number" },
    { id: "qty", name: "数量", type: "number" },
    // 故意把外层公式排在前面，验证多轮链式求值不依赖字段顺序
    { id: "final_label", name: "最终标签", type: "formula", formula: '"¥" + round(prop("含税价"), 2)' },
    { id: "taxed", name: "含税价", type: "formula", formula: 'prop("小计") * 1.1' },
    { id: "subtotal", name: "小计", type: "formula", formula: 'prop("单价") * prop("数量")' },
    { id: "bad_syntax", name: "坏公式", type: "formula", formula: 'unknownFn(1)' },
    { id: "cyc_a", name: "环A", type: "formula", formula: 'prop("环B") + 1' },
    { id: "cyc_b", name: "环B", type: "formula", formula: 'prop("环A") + 1' },
  ];

  const out = evaluateFormulaFields(fields, { price: 50, qty: 4 });
  assert.equal(out.props["subtotal"], 200);
  assert.equal(Math.round((out.props["taxed"] as number) * 100) / 100, 220);
  assert.equal(out.props["final_label"], "¥220");
  assert.equal(out.props["bad_syntax"], null);
  assert.equal(out.props["cyc_a"], null);
  assert.equal(out.props["cyc_b"], null);
  assert.ok(out.formulaErrors?.["bad_syntax"]?.includes("unknown function"));
  assert.equal(out.formulaErrors?.["cyc_a"], "公式存在循环引用");
  assert.equal(out.formulaErrors?.["cyc_b"], "公式存在循环引用");
  assert.equal(out.formulaErrors?.["final_label"], undefined);

  const diag = evalFormulaWithDiagnostics("10 / 0", () => undefined);
  assert.equal(diag.value, null);
  assert.ok(diag.error && diag.error.includes("div by zero"));
});

test("Phase 1 Filter：嵌套 AND/OR filterGroup 与相对日期（$today / $past_7_days / $next_7_days / $this_month）", () => {
  const fixedNow = new Date("2026-06-15T12:00:00.000Z");

  // 相对日期
  assert.equal(matchesFilter({ due: "2026-06-15" }, { field: "due", op: "eq", value: "$today" }, fixedNow), true);
  assert.equal(matchesFilter({ due: "2026-06-14" }, { field: "due", op: "eq", value: "$today" }, fixedNow), false);
  assert.equal(matchesFilter({ due: "2026-06-14" }, { field: "due", op: "lt", value: "$today" }, fixedNow), true);
  assert.equal(matchesFilter({ due: "2026-06-15" }, { field: "due", op: "gte", value: "$today" }, fixedNow), true);
  assert.equal(matchesFilter({ due: "2026-06-10" }, { field: "due", op: "eq", value: "$past_7_days" }, fixedNow), true);
  assert.equal(matchesFilter({ due: "2026-06-01" }, { field: "due", op: "eq", value: "$past_7_days" }, fixedNow), false);
  assert.equal(matchesFilter({ due: "2026-06-20" }, { field: "due", op: "eq", value: "$next_7_days" }, fixedNow), true);
  assert.equal(matchesFilter({ due: "2026-06-30" }, { field: "due", op: "eq", value: "$this_month" }, fixedNow), true);
  assert.equal(matchesFilter({ due: "2026-07-01" }, { field: "due", op: "eq", value: "$this_month" }, fixedNow), false);

  // 嵌套 OR + AND 筛选组
  const group = {
    combinator: "or" as const,
    rules: [
      { field: "priority", op: "eq" as const, value: "P0" },
      {
        combinator: "and" as const,
        rules: [
          { field: "status", op: "eq" as const, value: "进行中" },
          { field: "due", op: "eq" as const, value: "$this_month" },
        ],
      },
    ],
  };

  assert.equal(matchesFilterGroup({ priority: "P0", status: "未开始", due: "2026-08-01" }, group, fixedNow), true);
  assert.equal(matchesFilterGroup({ priority: "P2", status: "进行中", due: "2026-06-20" }, group, fixedNow), true);
  assert.equal(matchesFilterGroup({ priority: "P2", status: "进行中", due: "2026-08-01" }, group, fixedNow), false);
});

test("Phase 1 系统元数据字段：只读校验与自动填充", () => {
  const sysFields: CollectionField[] = [
    { id: "title", name: "标题", type: "text" },
    { id: "ct", name: "创建时间", type: "createdTime" },
    { id: "cb", name: "创建人", type: "createdBy" },
    { id: "ut", name: "最后编辑时间", type: "lastEditedTime" },
    { id: "ub", name: "最后编辑人", type: "lastEditedBy" },
    { id: "uid", name: "编号", type: "uniqueId", uniqueIdPrefix: "TASK-" },
  ];

  assert.equal(isSystemFieldType("uniqueId"), true);
  assert.equal(isReadOnlyFieldType("createdTime"), true);
  assert.throws(() => normalizeRecordProps(sysFields, { uid: "TASK-99" }), /只读派生字段/);
  assert.throws(() => normalizeRecordProps(sysFields, { ct: "2026-01-01" }), /只读派生字段/);

  const row: RecordView = {
    id: "rec_1",
    collectionId: "col_1",
    title: "测试记录",
    props: { title: "测试记录" },
    createdBy: "user_a",
    updatedBy: "user_b",
    createdAt: "2026-06-01T08:00:00.000Z",
    updatedAt: "2026-06-10T09:00:00.000Z",
  };
  const filled = populateSystemFields(sysFields, row, 7);
  assert.equal(filled["ct"], "2026-06-01T08:00:00.000Z");
  assert.equal(filled["cb"], "user_a");
  assert.equal(filled["ut"], "2026-06-10T09:00:00.000Z");
  assert.equal(filled["ub"], "user_b");
  assert.equal(filled["uid"], "TASK-7");
});

