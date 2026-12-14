/**
 * N1：node.updateProps 与 node.duplicate 契约测试。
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
const TEST_DB = `syno_test_n1_props_${Date.now().toString(36)}`;
const adminUrl = baseUrl.replace(/\/[^/]+$/, "/postgres");
const dbUrl = baseUrl.replace(/\/[^/]+$/, `/${TEST_DB}`);

const admin = new pg.Client({ connectionString: adminUrl });
let pool: pg.Pool;
let registry: OperationRegistry;
let editorCtx: OpContext;
let viewerCtx: OpContext;
let docId: string;

before(async () => {
  await admin.connect();
  await admin.query(`create database ${TEST_DB}`);
  await migrate(dbUrl, () => {});
  pool = new pg.Pool({ connectionString: dbUrl });

  const workspaceId = ulid();
  const editorId = ulid();
  const viewerId = ulid();
  const spaceId = ulid();

  await queryFixture(pool, "insert into workspaces (id, slug, name) values ($1,$2,'N1 测试')", [
    workspaceId,
    `n1-${workspaceId}`,
  ]);
  await queryFixture(
    pool,
    "insert into principals (id, workspace_id, kind, handle, display_name, status) values ($1,$2,'human','ed','编辑者','active')",
    [editorId, workspaceId],
  );
  await queryFixture(
    pool,
    "insert into principals (id, workspace_id, kind, handle, display_name, status) values ($1,$2,'human','vw','只读者','active')",
    [viewerId, workspaceId],
  );
  await queryFixture(
    pool,
    "insert into spaces (id, workspace_id, name, sort_key, created_by) values ($1,$2,'默认空间',$3,$4)",
    [spaceId, workspaceId, "a0", editorId],
  );

  for (const [subject, relation, object] of [
    [`principal:${editorId}`, "owner", `space:${spaceId}`],
    [`principal:${editorId}`, "viewer", `workspace:${workspaceId}`],
    [`principal:${viewerId}`, "viewer", `space:${spaceId}`],
    [`principal:${viewerId}`, "viewer", `workspace:${workspaceId}`],
  ] as const) {
    await queryFixture(
      pool,
      "insert into grants (id, workspace_id, subject, relation, object, granted_by) values ($1,$2,$3,$4,$5,$6)",
      [ulid(), workspaceId, subject, relation, object, editorId],
    );
  }

  registry = new OperationRegistry();
  editorCtx = {
    principal: { id: editorId, workspace_id: workspaceId, kind: "human", status: "active" } as never,
    credentialId: null,
    sessionId: null,
    pool,
    traceId: ulid(),
    audit: { audited: false },
  };
  viewerCtx = {
    principal: { id: viewerId, workspace_id: workspaceId, kind: "human", status: "active" } as never,
    credentialId: null,
    sessionId: null,
    pool,
    traceId: ulid(),
    audit: { audited: false },
  };

  const created = (await registry.execute(
    "node.create",
    { spaceId, type: "doc", title: "排版样例页", props: { tag: "keep" } },
    editorCtx,
  )) as { node: { id: string } };
  docId = created.node.id;

  await registry.execute(
    "node.setBlocks",
    {
      nodeId: docId,
      blocks: [
        { type: "heading", attrs: { level: 1 }, content: [{ type: "text", text: "章节标题" }] },
        { type: "paragraph", content: [{ type: "text", text: "N1 副本正文内容验证" }] },
      ],
    },
    editorCtx,
  );
});

after(async () => {
  await pool?.end();
  await admin.query(`drop database if exists ${TEST_DB} with (force)`).catch(() => {});
  await admin.end();
});

test("node.updateProps 浅合并 JSONB、支持 null 删键并校验编辑权限", async () => {
  // 只读主体无权修改 props
  await assert.rejects(
    registry.execute(
      "node.updateProps",
      { nodeId: docId, props: { pageStyle: { font: "serif" } } },
      viewerCtx,
    ),
  );

  const res = (await registry.execute(
    "node.updateProps",
    {
      nodeId: docId,
      props: {
        pageStyle: { font: "serif", smallText: true, fullWidth: true, locked: true },
        extra: "hello",
      },
    },
    editorCtx,
  )) as { node: { id: string; props: Record<string, unknown>; updatedAt: string } };

  assert.equal(res.node.id, docId);
  assert.equal(res.node.props.tag, "keep");
  assert.equal(res.node.props.extra, "hello");
  assert.deepEqual(res.node.props.pageStyle, {
    font: "serif",
    smallText: true,
    fullWidth: true,
    locked: true,
  });
  assert.ok(typeof res.node.updatedAt === "string" && res.node.updatedAt.length > 0);

  // null 键删除
  const res2 = (await registry.execute(
    "node.updateProps",
    { nodeId: docId, props: { extra: null } },
    editorCtx,
  )) as { node: { props: Record<string, unknown> } };
  assert.equal("extra" in res2.node.props, false);
  assert.equal(res2.node.props.tag, "keep");
});

test("node.duplicate 复制同级节点、标题加（副本）、保留样式且副本不继承锁定、完整复制正文块树", async () => {
  const res = (await registry.execute("node.duplicate", { nodeId: docId }, editorCtx)) as {
    node: {
      id: string;
      title: string;
      spaceId: string;
      parentId: string | null;
      props: Record<string, unknown>;
    };
  };

  assert.notEqual(res.node.id, docId);
  assert.equal(res.node.title, "排版样例页（副本）");
  assert.equal(res.node.parentId, null);

  const dupStyle = res.node.props.pageStyle as Record<string, unknown>;
  assert.equal(dupStyle.font, "serif");
  assert.equal(dupStyle.smallText, true);
  assert.equal(dupStyle.fullWidth, true);
  assert.equal(dupStyle.locked, false);

  const got = (await registry.execute("node.get", { nodeId: res.node.id, includeDoc: true }, editorCtx)) as {
    node: unknown;
    doc: unknown;
    text: string;
  };
  assert.ok(got.text.includes("章节标题"));
  assert.ok(got.text.includes("N1 副本正文内容验证"));

  const changes = await queryFixture<{ op: string }>(
    pool,
    "select op from changes where node_id = $1",
    [res.node.id],
  );
  assert.deepEqual(changes.rows, [{ op: "node.duplicate" }]);
});
