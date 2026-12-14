/**
 * 落库管线的集成测试。连真实 Postgres，自己建隔离的 workspace/space/principal/node，
 * 跑完删掉——不依赖 bootstrap 生成的开发数据。
 */
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { ulid } from "@syno/shared";
import { migrate, withSystemClient } from "@syno/db";
import { getSchema } from "@syno/editor";
import { normalizeTree } from "@syno/blocks";
import { OperationRegistry } from "@syno/operations";
import { treeToYDoc } from "@syno/editor";
import { CollabStore } from "./engine.js";
import { persistDocument } from "./persist.js";

const here = dirname(fileURLToPath(import.meta.url));
const rootEnv = readFileSync(join(here, "..", "..", "..", ".env"), "utf8");
const baseUrl = /^DATABASE_URL=(.*)$/m.exec(rootEnv)?.[1]?.trim();
if (!baseUrl) throw new Error("测试需要根目录 .env 里的 DATABASE_URL");

const TEST_DB = "syno_test_sync";
const admin = new pg.Client({ connectionString: baseUrl.replace(/\/[^/]+$/, "/postgres") });
let pool: pg.Pool;
let registry: OperationRegistry;
let workspaceId: string;
let spaceId: string;
let humanId: string;
let credentialId: string;

before(async () => {
  await admin.connect();
  // 每次从干净的库开始：迁移文件里有不带 if not exists 的建表（0003），
  // 复用上一轮失败留下的库会在第一条就炸，而且看不出真正的失败原因
  await admin.query(`drop database if exists ${TEST_DB} with (force)`);
  await admin.query(`create database ${TEST_DB}`);
  const databaseUrl = baseUrl.replace(/\/[^/]+$/, `/${TEST_DB}`);
  await migrate(databaseUrl, () => {});
  pool = new pg.Pool({ connectionString: databaseUrl });

  workspaceId = ulid();
  spaceId = ulid();
  humanId = ulid();
  await withSystemClient(pool, async (c) => {
    await c.query("insert into workspaces (id, slug, name) values ($1,$2,$3)", [
      workspaceId,
      `test-${workspaceId}`,
      "测试空间",
    ]);
    await c.query("insert into principals (id, workspace_id, kind, handle, display_name) values ($1,$2,'human',$3,$3)", [
      humanId,
      workspaceId,
      "tester",
    ]);
    await c.query("insert into spaces (id, workspace_id, name, sort_key, created_by) values ($1,$2,'测试',$3,$4)", [
      spaceId,
      workspaceId,
      "a0",
      humanId,
    ]);
    await c.query(
      "insert into grants (id, workspace_id, subject, relation, object, granted_by) values ($1,$2,$3,'owner',$4,$5)",
      [ulid(), workspaceId, `principal:${humanId}`, `space:${spaceId}`, humanId],
    );
    // 工作空间级操作（change.list / change.verify）需要 workspace 上的 viewer
    await c.query(
      "insert into grants (id, workspace_id, subject, relation, object, granted_by) values ($1,$2,$3,'viewer',$4,$5)",
      [ulid(), workspaceId, `principal:${humanId}`, `workspace:${workspaceId}`, humanId],
    );
    credentialId = ulid();
    await c.query("insert into credentials (id, principal_id, kind, token_hash) values ($1,$2,'pat',$1)", [credentialId, humanId]);
  });
  registry = new OperationRegistry();
});

after(async () => {
  try {
    await pool?.end();
    if (pool) await admin.query(`drop database if exists ${TEST_DB} with (force)`);
  } finally {
    await admin.end();
  }
});

async function makeDoc(title: string, text: string): Promise<{ nodeId: string; ydoc: ReturnType<typeof treeToYDoc> }> {
  const ctx = {
    principal: { id: humanId, workspace_id: workspaceId, kind: "human", status: "active" } as never,
    credentialId: null,
    sessionId: null,
    pool,
    traceId: ulid(),
    audit: { audited: false },
  };
  const out = (await registry.execute("node.create", { spaceId, title, blocks: [{ type: "paragraph", text }] }, ctx)) as {
    node: { id: string };
  };
  const loaded = (await registry.execute("node.get", { nodeId: out.node.id }, ctx)) as {
    doc: import("@syno/blocks").BlockTree;
  };
  // 从已存块树出发构造协作态：块 ID 必须来自存储，否则任何往返都会被判成删旧+加新
  return { nodeId: out.node.id, ydoc: treeToYDoc(loaded.doc, getSchema()) };
}

const principal = () =>
  ({ id: humanId, workspace_id: workspaceId, kind: "human", status: "active" }) as never;

test("改变协作态 → 落库 → changes 里出现一条带块的 node.setBlocks", async () => {
  const title = `协作-${ulid()}`;
  const { nodeId } = await makeDoc(title, "初始内容");

  // 模拟一次协作编辑：整篇换掉
  const schema = getSchema();
  const edited = treeToYDoc(
    normalizeTree(
      [
        { type: "heading", props: { level: 2 }, text: "改过的标题" },
        { type: "paragraph", text: "协作写入的正文" },
      ],
      humanId,
    ),
    schema,
  );

  const r = await persistDocument(
    { pool, registry, schema },
    { nodeId, ydoc: edited, principal: principal(), credentialId, rationale: "测试落库" },
  );
  assert.ok(r, "应产生一次写入");
  assert.equal(r!.after, 2);
  assert.ok(r!.added >= 1);

  const recent = await registry.execute(
    "change.list",
    { limit: 10 },
    { principal: principal(), credentialId: null, sessionId: null, pool, traceId: ulid(), audit: { audited: false } },
  );
  const found = (recent as { changes: { op: string; payload: { rationale?: string } }[] }).changes.find(
    (c) => c.op === "node.setBlocks" && c.payload.rationale === "测试落库",
  );
  assert.ok(found, "审计里应有这次落库");
});

test("协作态与已存块树一致 → 不写入（空 diff 不产生审计噪音）", async () => {
  const { nodeId, ydoc } = await makeDoc(`不变-${ulid()}`, "稳定内容");
  const schema = getSchema();

  // ydoc 是从存储里的块树构造的：ID 相同、内容相同，投影回来应逐块相等
  const first = await persistDocument({ pool, registry, schema }, { nodeId, ydoc, principal: principal(), credentialId });
  assert.equal(first, null, "未改动时不应写入");

  const again = await persistDocument({ pool, registry, schema }, { nodeId, ydoc, principal: principal(), credentialId });
  assert.equal(again, null, "重复落库仍然不写");
});

test("协作态为空 → 拒绝覆盖已有正文", async () => {
  const { nodeId } = await makeDoc(`非空-${ulid()}`, "不能被清空");
  const schema = getSchema();
  const Y = await import("yjs");
  await assert.rejects(
    () => persistDocument({ pool, registry, schema }, { nodeId, ydoc: new Y.Doc(), principal: principal() }),
    /拒绝用空文档覆盖/,
  );
});

test("CollabStore：并发写入不会丢增量", async () => {
  const { nodeId } = await makeDoc(`并发-${ulid()}`, "x");
  const store = new CollabStore(pool);
  const Y = await import("yjs");
  const a = new Y.Doc();
  const b = new Y.Doc();
  Y.applyUpdate(a, Y.encodeStateAsUpdate(b));
  a.getText("t").insert(0, "甲");
  b.getText("t").insert(0, "乙");
  await store.store(workspaceId, nodeId, Y.encodeStateAsUpdate(a), humanId, null);
  await store.store(workspaceId, nodeId, Y.encodeStateAsUpdate(b), humanId, null);
  const merged = await store.load(workspaceId, nodeId);
  assert.ok(merged);
  const doc = new Y.Doc();
  Y.applyUpdate(doc, merged!);
  assert.equal(doc.getText("t").toString().length, 2, "两边的增量都应保留");
});
