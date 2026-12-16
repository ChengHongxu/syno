/**
 * Phase 3 Wave 3A-1 端到端集成测试：
 * 1. Cross-Vault `node.query`（Syno Bases 属性/标签/审阅状态/关联节点/全文过滤、ACL 隔离、block_acl 脱敏与游标分页）
 * 2. `node.graph`（工作区/中心节点知识图谱 + ACL 隔离 + block_acl deny_read 块边过滤）
 * 3. Declarative Automations（automation.create/update/delete/list/run/listRuns + set_prop / dispatch_agent + evaluateAutomationsForOutboxEvent 防环）
 * 4. Workspace Page Templates（renderTemplateVariables + template.create/update/delete/list/instantiate 变量插值）
 * 5. Custom Prompt Library + MCP 动态聚合（prompt.create/render + MCP capabilities + prompts/list + prompts/get）
 * 6. MCP Apps SEP-1865（mcpApp.register SSRF/ui:// 校验 + mcpApp.fetchUi builtin/remote+CSP + mcpApp.invokeOp 白名单与 userConfirmed 门禁）
 * 7. Appearance Prefs（appearance.get/update + CSS 注入拦截 + 有效令牌与快捷键持久化）
 * 8. Extensible OperationRegistry（register / unregister / use middleware 与 MCP 工具缓存失效）
 */
import { queryFixture } from "./test-fixtures.js";
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import { Readable } from "node:stream";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { z } from "zod";
import { migrate, type PrincipalRow } from "@syno/db";
import {
  OperationRegistry,
  defineOp,
  evaluateAutomationsForOutboxEvent,
  renderTemplateVariables,
  type OpContext,
} from "@syno/operations";
import { AppError, ulid } from "@syno/shared";
import { mintToken } from "./auth.js";
import type { Config } from "./config.js";
import { buildServer } from "./http.js";
import { createWorker } from "./worker.js";

const here = dirname(fileURLToPath(import.meta.url));
const envText = readFileSync(join(here, "..", "..", "..", ".env"), "utf8");
const baseDbUrl = /^DATABASE_URL=(.*)$/m.exec(envText)![1]!.trim();
const adminDbUrl = baseDbUrl.replace(/\/[^/]+$/, "/postgres");
const TEST_DB = `syno_test_p3_ext_${Date.now().toString(36)}`;
const testDbUrl = baseDbUrl.replace(/\/[^/]+$/, `/${TEST_DB}`);

const admin = new pg.Client({ connectionString: adminDbUrl });
let pool!: pg.Pool;
let registry!: OperationRegistry;
let server!: ReturnType<typeof buildServer>;
let httpBaseUrl = "";

const wsId = ulid();
const ownerId = ulid();
const agentId = ulid();
const spacePublicId = ulid();
const spacePrivateId = ulid();

let ownerToken = "";
let agentToken = "";
let ownerRow!: PrincipalRow;
let agentRow!: PrincipalRow;

let docAlphaId = "";
let docBetaId = "";
let docGammaId = "";
let docSecretId = "";

function makeCtx(principal: PrincipalRow): OpContext {
  return {
    principal,
    credentialId: null,
    sessionId: null,
    pool,
    traceId: ulid(),
    audit: { audited: false },
  };
}

async function callMcp<T = unknown>(
  body: unknown,
  opts?: { token?: string },
): Promise<{ status: number; json: T | null }> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (opts?.token) headers.authorization = `Bearer ${opts.token}`;
  const res = await fetch(`${httpBaseUrl}/mcp`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, json: text ? (JSON.parse(text) as T) : null };
}

before(async () => {
  await admin.connect();
  await admin.query(`create database ${TEST_DB}`);
  await migrate(testDbUrl, () => {});
  pool = new pg.Pool({ connectionString: testDbUrl });
  registry = new OperationRegistry();

  await queryFixture(pool, "insert into workspaces (id, slug, name) values ($1, $2, $3)", [
    wsId,
    "p3-ext-ws",
    "Phase 3 扩展生态测试空间",
  ]);
  await queryFixture(
    pool,
    `insert into principals (id, workspace_id, kind, handle, display_name, status)
     values ($1, $2, 'human', 'owner', '工作区管理员', 'active')`,
    [ownerId, wsId],
  );
  await queryFixture(
    pool,
    `insert into principals (id, workspace_id, kind, handle, display_name, owner_id, trust_level, status)
     values ($1, $2, 'agent', 'helper-bot', '研发助手', $3, 1, 'active')`,
    [agentId, wsId, ownerId],
  );
  await queryFixture(
    pool,
    `insert into spaces (id, workspace_id, name, sort_key, created_by)
     values ($1, $2, '公开研发区', 'a0', $4),
            ($3, $2, '机密高管区', 'a1', $4)`,
    [spacePublicId, wsId, spacePrivateId, ownerId],
  );
  await queryFixture(
    pool,
    `insert into grants (id, workspace_id, subject, relation, object, granted_by)
     values ($1, $2, $3, 'owner', $4, $5),
            ($6, $2, $7, 'editor', $8, $5)`,
    [
      ulid(),
      wsId,
      `principal:${ownerId}`,
      `workspace:${wsId}`,
      ownerId,
      ulid(),
      `principal:${agentId}`,
      `space:${spacePublicId}`,
    ],
  );

  const mOwner = mintToken();
  const mAgent = mintToken();
  ownerToken = mOwner.token;
  agentToken = mAgent.token;

  await queryFixture(
    pool,
    `insert into credentials (id, principal_id, kind, label, token_hash)
     values ($1, $2, 'pat', 'owner', $3),
            ($4, $5, 'pat', 'agent', $6)`,
    [ulid(), ownerId, mOwner.hash, ulid(), agentId, mAgent.hash],
  );

  ownerRow = (await queryFixture<PrincipalRow>(pool, "select * from principals where id = $1", [ownerId])).rows[0]!;
  agentRow = (await queryFixture<PrincipalRow>(pool, "select * from principals where id = $1", [agentId])).rows[0]!;

  const cfg: Config = {
    port: 0,
    databaseUrl: testDbUrl,
    publicBaseUrl: "http://127.0.0.1:0",
    mcpResource: "http://127.0.0.1:0/mcp",
    collabPath: "/collab",
    collabDebounceMs: 2000,
    collabVerbose: false,
  };
  server = buildServer(cfg, pool, registry, { embeddingProvider: null });
  httpBaseUrl = await server.app.listen({ port: 0, host: "127.0.0.1" });

  // 准备跨空间测试文档与双向链接
  docBetaId = (
    (await registry.execute(
      "node.create",
      {
        spaceId: spacePublicId,
        type: "doc",
        title: "Beta 服务架构",
        props: { status: "active", priority: 2, tags: ["backend", "infra"], summary: "core api" },
        blocks: [{ id: "BLK_BETA_1", type: "paragraph", text: "Beta 提供核心检索接口。" }],
      },
      makeCtx(ownerRow),
    )) as { node: { id: string } }
  ).node.id;

  docGammaId = (
    (await registry.execute(
      "node.create",
      {
        spaceId: spacePublicId,
        type: "doc",
        title: "Gamma 隐秘关联页",
        props: { status: "draft", priority: 5, tags: ["infra"] },
        blocks: [{ id: "BLK_GAMMA_1", type: "paragraph", text: "Gamma 仅由受保护块链接。" }],
      },
      makeCtx(ownerRow),
    )) as { node: { id: string } }
  ).node.id;

  docAlphaId = (
    (await registry.execute(
      "node.create",
      {
        spaceId: spacePublicId,
        type: "doc",
        title: "Alpha 设计评审",
        props: { status: "active", priority: 10, tags: ["backend", "review"], ownerName: "Alice" },
        blocks: [
          {
            id: "BLK_ALPHA_PUBLIC",
            type: "paragraph",
            content: [
              { type: "text", text: "公开摘要：依赖 " },
              {
                type: "text",
                text: "Beta 服务架构",
                marks: [{ type: "link", attrs: { href: `/p/${docBetaId}` } }],
              },
            ],
          },
          {
            id: "BLK_ALPHA_SECRET",
            type: "paragraph",
            content: [
              { type: "text", text: "机密薪资预算 SECRET_BUDGET_999 关联 " },
              {
                type: "text",
                text: "Gamma 隐秘关联页",
                marks: [{ type: "link", attrs: { href: `/p/${docGammaId}` } }],
              },
            ],
          },
        ],
      },
      makeCtx(ownerRow),
    )) as { node: { id: string } }
  ).node.id;

  await registry.execute(
    "node.setReviewState",
    { nodeId: docAlphaId, reviewState: "verified" },
    makeCtx(ownerRow),
  );

  // 对 BLK_ALPHA_SECRET 加 agent:* deny_read 块级例外
  await registry.execute(
    "blockAcl.upsert",
    {
      nodeId: docAlphaId,
      blockId: "BLK_ALPHA_SECRET",
      subject: "agent:*",
      effect: "deny_read",
      note: "禁止 Agent 读取机密块与其中引用",
    },
    makeCtx(ownerRow),
  );

  // 私有空间文档
  docSecretId = (
    (await registry.execute(
      "node.create",
      {
        spaceId: spacePrivateId,
        type: "doc",
        title: "年度并购机密备忘",
        props: { status: "active", priority: 99, tags: ["backend", "confidential"] },
        blocks: [{ id: "BLK_SEC_1", type: "paragraph", text: "高度机密，仅限管理员可见。" }],
      },
      makeCtx(ownerRow),
    )) as { node: { id: string } }
  ).node.id;
});

after(async () => {
  await server.app.close();
  await pool.end();
  await admin.query(
    `select pg_terminate_backend(pid) from pg_stat_activity where datname = $1 and pid <> pg_backend_pid()`,
    [TEST_DB],
  );
  await admin.query(`drop database if exists ${TEST_DB}`);
  await admin.end();
});

test("1. node.query 支持跨空间属性/标签/审阅状态/关联/分页过滤，且严格执行 ACL 与 block_acl 脱敏", async () => {
  // 管理员跨空间按 tag=backend + priority > 1 查询，应命中 Alpha / Beta / Secret 三篇
  const ownerRes = (await registry.execute(
    "node.query",
    {
      tag: "backend",
      propFilters: [
        { key: "status", op: "eq", value: "active" },
        { key: "priority", op: "gt", value: 1 },
      ],
      sortBy: "title",
      sortDir: "asc",
    },
    makeCtx(ownerRow),
  )) as {
    items: Array<{ id: string; spaceName: string; title: string; epistemicTier: string; excerpt: string }>;
    total: number;
    nextCursor: string | null;
  };
  assert.equal(ownerRes.total, 3);
  assert.deepEqual(
    ownerRes.items.map((i) => i.id).sort(),
    [docAlphaId, docBetaId, docSecretId].sort(),
  );
  assert.equal(ownerRes.nextCursor, null);

  // Agent 仅有公开研发区权限：不得看到私有空间 docSecretId，且 Alpha excerpt 中不得泄漏 SECRET_BUDGET_999
  const agentRes = (await registry.execute(
    "node.query",
    {
      tag: "backend",
      propFilters: [{ key: "status", op: "eq", value: "active" }],
    },
    makeCtx(agentRow),
  )) as {
    items: Array<{ id: string; excerpt: string; reviewState: string }>;
    total: number;
  };
  assert.equal(agentRes.total, 2);
  assert.ok(!agentRes.items.some((i) => i.id === docSecretId));
  const alphaItem = agentRes.items.find((i) => i.id === docAlphaId);
  assert.ok(alphaItem);
  assert.equal(alphaItem.reviewState, "verified");
  assert.ok(!alphaItem.excerpt.includes("SECRET_BUDGET_999"), "deny_read 块内容不得泄漏到 excerpt");
  assert.ok(alphaItem.excerpt.includes("公开摘要"));

  // Agent 用 text 探测 deny_read 块中的机密词元必须返回 0 命中（无布尔侧信道）
  const probeRes = (await registry.execute(
    "node.query",
    { text: "SECRET_BUDGET_999" },
    makeCtx(agentRow),
  )) as { items: unknown[]; total: number };
  assert.equal(probeRes.items.length, 0);

  // reviewStates + propFilters(exists/contains)
  const verifiedRes = (await registry.execute(
    "node.query",
    {
      reviewStates: ["verified"],
      propFilters: [
        { key: "ownerName", op: "exists" },
        { key: "tags", op: "contains", value: "rev" },
      ],
    },
    makeCtx(agentRow),
  )) as { items: Array<{ id: string }> };
  assert.deepEqual(
    verifiedRes.items.map((i) => i.id),
    [docAlphaId],
  );

  // linkedToNodeId：Beta 与 Alpha 经公开块互联；Gamma 仅经 deny_read 块与 Alpha 互联，对 Agent 不可见
  const linkedBeta = (await registry.execute(
    "node.query",
    { linkedToNodeId: docBetaId },
    makeCtx(agentRow),
  )) as { items: Array<{ id: string }> };
  assert.deepEqual(
    linkedBeta.items.map((i) => i.id),
    [docAlphaId],
  );

  const linkedGammaForAgent = (await registry.execute(
    "node.query",
    { linkedToNodeId: docGammaId },
    makeCtx(agentRow),
  )) as { items: Array<{ id: string }> };
  assert.equal(linkedGammaForAgent.items.length, 0, "仅通过 deny_read 块建立的关联不得对 Agent 暴露");

  // 游标分页（limit=2 覆盖全部 4 篇管理员可见文档，无重复无遗漏）
  const page1 = (await registry.execute(
    "node.query",
    { sortBy: "title", sortDir: "asc", limit: 2 },
    makeCtx(ownerRow),
  )) as { items: Array<{ id: string }>; total: number; nextCursor: string | null };
  assert.equal(page1.total, 4);
  assert.equal(page1.items.length, 2);
  assert.ok(page1.nextCursor);

  const page2 = (await registry.execute(
    "node.query",
    { sortBy: "title", sortDir: "asc", limit: 2, cursor: page1.nextCursor! },
    makeCtx(ownerRow),
  )) as { items: Array<{ id: string }>; total: number; nextCursor: string | null };
  assert.equal(page2.items.length, 2);
  assert.equal(page2.nextCursor, null);
  const allPagedIds = new Set([...page1.items.map((i) => i.id), ...page2.items.map((i) => i.id)]);
  assert.equal(allPagedIds.size, 4);
});

test("2. node.graph 返回 ACL 过滤后的图谱节点与边，并剔除源自 deny_read 块的边", async () => {
  // 管理员（owner）看到 Alpha -> Beta 和 Alpha -> Gamma 两条边
  const ownerGraph = (await registry.execute(
    "node.graph",
    { centerNodeId: docAlphaId, depth: 2 },
    makeCtx(ownerRow),
  )) as {
    nodes: Array<{ id: string; degree: number }>;
    edges: Array<{ srcNode: string; dstNode: string; kind: string }>;
  };
  assert.ok(ownerGraph.edges.some((e) => e.srcNode === docAlphaId && e.dstNode === docBetaId));
  assert.ok(ownerGraph.edges.some((e) => e.srcNode === docAlphaId && e.dstNode === docGammaId));
  const ownerAlpha = ownerGraph.nodes.find((n) => n.id === docAlphaId);
  assert.equal(ownerAlpha?.degree, 2);

  // Agent 查以 Alpha 为中心的图谱：能看到 Alpha -> Beta，但绝不能看到源自 deny_read 块的 Alpha -> Gamma 边及 Gamma 节点
  const agentCenterGraph = (await registry.execute(
    "node.graph",
    { centerNodeId: docAlphaId, depth: 2 },
    makeCtx(agentRow),
  )) as {
    nodes: Array<{ id: string; degree: number }>;
    edges: Array<{ srcNode: string; dstNode: string; kind: string }>;
  };
  assert.ok(agentCenterGraph.edges.some((e) => e.srcNode === docAlphaId && e.dstNode === docBetaId));
  assert.ok(!agentCenterGraph.edges.some((e) => e.dstNode === docGammaId), "deny_read 块发出的边必须被过滤");
  assert.ok(!agentCenterGraph.nodes.some((n) => n.id === docGammaId), "仅经 deny_read 块可达的节点不得进入中心图谱");

  // Agent 查全空间图谱：不包含私有空间文档，且不包含 Alpha -> Gamma 边
  const agentFullGraph = (await registry.execute(
    "node.graph",
    {},
    makeCtx(agentRow),
  )) as {
    nodes: Array<{ id: string }>;
    edges: Array<{ srcNode: string; dstNode: string }>;
  };
  assert.ok(!agentFullGraph.nodes.some((n) => n.id === docSecretId));
  assert.ok(!agentFullGraph.edges.some((e) => e.srcNode === docAlphaId && e.dstNode === docGammaId));
});

test("node.graph 在全局上限前排除无可见对端的记录，保留有入边或出边的记录与局部中心", async (t) => {
  const collectionId = ulid();
  const sourceId = ulid();
  const targetId = ulid();
  const orphanId = ulid();
  const deletedPeerRecordId = ulid();
  const crossSpaceRecordId = ulid();
  const deletedDocId = ulid();
  await queryFixture(pool, `
    insert into nodes (id, workspace_id, space_id, parent_id, type, title, sort_key, created_by, updated_by, updated_at, deleted_at)
    values ($4, $1, $2, null, 'collection', '图谱记录库', 'a0', $3, $3, now() + interval '1 hour', null),
           ($5, $1, $2, $4, 'record', '出边记录', 'a0', $3, $3, now() + interval '1 hour', null),
           ($6, $1, $2, $4, 'record', '入边记录', 'a1', $3, $3, now() + interval '1 hour', null),
           ($7, $1, $2, $4, 'record', '无边记录', 'a2', $3, $3, now() + interval '2 hours', null),
           ($8, $1, $2, $4, 'record', '仅关联已删文档', 'a3', $3, $3, now() + interval '2 hours', null),
           ($9, $1, $2, $4, 'record', '仅由私有空间文档引用', 'a4', $3, $3, now() + interval '2 hours', null),
           ($10, $1, $2, null, 'doc', '软删文档', 'a5', $3, $3, now(), now())
  `, [wsId, spacePublicId, ownerId, collectionId, sourceId, targetId, orphanId, deletedPeerRecordId, crossSpaceRecordId, deletedDocId]);
  t.after(async () => {
    await queryFixture(pool, "delete from nodes where id in ($1, $2)", [collectionId, deletedDocId]);
  });
  await queryFixture(pool, `
    insert into edges (workspace_id, src_node, dst_node, kind, created_by)
    values ($1, $3, $4, 'rel_field', $2),
           ($1, $5, $6, 'references', $2),
           ($1, $7, $8, 'references', $2)
  `, [wsId, ownerId, sourceId, targetId, deletedPeerRecordId, deletedDocId, docSecretId, crossSpaceRecordId]);

  type Graph = {
    nodes: Array<{ id: string; degree: number }>;
    edges: Array<{ srcNode: string; dstNode: string; kind: string }>;
  };
  const spaceGraph = await registry.execute("node.graph", { spaceId: spacePublicId, limit: 3 }, makeCtx(ownerRow)) as Graph;
  const agentGraph = await registry.execute("node.graph", { limit: 3 }, makeCtx(agentRow)) as Graph;
  for (const graph of [spaceGraph, agentGraph]) {
    assert.deepEqual(new Set(graph.nodes.map((node) => node.id)), new Set([collectionId, sourceId, targetId]));
    assert.deepEqual(graph.edges, [{ srcNode: sourceId, dstNode: targetId, kind: "rel_field" }]);
  }

  const local = await registry.execute("node.graph", { centerNodeId: orphanId }, makeCtx(ownerRow)) as Graph;
  assert.deepEqual(local.nodes.map(({ id, degree }) => ({ id, degree })), [{ id: orphanId, degree: 0 }]);
  assert.deepEqual(local.edges, []);
});

test("3. automation.create / run（set_prop & dispatch_agent）/ listRuns 与 Outbox 防环求值", async () => {
  // 非法 DSL 应被 compileWebhookFilter 拒绝
  await assert.rejects(
    registry.execute(
      "automation.create",
      {
        name: "非法过滤规则",
        triggerType: "event",
        filterDsl: "invalidKey:foo",
        actionType: "set_prop",
        actionConfig: { key: "auto", value: true },
      },
      makeCtx(ownerRow),
    ),
    (err: unknown) => err instanceof AppError && err.code === "bad_request",
  );

  // Agent 不得创建自动化（humanOnly）
  await assert.rejects(
    registry.execute(
      "automation.create",
      {
        name: "Agent 越权创建",
        triggerType: "manual",
        actionType: "set_prop",
        actionConfig: { key: "x", value: 1 },
      },
      makeCtx(agentRow),
    ),
    (err: unknown) => err instanceof AppError && err.code === "forbidden",
  );

  // 3a. set_prop 规则
  const { rule: propRule } = (await registry.execute(
    "automation.create",
    {
      name: "自动打标归档属性",
      spaceId: spacePublicId,
      triggerType: "event",
      filterDsl: "op:node.updateTitle type:doc",
      actionType: "set_prop",
      actionConfig: { props: { triaged: true, stage: "ready" } },
    },
    makeCtx(ownerRow),
  )) as { rule: { id: string; lastRunAt: string | null } };
  assert.equal(propRule.lastRunAt, null);

  const { run: propRun } = (await registry.execute(
    "automation.run",
    { ruleId: propRule.id, targetNodeId: docBetaId },
    makeCtx(ownerRow),
  )) as { run: { id: string; status: string; summary: string } };
  assert.equal(propRun.status, "success");

  const betaAfter = (await registry.execute(
    "node.get",
    { nodeId: docBetaId, includeDoc: false },
    makeCtx(ownerRow),
  )) as { node: { props: Record<string, unknown> } };
  assert.equal(betaAfter.node.props["triaged"], true);
  assert.equal(betaAfter.node.props["stage"], "ready");

  // 3b. dispatch_agent 规则
  const { rule: agentRule } = (await registry.execute(
    "automation.create",
    {
      name: "自动派发 Agent 审查任务",
      spaceId: spacePublicId,
      triggerType: "manual",
      actionType: "dispatch_agent",
      actionConfig: {
        agentId,
        title: "自动化核查任务",
        instruction: "请检查 Beta 服务架构的接口文档完整性",
      },
    },
    makeCtx(ownerRow),
  )) as { rule: { id: string } };

  const { run: agentRun } = (await registry.execute(
    "automation.run",
    { ruleId: agentRule.id, targetNodeId: docBetaId },
    makeCtx(ownerRow),
  )) as { run: { id: string; status: string; summary: string } };
  assert.equal(agentRun.status, "success");
  assert.ok(agentRun.summary.includes("helper-bot"));

  const tasksRes = await queryFixture<{ id: string; title: string; assignee_agent_id: string }>(
    pool,
    "select id, title, assignee_agent_id from agent_tasks where workspace_id = $1 and node_id = $2",
    [wsId, docBetaId],
  );
  assert.equal(tasksRes.rows.length, 1);
  assert.equal(tasksRes.rows[0]!.assignee_agent_id, agentId);
  assert.equal(tasksRes.rows[0]!.title, "自动化核查任务");

  // 3c. automation.listRuns + lastRunAt 更新
  const { runs } = (await registry.execute(
    "automation.listRuns",
    { ruleId: propRule.id },
    makeCtx(ownerRow),
  )) as { runs: Array<{ id: string; status: string }> };
  assert.equal(runs.length, 1);
  assert.equal(runs[0]!.id, propRun.id);

  // 3d. evaluateAutomationsForOutboxEvent：匹配事件触发 + 跳过 automation.* + 递归深度防环
  const skipAutoEv = await evaluateAutomationsForOutboxEvent(pool, registry, {
    id: ulid(),
    workspaceId: wsId,
    op: "automation.run",
    changeStatus: "applied",
    riskClass: 2,
    actorId: ownerId,
    actorKind: "human",
    spaceId: spacePublicId,
    nodeId: docBetaId,
    nodeType: "doc",
  });
  assert.equal(skipAutoEv.matched, 0);

  const skipDeepEv = await evaluateAutomationsForOutboxEvent(pool, registry, {
    id: ulid(),
    workspaceId: wsId,
    op: "node.updateTitle",
    changeStatus: "applied",
    riskClass: 1,
    actorId: ownerId,
    actorKind: "human",
    spaceId: spacePublicId,
    nodeId: docBetaId,
    nodeType: "doc",
    payload: { __automationDepth: 1 },
  });
  assert.equal(skipDeepEv.matched, 0);

  const realEv = await evaluateAutomationsForOutboxEvent(pool, registry, {
    id: ulid(),
    workspaceId: wsId,
    op: "node.updateTitle",
    changeStatus: "applied",
    riskClass: 1,
    actorId: ownerId,
    actorKind: "human",
    spaceId: spacePublicId,
    nodeId: docGammaId,
    nodeType: "doc",
  });
  assert.equal(realEv.matched, 1);
  assert.equal(realEv.executed, 1);

  const gammaAfter = (await registry.execute(
    "node.get",
    { nodeId: docGammaId, includeDoc: false },
    makeCtx(ownerRow),
  )) as { node: { props: Record<string, unknown> } };
  assert.equal(gammaAfter.node.props["triaged"], true);
});

test("Worker claims an authorized cron rule once across instances", async () => {
  const editorId = ulid();
  const editor = (await queryFixture<PrincipalRow>(
    pool,
    `insert into principals (id, workspace_id, kind, handle, display_name, status)
     values ($1,$2,'human','cron-editor','Cron editor','active') returning *`, [editorId, wsId],
  )).rows[0]!;
  await queryFixture(
    pool,
    `insert into grants (id,workspace_id,subject,relation,object,granted_by)
     values ($1,$2,$3,'editor',$4,$5)`, [ulid(), wsId, `principal:${editorId}`, `space:${spacePublicId}`, ownerId],
  );
  const cron = await registry.execute("automation.create", {
    name: "cron test", spaceId: spacePublicId, triggerType: "schedule", cronExpr: "*/5 * * * *",
    actionType: "set_prop", actionConfig: { nodeId: docSecretId, key: "cron", value: "owner" },
  }, makeCtx(ownerRow)) as { rule: { id: string } };
  await assert.rejects(registry.execute("automation.update", {
    ruleId: cron.rule.id, actionConfig: { nodeId: docSecretId, key: "cron", value: "editor" },
  }, makeCtx(editor)), (error: unknown) => error instanceof AppError && error.code === "forbidden");
  await registry.execute("automation.update", {
    ruleId: cron.rule.id, actionConfig: { nodeId: docBetaId, key: "cron", value: "editor" },
  }, makeCtx(editor));
  await queryFixture(pool, "update automation_rules set next_run_at = now() - interval '1 minute' where id = $1", [cron.rule.id]);
  const first = createWorker(pool);
  const second = createWorker(pool);
  await Promise.all([first.runOutboxOnce(), second.runOutboxOnce()]);
  const result = await queryFixture<{ future: boolean; execution_principal_id: string; runs: number }>(
    pool,
    `select next_run_at > now() as future, execution_principal_id,
      (select count(*)::int from automation_runs where rule_id = r.id and status = 'success') as runs
     from automation_rules r where id = $1`, [cron.rule.id],
  );
  assert.deepEqual(result.rows[0], { future: true, execution_principal_id: editorId, runs: 1 });
  const doc = await registry.execute("node.get", { nodeId: docBetaId, includeDoc: false }, makeCtx(ownerRow)) as {
    node: { props: Record<string, unknown> };
  };
  assert.equal(doc.node.props.cron, "editor");
});

test("Worker retries only the failed rule when an Outbox event matches multiple rules", async () => {
  const ruleIds: string[] = [];
  for (const [key, config] of [["first", { key: "first", value: true }], ["second", {}]] as const) {
    const { rule } = await registry.execute("automation.create", {
      name: `retry ${key}`, triggerType: "event", spaceId: spacePublicId, filterDsl: "op:node.updateProps",
      actionType: "set_prop", actionConfig: config,
    }, makeCtx(ownerRow)) as { rule: { id: string } };
    ruleIds.push(rule.id);
  }
  const write = await registry.execute("node.updateProps", { nodeId: docBetaId, props: { seed: true } }, makeCtx(ownerRow));
  assert.ok(write);
  const event = (await queryFixture<{ id: string }>(
    pool,
    "select id from outbox_events where op = 'node.updateProps' and node_id = $1 order by seq desc limit 1", [docBetaId],
  )).rows[0]!;
  const worker = createWorker(pool, { outboxBatchSize: 500 });
  await worker.runOutboxOnce();
  assert.equal((await queryFixture(pool, "select status from outbox_events where id=$1", [event.id])).rows[0]?.status, "pending");
  await registry.execute("automation.update", {
    ruleId: ruleIds[1], actionConfig: { key: "second", value: true },
  }, makeCtx(ownerRow));
  await queryFixture(pool, "update outbox_events set retry_at = now() where id = $1", [event.id]);
  await worker.runOutboxOnce();
  assert.equal((await queryFixture(pool, "select status from outbox_events where id=$1", [event.id])).rows[0]?.status, "processed");
  const runs = await queryFixture(pool, "select rule_id, status from automation_runs where trigger_event_id=$1 order by rule_id", [event.id]);
  assert.deepEqual(runs.rows, ruleIds.sort().map((rule_id) => ({ rule_id, status: "success" })));
});

test("Cron advances after action failure and still reaches subsequent due rules", async () => {
  const ruleIds: string[] = [];
  for (const actionConfig of [{}, { nodeId: docBetaId, key: "afterFailure", value: true }]) {
    const { rule } = await registry.execute("automation.create", {
      name: "cron failure", triggerType: "schedule", cronExpr: "*/5 * * * *", spaceId: spacePublicId,
      actionType: "set_prop", actionConfig,
    }, makeCtx(ownerRow)) as { rule: { id: string } };
    ruleIds.push(rule.id);
  }
  await queryFixture(pool, "update automation_rules set next_run_at = now() - interval '1 minute' where id=any($1::text[])", [ruleIds]);
  await createWorker(pool).runOutboxOnce();
  const runs = await queryFixture<{ rule_id: string; status: string; advanced: boolean }>(
    pool,
    `select a.rule_id, a.status, r.next_run_at > now() as advanced from automation_runs a
       join automation_rules r on r.id=a.rule_id where r.id=any($1::text[])`, [ruleIds],
  );
  const runById = new Map(runs.rows.map((run) => [run.rule_id, run]));
  assert.deepEqual(ruleIds.map((id) => runById.get(id)?.status), ["failed", "success"]);
  assert.equal(runs.rows.every(({ advanced }) => advanced), true);
});

test("Worker retries a durable automation webhook using the same run ID", async () => {
  const allowLocal = process.env.SYNO_ALLOW_LOCAL_WEBHOOKS;
  process.env.SYNO_ALLOW_LOCAL_WEBHOOKS = "true";
  const deliveries: string[] = [];
  const endpoint = createServer((request, response) => {
    request.resume();
    deliveries.push(String(request.headers["x-syno-automation-run"]));
    response.writeHead(deliveries.length === 1 ? 503 : 204).end();
  });
  await new Promise<void>((resolve) => { endpoint.listen(0, "127.0.0.1", resolve); });
  try {
    const address = endpoint.address();
    assert.ok(address && typeof address !== "string");
    const { rule } = await registry.execute("automation.create", {
      name: "durable test", triggerType: "manual", actionType: "webhook",
      actionConfig: { targetUrl: `http://127.0.0.1:${address.port}/`, allowLocal: true },
    }, makeCtx(ownerRow)) as { rule: { id: string } };
    const { run } = await registry.execute("automation.run", { ruleId: rule.id }, makeCtx(ownerRow)) as {
      run: { id: string; status: string };
    };
    assert.equal(run.status, "pending");
    const worker = createWorker(pool);
    await worker.runOutboxOnce();
    const event = await queryFixture<{ status: string; attempts: number }>(
      pool,
      `update outbox_events set retry_at = now() where op = 'automation.webhook.delivery' and payload->'body'->>'runId' = $1
       returning status, attempts`, [run.id],
    );
    assert.deepEqual(event.rows[0], { status: "pending", attempts: 1 });
    await createWorker(pool).runOutboxOnce();
    const final = await queryFixture<{ status: string }>(pool, "select status from automation_runs where id = $1", [run.id]);
    assert.equal(final.rows[0]?.status, "success");
    assert.deepEqual(deliveries, [run.id, run.id]);
  } finally {
    await new Promise<void>((resolve) => { endpoint.close(() => resolve()); });
    if (allowLocal === undefined) delete process.env.SYNO_ALLOW_LOCAL_WEBHOOKS;
    else process.env.SYNO_ALLOW_LOCAL_WEBHOOKS = allowLocal;
  }
});

test("4. template.create / instantiate 与 {{date}}/{{title}}/{{custom}} 变量插值", async () => {
  // 纯函数校验
  const rendered = renderTemplateVariables("日期 {{date}} · 作者 {{author}} · 项目 {{project}} · 未知 {{keepMe}}", {
    date: "2026-12-09",
    author: "Alice",
    project: "Syno-P3",
  });
  assert.equal(rendered, "日期 2026-12-09 · 作者 Alice · 项目 Syno-P3 · 未知 {{keepMe}}");

  const { template } = (await registry.execute(
    "template.create",
    {
      name: "周会纪要模板",
      description: "自动生成带日期与项目名的会议纪要",
      icon: "calendar",
      spaceId: spacePublicId,
      contentMd: "# {{title}}\n\n- 日期：{{date}}\n- 空间：{{space}}\n- 负责人：{{owner}}\n- 议题：{{topic}}",
      defaultProps: {
        tags: ["meeting", "{{project}}"],
        meetingOwner: "{{owner}}",
      },
      variables: [
        { name: "project", required: true },
        { name: "owner", defaultValue: "默认主持人" },
        { name: "topic", defaultValue: "常规同步" },
      ],
    },
    makeCtx(ownerRow),
  )) as { template: { id: string; name: string } };

  const { templates } = (await registry.execute(
    "template.list",
    { spaceId: spacePublicId },
    makeCtx(agentRow),
  )) as { templates: Array<{ id: string }> };
  assert.ok(templates.some((t) => t.id === template.id));

  const { node } = (await registry.execute(
    "template.instantiate",
    {
      templateId: template.id,
      spaceId: spacePublicId,
      title: "{{project}} 架构周会 {{date}}",
      variables: {
        project: "SynoBases",
        owner: "林工",
        topic: "Phase 3 验收",
      },
    },
    makeCtx(ownerRow),
  )) as { node: { id: string; title: string; props: Record<string, unknown> } };

  const today = new Date().toISOString().slice(0, 10);
  assert.equal(node.title, `SynoBases 架构周会 ${today}`);
  assert.deepEqual(node.props["tags"], ["meeting", "SynoBases"]);
  assert.equal(node.props["meetingOwner"], "林工");

  const docRes = (await registry.execute(
    "node.get",
    { nodeId: node.id, includeDoc: true },
    makeCtx(ownerRow),
  )) as { text: string };
  assert.ok(docRes.text.includes(`SynoBases 架构周会 ${today}`));
  assert.ok(docRes.text.includes("公开研发区"));
  assert.ok(docRes.text.includes("林工"));
  assert.ok(docRes.text.includes("Phase 3 验收"));
});

test("5. prompt.create 动态出现在 MCP prompts/list，并可通过 prompts/get 与 prompt.render 渲染", async () => {
  // 5a. MCP initialize 声明 prompts.listChanged=true 与 SEP-1865 UI 扩展能力
  const initRes = await callMcp<{
    result: {
      capabilities: {
        prompts?: { listChanged?: boolean };
        extensions?: Record<string, unknown>;
      };
    };
  }>(
    {
      jsonrpc: "2.0",
      id: "init-p3",
      method: "initialize",
      params: { protocolVersion: "2026-07-28", clientInfo: { name: "p3-test", version: "1.0" } },
    },
    { token: ownerToken },
  );
  assert.equal(initRes.status, 200);
  assert.equal(initRes.json?.result.capabilities.prompts?.listChanged, true);
  assert.deepEqual(initRes.json?.result.capabilities.extensions?.["io.modelcontextprotocol/ui"], {
    version: "SEP-1865",
    sandbox: "iframe",
  });

  // 5b. 创建工作区级自定义 Prompt 与私有空间专属 Prompt
  const { prompt: pubPrompt } = (await registry.execute(
    "prompt.create",
    {
      slug: "rfc_review_checklist",
      title: "RFC 架构评审清单",
      description: "按模块生成 RFC 架构评审提示词",
      template: "请以首席架构师视角评审模块 {{module}}（目标版本 {{release}}），关注安全边界与扩展性。",
      arguments: [
        { name: "module", description: "模块名称", required: true },
        { name: "release", description: "目标版本", required: false },
      ],
      defaultAgentId: agentId,
    },
    makeCtx(ownerRow),
  )) as { prompt: { id: string; slug: string } };

  await registry.execute(
    "prompt.create",
    {
      slug: "exec_private_brief",
      title: "高管私有简报",
      spaceId: spacePrivateId,
      template: "仅限高管区使用的内部简报：{{quarter}}",
      arguments: [{ name: "quarter", required: true }],
    },
    makeCtx(ownerRow),
  );

  // 5c. prompt.render 校验必填参数并渲染
  await assert.rejects(
    registry.execute("prompt.render", { slug: "rfc_review_checklist", args: {} }, makeCtx(agentRow)),
    (err: unknown) => err instanceof AppError && err.code === "bad_request",
  );
  const rendered = (await registry.execute(
    "prompt.render",
    { slug: "rfc_review_checklist", args: { module: "Syno Bases", release: "v0.3" } },
    makeCtx(agentRow),
  )) as { renderedText: string; prompt: { id: string } };
  assert.equal(rendered.prompt.id, pubPrompt.id);
  assert.ok(rendered.renderedText.includes("Syno Bases"));
  assert.ok(rendered.renderedText.includes("v0.3"));

  // 5d. MCP prompts/list：Agent 看到 4 套内置 + rfc_review_checklist，看不到私有空间 exec_private_brief
  const listRes = await callMcp<{
    result: { prompts: Array<{ name: string; title: string }> };
  }>({ jsonrpc: "2.0", id: "pl-agent", method: "prompts/list" }, { token: agentToken });
  const names = (listRes.json?.result.prompts ?? []).map((p) => p.name);
  assert.ok(names.includes("weekly_todo_triage"));
  assert.ok(names.includes("rfc_review_checklist"));
  assert.ok(!names.includes("exec_private_brief"), "私有空间的自定义 Prompt 不得暴露给无权 Agent");

  // 5e. MCP prompts/get 渲染自定义 Prompt
  const getRes = await callMcp<{
    result: { description: string; messages: Array<{ role: string; content: { text: string } }> };
  }>(
    {
      jsonrpc: "2.0",
      id: "pg-custom",
      method: "prompts/get",
      params: { name: "rfc_review_checklist", arguments: { module: "MCP Apps", release: "Phase 3" } },
    },
    { token: agentToken },
  );
  assert.equal(getRes.status, 200);
  const msgText = getRes.json?.result.messages[0]?.content.text ?? "";
  assert.ok(msgText.includes("MCP Apps"));
  assert.ok(msgText.includes("Phase 3"));
});

test("6. MCP Apps SEP-1865：注册校验、fetchUi（builtin 与 mocked remote + CSP）及 invokeOp 白名单/确认门禁", async (t) => {
  // 6a. 校验 ui:// 与 SSRF 拦截
  await assert.rejects(
    registry.execute(
      "mcpApp.register",
      {
        name: "非法 URI",
        serverUrl: "builtin://syno",
        uiResourceUri: "https://evil.example/widget",
      },
      makeCtx(ownerRow),
    ),
    (err: unknown) => err instanceof AppError && err.code === "bad_request",
  );

  await assert.rejects(
    registry.execute(
      "mcpApp.register",
      {
        name: "SSRF 内网地址",
        serverUrl: "http://127.0.0.1:9999/mcp",
        uiResourceUri: "ui://local/test",
      },
      makeCtx(ownerRow),
    ),
    (err: unknown) => err instanceof AppError && err.code === "bad_request",
  );

  // 6b. 注册 builtin:// KPI 微件并 fetchUi
  const { app: builtinApp } = (await registry.execute(
    "mcpApp.register",
    {
      name: "工作区知识健康看板",
      description: "实时展示可见节点与可信层级分布",
      serverUrl: "builtin://syno",
      uiResourceUri: "ui://syno/kpi",
      cspPolicy: { connectDomains: ["https://api.example.com"] },
      allowedOps: ["node.query", "node.updateProps"],
    },
    makeCtx(ownerRow),
  )) as { app: { id: string } };

  const builtinUi = (await registry.execute(
    "mcpApp.fetchUi",
    { appId: builtinApp.id },
    makeCtx(ownerRow),
  )) as { html: string; cspHeader: string; allowedOps: string[] };
  assert.ok(builtinUi.html.includes("工作区知识健康看板"));
  assert.ok(builtinUi.cspHeader.includes("default-src 'none'"));
  assert.ok(builtinUi.cspHeader.includes("connect-src https://api.example.com"));
  assert.deepEqual(builtinUi.allowedOps, ["node.query", "node.updateProps"]);

  // 6c. 注册远端公网 IP MCP App，使用模拟 MCP 服务校验 JSON-RPC resources/read 与严格 CSP
  const { app: remoteApp } = (await registry.execute(
    "mcpApp.register",
    {
      name: "远端报表插件",
      serverUrl: "https://93.184.216.34/mcp",
      uiResourceUri: "ui://reports/summary",
      allowedOps: ["node.query"],
    },
    makeCtx(ownerRow),
  )) as { app: { id: string } };

  t.mock.method(https, "request", (url: URL, _options: unknown, onResponse: (response: unknown) => void) => {
    assert.equal(url.href, "https://93.184.216.34/mcp");
    return Object.assign(new EventEmitter(), { end(body: string) {
      const request = JSON.parse(body);
      let result: unknown;
      if (request.method === "initialize") {
        result = { protocolVersion: request.params.protocolVersion };
      } else if (request.method === "resources/read") {
        assert.equal(request.params.uri, "ui://reports/summary");
        result = { contents: [{ text: "<h1>Remote SEP-1865 Widget</h1>" }] };
      } else {
        assert.equal(request.method, "notifications/initialized");
      }
      onResponse(Object.assign(Readable.from(request.id ? [JSON.stringify({ jsonrpc: "2.0", id: request.id, result })] : []), {
        statusCode: request.id ? 200 : 202,
        headers: { "content-type": "application/json" },
      }));
    } });
  });
  syncBuiltinESMExports();
  try {
    const remoteUi = (await registry.execute(
      "mcpApp.fetchUi",
      { appId: remoteApp.id },
      makeCtx(ownerRow),
    )) as { html: string; cspHeader: string };
    assert.ok(remoteUi.html.includes("Remote SEP-1865 Widget"));
    assert.ok(remoteUi.cspHeader.includes("connect-src 'none'"));
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }

  // 6d. mcpApp.invokeOp：allowed_ops 白名单拦截 + userConfirmed 门禁 + 成功执行
  await assert.rejects(
    registry.execute(
      "mcpApp.invokeOp",
      { appId: builtinApp.id, op: "node.delete", input: { nodeId: docBetaId }, userConfirmed: true },
      makeCtx(ownerRow),
    ),
    (err: unknown) => err instanceof AppError && err.code === "forbidden",
  );

  // 写操作未带 userConfirmed=true 必须拒绝
  await assert.rejects(
    registry.execute(
      "mcpApp.invokeOp",
      {
        appId: builtinApp.id,
        op: "node.updateProps",
        input: { nodeId: docBetaId, props: { fromWidget: true } },
        userConfirmed: false,
      },
      makeCtx(ownerRow),
    ),
    (err: unknown) => err instanceof AppError && err.code === "forbidden",
  );

  // 只读操作无需 userConfirmed，直接通过
  const readInvoke = (await registry.execute(
    "mcpApp.invokeOp",
    { appId: builtinApp.id, op: "node.query", input: { limit: 5 } },
    makeCtx(ownerRow),
  )) as { op: string; result: { items: unknown[] } };
  assert.equal(readInvoke.op, "node.query");
  assert.ok(readInvoke.result.items.length >= 1);

  // 写操作携带 userConfirmed=true 执行成功并写入 props
  const writeInvoke = (await registry.execute(
    "mcpApp.invokeOp",
    {
      appId: builtinApp.id,
      op: "node.updateProps",
      input: { nodeId: docBetaId, props: { fromWidget: "ok" } },
      userConfirmed: true,
    },
    makeCtx(ownerRow),
  )) as { op: string; result: { node: { props: Record<string, unknown> } } };
  assert.equal(writeInvoke.result.node.props["fromWidget"], "ok");
});

test("7. appearance.update 拦截不安全 CSS 注入并持久化合法令牌与快捷键", async () => {
  const initial = (await registry.execute("appearance.get", {}, makeCtx(ownerRow))) as {
    themePreset: string;
    customTokens: Record<string, string>;
    customKeybindings: Record<string, string>;
  };
  assert.equal(initial.themePreset, "paper-ink");

  // 拒绝 url(javascript:...) 注入
  await assert.rejects(
    registry.execute(
      "appearance.update",
      {
        customTokens: { "--paper": "url(javascript:alert(1))" },
      },
      makeCtx(ownerRow),
    ),
    (err: unknown) => err instanceof AppError && err.code === "bad_request",
  );

  // 拒绝分号/花括号逃逸与非白名单令牌
  await assert.rejects(
    registry.execute(
      "appearance.update",
      {
        customTokens: { "--accent": "#112233; background: red" },
      },
      makeCtx(ownerRow),
    ),
    (err: unknown) => err instanceof AppError && err.code === "bad_request",
  );

  await assert.rejects(
    registry.execute(
      "appearance.update",
      {
        customTokens: { "--unknown-token": "#ffffff" },
      },
      makeCtx(ownerRow),
    ),
    (err: unknown) => err instanceof AppError && err.code === "bad_request",
  );

  // 合法主题、颜色/字体令牌与自定义快捷键持久化
  const updated = (await registry.execute(
    "appearance.update",
    {
      themePreset: "warm-sepia",
      customTokens: {
        "--paper": "#faf6ef",
        "--accent": "#8c4a27",
        "--font-body": "'Noto Serif SC', Georgia, serif",
      },
      customKeybindings: {
        "command.palette": "Mod+K",
        "graph.open": "Mod+Shift+G",
      },
    },
    makeCtx(ownerRow),
  )) as {
    themePreset: string;
    customTokens: Record<string, string>;
    customKeybindings: Record<string, string>;
  };
  assert.equal(updated.themePreset, "warm-sepia");
  assert.equal(updated.customTokens["--paper"], "#faf6ef");
  assert.equal(updated.customKeybindings["graph.open"], "Mod+Shift+G");

  const reloaded = (await registry.execute("appearance.get", {}, makeCtx(ownerRow))) as typeof updated;
  assert.deepEqual(reloaded, updated);
});

test("8. OperationRegistry.register / unregister / use(middleware) 运行期可扩展", async () => {
  const events: string[] = [];
  const detach = registry.use(async (op, _input, _ctx, next) => {
    events.push(`before:${op.name}`);
    const out = await next();
    events.push(`after:${op.name}`);
    return out;
  });

  // 先预热 MCP 缓存
  assert.equal(registry.mcpNameMap().has("ext_echo"), false);

  const echoOp = defineOp({
    name: "ext.echo",
    title: "运行期动态回显扩展",
    description: "测试 OperationRegistry.register 动态注册",
    input: z.object({ msg: z.string().min(1) }),
    output: z.object({ echoed: z.string() }),
    relation: "viewer",
    target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id, anyScope: true }),
    baseRisk: 0,
    reversible: true,
    mcp: true,
    async execute(input) {
      return { echoed: `echo:${input.msg}` };
    },
  });

  registry.register(echoOp);
  assert.equal(registry.mcpNameMap().get("ext_echo"), "ext.echo");
  assert.ok(
    (registry.toMcpTools() as Array<{ name: string }>).some((t) => t.name === "ext_echo"),
  );

  const res = (await registry.execute("ext.echo", { msg: "hello-p3" }, makeCtx(ownerRow))) as {
    echoed: string;
  };
  assert.equal(res.echoed, "echo:hello-p3");
  assert.deepEqual(events, ["before:ext.echo", "after:ext.echo"]);

  // 注销中间件后不再记录
  detach();
  await registry.execute("ext.echo", { msg: "second" }, makeCtx(ownerRow));
  assert.equal(events.length, 2);

  // 注销操作后 MCP 缓存失效且调用报错
  assert.equal(registry.unregister("ext.echo"), true);
  assert.equal(registry.unregister("ext.echo"), false);
  assert.equal(registry.mcpNameMap().has("ext_echo"), false);
  await assert.rejects(
    registry.execute("ext.echo", { msg: "gone" }, makeCtx(ownerRow)),
    (err: unknown) => err instanceof AppError && err.code === "not_found",
  );
});
