/**
 * M4 集合关联（relation）、汇总（rollup + formula 联动）、记录模板与记录块树正文集成测试。
 */
import { queryFixture } from "./test-fixtures.js";
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { migrate, type PrincipalRow } from "@syno/db";
import { OperationRegistry, type OpContext } from "@syno/operations";
import { ulid } from "@syno/shared";

const here = dirname(fileURLToPath(import.meta.url));
const envText = readFileSync(join(here, "..", "..", "..", ".env"), "utf8");
const baseUrl = /^DATABASE_URL=(.*)$/m.exec(envText)![1]!.trim();
const TEST_DB = `syno_test_m4_rel_${Date.now().toString(36)}`;
const adminUrl = baseUrl.replace(/\/[^/]+$/, "/postgres");
const dbUrl = baseUrl.replace(/\/[^/]+$/, `/${TEST_DB}`);

const admin = new pg.Client({ connectionString: adminUrl });
let pool: pg.Pool;
let registry: OperationRegistry;

let workspaceId: string;
let publicSpaceId: string;
let secretSpaceId: string;
let ownerId: string;
let viewerId: string;

async function runAs<T = unknown>(
  principalId: string,
  op: string,
  input: Record<string, unknown>,
  sessionId: string | null = null,
): Promise<T> {
  const p = (
    await queryFixture<PrincipalRow>(pool, "select * from principals where id = $1", [principalId])
  ).rows[0]!;
  const ctx: OpContext = {
    principal: p,
    credentialId: null,
    sessionId,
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
  publicSpaceId = ulid();
  secretSpaceId = ulid();
  ownerId = ulid();
  viewerId = ulid();

  await queryFixture(pool, "insert into workspaces (id, slug, name) values ($1, $2, $3)", [
    workspaceId,
    `ws-m4-${workspaceId.slice(-6).toLowerCase()}`,
    "M4 结构化测试空间",
  ]);
  await queryFixture(
    pool,
    `insert into principals (id, workspace_id, kind, handle, display_name, status)
     values ($1, $2, 'human', 'owner', '负责人', 'active'),
            ($3, $2, 'human', 'guest-viewer', '普通读者', 'active')`,
    [ownerId, workspaceId, viewerId],
  );
  await queryFixture(
    pool,
    `insert into spaces (id, workspace_id, name, sort_key, created_by)
     values ($1, $3, '研发公开空间', 'a0', $4),
            ($2, $3, '财务保密空间', 'a1', $4)`,
    [publicSpaceId, secretSpaceId, workspaceId, ownerId],
  );
  // owner 拥有整个工作空间，viewer 仅拥有 publicSpaceId 的 viewer 权限
  await queryFixture(
    pool,
    `insert into grants (id, workspace_id, subject, relation, object, granted_by)
     values ($1, $2, $3, 'owner', $4, $5),
            ($6, $2, $7, 'viewer', $8, $5)`,
    [
      ulid(),
      workspaceId,
      `principal:${ownerId}`,
      `workspace:${workspaceId}`,
      ownerId,
      ulid(),
      `principal:${viewerId}`,
      `space:${publicSpaceId}`,
    ],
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

test("多记录关联、汇总（rollup）+ 公式联动与跨空间行级 ACL 隔离", async () => {
  // 1. 在公开空间创建「任务池」集合，在保密空间创建「保密报价」集合
  const tasksCol = await runAs<{ node: { id: string } }>(ownerId, "node.create", {
    spaceId: publicSpaceId,
    type: "collection",
    title: "迭代任务池",
  });
  await runAs(ownerId, "collection.updateSchema", {
    collectionId: tasksCol.node.id,
    fields: [
      { id: "name", name: "任务名", type: "text" },
      { id: "hours", name: "工时", type: "number" },
      { id: "done", name: "已完成", type: "checkbox" },
      { id: "module", name: "模块", type: "select", options: ["前端", "后端", "治理"] },
    ],
  });

  const t1 = await runAs<{ record: { id: string } }>(ownerId, "record.create", {
    collectionId: tasksCol.node.id,
    values: { name: "实现多记录关联选择器", hours: 6, done: true, module: "前端" },
  });
  const t2 = await runAs<{ record: { id: string } }>(ownerId, "record.create", {
    collectionId: tasksCol.node.id,
    values: { name: "服务端 Rollup 派生聚合", hours: 4, done: false, module: "后端" },
  });

  const secretCol = await runAs<{ node: { id: string } }>(ownerId, "node.create", {
    spaceId: secretSpaceId,
    type: "collection",
    title: "高管保密事项",
  });
  await runAs(ownerId, "collection.updateSchema", {
    collectionId: secretCol.node.id,
    fields: [
      { id: "name", name: "事项", type: "text" },
      { id: "budget", name: "预算万", type: "number" },
    ],
  });
  const secretRec = await runAs<{ record: { id: string } }>(ownerId, "record.create", {
    collectionId: secretCol.node.id,
    values: { name: "并购谈判专项", budget: 800 },
  });

  // 2. 在公开空间创建「史诗里程碑」集合，包含 relation、多个 rollup 与引用 rollup 的 formula
  const epicsCol = await runAs<{ node: { id: string } }>(ownerId, "node.create", {
    spaceId: publicSpaceId,
    type: "collection",
    title: "史诗里程碑",
  });
  await runAs(ownerId, "collection.updateSchema", {
    collectionId: epicsCol.node.id,
    fields: [
      { id: "name", name: "里程碑", type: "text" },
      { id: "tasks", name: "关联任务", type: "relation", relationTarget: tasksCol.node.id },
      { id: "secret_ref", name: "保密关联", type: "relation", relationTarget: secretCol.node.id },
      {
        id: "task_count",
        name: "任务总数",
        type: "rollup",
        rollupRelation: "tasks",
        rollupTargetField: "title",
        rollupFn: "count",
      },
      {
        id: "hours_sum",
        name: "总工时",
        type: "rollup",
        rollupRelation: "tasks",
        rollupTargetField: "hours",
        rollupFn: "sum",
      },
      {
        id: "done_count",
        name: "已完成数",
        type: "rollup",
        rollupRelation: "tasks",
        rollupTargetField: "done",
        rollupFn: "checked",
      },
      {
        id: "modules",
        name: "涉及模块",
        type: "rollup",
        rollupRelation: "tasks",
        rollupTargetField: "module",
        rollupFn: "values",
      },
      {
        id: "secret_sum",
        name: "保密预算汇总",
        type: "rollup",
        rollupRelation: "secret_ref",
        rollupTargetField: "budget",
        rollupFn: "sum",
      },
      {
        id: "cost_est",
        name: "预估研发成本",
        type: "formula",
        formula: 'prop("hours_sum") * 500',
      },
    ],
  });

  const epic = await runAs<{
    record: { id: string; props: Record<string, unknown> };
    relationTitles?: Record<string, string>;
  }>(ownerId, "record.create", {
    collectionId: epicsCol.node.id,
    values: {
      name: "M4 集合升级",
      tasks: [t1.record.id],
      secret_ref: secretRec.record.id,
    },
  });

  // record.create 立即返回派生后的 rollup 与 formula
  assert.equal(epic.record.props["task_count"], 1);
  assert.equal(epic.record.props["hours_sum"], 6);
  assert.equal(epic.record.props["cost_est"], 3000);
  assert.equal(epic.relationTitles?.[t1.record.id], "实现多记录关联选择器");

  // record.update 追加第 2 条关联任务，立即返回重算后的 rollup 与 formula
  const updated = await runAs<{
    record: { id: string; props: Record<string, unknown> };
    relationTitles?: Record<string, string>;
  }>(ownerId, "record.update", {
    recordId: epic.record.id,
    values: { tasks: [t1.record.id, t2.record.id] },
  });
  assert.equal(updated.record.props["task_count"], 2);
  assert.equal(updated.record.props["hours_sum"], 10);
  assert.equal(updated.record.props["done_count"], 1);
  assert.equal(updated.record.props["modules"], "前端, 后端");
  assert.equal(updated.record.props["cost_est"], 5000);
  assert.equal(updated.relationTitles?.[t2.record.id], "服务端 Rollup 派生聚合");

  // owner 查询可见保密预算汇总
  const ownerQuery = await runAs<{
    rows: Array<{ props: Record<string, unknown> }>;
    relationTitles: Record<string, string>;
  }>(ownerId, "collection.query", { collectionId: epicsCol.node.id });
  assert.equal(ownerQuery.rows[0]?.props["secret_sum"], 800);
  assert.equal(ownerQuery.relationTitles[secretRec.record.id], "并购谈判专项");

  // viewer 仅有公开空间权限，查询时绝不泄露保密空间的关联标题或预算汇总数值
  const viewerQuery = await runAs<{
    rows: Array<{ props: Record<string, unknown> }>;
    relationTitles: Record<string, string>;
  }>(viewerId, "collection.query", { collectionId: epicsCol.node.id });
  assert.equal(viewerQuery.rows[0]?.props["hours_sum"], 10);
  assert.equal(viewerQuery.rows[0]?.props["secret_sum"], 0);
  assert.equal(viewerQuery.relationTitles[secretRec.record.id], undefined);
});

test("记录模板（save/delete/undo）与套用模板初始化正文块树", async () => {
  const col = await runAs<{ node: { id: string } }>(ownerId, "node.create", {
    spaceId: publicSpaceId,
    type: "collection",
    title: "缺陷跟踪表",
  });
  await runAs(ownerId, "collection.updateSchema", {
    collectionId: col.node.id,
    fields: [
      { id: "title_text", name: "缺陷标题", type: "text" },
      { id: "severity", name: "严重度", type: "select", options: ["P0", "P1", "P2"] },
      { id: "verified", name: "已复现", type: "checkbox" },
    ],
  });

  const saved = await runAs<{
    template: { id: string; name: string };
    templates: Array<{ id: string; name: string }>;
  }>(ownerId, "collection.saveTemplate", {
    collectionId: col.node.id,
    name: "线上故障排查单",
    values: { title_text: "待补充线上故障", severity: "P0", verified: true },
    bodyMarkdown: "## 故障现象\n\n- 影响范围：\n- 触发时间：",
  });
  assert.equal(saved.templates.length, 1);

  // 从模板创建记录：自动填入预设字段 + 初始化块树正文
  const createdRec = await runAs<{
    record: { id: string; title: string; props: Record<string, unknown> };
  }>(ownerId, "record.create", {
    collectionId: col.node.id,
    templateId: saved.template.id,
    values: {},
  });
  assert.equal(createdRec.record.title, "待补充线上故障");
  assert.equal(createdRec.record.props["severity"], "P0");
  assert.equal(createdRec.record.props["verified"], true);

  const recDoc = await runAs<{ text: string; doc: unknown }>(ownerId, "node.get", {
    nodeId: createdRec.record.id,
    includeDoc: true,
  });
  assert.ok(recDoc.doc !== null);
  assert.match(recDoc.text, /故障现象/);
  assert.match(recDoc.text, /影响范围/);

  // 允许对 record 节点更新正文块树（Side Peek 正文保存路径）
  await runAs(ownerId, "node.setBlocks", {
    nodeId: createdRec.record.id,
    blocks: [{ type: "paragraph", text: "已定位根因：连接池耗尽" }],
  });
  const recDocAfter = await runAs<{ text: string }>(ownerId, "node.get", {
    nodeId: createdRec.record.id,
    includeDoc: true,
  });
  assert.equal(recDocAfter.text.trim(), "已定位根因：连接池耗尽");

  // Agent 会话删除模板后通过 session.undo 完整恢复模板，且哈希链完整
  const agentRes = await runAs<{ agent: { id: string } }>(ownerId, "agent.create", {
    handle: "tpl-bot",
    displayName: "模板维护助手",
    agentKind: "claude-code",
    trustLevel: 3,
    initialRelation: "editor",
  });
  const sess = await runAs<{ session: { id: string } }>(agentRes.agent.id, "session.create", {
    title: "清理旧模板测试",
  });
  await runAs(
    agentRes.agent.id,
    "collection.deleteTemplate",
    { collectionId: col.node.id, templateId: saved.template.id },
    sess.session.id,
  );
  const afterDel = await runAs<{ templates: unknown[] }>(ownerId, "collection.query", {
    collectionId: col.node.id,
  });
  assert.equal(afterDel.templates.length, 0);

  await runAs(ownerId, "session.undo", { sessionId: sess.session.id });
  const afterUndo = await runAs<{ templates: Array<{ id: string; name: string }> }>(
    ownerId,
    "collection.query",
    { collectionId: col.node.id },
  );
  assert.equal(afterUndo.templates.length, 1);
  assert.equal(afterUndo.templates[0]?.name, "线上故障排查单");

  const verifiedChain = await runAs<{ ok: boolean; checked: number }>(ownerId, "change.verify", {});
  assert.equal(verifiedChain.ok, true);
  assert.ok(verifiedChain.checked >= 6);
});
