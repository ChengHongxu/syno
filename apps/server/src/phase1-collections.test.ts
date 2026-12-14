/**
 * Phase 1 后端集合多视图持久化、双向关联同步、SQL 下推筛选/排序与超 200 行游标分页集成测试（真实 PostgreSQL）。
 */
import { queryFixture } from "./test-fixtures.js";
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { migrate, type PrincipalRow } from "@syno/db";
import {
  OperationRegistry,
  type CollectionField,
  type OpContext,
  type RecordView,
  type SavedViewSpec,
} from "@syno/operations";
import { keyBetween, ulid } from "@syno/shared";

const here = dirname(fileURLToPath(import.meta.url));
const envText = readFileSync(join(here, "..", "..", "..", ".env"), "utf8");
const baseUrl = /^DATABASE_URL=(.*)$/m.exec(envText)![1]!.trim();
const TEST_DB = `syno_test_phase1_col_${Date.now().toString(36)}`;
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
    `ws-p1-${workspaceId.slice(-6).toLowerCase()}`,
    "Phase 1 数据库测试空间",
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
     values ($1, $2, '产品研发', 'a0', $3)`,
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

test("Phase 1: collection.saveViews 持久化多视图（含画廊/时间线与独立筛选排序）与 MCP 注册", async () => {
  const mcpTools = registry.toMcpTools() as Array<{ name: string }>;
  assert.ok(mcpTools.some((t) => t.name === "collection_saveViews"), "collection.saveViews 应注册到 MCP");

  const col = await runAs<{ node: { id: string } }>(ownerId, "node.create", {
    spaceId,
    type: "collection",
    title: "多视图项目库",
  });
  await runAs(ownerId, "collection.updateSchema", {
    collectionId: col.node.id,
    fields: [
      { id: "title", name: "项目名称", type: "text" },
      { id: "status", name: "状态", type: "status" },
      { id: "schedule", name: "排期", type: "date" },
      { id: "cover_files", name: "封面图", type: "file" },
    ],
  });

  const savedViews: SavedViewSpec[] = [
    {
      id: "v_table",
      name: "全部表格",
      layout: "table",
      sorts: [{ field: "title", dir: "asc" }],
      visibleFields: ["title", "status", "schedule"],
    },
    {
      id: "v_gallery",
      name: "项目画廊",
      layout: "gallery",
      cardCoverField: "cover_files",
      filters: [{ id: "f1", field: "status", op: "neq", value: "已完成" }],
      visibleFields: ["title", "status"],
    },
    {
      id: "v_timeline",
      name: "项目时间线",
      layout: "timeline",
      dateField: "schedule",
      filterGroup: {
        combinator: "or",
        rules: [
          { field: "status", op: "eq", value: "进行中" },
          { field: "status", op: "eq", value: "未开始" },
        ],
      },
    },
  ];

  const saveRes = await runAs<{ savedViews: SavedViewSpec[] }>(ownerId, "collection.saveViews", {
    collectionId: col.node.id,
    savedViews,
  });
  assert.equal(saveRes.savedViews.length, 3);
  assert.equal(saveRes.savedViews[1]?.layout, "gallery");
  assert.equal(saveRes.savedViews[2]?.layout, "timeline");

  // collection.query 和 node.get 均应返回完整持久化视图
  const queryRes = await runAs<{ savedViews?: SavedViewSpec[] }>(ownerId, "collection.query", {
    collectionId: col.node.id,
  });
  assert.deepEqual(queryRes.savedViews, savedViews);

  const nodeRes = await runAs<{ node: { props: Record<string, unknown> } }>(ownerId, "node.get", {
    nodeId: col.node.id,
    includeDoc: false,
  });
  assert.deepEqual(nodeRes.node.props["savedViews"], savedViews);

  // 重复视图 ID 应显式拒绝
  await assert.rejects(
    () =>
      runAs(ownerId, "collection.saveViews", {
        collectionId: col.node.id,
        savedViews: [
          { id: "dup", name: "A", layout: "table" },
          { id: "dup", name: "B", layout: "gallery" },
        ],
      }),
    /重复/,
  );
});

test("Phase 1: 双向关联（bidirectional relation）自动建反向列与记录增改镜像同步", async () => {
  const projectsCol = await runAs<{ node: { id: string } }>(ownerId, "node.create", {
    spaceId,
    type: "collection",
    title: "项目表",
  });
  const tasksCol = await runAs<{ node: { id: string } }>(ownerId, "node.create", {
    spaceId,
    type: "collection",
    title: "任务表",
  });

  await runAs(ownerId, "collection.updateSchema", {
    collectionId: tasksCol.node.id,
    fields: [{ id: "title", name: "任务名", type: "text" }],
  });

  // 通过 options: { bidirectional: true, targetCollectionId } 配置双向关联
  const projectSchema = await runAs<{ fields: CollectionField[] }>(
    ownerId,
    "collection.updateSchema",
    {
      collectionId: projectsCol.node.id,
      fields: [
        { id: "title", name: "项目名", type: "text" },
        {
          id: "tasks",
          name: "关联任务",
          type: "relation",
          options: {
            bidirectional: true,
            targetCollectionId: tasksCol.node.id,
            inverseFieldName: "所属项目",
          },
        },
      ],
    },
  );

  const projRelField = projectSchema.fields.find((f) => f.id === "tasks");
  assert.ok(projRelField);
  assert.equal(projRelField.relationTarget, tasksCol.node.id);
  assert.equal(projRelField.bidirectional, true);
  assert.ok(projRelField.syncedPropertyId, "应自动在目标集合创建并记录 syncedPropertyId");

  // 验证目标集合已自动创建反向 relation 字段
  const tasksQuerySchema = await runAs<{ fields: CollectionField[] }>(ownerId, "collection.query", {
    collectionId: tasksCol.node.id,
  });
  const inverseField = tasksQuerySchema.fields.find((f) => f.id === projRelField.syncedPropertyId);
  assert.ok(inverseField, "目标集合应存在反向 relation 列");
  assert.equal(inverseField.name, "所属项目");
  assert.equal(inverseField.relationTarget, projectsCol.node.id);
  assert.equal(inverseField.bidirectional, true);
  assert.equal(inverseField.syncedPropertyId, "tasks");

  // 创建 2 个任务
  const t1 = await runAs<{ record: RecordView }>(ownerId, "record.create", {
    collectionId: tasksCol.node.id,
    values: { title: "设计画廊视图" },
  });
  const t2 = await runAs<{ record: RecordView }>(ownerId, "record.create", {
    collectionId: tasksCol.node.id,
    values: { title: "实现时间线视图" },
  });

  // 创建项目时直接关联 t1 和 t2 → t1/t2 反向字段自动镜像指向该项目
  const p1 = await runAs<{ record: RecordView }>(ownerId, "record.create", {
    collectionId: projectsCol.node.id,
    values: { title: "Phase 1 升级", tasks: [t1.record.id, t2.record.id] },
  });

  const t1AfterCreate = await runAs<{ rows: RecordView[] }>(ownerId, "collection.query", {
    collectionId: tasksCol.node.id,
    recordId: t1.record.id,
  });
  const t2AfterCreate = await runAs<{ rows: RecordView[] }>(ownerId, "collection.query", {
    collectionId: tasksCol.node.id,
    recordId: t2.record.id,
  });
  assert.equal(t1AfterCreate.rows[0]?.props[inverseField.id], p1.record.id);
  assert.equal(t2AfterCreate.rows[0]?.props[inverseField.id], p1.record.id);

  // 更新项目，移除 t2 仅保留 t1 → t2 反向引用自动清除，t1 保留
  await runAs(ownerId, "record.update", {
    recordId: p1.record.id,
    values: { tasks: [t1.record.id] },
  });

  const t1AfterUpdate = await runAs<{ rows: RecordView[] }>(ownerId, "collection.query", {
    collectionId: tasksCol.node.id,
    recordId: t1.record.id,
  });
  const t2AfterUpdate = await runAs<{ rows: RecordView[] }>(ownerId, "collection.query", {
    collectionId: tasksCol.node.id,
    recordId: t2.record.id,
  });
  assert.equal(t1AfterUpdate.rows[0]?.props[inverseField.id], p1.record.id);
  assert.equal(t2AfterUpdate.rows[0]?.props[inverseField.id], undefined);

  await assert.rejects(runAs(ownerId, "record.update", {
    recordId: p1.record.id, values: { tasks: [t1.record.id, ulid()] },
  }), /新增关联记录不存在或不属于目标集合/);
  await runAs(ownerId, "node.delete", { nodeId: p1.record.id });
  const readMirror = async () => (await runAs<{ rows: RecordView[] }>(ownerId, "collection.query", {
    collectionId: tasksCol.node.id, recordId: t1.record.id,
  })).rows[0]?.props[inverseField.id];
  assert.equal(await readMirror(), undefined);
  await runAs(ownerId, "node.restore", { nodeId: p1.record.id });
  assert.equal(await readMirror(), p1.record.id);

  const unrelated = await runAs<{ node: { id: string } }>(ownerId, "node.create", {
    spaceId, type: "collection", title: "另一个项目集合",
  });
  await assert.rejects(runAs(ownerId, "collection.updateSchema", {
    collectionId: unrelated.node.id,
    fields: [{ id: "tasks", name: "关联任务", type: "relation", bidirectional: true,
      relationTarget: tasksCol.node.id, syncedPropertyId: inverseField.id }],
  }), /该反向关联字段已指向其他集合或字段/);

  await runAs(ownerId, "node.delete", { nodeId: projectsCol.node.id });
  assert.equal(await readMirror(), undefined);
  await queryFixture(pool, `update nodes set deleted_at = '2026-01-01 00:00:00.123456+00'::timestamptz
    where id = any($1::text[])`, [[projectsCol.node.id, p1.record.id]]);
  const restored = await runAs<{ restoredIds: string[] }>(ownerId, "node.restore", { nodeId: projectsCol.node.id });
  assert.deepEqual(new Set(restored.restoredIds), new Set([projectsCol.node.id, p1.record.id]));
  assert.equal(await readMirror(), p1.record.id);
});

test("Phase 1: 超 200 行游标分页、SQL 下推筛选/排序、OR filterGroup、系统字段与公式错误诊断", async () => {
  const bigCol = await runAs<{ node: { id: string } }>(ownerId, "node.create", {
    spaceId,
    type: "collection",
    title: "大数据集测试表",
  });

  await runAs(ownerId, "collection.updateSchema", {
    collectionId: bigCol.node.id,
    fields: [
      { id: "title", name: "标题", type: "text" },
      { id: "score", name: "分值", type: "number" },
      {
        id: "tier",
        name: "等级",
        type: "select",
        options: ["A", "B", "C"],
      },
      { id: "uid", name: "编号", type: "uniqueId", uniqueIdPrefix: "REC-" },
      { id: "ct", name: "创建时间", type: "createdTime" },
      { id: "cb", name: "创建人", type: "createdBy" },
      { id: "doubled", name: "双倍分", type: "formula", formula: 'prop("分值") * 2' },
      { id: "ratio", name: "比率", type: "formula", formula: 'if(prop("分值") == 1, 1 / 0, prop("双倍分") + 1)' },
    ],
  });

  // 批量写入 245 条记录（超过单页 200 行上限）
  const totalCount = 245;
  let prevKey: string | null = null;
  const tiers = ["A", "B", "C"] as const;
  const baseTime = Date.UTC(2026, 0, 1, 0, 0, 0);
  for (let i = 1; i <= totalCount; i++) {
    const sortKey = keyBetween(prevKey, null);
    prevKey = sortKey;
    const tier = tiers[(i - 1) % 3]!;
    const createdAt = new Date(baseTime + i * 1000);
    await queryFixture(
      pool,
      `insert into nodes (id, workspace_id, space_id, parent_id, type, title, props, sort_key, created_by, updated_by, created_at, updated_at)
       values ($1,$2,$3,$4,'record',$5,$6::jsonb,$7,$8,$8,$9,$9)`,
      [
        ulid(),
        workspaceId,
        spaceId,
        bigCol.node.id,
        `记录 #${i}`,
        JSON.stringify({ title: `记录 #${i}`, score: i, tier }),
        sortKey,
        ownerId,
        createdAt,
      ],
    );
  }

  // 1. 无筛选 keyset 分页：连续翻页直到 nextCursor === null，拿到全部 245 条（无静默截断）
  const collectedIds = new Set<string>();
  let cursor: string | undefined;
  let pages = 0;
  let firstRow: RecordView | undefined;
  let lastRow: RecordView | undefined;
  while (true) {
    const page = await runAs<{ rows: RecordView[]; nextCursor: string | null; total: number }>(
      ownerId,
      "collection.query",
      { collectionId: bigCol.node.id, limit: 80, ...(cursor ? { cursor } : {}) },
    );
    assert.equal(page.total, totalCount);
    for (const r of page.rows) {
      if (!firstRow) firstRow = r;
      lastRow = r;
      collectedIds.add(r.id);
    }
    pages += 1;
    if (!page.nextCursor) break;
    cursor = page.nextCursor;
    assert.ok(pages <= 10, "翻页次数异常");
  }
  assert.equal(collectedIds.size, totalCount, "应通过游标翻页拿齐全部 245 条记录");
  assert.equal(pages, 4);
  assert.equal(firstRow?.props["uid"], "REC-1");
  assert.equal(firstRow?.props["cb"], ownerId);
  assert.ok(typeof firstRow?.props["ct"] === "string");
  assert.equal(firstRow?.props["doubled"], 2);
  // 第 1 条记录 score == 1 触发 1/0，应附带 _formulaErrors.ratio
  assert.equal(firstRow?.props["ratio"], null);
  assert.ok(firstRow?._formulaErrors?.["ratio"]?.includes("div by zero"));
  // 最后 1 条记录 score == 245，链式公式 doubled=490 -> ratio=491，无错误
  assert.equal(lastRow?.props["uid"], "REC-245");
  assert.equal(lastRow?.props["doubled"], 490);
  assert.equal(lastRow?.props["ratio"], 491);
  assert.equal(lastRow?._formulaErrors, undefined);

  // 2. SQL 下推标量筛选 + 降序排序 + 游标分页（tier == "A" 且 score >= 200）
  // i = 1, 4, 7, ..., 244 (i % 3 === 1), i >= 200 -> 202, 205, ..., 244 (共 15 条)
  const pushedPage1 = await runAs<{ rows: RecordView[]; nextCursor: string | null; total: number }>(
    ownerId,
    "collection.query",
    {
      collectionId: bigCol.node.id,
      filters: [
        { field: "tier", op: "eq", value: "A" },
        { field: "score", op: "gte", value: 200 },
      ],
      sorts: [{ field: "score", dir: "desc" }],
      limit: 6,
    },
  );
  assert.equal(pushedPage1.total, 15);
  assert.equal(pushedPage1.rows.length, 6);
  assert.equal(pushedPage1.rows[0]?.props["score"], 244);
  assert.equal(pushedPage1.rows[5]?.props["score"], 229);
  assert.ok(pushedPage1.nextCursor);

  const pushedPage2 = await runAs<{ rows: RecordView[]; nextCursor: string | null; total: number }>(
    ownerId,
    "collection.query",
    {
      collectionId: bigCol.node.id,
      filters: [
        { field: "tier", op: "eq", value: "A" },
        { field: "score", op: "gte", value: 200 },
      ],
      sorts: [{ field: "score", dir: "desc" }],
      limit: 6,
      cursor: pushedPage1.nextCursor!,
    },
  );
  assert.equal(pushedPage2.total, 15);
  assert.equal(pushedPage2.rows[0]?.props["score"], 226);

  // 3. OR filterGroup（score <= 2 OR score >= 244 -> 1, 2, 244, 245 共 4 条）
  const orRes = await runAs<{ rows: RecordView[]; total: number }>(ownerId, "collection.query", {
    collectionId: bigCol.node.id,
    filterGroup: {
      combinator: "or",
      rules: [
        { field: "score", op: "lte", value: 2 },
        { field: "score", op: "gte", value: 244 },
      ],
    },
    sorts: [{ field: "score", dir: "asc" }],
    limit: 20,
  });
  assert.equal(orRes.total, 4);
  assert.deepEqual(
    orRes.rows.map((r) => r.props["score"]),
    [1, 2, 244, 245],
  );

  const numberRow = orRes.rows[0]!;
  await queryFixture(pool, `update nodes set props = jsonb_set(props, '{score}', to_jsonb($2::text)) where id = $1`,
    [numberRow.id, "\t 01\u00a0"]);
  const numericFilter = { field: "score", op: "eq", value: 1 };
  const sql = await runAs<{ rows: RecordView[] }>(ownerId, "collection.query", {
    collectionId: bigCol.node.id, filters: [numericFilter], sorts: [{ field: "score", dir: "asc" }],
  });
  const memory = await runAs<{ rows: RecordView[] }>(ownerId, "collection.query", {
    collectionId: bigCol.node.id, filterGroup: { combinator: "or", rules: [numericFilter, { field: "doubled", op: "eq", value: -1 }] },
    sorts: [{ field: "score", dir: "asc" }],
  });
  assert.deepEqual(sql.rows.map(({ id }) => id), [numberRow.id]);
  assert.deepEqual(memory.rows.map(({ id }) => id), [numberRow.id]);
});
