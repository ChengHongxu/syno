/**
 * M4 节点级权限聚焦视图与块级权限例外表（block_acl）集成测试：
 * - node.permissions 直接授权 + 继承链 + 块例外清单
 * - deny_read 对 Agent/成员脱敏 node.get、block.search、search（含防布尔探测）
 * - deny_read 防整篇 node.setBlocks 抹除保护
 * - deny_write 锁定块防修改/删除，同时放行同文档其他普通块的局部编辑
 * - blockAcl.remove 移除例外与审计链完整性校验
 */
import { queryFixture } from "./test-fixtures.js";
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { migrate, type PrincipalRow } from "@syno/db";
import { OperationRegistry, type BlockTree, type NodePermissionsView, type OpContext } from "@syno/operations";
import { ulid } from "@syno/shared";

const here = dirname(fileURLToPath(import.meta.url));
const envText = readFileSync(join(here, "..", "..", "..", ".env"), "utf8");
const baseUrl = /^DATABASE_URL=(.*)$/m.exec(envText)![1]!.trim();
const TEST_DB = `syno_test_m4_bacl_${Date.now().toString(36)}`;
const adminUrl = baseUrl.replace(/\/[^/]+$/, "/postgres");
const dbUrl = baseUrl.replace(/\/[^/]+$/, `/${TEST_DB}`);

const admin = new pg.Client({ connectionString: adminUrl });
let pool: pg.Pool;
let registry: OperationRegistry;

let workspaceId: string;
let spaceId: string;
let ownerId: string;
let collabHumanId: string;
let agentId: string;

async function runAs<T = unknown>(
  principalId: string,
  op: string,
  input: Record<string, unknown>,
): Promise<T> {
  const p = (
    await queryFixture<PrincipalRow>(pool, "select * from principals where id = $1", [principalId])
  ).rows[0]!;
  const ctx: OpContext = {
    principal: p,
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

  workspaceId = ulid();
  spaceId = ulid();
  ownerId = ulid();
  collabHumanId = ulid();
  agentId = ulid();

  await queryFixture(pool, "insert into workspaces (id, slug, name) values ($1, $2, $3)", [
    workspaceId,
    `ws-m4-bacl-${workspaceId.slice(-6).toLowerCase()}`,
    "M4 块级权限测试工作空间",
  ]);
  await queryFixture(
    pool,
    `insert into principals (id, workspace_id, kind, handle, display_name, owner_id, trust_level, status)
     values ($1, $4, 'human', 'owner', '负责人', null, 3, 'active'),
            ($2, $4, 'human', 'partner', '协作成员', null, 3, 'active'),
            ($3, $4, 'agent', 'summary-bot', '纪要整理助手', $1, 3, 'active')`,
    [ownerId, collabHumanId, agentId, workspaceId],
  );
  await queryFixture(
    pool,
    `insert into spaces (id, workspace_id, name, sort_key, created_by)
     values ($1, $2, '经营管理区', 'a0', $3)`,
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
      `principal:${agentId}`,
      `space:${spaceId}`,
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

test("节点级授权 + 块级权限例外表（deny_read 脱敏防探测 & deny_write 锁定保护）", async () => {
  const publicBlockId = ulid();
  const lockedClauseBlockId = ulid();
  const confidentialBlockId = ulid();

  const created = await runAs<{ node: { id: string } }>(ownerId, "node.create", {
    spaceId,
    type: "doc",
    title: "Q4 组织预算与协作决议",
    blocks: [
      { id: publicBlockId, type: "paragraph", text: "一、公开待办：本周五前汇总各组里程碑进展。" },
      { id: lockedClauseBlockId, type: "paragraph", text: "二、锁定红线：基础设施年度总预算上限锁定为 120 万。" },
      { id: confidentialBlockId, type: "paragraph", text: "三、高管薪酬包暗码：EXECUTIVE_BONUS_9941。" },
    ],
  });
  const docId = created.node.id;

  // 1. 给协作成员单独授予该节点的 editor 权限（验证节点级直接授权）
  await runAs(ownerId, "grant.create", {
    subject: `principal:${collabHumanId}`,
    relation: "editor",
    object: `node:${docId}`,
    replaceExisting: true,
  });

  // 2. 设置两条块级权限例外：
  //    - confidentialBlockId 对全部 Agent (agent:*) 禁止读取 (deny_read)
  //    - lockedClauseBlockId 对协作成员禁止修改 (deny_write)
  const denyReadRule = await runAs<{ rule: { id: string } }>(ownerId, "blockAcl.upsert", {
    nodeId: docId,
    blockId: confidentialBlockId,
    subject: "agent:*",
    effect: "deny_read",
    note: "薪酬敏感数据不对任何 Agent 开放",
  });
  await runAs(ownerId, "blockAcl.upsert", {
    nodeId: docId,
    blockId: lockedClauseBlockId,
    subject: `principal:${collabHumanId}`,
    effect: "deny_write",
    note: "预算上限红线锁定只读",
  });

  // 3. 查询 node.permissions 验证节点直接授权、空间继承授权与块例外表齐全
  const permView = await runAs<NodePermissionsView>(ownerId, "node.permissions", { nodeId: docId });
  assert.equal(permView.viewerCanManage, true);
  assert.equal(permView.directGrants.length, 1);
  assert.equal(permView.directGrants[0]!.principalId, collabHumanId);
  assert.ok(permView.inheritedGrants.some((g) => g.principalId === agentId && g.sourceType === "space"));
  assert.equal(permView.blockExceptions.length, 2);

  // 4. Agent 调用 node.get：只能看到前两段，绝不能拿到 confidentialBlockId！而 owner 仍可看到全量 3 段
  const agentRead = await runAs<{ doc: BlockTree; text: string }>(agentId, "node.get", {
    nodeId: docId,
    includeDoc: true,
  });
  assert.equal(agentRead.doc.root.length, 2);
  assert.equal(agentRead.doc.blocks[confidentialBlockId], undefined);
  assert.ok(!agentRead.text.includes("EXECUTIVE_BONUS_9941"));

  const ownerRead = await runAs<{ doc: BlockTree; text: string }>(ownerId, "node.get", {
    nodeId: docId,
    includeDoc: true,
  });
  assert.equal(ownerRead.doc.root.length, 3);
  assert.ok(ownerRead.text.includes("EXECUTIVE_BONUS_9941"));

  // 5. Agent 调用 block.search 与全文 search 搜索暗码：结果必须为 0（防布尔侧信道探测）
  const agentBlockHits = await runAs<{ blocks: unknown[] }>(agentId, "block.search", {
    query: "EXECUTIVE_BONUS_9941",
  });
  assert.equal(agentBlockHits.blocks.length, 0);

  const agentSearchHits = await runAs<{ hits: unknown[] }>(agentId, "search", {
    query: "EXECUTIVE_BONUS_9941",
  });
  assert.equal(agentSearchHits.hits.length, 0);

  // 6. Agent 尝试调用 node.setBlocks 整篇覆盖含隐藏块的文档：必须被拦截，防止误抹除隐藏块
  await assert.rejects(
    () =>
      runAs(agentId, "node.setBlocks", {
        nodeId: docId,
        blocks: [{ id: publicBlockId, type: "paragraph", text: "试图整篇覆盖" }],
      }),
    /隐藏的受保护块/,
  );

  // 7. 协作成员尝试修改 lockedClauseBlockId 被拒，但修改普通块 publicBlockId 正常放行！
  await assert.rejects(
    () =>
      runAs(collabHumanId, "node.patchBlocks", {
        nodeId: docId,
        patches: [{ op: "update", blockId: lockedClauseBlockId, text: "私自篡改预算为 500 万" }],
      }),
    /块级权限例外限制/,
  );

  await runAs(collabHumanId, "node.patchBlocks", {
    nodeId: docId,
    patches: [{ op: "update", blockId: publicBlockId, text: "一、公开待办：已完成各组里程碑汇总。" }],
  });

  // 8. 移除 deny_read 例外后，Agent 立即恢复读取该块
  await runAs(ownerId, "blockAcl.remove", {
    nodeId: docId,
    ruleId: denyReadRule.rule.id,
  });
  const agentReadAfterRemove = await runAs<{ text: string }>(agentId, "node.get", {
    nodeId: docId,
    includeDoc: true,
  });
  assert.ok(agentReadAfterRemove.text.includes("EXECUTIVE_BONUS_9941"));

  // 9. 校验审计哈希链完整
  const verified = await runAs<{ ok: boolean }>(ownerId, "change.verify", {});
  assert.equal(verified.ok, true);
});
