/**
 * node.delete 的软删除。
 *
 * 盯住的是子孙：软删除不走外键级联，子节点若漏标 deleted_at，
 * 父节点没了它却还能被 node.get / 侧栏查到。
 */
import { queryFixture } from "./test-fixtures.js";
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { migrate } from "@syno/db";
import { OperationRegistry, type OpContext } from "@syno/operations";
import { ulid } from "@syno/shared";

const here = dirname(fileURLToPath(import.meta.url));
const envText = readFileSync(join(here, "..", "..", "..", ".env"), "utf8");
const baseUrl = /^DATABASE_URL=(.*)$/m.exec(envText)![1]!.trim();
const TEST_DB = `syno_test_delete_${Date.now().toString(36)}`;
const adminUrl = baseUrl.replace(/\/[^/]+$/, "/postgres");
const dbUrl = baseUrl.replace(/\/[^/]+$/, `/${TEST_DB}`);

const admin = new pg.Client({ connectionString: adminUrl });
let pool: pg.Pool;
let registry: OperationRegistry;
let ctx: OpContext;
const folder = ulid();
const child = ulid();
const sibling = ulid();

before(async () => {
  await admin.connect();
  await admin.query(`create database ${TEST_DB}`);
  await migrate(dbUrl, () => {});
  pool = new pg.Pool({ connectionString: dbUrl });

  const workspaceId = ulid();
  const principalId = ulid();
  const spaceId = ulid();
  await queryFixture(pool, "insert into workspaces (id, slug, name) values ($1,$2,'删除测试')", [
    workspaceId,
    `delete-${workspaceId}`,
  ]);
  await queryFixture(
    pool,
    "insert into principals (id, workspace_id, kind, handle, display_name, status) values ($1,$2,'human','a','甲','active')",
    [principalId, workspaceId],
  );
  await queryFixture(
    pool,
    "insert into spaces (id, workspace_id, name, sort_key, created_by) values ($1,$2,'笔记',$3,$4)",
    [spaceId, workspaceId, "a0", principalId],
  );
  for (const [relation, object] of [
    ["owner", `space:${spaceId}`],
    ["viewer", `workspace:${workspaceId}`],
  ] as const) {
    await queryFixture(
      pool,
      "insert into grants (id, workspace_id, subject, relation, object, granted_by) values ($1,$2,$3,$4,$5,$6)",
      [ulid(), workspaceId, `principal:${principalId}`, relation, object, principalId],
    );
  }

  for (const [id, parent, key] of [
    [folder, null, "a"],
    [child, folder, "a"],
    [sibling, null, "b"],
  ] as const) {
    await queryFixture(
      pool,
      `insert into nodes
        (id, workspace_id, space_id, parent_id, type, title, props, sort_key, created_by, updated_by)
       values ($1,$2,$3,$4,'doc',$5,'{}'::jsonb,$6,$7,$7)`,
      [id, workspaceId, spaceId, parent, `节点-${id.slice(-4)}`, key, principalId],
    );
  }

  registry = new OperationRegistry();
  ctx = {
    principal: { id: principalId, workspace_id: workspaceId, kind: "human", status: "active" } as never,
    credentialId: null,
    sessionId: null,
    pool,
    traceId: ulid(),
    audit: { audited: false },
  };
});

after(async () => {
  await pool?.end();
  await admin.query(`drop database if exists ${TEST_DB} with (force)`).catch(() => {});
  await admin.end();
});

test("删除父节点连带子孙一起软删除，兄弟节点不受影响，并留下审计", async () => {
  const res = (await registry.execute("node.delete", { nodeId: folder }, ctx)) as {
    deletedIds: string[];
    count: number;
  };
  assert.equal(res.count, 2);
  assert.deepEqual([...res.deletedIds].sort(), [folder, child].sort());

  const page = (await registry.execute("node.list", { limit: 50 }, ctx)) as { nodes: { id: string }[] };
  assert.deepEqual(
    page.nodes.map((n) => n.id),
    [sibling],
  );

  await assert.rejects(registry.execute("node.get", { nodeId: child }, ctx));

  const changes = await queryFixture<{ op: string; risk_class: number }>(
    pool,
    "select op, risk_class from changes where node_id = $1",
    [folder],
  );
  assert.deepEqual(changes.rows, [{ op: "node.delete", risk_class: 3 }]);

  // 行还在，只是标了 deleted_at：恢复不需要从备份找
  const rows = await queryFixture(pool, "select id from nodes where id = any($1) and deleted_at is not null", [
    [folder, child],
  ]);
  assert.equal(rows.rowCount, 2);
});

test("已删除的节点不能再删一次", async () => {
  await assert.rejects(registry.execute("node.delete", { nodeId: folder }, ctx));
});
