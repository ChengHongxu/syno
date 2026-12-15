/**
 * N3-A：node.move（精确同级排序/防循环/跨空间级联）、node.listTrash、node.restore（父节点已删自动提根）、
 * node.purge（彻底删除）以及公开分享页 icon / cover / toc 块 SSR 集成测试。
 */
import { queryFixture } from "./test-fixtures.js";
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { migrate, type PrincipalRow } from "@syno/db";
import { OperationRegistry, type OpContext, type TrashNodeView } from "@syno/operations";
import { ulid } from "@syno/shared";
import { buildServer } from "./http.js";
import type { Config } from "./config.js";

const here = dirname(fileURLToPath(import.meta.url));
const envText = readFileSync(join(here, "..", "..", "..", ".env"), "utf8");
const baseUrl = /^DATABASE_URL=(.*)$/m.exec(envText)![1]!.trim();
const TEST_DB = `syno_test_n3_nodes_${Date.now().toString(36)}`;
const adminUrl = baseUrl.replace(/\/[^/]+$/, "/postgres");
const dbUrl = baseUrl.replace(/\/[^/]+$/, `/${TEST_DB}`);

const admin = new pg.Client({ connectionString: adminUrl });
let pool: pg.Pool;
let registry: OperationRegistry;
let server: ReturnType<typeof buildServer>;

let workspaceId: string;
let spaceA: string;
let spaceB: string;
let editorId: string;
let limitedViewerId: string;

async function execAs<T = unknown>(
  principalId: string,
  op: string,
  input: Record<string, unknown>,
  actByPrincipalId?: string,
): Promise<T> {
  const { rows } = await queryFixture<PrincipalRow>(pool, "select * from principals where id = any($1::text[])", [
    actByPrincipalId ? [principalId, actByPrincipalId] : [principalId],
  ]);
  const ctx: OpContext = {
    principal: rows.find((row) => row.id === principalId)!,
    actByPrincipal: rows.find((row) => row.id === actByPrincipalId),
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

  const cfg: Config = {
    port: 0,
    databaseUrl: dbUrl,
    publicBaseUrl: "https://syno.example.com",
    mcpResource: "https://syno.example.com/mcp",
    collabPath: "/collab",
    collabDebounceMs: 2000,
    collabVerbose: false,
  };
  server = buildServer(cfg, pool, registry);

  workspaceId = ulid();
  spaceA = ulid();
  spaceB = ulid();
  editorId = ulid();
  limitedViewerId = ulid();

  await queryFixture(pool, "insert into workspaces (id, slug, name) values ($1,$2,'N3 测试工作区')", [
    workspaceId,
    `n3-${workspaceId.slice(-6).toLowerCase()}`,
  ]);
  await queryFixture(
    pool,
    `insert into principals (id, workspace_id, kind, handle, display_name, status)
     values ($1,$2,'human','ed','编辑者','active'),
            ($3,$2,'human','lv','受限只读','active')`,
    [editorId, workspaceId, limitedViewerId],
  );
  await queryFixture(
    pool,
    `insert into spaces (id, workspace_id, name, sort_key, created_by)
     values ($1,$2,'空间 A','a0',$4),
            ($3,$2,'空间 B','b0',$4)`,
    [spaceA, workspaceId, spaceB, editorId],
  );

  for (const [subject, relation, object] of [
    [`principal:${editorId}`, "owner", `space:${spaceA}`],
    [`principal:${editorId}`, "owner", `space:${spaceB}`],
    [`principal:${editorId}`, "viewer", `workspace:${workspaceId}`],
    [`principal:${limitedViewerId}`, "viewer", `space:${spaceB}`],
  ] as const) {
    await queryFixture(
      pool,
      "insert into grants (id, workspace_id, subject, relation, object, granted_by) values ($1,$2,$3,$4,$5,$6)",
      [ulid(), workspaceId, subject, relation, object, editorId],
    );
  }
});

after(async () => {
  await server?.app.close().catch(() => {});
  await pool?.end();
  await admin.query(`drop database if exists ${TEST_DB} with (force)`).catch(() => {});
  await admin.end();
});

async function listRootIds(spaceId: string): Promise<string[]> {
  const res = (await execAs<{ nodes: Array<{ id: string; parentId: string | null }> }>(
    editorId,
    "node.list",
    { spaceId, limit: 100 },
  ))!;
  return res.nodes.filter((n) => n.parentId === null).map((n) => n.id);
}

test("node.move 同级 beforeId / afterId 精确排序且无 sort_key 碰撞", async () => {
  const a = (await execAs<{ node: { id: string } }>(editorId, "node.create", { spaceId: spaceA, title: "页面 A" })).node.id;
  const b = (await execAs<{ node: { id: string } }>(editorId, "node.create", { spaceId: spaceA, title: "页面 B" })).node.id;
  const c = (await execAs<{ node: { id: string } }>(editorId, "node.create", { spaceId: spaceA, title: "页面 C" })).node.id;
  const d = (await execAs<{ node: { id: string } }>(editorId, "node.create", { spaceId: spaceA, title: "页面 D" })).node.id;

  assert.deepEqual(await listRootIds(spaceA), [a, b, c, d]);

  // 1. D 移到 B 之前 → [A, D, B, C]
  await execAs(editorId, "node.move", { nodeId: d, beforeId: b });
  assert.deepEqual(await listRootIds(spaceA), [a, d, b, c]);

  // 2. C 移到 A 之前（最前）→ [C, A, D, B]
  await execAs(editorId, "node.move", { nodeId: c, beforeId: a });
  assert.deepEqual(await listRootIds(spaceA), [c, a, d, b]);

  // 3. C 移到 D 之后 → [A, D, C, B]
  await execAs(editorId, "node.move", { nodeId: c, afterId: d });
  assert.deepEqual(await listRootIds(spaceA), [a, d, c, b]);

  // 4. A 移到 B 之后（末尾）→ [D, C, B, A]
  await execAs(editorId, "node.move", { nodeId: a, afterId: b });
  assert.deepEqual(await listRootIds(spaceA), [d, c, b, a]);

  // 5. 不传 beforeId / afterId 追加末尾：D 移到末尾 → [C, B, A, D]
  await execAs(editorId, "node.move", { nodeId: d });
  assert.deepEqual(await listRootIds(spaceA), [c, b, a, d]);

  // 校验所有同级节点 sort_key 互不重复
  const keyRes = await queryFixture<{ sort_key: string }>(
    pool,
    "select sort_key from nodes where id = any($1::text[])",
    [[a, b, c, d]],
  );
  assert.equal(new Set(keyRes.rows.map((r) => r.sort_key)).size, 4);

  // 同时传 beforeId 和 afterId 报错；锚点指向自身报错
  await assert.rejects(
    execAs(editorId, "node.move", { nodeId: d, beforeId: a, afterId: b }),
    /不能同时指定/,
  );
  await assert.rejects(
    execAs(editorId, "node.move", { nodeId: d, beforeId: d }),
    /不能相对于自身排序/,
  );
});

test("node.move Reparent 嵌套、递归防循环与跨空间级联更新子孙 space_id", async () => {
  const root = (await execAs<{ node: { id: string } }>(editorId, "node.create", { spaceId: spaceA, title: "父目录" })).node.id;
  const child = (await execAs<{ node: { id: string } }>(editorId, "node.create", { spaceId: spaceA, title: "子页面" })).node.id;
  const grand = (await execAs<{ node: { id: string } }>(editorId, "node.create", { spaceId: spaceA, title: "孙页面" })).node.id;

  // Reparent: root -> child -> grand
  const m1 = await execAs<{ node: { parentId: string | null } }>(editorId, "node.move", {
    nodeId: child,
    parentId: root,
  });
  assert.equal(m1.node.parentId, root);

  const m2 = await execAs<{ node: { parentId: string | null } }>(editorId, "node.move", {
    nodeId: grand,
    parentId: child,
  });
  assert.equal(m2.node.parentId, child);

  // 防循环：移动到自身 / 直接子节点 / 孙子节点均报错
  await assert.rejects(
    execAs(editorId, "node.move", { nodeId: root, parentId: root }),
    /不能将页面移动到自身或其子页面下/,
  );
  await assert.rejects(
    execAs(editorId, "node.move", { nodeId: root, parentId: child }),
    /不能将页面移动到自身或其子页面下/,
  );
  await assert.rejects(
    execAs(editorId, "node.move", { nodeId: root, parentId: grand }),
    /不能将页面移动到自身或其子页面下/,
  );

  // 跨空间移动：root 移到 spaceB，子孙的 space_id 一并级联更新
  const movedSpace = await execAs<{ node: { spaceId: string; parentId: string | null } }>(
    editorId,
    "node.move",
    { nodeId: root, spaceId: spaceB },
  );
  assert.equal(movedSpace.node.spaceId, spaceB);
  assert.equal(movedSpace.node.parentId, null);

  const subRes = await queryFixture<{ id: string; space_id: string }>(
    pool,
    "select id, space_id from nodes where id = any($1::text[])",
    [[root, child, grand]],
  );
  assert.equal(subRes.rows.length, 3);
  for (const r of subRes.rows) {
    assert.equal(r.space_id, spaceB, `节点 ${r.id} 应级联迁移到空间 B`);
  }
});

test("node.delete → node.listTrash（搜索与权限）→ node.restore（父节点仍在回收站时自动提根）", async () => {
  const folder = (await execAs<{ node: { id: string } }>(editorId, "node.create", { spaceId: spaceA, title: "季度计划总览" })).node.id;
  const sub = (await execAs<{ node: { id: string } }>(editorId, "node.create", {
    parentId: folder,
    title: "Q4 里程碑清单",
  })).node.id;
  const spaceBDoc = (await execAs<{ node: { id: string } }>(editorId, "node.create", {
    spaceId: spaceB,
    title: "空间 B 待删页",
  })).node.id;

  // 整棵子树移入回收站
  const delRes = await execAs<{ deletedIds: string[]; count: number }>(editorId, "node.delete", {
    nodeId: folder,
  });
  assert.equal(delRes.count, 2);
  await execAs(editorId, "node.delete", { nodeId: spaceBDoc });

  // node.listTrash 返回已软删除节点（含 deletedAt/updatedAt/spaceId/parentId）
  const allTrash = await execAs<{ nodes: TrashNodeView[] }>(editorId, "node.listTrash", {});
  const trashIds = allTrash.nodes.map((n) => n.id);
  assert.ok(trashIds.includes(folder));
  assert.ok(trashIds.includes(sub));
  assert.ok(trashIds.includes(spaceBDoc));
  const subTrash = allTrash.nodes.find((n) => n.id === sub)!;
  assert.equal(subTrash.parentId, folder);
  assert.ok(typeof subTrash.deletedAt === "string" && subTrash.deletedAt.length > 0);

  // 关键字搜索过滤
  const filtered = await execAs<{ nodes: TrashNodeView[] }>(editorId, "node.listTrash", {
    query: "里程碑",
  });
  assert.deepEqual(filtered.nodes.map((n) => n.id), [sub]);

  // 受限只读用户（仅有 spaceB 权限）看不到 spaceA 的回收站条目
  const limitedTrash = await execAs<{ nodes: TrashNodeView[] }>(limitedViewerId, "node.listTrash", {});
  assert.deepEqual(limitedTrash.nodes.map((n) => n.id), [spaceBDoc]);

  // 单独恢复子节点（此时父节点 folder 仍在回收站中）→ 自动提升为 spaceA 根级，parentId === null
  const restoredSub = await execAs<{
    node: { id: string; parentId: string | null; spaceId: string };
    nodeId: string;
    restoredIds: string[];
    count: number;
  }>(editorId, "node.restore", { nodeId: sub });
  assert.equal(restoredSub.node.id, sub);
  assert.equal(restoredSub.nodeId, sub);
  assert.equal(restoredSub.node.parentId, null);
  assert.equal(restoredSub.node.spaceId, spaceA);
  assert.deepEqual(restoredSub.restoredIds, [sub]);
  assert.equal(restoredSub.count, 1);

  // 恢复后立刻在 node.list 可见且不在回收站中
  const liveRoots = await listRootIds(spaceA);
  assert.ok(liveRoots.includes(sub));

  const remainingTrash = await execAs<{ nodes: TrashNodeView[] }>(editorId, "node.listTrash", {
    spaceId: spaceA,
  });
  assert.ok(remainingTrash.nodes.some((n) => n.id === folder));
  assert.ok(!remainingTrash.nodes.some((n) => n.id === sub));
});

test("node.purge：仅允许彻底删除回收站节点，级联硬删子孙并清理节点级授权", async () => {
  const liveDoc = (await execAs<{ node: { id: string } }>(editorId, "node.create", {
    spaceId: spaceA,
    title: "活跃文档不可直接 purge",
  })).node.id;

  // 未软删的节点禁止 purge
  await assert.rejects(
    execAs(editorId, "node.purge", { nodeId: liveDoc }),
    /只能彻底删除回收站中的节点/,
  );

  // 创建父子结构并挂一条节点级 grant
  const p = (await execAs<{ node: { id: string } }>(editorId, "node.create", {
    spaceId: spaceA,
    title: "待彻底销毁目录",
  })).node.id;
  const c = (await execAs<{ node: { id: string } }>(editorId, "node.create", {
    parentId: p,
    title: "待彻底销毁子页",
  })).node.id;
  await queryFixture(
    pool,
    "insert into grants (id, workspace_id, subject, relation, object, granted_by) values ($1,$2,$3,'viewer',$4,$5)",
    [ulid(), workspaceId, `principal:${limitedViewerId}`, `node:${c}`, editorId],
  );

  // 先软删，再彻底删除
  await execAs(editorId, "node.delete", { nodeId: p });
  const purged = await execAs<{ nodeId: string; purgedIds: string[]; count: number }>(
    editorId,
    "node.purge",
    { nodeId: p },
  );
  assert.equal(purged.nodeId, p);
  assert.equal(purged.count, 2);
  assert.deepEqual([...purged.purgedIds].sort(), [p, c].sort());

  // 回收站和数据库中均已彻底消失
  const trashAfter = await execAs<{ nodes: TrashNodeView[] }>(editorId, "node.listTrash", {
    spaceId: spaceA,
  });
  assert.ok(!trashAfter.nodes.some((n) => n.id === p || n.id === c));

  const dbCheck = await queryFixture(pool, "select id from nodes where id = any($1::text[])", [[p, c]]);
  assert.equal(dbCheck.rowCount, 0);

  const grantCheck = await queryFixture(pool, "select id from grants where object = $1", [`node:${c}`]);
  assert.equal(grantCheck.rowCount, 0);
});

test("公开分享页 SSR 渲染 node.props.icon、cover（含 /api/files 重写）与 toc 目录块", async () => {
  const coverFileId = ulid();
  const doc = (await execAs<{ node: { id: string } }>(editorId, "node.create", {
    spaceId: spaceA,
    title: "分享页目录与封面验收",
    props: {
      icon: "🧭",
      cover: { type: "image", value: `/api/files/${coverFileId}`, position: 35 },
    },
    blocks: [
      { type: "toc" },
      { type: "heading", props: { level: 1 }, text: "背景与目标" },
      { type: "paragraph", text: "第一段内容" },
      { type: "heading", props: { level: 2 }, text: "核心架构" },
    ],
  })).node.id;

  const createdShare = await execAs<{ share: { token: string } }>(editorId, "share.create", {
    targetType: "node",
    targetId: doc,
  });
  const token = createdShare.share.token;

  const res = await server.app.inject({ method: "GET", url: `/s/${token}` });
  assert.equal(res.statusCode, 200);
  const html = res.body;

  // 页面图标与封面（/api/files/<id> 已重写为 /s/<token>/files/<id>）
  assert.ok(html.includes("doc-page-icon"), "应渲染页面图标容器");
  assert.ok(html.includes("🧭"), "应渲染页面 emoji 图标");
  assert.ok(html.includes("doc-cover"), "应渲染封面容器");
  assert.ok(
    html.includes(`/s/${encodeURIComponent(token)}/files/${encodeURIComponent(coverFileId)}`),
    "封面图 /api/files/<id> 应重写为分享附件地址",
  );
  assert.ok(html.includes("object-position:50% 35%"), "应保留封面垂直位置");

  // toc 块自动汇总文档内所有 heading 并生成静态锚点链接，且不重复输出顶部自动目录
  assert.ok(html.includes("doc-toc-block"), "应渲染内联 toc 目录块");
  assert.ok(html.includes("背景与目标"));
  assert.ok(html.includes("核心架构"));
  assert.equal((html.match(/aria-label="目录"/g) ?? []).length, 1, "存在内联 toc 块时不应重复渲染顶部目录");
});

test("node.listTrash：真实 total、offset/limit 分页与 spaceId/query 筛选一致", async () => {
  const longBody = "片段".repeat(100);
  const createdA: string[] = [];
  for (let i = 1; i <= 5; i++) {
    const id = (await execAs<{ node: { id: string } }>(editorId, "node.create", {
      spaceId: spaceA,
      title: `分页回收站A-${i}`,
      blocks: [{ type: "paragraph", text: longBody }],
    })).node.id;
    await execAs(editorId, "node.delete", { nodeId: id });
    createdA.push(id);
  }
  const createdB: string[] = [];
  for (let i = 1; i <= 2; i++) {
    const id = (await execAs<{ node: { id: string } }>(editorId, "node.create", {
      spaceId: spaceB,
      title: `分页回收站B-${i}`,
      blocks: [
        { type: "paragraph", text: "可见首段" },
        { id: "RESTRICTED_TRASH_BLOCK", type: "paragraph", text: "受限正文" },
      ],
    })).node.id;
    if (i === 1) {
      await execAs(editorId, "blockAcl.upsert", {
        nodeId: id, blockId: "RESTRICTED_TRASH_BLOCK", subject: `principal:${limitedViewerId}`, effect: "deny_read",
      });
    }
    await execAs(editorId, "node.delete", { nodeId: id });
    createdB.push(id);
  }

  // 全空间关键字过滤 + 多页翻页
  const page1 = await execAs<{
    nodes: TrashNodeView[];
    total: number;
    offset: number;
    limit: number;
    hasMore: boolean;
  }>(editorId, "node.listTrash", { query: "分页回收站", limit: 3, offset: 0, includeExcerpt: true });
  assert.equal(page1.total, 7);
  assert.equal(page1.offset, 0);
  assert.equal(page1.limit, 3);
  assert.equal(page1.nodes.length, 3);
  assert.equal(page1.hasMore, true);
  assert.equal(page1.nodes.find((n) => n.id === createdB[0])?.excerpt, "可见首段 受限正文");
  assert.equal(page1.nodes.find((n) => n.spaceId === spaceA)?.excerpt, longBody.slice(0, 160));

  const page2 = await execAs<{
    nodes: TrashNodeView[];
    total: number;
    offset: number;
    limit: number;
    hasMore: boolean;
  }>(editorId, "node.listTrash", { query: "分页回收站", limit: 3, offset: 3, includeExcerpt: true });
  assert.equal(page2.total, 7);
  assert.equal(page2.offset, 3);
  assert.equal(page2.nodes.length, 3);
  assert.equal(page2.hasMore, true);
  assert.ok(page2.nodes.every((n) => n.excerpt === longBody.slice(0, 160)));

  const page3 = await execAs<{
    nodes: TrashNodeView[];
    total: number;
    offset: number;
    limit: number;
    hasMore: boolean;
  }>(editorId, "node.listTrash", { query: "分页回收站", limit: 3, offset: 6 });
  assert.equal(page3.total, 7);
  assert.equal(page3.offset, 6);
  assert.equal(page3.nodes.length, 1);
  assert.equal(page3.hasMore, false);
  assert.equal(page3.nodes[0]?.excerpt, undefined);

  const allPagedIds = [...page1.nodes, ...page2.nodes, ...page3.nodes].map((n) => n.id);
  assert.equal(new Set(allPagedIds).size, 7);
  assert.deepEqual([...allPagedIds].sort(), [...createdA, ...createdB].sort());

  // 叠加 spaceId 过滤后 total 应仅统计该空间匹配项
  const spaceAOnly = await execAs<{
    nodes: TrashNodeView[];
    total: number;
    hasMore: boolean;
  }>(editorId, "node.listTrash", { spaceId: spaceA, query: "分页回收站", limit: 2, offset: 0 });
  assert.equal(spaceAOnly.total, 5);
  assert.equal(spaceAOnly.nodes.length, 2);
  assert.equal(spaceAOnly.hasMore, true);

  // 只读成员只能看到有 viewer 权限的 spaceB 项
  const limitedPage = await execAs<{
    nodes: TrashNodeView[];
    total: number;
    hasMore: boolean;
  }>(limitedViewerId, "node.listTrash", { query: "分页回收站", limit: 10, offset: 0, includeExcerpt: true });
  assert.equal(limitedPage.total, 2);
  assert.equal(limitedPage.hasMore, false);
  assert.deepEqual(limitedPage.nodes.map((n) => n.id).sort(), [...createdB].sort());
  assert.equal(limitedPage.nodes.find((n) => n.id === createdB[0])?.excerpt, "");
  assert.equal(limitedPage.nodes.find((n) => n.id === createdB[1])?.excerpt, "可见首段 受限正文");

  const restrictedQuery = { spaceId: spaceB, query: "分页回收站B-1", includeExcerpt: true };
  const delegated = await execAs<{ nodes: TrashNodeView[] }>(editorId, "node.listTrash", restrictedQuery, limitedViewerId);
  assert.equal(delegated.nodes[0]?.excerpt, "");

  const ownerGrant = ulid();
  await queryFixture(pool, `insert into grants (id, workspace_id, subject, relation, object, granted_by)
    values ($1,$2,$3,'owner',$4,$5)`,
  [ownerGrant, workspaceId, `principal:${limitedViewerId}`, `node:${createdB[0]}`, editorId]);
  try {
    const promoted = await execAs<{ nodes: TrashNodeView[] }>(limitedViewerId, "node.listTrash", restrictedQuery);
    assert.equal(promoted.nodes[0]?.excerpt, "可见首段 受限正文");
  } finally {
    await queryFixture(pool, "delete from grants where id = $1", [ownerGrant]);
  }
});

test("node.emptyTrash：服务端批量清空（支持筛选/多页/子孙级联）并严格遵守 ACL 与 Agent L3 审批", async () => {
  // 1. 仅具备 viewer 权限的主体禁止清空回收站
  await assert.rejects(
    execAs(limitedViewerId, "node.emptyTrash", {}),
    /需要 editor 权限/,
  );

  // 2. 构造 spaceA（含父子目录 + 节点级授权）与 spaceB 的回收站数据
  const parentA = (await execAs<{ node: { id: string } }>(editorId, "node.create", {
    spaceId: spaceA,
    title: "清空测试-A父目录",
  })).node.id;
  const childA = (await execAs<{ node: { id: string } }>(editorId, "node.create", {
    parentId: parentA,
    title: "清空测试-A子页",
  })).node.id;
  const extraA = (await execAs<{ node: { id: string } }>(editorId, "node.create", {
    spaceId: spaceA,
    title: "清空测试-A独立页",
  })).node.id;
  const keepA = (await execAs<{ node: { id: string } }>(editorId, "node.create", {
    spaceId: spaceA,
    title: "保留测试-A独立页",
  })).node.id;
  const docB = (await execAs<{ node: { id: string } }>(editorId, "node.create", {
    spaceId: spaceB,
    title: "清空测试-B只读区",
  })).node.id;

  await queryFixture(
    pool,
    "insert into grants (id, workspace_id, subject, relation, object, granted_by) values ($1,$2,$3,'viewer',$4,$5)",
    [ulid(), workspaceId, `principal:${limitedViewerId}`, `node:${childA}`, editorId],
  );

  await execAs(editorId, "node.delete", { nodeId: parentA });
  await execAs(editorId, "node.delete", { nodeId: extraA });
  await execAs(editorId, "node.delete", { nodeId: keepA });
  await execAs(editorId, "node.delete", { nodeId: docB });

  // 3. 部分权限主体：spaceA 为 editor，spaceB 仅为 viewer
  const partialEditorId = ulid();
  await queryFixture(
    pool,
    `insert into principals (id, workspace_id, kind, handle, display_name, status)
     values ($1,$2,'human','pe','部分编辑者','active')`,
    [partialEditorId, workspaceId],
  );
  for (const [relation, object] of [
    ["editor", `space:${spaceA}`],
    ["viewer", `space:${spaceB}`],
  ] as const) {
    await queryFixture(
      pool,
      "insert into grants (id, workspace_id, subject, relation, object, granted_by) values ($1,$2,$3,$4,$5,$6)",
      [ulid(), workspaceId, `principal:${partialEditorId}`, relation, object, editorId],
    );
  }

  // 按 query 筛选清空：仅清空 spaceA 中匹配「清空测试」的节点，保留「保留测试」并跳过只读的 spaceB 节点
  const filteredEmpty = await execAs<{
    purgedCount: number;
    purgedIds: string[];
    skippedCount: number;
  }>(partialEditorId, "node.emptyTrash", { query: "清空测试" });
  assert.equal(filteredEmpty.purgedCount, 3);
  assert.deepEqual([...filteredEmpty.purgedIds].sort(), [parentA, childA, extraA].sort());
  assert.equal(filteredEmpty.skippedCount, 1);

  // 节点级授权已随清空一起清理
  const grantLeft = await queryFixture(pool, "select id from grants where object = $1", [`node:${childA}`]);
  assert.equal(grantLeft.rowCount, 0);

  // 未匹配的 keepA 与只读的 docB 必须完好保留在回收站
  const dbCheck = await queryFixture<{ id: string }>(
    pool,
    "select id from nodes where id = any($1::text[])",
    [[parentA, childA, extraA, keepA, docB]],
  );
  assert.deepEqual(dbCheck.rows.map((r) => r.id).sort(), [keepA, docB].sort());

  // 4. Agent 调用 node.emptyTrash 必须走 L3 审批提案，不可直接清空
  const agentId = ulid();
  await queryFixture(
    pool,
    `insert into principals (id, workspace_id, kind, handle, display_name, owner_id, status, trust_level)
     values ($1,$2,'agent','trash-bot','回收站助手',$3,'active',4)`,
    [agentId, workspaceId, editorId],
  );
  await queryFixture(
    pool,
    "insert into grants (id, workspace_id, subject, relation, object, granted_by) values ($1,$2,$3,'editor',$4,$5)",
    [ulid(), workspaceId, `principal:${agentId}`, `space:${spaceA}`, editorId],
  );
  const agentRes = await execAs<{ proposal?: { id: string; status: string; riskClass: number } }>(
    agentId,
    "node.emptyTrash",
    { spaceId: spaceA },
  );
  assert.equal(agentRes.proposal?.status, "pending_approval");
  assert.equal(agentRes.proposal?.riskClass, 3);
  const keepStillThere = await queryFixture(pool, "select id from nodes where id = $1", [keepA]);
  assert.equal(keepStillThere.rowCount, 1);

  // 5. 人类 owner 全量清空整个工作区回收站（跨空间、多条记录一次清空）
  const fullEmpty = await execAs<{
    purgedCount: number;
    purgedIds: string[];
    skippedCount: number;
  }>(editorId, "node.emptyTrash", {});
  assert.ok(fullEmpty.purgedCount >= 2);
  assert.equal(fullEmpty.skippedCount, 0);

  const trashAfterAll = await execAs<{ nodes: TrashNodeView[]; total: number; hasMore: boolean }>(
    editorId,
    "node.listTrash",
    {},
  );
  assert.equal(trashAfterAll.total, 0);
  assert.equal(trashAfterAll.nodes.length, 0);
  assert.equal(trashAfterAll.hasMore, false);
});
