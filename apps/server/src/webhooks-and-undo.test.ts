/**
 * M3 事件订阅（Outbox → Webhook + 过滤 DSL）与 M2 session.undo 完整反向重放集成测试。
 */
import { queryFixture } from "./test-fixtures.js";
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { migrate, type PrincipalRow } from "@syno/db";
import {
  OperationRegistry,
  processOutboxBatch,
  signWebhookPayload,
  type OpContext,
} from "@syno/operations";
import { ulid } from "@syno/shared";

const here = dirname(fileURLToPath(import.meta.url));
const envText = readFileSync(join(here, "..", "..", "..", ".env"), "utf8");
const baseUrl = /^DATABASE_URL=(.*)$/m.exec(envText)![1]!.trim();
const TEST_DB = `syno_test_webhooks_${Date.now().toString(36)}`;
const adminUrl = baseUrl.replace(/\/[^/]+$/, "/postgres");
const dbUrl = baseUrl.replace(/\/[^/]+$/, `/${TEST_DB}`);

const admin = new pg.Client({ connectionString: adminUrl });
let pool: pg.Pool;
let registry: OperationRegistry;
let receiverServer: Server;
let receiverPort = 0;

interface ReceivedHook {
  path: string;
  headers: Record<string, string | string[] | undefined>;
  rawBody: string;
  json: Record<string, unknown>;
}
const receivedHooks: ReceivedHook[] = [];
let shouldFailNext = false;

let workspaceId: string;
let spaceId: string;
let humanId: string;
let agentId: string;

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
  process.env.SYNO_ALLOW_LOCAL_WEBHOOKS = "true";
  await admin.connect();
  await admin.query(`create database ${TEST_DB}`);
  await migrate(dbUrl, () => {});
  pool = new pg.Pool({ connectionString: dbUrl });
  registry = new OperationRegistry();

  receiverServer = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const rawBody = Buffer.concat(chunks).toString("utf8");
      if (shouldFailNext) {
        shouldFailNext = false;
        res.writeHead(502, { "content-type": "text/plain" });
        res.end("upstream temporary error");
        return;
      }
      receivedHooks.push({
        path: req.url ?? "/",
        headers: req.headers,
        rawBody,
        json: JSON.parse(rawBody || "{}") as Record<string, unknown>,
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ received: true }));
    });
  });

  await new Promise<void>((resolve) => {
    receiverServer.listen(0, "127.0.0.1", () => {
      const addr = receiverServer.address();
      if (addr && typeof addr === "object") receiverPort = addr.port;
      resolve();
    });
  });

  workspaceId = ulid();
  spaceId = ulid();
  humanId = ulid();

  await queryFixture(pool, "insert into workspaces (id, slug, name) values ($1, $2, $3)", [
    workspaceId,
    `ws-wh-${workspaceId.slice(-6).toLowerCase()}`,
    "事件订阅测试空间",
  ]);
  await queryFixture(
    pool,
    `insert into principals (id, workspace_id, kind, handle, display_name, status)
     values ($1, $2, 'human', 'owner', '负责人', 'active')`,
    [humanId, workspaceId],
  );
  await queryFixture(
    pool,
    `insert into grants (id, workspace_id, subject, relation, object, granted_by)
     values ($1, $2, $3, 'owner', $4, $5)`,
    [ulid(), workspaceId, `principal:${humanId}`, `workspace:${workspaceId}`, humanId],
  );
  await queryFixture(
    pool,
    `insert into spaces (id, workspace_id, name, sort_key, created_by)
     values ($1, $2, '研发知识库', 'a0', $3)`,
    [spaceId, workspaceId, humanId],
  );

  const createdAgent = await runAs<{ agent: { id: string } }>(humanId, "agent.create", {
    handle: "wh-bot",
    displayName: "Webhook 测试助手",
    agentKind: "claude-code",
    trustLevel: 3,
    initialRelation: "editor",
  });
  agentId = createdAgent.agent.id;
});

after(async () => {
  await new Promise<void>((resolve) => receiverServer.close(() => resolve()));
  await pool?.end();
  await admin.query(
    `select pg_terminate_backend(pid) from pg_stat_activity where datname = $1`,
    [TEST_DB],
  );
  await admin.query(`drop database if exists ${TEST_DB}`);
  await admin.end();
});

test("Webhook 创建：默认阻断私网 SSRF，开启 allowLocal 后成功签发密钥并调通 test 推送与 HMAC 验签", async () => {
  await assert.rejects(
    () =>
      runAs(humanId, "webhook.create", {
        name: "被拒内网订阅",
        targetUrl: `http://127.0.0.1:${receiverPort}/hook`,
        filterDsl: "actor:agent",
        allowLocal: false,
      }),
    /SSRF/,
  );

  const created = await runAs<{
    subscription: { id: string; filterSummary: string };
    signingSecret: string;
  }>(humanId, "webhook.create", {
    name: "Agent 文档唤醒器",
    targetUrl: `http://127.0.0.1:${receiverPort}/agent-doc`,
    filterDsl: "type:doc op:node.* actor:agent",
    allowLocal: true,
  });

  assert.match(created.signingSecret, /^whsec_[0-9a-f]{48}$/);
  assert.match(created.subscription.filterSummary, /文档/);

  // 清空创建订阅前的队列，测一次 ping
  await processOutboxBatch(pool);
  receivedHooks.length = 0;

  const pingRes = await runAs<{ status: string; httpStatus: number }>(humanId, "webhook.test", {
    subscriptionId: created.subscription.id,
  });
  assert.equal(pingRes.status, "success");
  assert.equal(pingRes.httpStatus, 200);
  assert.equal(receivedHooks.length, 1);

  const hook = receivedHooks[0]!;
  const ts = Number(hook.headers["x-syno-timestamp"]);
  const sig = String(hook.headers["x-syno-signature"]);
  assert.equal(sig, signWebhookPayload(created.signingSecret, ts, hook.rawBody));
});

test("Outbox → 过滤 DSL 精确唤醒 + 失败重试恢复", async () => {
  receivedHooks.length = 0;
  // 清掉历史队列
  await processOutboxBatch(pool);

  // 1. 人类创建的文档：不应触发 actor:agent 订阅
  const humanDoc = await runAs<{ node: { id: string } }>(humanId, "node.create", {
    spaceId,
    type: "doc",
    title: "人类撰写的周报",
  });
  const flush1 = await processOutboxBatch(pool);
  assert.ok(flush1.claimedEvents >= 1);
  assert.equal(flush1.enqueuedDeliveries, 0);
  assert.equal(receivedHooks.length, 0);

  // 2. Agent 创建的文档（且模拟首次 502 失败 → 进入 failed 重试 → 到期重试成功）
  shouldFailNext = true;
  const agentDoc = await runAs<{ node: { id: string } }>(agentId, "node.create", {
    spaceId,
    type: "doc",
    title: "Agent 自动汇总纪要",
  });
  const flush2 = await processOutboxBatch(pool);
  assert.equal(flush2.enqueuedDeliveries, 1);
  assert.equal(receivedHooks.length, 0); // 第一次 502

  // 把 next_retry_at 拨回过去，触发立即重试
  await queryFixture(
    pool,
    "update webhook_deliveries set next_retry_at = now() - interval '1 second' where status = 'failed'",
  );
  const flush3 = await processOutboxBatch(pool);
  assert.equal(flush3.retriedDeliveries, 1);
  assert.equal(receivedHooks.length, 1);
  assert.equal((receivedHooks[0]!.json["resource"] as { nodeId: string }).nodeId, agentDoc.node.id);
  assert.notEqual(humanDoc.node.id, agentDoc.node.id);
});

test("session.undo 完整回滚：覆盖标题修改、节点移动、记录创建与属性修改、集合 Schema 变更", async () => {
  const folder = await runAs<{ node: { id: string } }>(humanId, "node.create", {
    spaceId,
    type: "doc",
    title: "归档父目录",
  });
  const targetDoc = await runAs<{ node: { id: string } }>(humanId, "node.create", {
    spaceId,
    type: "doc",
    title: "初始标题",
  });
  const col = await runAs<{ node: { id: string } }>(humanId, "node.create", {
    spaceId,
    type: "collection",
    title: "任务表",
    props: {
      schema: {
        fields: [{ id: "status", name: "状态", type: "select", options: ["待办", "完成"] }],
      },
    },
  });
  const rec1 = await runAs<{ record: { id: string } }>(humanId, "record.create", {
    collectionId: col.node.id,
    title: "既有任务",
    values: { status: "待办" },
  });

  // 启动 Agent 会话并做一连串混合修改
  const sess = await runAs<{ session: { id: string } }>(agentId, "session.create", {
    title: "批量改标题、移动节点、改集合列与记录",
  });
  const sid = sess.session.id;

  await runAs(agentId, "node.updateTitle", { nodeId: targetDoc.node.id, title: "Agent 改后标题" }, sid);
  await runAs(agentId, "node.move", { nodeId: targetDoc.node.id, parentId: folder.node.id }, sid);
  await runAs(
    agentId,
    "collection.updateSchema",
    {
      collectionId: col.node.id,
      fields: [
        { id: "status", name: "状态", type: "select", options: ["待办", "完成"] },
        { id: "note", name: "备注", type: "text" },
      ],
    },
    sid,
  );
  await runAs(
    agentId,
    "record.update",
    { recordId: rec1.record.id, values: { status: "完成", note: "Agent 填写" } },
    sid,
  );
  const rec2 = await runAs<{ record: { id: string } }>(
    agentId,
    "record.create",
    { collectionId: col.node.id, title: "Agent 新建脏记录", values: { status: "待办" } },
    sid,
  );
  await runAs(agentId, "session.close", { sessionId: sid });

  // 执行一键整体撤销，零跳过！
  const undoRes = await runAs<{ reverted: number; skipped: number }>(humanId, "session.undo", {
    sessionId: sid,
  });
  assert.equal(undoRes.reverted, 5);
  assert.equal(undoRes.skipped, 0);

  // 验证文档标题和父节点均已还原
  const restoredDoc = await runAs<{ node: { title: string; parentId: string | null } }>(
    humanId,
    "node.get",
    { nodeId: targetDoc.node.id },
  );
  assert.equal(restoredDoc.node.title, "初始标题");
  assert.equal(restoredDoc.node.parentId, null);

  // 验证集合 schema 还原为 1 列，Agent 新建记录被软删，既有记录值还原为「待办」
  const queried = await runAs<{
    fields: Array<{ id: string }>;
    rows: Array<{ id: string; props: Record<string, unknown> }>;
  }>(humanId, "collection.query", { collectionId: col.node.id });
  assert.equal(queried.fields.length, 1);
  assert.equal(queried.rows.length, 1);
  assert.equal(queried.rows[0]!.id, rec1.record.id);
  assert.equal(queried.rows[0]!.props["status"], "待办");
  assert.equal(queried.rows.some((r) => r.id === rec2.record.id), false);

  // 验证哈希审计链完整
  const verified = await runAs<{ ok: boolean; checked: number }>(humanId, "change.verify", {});
  assert.equal(verified.ok, true);
  assert.ok(verified.checked >= 6);
});
