/**
 * N4-A 后端集合 Schema 与属性系统升级集成测试（真实 PostgreSQL）。
 *
 * 覆盖：
 * 1. 13 列完整 Schema 集合（text/number/select/multiSelect/status/date/person/checkbox/url/formula/relation/rollup/file）；
 * 2. collection.updateSchema 仅修改选项颜色/分组时不丢失记录数据、不误触发风控升级；
 * 3. 含时间与结束日期的 date 对象 + status 记录写入，collection.query 筛选与排序精确无误；
 * 4. relation + rollup（含日期 min/max/values 与数值 sum）+ formula 联动计算正常（无 [object Object]）；
 * 5. collection.props.views 视图配置（groupBy / calculations / kanbanGroupBy / filter / sort / visibleFields / columnWidths）持久化无阻碍。
 */
import { queryFixture } from "./test-fixtures.js";
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { migrate, withSystemClient, type PrincipalRow } from "@syno/db";
import {
  assessOpRisk,
  OperationRegistry,
  type CollectionField,
  type OpContext,
  type RecordView,
} from "@syno/operations";
import { ulid } from "@syno/shared";

const here = dirname(fileURLToPath(import.meta.url));
const envText = readFileSync(join(here, "..", "..", "..", ".env"), "utf8");
const baseUrl = /^DATABASE_URL=(.*)$/m.exec(envText)![1]!.trim();
const TEST_DB = `syno_test_n4_schema_${Date.now().toString(36)}`;
const adminUrl = baseUrl.replace(/\/[^/]+$/, "/postgres");
const dbUrl = baseUrl.replace(/\/[^/]+$/, `/${TEST_DB}`);

const admin = new pg.Client({ connectionString: adminUrl });
let pool: pg.Pool;
let registry: OperationRegistry;

let workspaceId: string;
let spaceId: string;
let ownerId: string;

async function runAs<T = unknown>(
  principalId: string,
  op: string,
  input: Record<string, unknown>,
): Promise<T> {
  const p = (
    await queryFixture<PrincipalRow>(pool, "select * from principals where id = $1", [principalId])
  ).rows[0]!;
  const ctx: OpContext = {
    principal: p,
    credentialId: null,
    sessionId: null,
    pool,
    traceId: ulid(),
    audit: { audited: false },
  };
  return (await registry.execute(op, input, ctx)) as T;
}

before(async () => {
  await admin.connect();
  await admin.query(`create database ${TEST_DB}`);
  await migrate(dbUrl, () => {});
  pool = new pg.Pool({ connectionString: dbUrl });
  registry = new OperationRegistry();

  workspaceId = ulid();
  spaceId = ulid();
  ownerId = ulid();

  await queryFixture(pool, "insert into workspaces (id, slug, name) values ($1, $2, $3)", [
    workspaceId,
    `ws-n4-${workspaceId.slice(-6).toLowerCase()}`,
    "N4 集合 Schema 升级测试空间",
  ]);
  await queryFixture(
    pool,
    `insert into principals (id, workspace_id, kind, handle, display_name, status)
     values ($1, $2, 'human', 'owner', '负责人', 'active')`,
    [ownerId, workspaceId],
  );
  await queryFixture(
    pool,
    `insert into spaces (id, workspace_id, name, sort_key, created_by)
     values ($1, $2, '研发空间', 'a0', $3)`,
    [spaceId, workspaceId, ownerId],
  );
  await queryFixture(
    pool,
    `insert into grants (id, workspace_id, subject, relation, object, granted_by)
     values ($1, $2, $3, 'owner', $4, $5)`,
    [ulid(), workspaceId, `principal:${ownerId}`, `workspace:${workspaceId}`, ownerId],
  );
});

after(async () => {
  await pool?.end();
  await admin.query(
    `select pg_terminate_backend(pid) from pg_stat_activity where datname = $1`,
    [TEST_DB],
  );
  await admin.query(`drop database if exists ${TEST_DB}`);
  await admin.end();
});

test("N4-A: 13 列完整 Schema、改色不丢数据/不误升风险、date 区间筛选排序、relation+rollup+formula 联动与视图持久化", async () => {
  // 0. 准备关联目标集合（子任务）与一个附件记录
  const subCol = await runAs<{ node: { id: string } }>(ownerId, "node.create", {
    spaceId,
    type: "collection",
    title: "子任务清单",
  });
  // 测试 status 省略 options 时自动填充默认 3 项
  const subSchemaRes = await runAs<{ fields: CollectionField[] }>(ownerId, "collection.updateSchema", {
    collectionId: subCol.node.id,
    fields: [
      { id: "title", name: "子任务", type: "text" },
      { id: "status", name: "状态", type: "status" },
      { id: "hours", name: "工时", type: "number" },
      { id: "schedule", name: "排期", type: "date" },
    ],
  });
  const defaultStatusDef = subSchemaRes.fields.find((f) => f.id === "status");
  assert.ok(defaultStatusDef?.options && defaultStatusDef.options.length === 3);

  const sub1 = await runAs<{ record: RecordView }>(ownerId, "record.create", {
    collectionId: subCol.node.id,
    values: {
      title: "后端 Schema 升级",
      status: "进行中",
      hours: 6,
      schedule: { start: "2026-11-20T09:00", end: "2026-11-21T18:00", includeTime: true },
    },
  });
  const sub2 = await runAs<{ record: RecordView }>(ownerId, "record.create", {
    collectionId: subCol.node.id,
    values: {
      title: "集成测试与回归",
      status: "已完成",
      hours: 4,
      schedule: { start: "2026-11-22T10:00", end: "2026-11-23T16:00", includeTime: true },
    },
  });

  // 插入一条模拟文件记录用于 file 字段
  const fileId = ulid();
  await queryFixture(
    pool,
    `insert into files (id, workspace_id, name, mime, size, sha256, storage_path, uploaded_by)
     values ($1, $2, 'spec-n4.pdf', 'application/pdf', 2048, $3, $4, $5)`,
    [fileId, workspaceId, "a".repeat(64), `test/${fileId}`, ownerId],
  );

  // 1. 创建包含全部 13 种字段类型的完整 Schema 集合
  const mainCol = await runAs<{ node: { id: string } }>(ownerId, "node.create", {
    spaceId,
    type: "collection",
    title: "N4 研发里程碑总表",
  });

  const initialFields: CollectionField[] = [
    { id: "title", name: "需求名称", type: "text" },
    { id: "score", name: "故事点", type: "number" },
    {
      id: "priority",
      name: "优先级",
      type: "select",
      options: [
        { label: "P0", color: "red" },
        { label: "P1", color: "orange" },
        { label: "P2", color: "gray" },
      ],
    },
    {
      id: "tags",
      name: "标签",
      type: "multiSelect",
      options: [
        { label: "数据库", color: "blue" },
        { label: "属性系统", color: "purple" },
        { label: "视图", color: "green" },
      ],
    },
    {
      id: "status",
      name: "状态",
      type: "status",
      options: [
        { label: "未开始", color: "gray", group: "todo" },
        { label: "进行中", color: "blue", group: "in_progress" },
        { label: "已完成", color: "green", group: "complete" },
      ],
    },
    { id: "due", name: "排期窗口", type: "date" },
    { id: "owner", name: "负责人", type: "person" },
    { id: "verified", name: "已验收", type: "checkbox" },
    { id: "doc_url", name: "设计稿", type: "url" },
    { id: "subtasks", name: "关联子任务", type: "relation", relationTarget: subCol.node.id },
    {
      id: "sub_hours",
      name: "子任务总工时",
      type: "rollup",
      rollupRelation: "subtasks",
      rollupTargetField: "hours",
      rollupFn: "sum",
    },
    {
      id: "sub_earliest",
      name: "最早子任务时间",
      type: "rollup",
      rollupRelation: "subtasks",
      rollupTargetField: "schedule",
      rollupFn: "min",
    },
    {
      id: "sub_schedules",
      name: "子任务排期一览",
      type: "rollup",
      rollupRelation: "subtasks",
      rollupTargetField: "schedule",
      rollupFn: "values",
    },
    {
      id: "summary_formula",
      name: "进度摘要",
      type: "formula",
      formula: 'concat(prop("status"), " · ", prop("sub_hours"), "h · ", prop("due"))',
    },
    { id: "attachments", name: "附件", type: "file" },
  ];

  const schemaOut = await runAs<{ fields: CollectionField[] }>(ownerId, "collection.updateSchema", {
    collectionId: mainCol.node.id,
    fields: initialFields,
  });
  const distinctTypes = new Set(schemaOut.fields.map((f) => f.type));
  assert.equal(distinctTypes.size, 13, "应包含全部 13 种字段类型");

  // 2. 写入 3 条覆盖不同 date 形态（区间对象、含时间字符串、纯日期）与 status 的记录
  const r1 = await runAs<{ record: RecordView }>(ownerId, "record.create", {
    collectionId: mainCol.node.id,
    values: {
      title: "N4-A 属性与日期区间",
      score: 8,
      priority: "P0",
      tags: ["数据库", "属性系统"],
      status: "进行中",
      due: { start: "2026-11-20T14:30", end: "2026-11-22T18:00", includeTime: true },
      owner: "human:alice",
      verified: false,
      doc_url: "https://example.com/n4-a",
      subtasks: [sub1.record.id, sub2.record.id],
      attachments: [fileId],
    },
  });

  const r2 = await runAs<{ record: RecordView }>(ownerId, "record.create", {
    collectionId: mainCol.node.id,
    values: {
      title: "N4-B 表格视图升级",
      score: 5,
      priority: "P1",
      tags: ["视图"],
      status: "未开始",
      due: "2026-11-25T09:00",
      owner: "human:bob",
      verified: false,
      doc_url: "https://example.com/n4-b",
    },
  });

  const r3 = await runAs<{ record: RecordView }>(ownerId, "record.create", {
    collectionId: mainCol.node.id,
    values: {
      title: "N3 工作台收口",
      score: 3,
      priority: "P2",
      tags: ["视图"],
      status: "已完成",
      due: "2026-11-18",
      owner: "human:alice",
      verified: true,
    },
  });

  // 校验 relation + rollup + formula 联动计算
  assert.equal(r1.record.props["sub_hours"], 10);
  assert.equal(r1.record.props["sub_earliest"], "2026-11-20T09:00");
  assert.equal(
    r1.record.props["sub_schedules"],
    "2026-11-20 09:00 → 2026-11-21 18:00, 2026-11-22 10:00 → 2026-11-23 16:00",
  );
  assert.equal(
    r1.record.props["summary_formula"],
    "进行中 · 10h · 2026-11-20 14:30 → 2026-11-22 18:00",
  );
  assert.ok(!String(r1.record.props["summary_formula"]).includes("[object Object]"));

  // 3. collection.updateSchema 仅修改选项颜色与分组：风控不升级 & 记录数据 100% 保留
  const recoloredFields: CollectionField[] = initialFields.map((f) => {
    if (f.id === "priority") {
      return {
        ...f,
        options: [
          { label: "P0", color: "pink" },
          { label: "P1", color: "yellow" },
          { label: "P2", color: "brown" },
        ],
      };
    }
    if (f.id === "status") {
      return {
        ...f,
        options: [
          { label: "未开始", color: "brown", group: "todo" },
          { label: "进行中", color: "purple", group: "in_progress" },
          { label: "已完成", color: "blue", group: "complete" },
        ],
      };
    }
    return f;
  });

  // 检查风控引擎：仅改颜色不抬升风险等级（保持 baseRisk = 1）
  await withSystemClient(pool, async (c) => {
    const ownerRow = (await c.query<PrincipalRow>("select * from principals where id = $1", [ownerId])).rows[0]!;
    const updateOp = registry.get("collection.updateSchema")!;
    const riskRes = await assessOpRisk(
      c,
      updateOp,
      { collectionId: mainCol.node.id, fields: recoloredFields },
      {
        principal: ownerRow,
        credentialId: null,
        sessionId: null,
        pool,
        traceId: ulid(),
        audit: { audited: false },
      },
    );
    assert.equal(riskRes.risk, 1);
    assert.equal(riskRes.elevated, false);
    assert.deepEqual(riskRes.reasons, []);
  });

  await runAs(ownerId, "collection.updateSchema", {
    collectionId: mainCol.node.id,
    fields: recoloredFields,
  });

  // 4. collection.query：验证改色后记录值完整保留，且 status / date 筛选与排序精确无误
  const allQueried = await runAs<{ rows: RecordView[] }>(ownerId, "collection.query", {
    collectionId: mainCol.node.id,
    sorts: [{ field: "due", dir: "asc" }],
  });
  assert.equal(allQueried.rows.length, 3);
  assert.deepEqual(
    allQueried.rows.map((r) => r.id),
    [r3.record.id, r1.record.id, r2.record.id],
    "按 due 升序应精确排列纯日期 / 区间对象 / 含时间字符串",
  );
  const reloadedR1 = allQueried.rows.find((r) => r.id === r1.record.id)!;
  assert.equal(reloadedR1.props["priority"], "P0");
  assert.equal(reloadedR1.props["status"], "进行中");
  assert.deepEqual(reloadedR1.props["tags"], ["数据库", "属性系统"]);
  assert.deepEqual(reloadedR1.props["due"], {
    start: "2026-11-20T14:30",
    end: "2026-11-22T18:00",
    includeTime: true,
  });

  // 按 status in 筛选
  const inProgressOrTodo = await runAs<{ rows: RecordView[] }>(ownerId, "collection.query", {
    collectionId: mainCol.node.id,
    filters: [{ field: "status", op: "in", value: ["未开始", "进行中"] }],
    sorts: [{ field: "due", dir: "desc" }],
  });
  assert.deepEqual(
    inProgressOrTodo.rows.map((r) => r.id),
    [r2.record.id, r1.record.id],
  );

  // 按 date 前缀 eq 命中带时间区间对象
  const exactDay = await runAs<{ rows: RecordView[] }>(ownerId, "collection.query", {
    collectionId: mainCol.node.id,
    filters: [{ field: "due", op: "eq", value: "2026-11-20" }],
  });
  assert.deepEqual(
    exactDay.rows.map((r) => r.id),
    [r1.record.id],
  );

  // 按 date gte + lte 范围筛选
  const windowQuery = await runAs<{ rows: RecordView[] }>(ownerId, "collection.query", {
    collectionId: mainCol.node.id,
    filters: [
      { field: "due", op: "gte", value: "2026-11-20" },
      { field: "due", op: "lte", value: "2026-11-23" },
    ],
  });
  assert.deepEqual(
    windowQuery.rows.map((r) => r.id),
    [r1.record.id],
  );

  // 5. 视图配置持久化验证（groupBy / calculations / kanbanGroupBy / filter / sort / visibleFields / columnWidths）
  const viewsConfig = [
    {
      id: "v_table",
      name: "按状态分组表",
      type: "table",
      groupBy: "status",
      calculations: { score: "sum", sub_hours: "avg", verified: "checked" },
      filter: [{ field: "status", op: "not_in", value: ["已完成"] }],
      sort: [{ field: "due", dir: "asc" }],
      visibleFields: ["title", "status", "priority", "due", "sub_hours", "summary_formula"],
      columnWidths: { title: 260, status: 130, due: 220 },
    },
    {
      id: "v_kanban",
      name: "状态看板",
      type: "kanban",
      kanbanGroupBy: "status",
      visibleFields: ["title", "priority", "due", "owner"],
    },
  ];
  await runAs(ownerId, "node.updateProps", {
    nodeId: mainCol.node.id,
    props: { views: viewsConfig },
  });

  // 再次 updateSchema 不应冲掉 props.views
  await runAs(ownerId, "collection.updateSchema", {
    collectionId: mainCol.node.id,
    fields: recoloredFields,
  });

  const fetchedCol = await runAs<{ node: { props: Record<string, unknown> } }>(ownerId, "node.get", {
    nodeId: mainCol.node.id,
    includeDoc: false,
  });
  assert.deepEqual(fetchedCol.node.props["views"], viewsConfig);
});
