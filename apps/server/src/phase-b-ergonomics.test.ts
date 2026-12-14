/**
 * Phase B 后端集成测试：
 * 1. @agent 提及在 node.create / node.setBlocks / node.patchBlocks 落库时同步写入 outbox_events(op='agent.mention') 唤醒 Webhook
 * 2. 修改同一块内错别字时不重复触发 agent.mention；Agent 自提及其本人不触发事件风暴
 * 3. agent.dispatchTask：humanOnly / 已启用 Agent 校验 / 审计 hash 链 / outbox_events / 持久 task:* 收件箱提及 / Webhook 过滤计数
 * 4. 后续正文 node.setBlocks 编辑保留 task:* 任务提及，不误删手动派发的任务
 */
import { queryFixture } from "./test-fixtures.js";
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { migrate } from "@syno/db";
import { OperationRegistry } from "@syno/operations";
import { sha256Hex, ulid } from "@syno/shared";
import { buildServer } from "./http.js";
import type { Config } from "./config.js";

const here = dirname(fileURLToPath(import.meta.url));
const envText = readFileSync(join(here, "..", "..", "..", ".env"), "utf8");
const baseUrl = /^DATABASE_URL=(.*)$/m.exec(envText)![1]!.trim();
const TEST_DB = `syno_test_phase_b_${Date.now().toString(36)}`;
const adminUrl = baseUrl.replace(/\/[^/]+$/, "/postgres");
const dbUrl = baseUrl.replace(/\/[^/]+$/, `/${TEST_DB}`);

const admin = new pg.Client({ connectionString: adminUrl });
let pool: pg.Pool;
let app: Awaited<ReturnType<typeof buildServer>>["app"];
let port = 0;

let workspaceId = "";
let spaceId = "";
let ownerId = "";
let activeAgentId = "";
let suspendedAgentId = "";
let ownerToken = "";
let activeAgentToken = "";

async function callHttpOp<T = unknown>(
  token: string,
  op: string,
  input: Record<string, unknown>,
): Promise<{ status: number; body: T }> {
  const res = await fetch(`http://127.0.0.1:${port}/api/ops/${op}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(input),
  });
  return { status: res.status, body: (await res.json()) as T };
}

before(async () => {
  await admin.connect();
  await admin.query(`create database ${TEST_DB}`);
  await migrate(dbUrl, () => {});
  pool = new pg.Pool({ connectionString: dbUrl });

  workspaceId = ulid();
  spaceId = ulid();
  ownerId = ulid();
  activeAgentId = ulid();
  suspendedAgentId = ulid();

  ownerToken = `syno_pat_own_${ulid()}`;
  activeAgentToken = `syno_pat_ag_${ulid()}`;

  await queryFixture(pool, "insert into workspaces (id, slug, name) values ($1,$2,'Phase B 测试空间')", [
    workspaceId,
    `phase-b-${workspaceId.slice(-8).toLowerCase()}`,
  ]);

  await queryFixture(
    pool,
    `insert into principals (id, workspace_id, kind, handle, display_name, email, agent_kind, owner_id, trust_level, status)
     values ($1, $2, 'human', 'owner', '负责人', 'owner@pb.test', null, null, 4, 'active'),
            ($3, $2, 'agent', 'helper-bot', '协作助手', null, 'claude-code', $1, 3, 'active'),
            ($4, $2, 'agent', 'paused-bot', '已暂停助手', null, 'codex', $1, 3, 'suspended')`,
    [ownerId, workspaceId, activeAgentId, suspendedAgentId],
  );

  for (const [pid, tok] of [
    [ownerId, ownerToken],
    [activeAgentId, activeAgentToken],
  ] as const) {
    await queryFixture(
      pool,
      "insert into credentials (id, principal_id, kind, label, token_hash) values ($1,$2,'pat','test',$3)",
      [ulid(), pid, sha256Hex(tok)],
    );
  }

  await queryFixture(
    pool,
    "insert into spaces (id, workspace_id, name, sort_key, created_by) values ($1,$2,'主空间','a0',$3)",
    [spaceId, workspaceId, ownerId],
  );

  await queryFixture(
    pool,
    `insert into grants (id, workspace_id, subject, relation, object, granted_by)
     values ($1, $2, $3, 'owner', $4, $5),
            ($6, $2, $7, 'editor', $8, $5)`,
    [
      ulid(),
      workspaceId,
      `principal:${ownerId}`,
      `workspace:${workspaceId}`,
      ownerId,
      ulid(),
      `principal:${activeAgentId}`,
      `space:${spaceId}`,
    ],
  );

  // 预置一条订阅 op:agent.* 的启用中 Webhook 与一条禁用中的 Webhook
  await queryFixture(
    pool,
    `insert into webhook_subscriptions
       (id, workspace_id, name, description, target_url, signing_secret, filter_dsl, filter_ast, enabled, allow_local, created_by)
     values
       ($1, $2, 'Agent 事件唤醒', '', 'http://127.0.0.1:9999/hook', 'sec_test_1', 'op:agent.*', '{"ops":["agent.*"]}'::jsonb, true, true, $3),
       ($4, $2, '已禁用订阅', '', 'http://127.0.0.1:9999/disabled', 'sec_test_2', 'op:agent.*', '{"ops":["agent.*"]}'::jsonb, false, true, $3)`,
    [ulid(), workspaceId, ownerId, ulid()],
  );

  const registry = new OperationRegistry();
  const cfg: Config = {
    port: 0,
    databaseUrl: dbUrl,
    publicBaseUrl: "http://127.0.0.1",
    mcpResource: "http://127.0.0.1/mcp",
    collabPath: "/collab",
    collabDebounceMs: 100,
    collabVerbose: false,
  };
  const built = buildServer(cfg, pool, registry);
  app = built.app;
  await app.listen({ port: 0, host: "127.0.0.1" });
  const addr = app.server.address();
  port = typeof addr === "object" && addr ? addr.port : 0;
});

after(async () => {
  await app?.close();
  await pool?.end();
  await admin.query(`drop database if exists ${TEST_DB} with (force)`).catch(() => {});
  await admin.end();
});

test("1. @agent 提及在 node.create / setBlocks / patchBlocks 写入 agent.mention Outbox，且编辑同行不重复触发", async () => {
  // 1a. node.create 内含 @helper-bot
  const createRes = await callHttpOp<{ node: { id: string } }>(ownerToken, "node.create", {
    spaceId,
    type: "doc",
    title: "设计评审纪要",
    blocks: [{ id: "blk-m-1", type: "paragraph", text: "请 @helper-bot 审查接口设计" }],
  });
  assert.equal(createRes.status, 200);
  const docId = createRes.body.node.id;

  const evAfterCreate = await queryFixture<{ op: string; change_id: string; payload: Record<string, unknown> }>(
    pool,
    "select op, change_id, payload from outbox_events where node_id = $1 and op = 'agent.mention'",
    [docId],
  );
  assert.equal(evAfterCreate.rows.length, 1);
  assert.equal(evAfterCreate.rows[0]!.payload["agentId"], activeAgentId);
  assert.equal(evAfterCreate.rows[0]!.payload["blockId"], "blk-m-1");

  // 1b. node.setBlocks 修改同一块错别字但 @helper-bot 仍在，不应重复写 agent.mention
  const editSameBlock = await callHttpOp(ownerToken, "node.setBlocks", {
    nodeId: docId,
    blocks: [{ id: "blk-m-1", type: "paragraph", text: "请 @helper-bot 再次核对接口设计文档" }],
  });
  assert.equal(editSameBlock.status, 200);

  const evAfterReEdit = await queryFixture<{ id: string }>(
    pool,
    "select id from outbox_events where node_id = $1 and op = 'agent.mention'",
    [docId],
  );
  assert.equal(evAfterReEdit.rows.length, 1, "修改同一块内文字不得重复发射 agent.mention");

  // 1c. node.patchBlocks 新增另一块再次 @helper-bot（不同 blockId 算新提及，应再写一条）；
  // Agent 自己提及自己不应写入 Outbox 触发回声循环。
  const selfPatch = await callHttpOp(activeAgentToken, "node.patchBlocks", {
    nodeId: docId,
    patches: [
      { op: "insert", block: { id: "blk-self", type: "paragraph", text: "我 @helper-bot 自己记录一条" } },
    ],
  });
  assert.equal(selfPatch.status, 200);

  const humanPatch = await callHttpOp(ownerToken, "node.patchBlocks", {
    nodeId: docId,
    patches: [
      { op: "insert", block: { id: "blk-m-2", type: "paragraph", text: "补充要求 @helper-bot 检查边界" } },
    ],
  });
  assert.equal(humanPatch.status, 200);

  const evFinal = await queryFixture<{ payload: Record<string, unknown> }>(
    pool,
    "select payload from outbox_events where node_id = $1 and op = 'agent.mention' order by seq",
    [docId],
  );
  assert.equal(evFinal.rows.length, 2);
  assert.deepEqual(
    evFinal.rows.map((r) => r.payload["blockId"]),
    ["blk-m-1", "blk-m-2"],
  );
});

test("2. agent.dispatchTask：审计链、Outbox、持久 task:* 提及与权限校验全链路", async () => {
  const docRes = await callHttpOp<{ node: { id: string } }>(ownerToken, "node.create", {
    spaceId,
    type: "doc",
    title: "周报整理页",
    blocks: [{ id: "blk-body", type: "paragraph", text: "原始草稿内容" }],
  });
  assert.equal(docRes.status, 200);
  const docId = docRes.body.node.id;

  // Agent 不可调用 humanOnly 的 agent.dispatchTask
  const agentDeny = await callHttpOp<{ error: { code: string } }>(activeAgentToken, "agent.dispatchTask", {
    agentId: activeAgentId,
    instruction: "越权自派发",
    nodeId: docId,
  });
  assert.equal(agentDeny.status, 403);

  // 已暂停 Agent 不可接收派发任务
  const suspendedReject = await callHttpOp<{ error: { code: string } }>(ownerToken, "agent.dispatchTask", {
    agentId: suspendedAgentId,
    instruction: "暂停状态派发测试",
    nodeId: docId,
  });
  assert.equal(suspendedReject.status, 400);

  // 人类派发任务给启用中的 Agent
  const okRes = await callHttpOp<{
    changeId: string;
    agentId: string;
    matchedWebhooks: number;
  }>(ownerToken, "agent.dispatchTask", {
    agentId: activeAgentId,
    instruction: "请梳理本周待办并补充依据",
    nodeId: docId,
  });
  assert.equal(okRes.status, 200);
  assert.equal(okRes.body.agentId, activeAgentId);
  assert.equal(okRes.body.matchedWebhooks, 1, "只统计启用的匹配 Webhook");

  // 验证 Outbox 存在 agent.dispatchTask 事件且挂到合法 changeId
  const outboxRes = await queryFixture<{ op: string; change_id: string; node_id: string }>(
    pool,
    "select op, change_id, node_id from outbox_events where change_id = $1",
    [okRes.body.changeId],
  );
  assert.equal(outboxRes.rows.length, 1);
  assert.equal(outboxRes.rows[0]!.op, "agent.dispatchTask");
  assert.equal(outboxRes.rows[0]!.node_id, docId);

  // 即使人类随后用 node.setBlocks 重写整篇正文（不含 @mention），派发出来的 task:* 提及仍保留在 Agent 收件箱
  const editRes = await callHttpOp(ownerToken, "node.setBlocks", {
    nodeId: docId,
    blocks: [{ id: "blk-body", type: "paragraph", text: "更新后无提及正文" }],
  });
  assert.equal(editRes.status, 200);

  const inboxRes = await callHttpOp<{
    mentions: Array<{ blockId: string; snippet: string; sourceNodeId: string }>;
  }>(activeAgentToken, "inbox.list", {});
  assert.equal(inboxRes.status, 200);
  const taskMention = inboxRes.body.mentions.find(
    (m) => m.sourceNodeId === docId && m.blockId === `task:${okRes.body.changeId}`,
  );
  assert.ok(taskMention, "Agent 轮询 inbox.list 时应看到派发的 task:* 任务");
  assert.equal(taskMention.snippet, "请梳理本周待办并补充依据");

  // 审计哈希链校验必须完整通过
  const verifyRes = await callHttpOp<{ ok: boolean; checked: number }>(ownerToken, "change.verify", {});
  assert.equal(verifyRes.status, 200);
  assert.equal(verifyRes.body.ok, true);
  assert.ok(verifyRes.body.checked >= 4);
});
