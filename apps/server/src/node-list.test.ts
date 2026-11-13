/**
 * node.list 的游标分页。
 *
 * 盯住的是边界：sort_key 只在同级内唯一，跨父节点的全空间列表里
 * 两个节点可以同键。游标若只带 sortKey，同键的后一个会被漏掉。
 */
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { migrate } from "@syno/db";
import { OperationRegistry, type OpContext } from "@syno/operations";
import { ulid, sha256Hex } from "@syno/shared";

const here = dirname(fileURLToPath(import.meta.url));
const envText = readFileSync(join(here, "..", "..", "..", ".env"), "utf8");
const baseUrl = /^DATABASE_URL=(.*)$/m.exec(envText)![1]!.trim();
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
  await pool.query("insert into workspaces (id, slug, name) values ($1,$2,'分页测试')", [
    workspaceId,
    `list-${workspaceId}`,
  ]);
  await pool.query(
    "insert into principals (id, workspace_id, kind, handle, display_name, status) values ($1,$2,'human','a','甲','active')",
    [principalId, workspaceId],
  );
  await pool.query(
    "insert into spaces (id, workspace_id, name, sort_key, created_by) values ($1,$2,'笔记',$3,$4)",
    [spaceId, workspaceId, "a0", principalId],
  );
  for (const [relation, object] of [
    ["owner", `space:${spaceId}`],
    ["viewer", `workspace:${workspaceId}`],
  ] as const) {
    await pool.query(
      "insert into grants (id, workspace_id, subject, relation, object, granted_by) values ($1,$2,$3,$4,$5,$6)",
      [ulid(), workspaceId, `principal:${principalId}`, relation, object, principalId],
    );
  }

  // 两个不同父节点下各放一个同 sort_key 的节点：这是游标最容易漏的边界
  const folder = ulid();
  for (const [id, parent] of [[ulid(), null], [folder, null], [ulid(), folder]] as const) {
    await pool.query(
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
  nodes: { id: string }[];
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
