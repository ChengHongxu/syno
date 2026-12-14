/**
 * node.list 的游标分页。
 *
 * 盯住的是边界：sort_key 只在同级内唯一，跨父节点的全空间列表里
 * 两个节点可以同键。游标若只带 sortKey，同键的后一个会被漏掉。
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
const baseUrl = process.env.DATABASE_URL ?? /^DATABASE_URL=(.*)$/m.exec(
  readFileSync(join(here, "..", "..", "..", ".env"), "utf8"),
)![1]!.trim();
const TEST_DB = `syno_test_list_${Date.now().toString(36)}`;
const adminUrl = baseUrl.replace(/\/[^/]+$/, "/postgres");
const dbUrl = baseUrl.replace(/\/[^/]+$/, `/${TEST_DB}`);

const admin = new pg.Client({ connectionString: adminUrl });
let pool: pg.Pool;
let registry: OperationRegistry;
let ctx: OpContext;

before(async () => {
  await admin.connect();
  await admin.query(`create database ${TEST_DB}`);
  await migrate(dbUrl, () => {});
  pool = new pg.Pool({ connectionString: dbUrl });

  const workspaceId = ulid();
  const principalId = ulid();
  const spaceId = ulid();
  await queryFixture(pool, "insert into workspaces (id, slug, name) values ($1,$2,'分页测试')", [
    workspaceId,
    `list-${workspaceId}`,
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

  // 两个不同父节点下各放一个同 sort_key 的节点：这是游标最容易漏的边界
  const folder = ulid();
  for (const [id, parent] of [[ulid(), null], [folder, null], [ulid(), folder]] as const) {
    await queryFixture(
      pool,
      `insert into nodes
        (id, workspace_id, space_id, parent_id, type, title, props, sort_key, created_by, updated_by)
       values ($1,$2,$3,$4,'doc',$5,'{}'::jsonb,'m',$6,$6)`,
      [id, workspaceId, spaceId, parent, `同键-${id.slice(-4)}`, principalId],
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

interface Page {
  nodes: { id: string; excerpt?: string }[];
  nextCursor: { sortKey: string; id: string } | null;
}

test("逐页翻完得到全部节点，同 sort_key 的节点一个不漏", async () => {
  const seen: string[] = [];
  let after: Page["nextCursor"] = null;
  for (let i = 0; i < 10; i++) {
    const page = (await registry.execute("node.list", { limit: 1, ...(after ? { after } : {}) }, ctx)) as Page;
    assert.equal(page.nodes.length, i < 2 ? 1 : page.nodes.length);
    seen.push(...page.nodes.map((n) => n.id));
    after = page.nextCursor;
    if (!after) break;
  }
  assert.equal(seen.length, 3, `漏了节点：${seen.length}`);
  assert.equal(new Set(seen).size, 3, "游标重复返回了同一节点");
  assert.equal(after, null);
});

test("不带游标时第一页仍是 sort_key 顺序的开头", async () => {
  const page = (await registry.execute("node.list", { limit: 2 }, ctx)) as Page;
  assert.equal(page.nodes.length, 2);
  assert.ok(page.nextCursor, "排满的一页必须给出下一页起点");
});

test("最近更新按时间和节点 ID 倒序返回摘要，忽略目录游标", async () => {
  const { rows } = await queryFixture<{ id: string; space_id: string }>(pool, "select id, space_id from nodes order by id");
  const [first, second, third] = rows;
  assert.ok(first && second && third);
  await queryFixture(
    pool,
    "update nodes set updated_at = case when id = $1 then '2026-01-01'::timestamptz else '2026-02-01'::timestamptz end, plain_text = id",
    [first.id],
  );

  const page = await registry.execute("node.list", {
    limit: 2,
    sortBy: "updatedAt",
    includeExcerpt: true,
    after: { sortKey: "z", id: "past-all-nodes" },
  }, ctx) as Page;
  assert.deepEqual(page.nodes.map(({ id, excerpt }) => [id, excerpt]), [[third.id, third.id], [second.id, second.id]]);
  assert.equal(page.nextCursor, null);

  const viewerId = ulid();
  const { workspace_id: workspaceId, id: ownerId } = ctx.principal;
  await queryFixture(
    pool,
    "insert into principals (id, workspace_id, kind, handle, display_name, status) values ($1,$2,'human','reader','读者','active')",
    [viewerId, workspaceId],
  );
  await queryFixture(
    pool,
    "insert into grants (id, workspace_id, subject, relation, object, granted_by) values ($1,$2,$3,'viewer',$4,$5)",
    [ulid(), workspaceId, `principal:${viewerId}`, `space:${third.space_id}`, ownerId],
  );
  await queryFixture(
    pool,
    "insert into block_acl (id, workspace_id, node_id, block_id, subject, effect, created_by) values ($1,$2,$3,$4,$5,'deny_read',$6)",
    [ulid(), workspaceId, third.id, ulid(), `principal:${viewerId}`, ownerId],
  );
  const scopedPage = await registry.execute("node.list", {
    spaceId: third.space_id,
    limit: 2,
    sortBy: "updatedAt",
    includeExcerpt: true,
  }, { ...ctx, principal: { ...ctx.principal, id: viewerId } }) as Page;
  assert.deepEqual(scopedPage.nodes.map(({ id, excerpt }) => [id, excerpt]), [[third.id, ""], [second.id, second.id]]);
  assert.equal(scopedPage.nextCursor, null);
});
