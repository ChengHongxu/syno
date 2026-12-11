/**
 * Phase 2 治理与安全全链路集成测试（Wave 2A-1）：
 * 1. 物化权限投影（principal_effective_access）同步与 PostgreSQL RLS 数据库级工作空间隔离
 * 2. D11 防困惑代理人（Invoker ∩ Agent 权限交集）与 service 主体收敛
 * 3. 空间级信任阶梯隔离（Space A 10 次批准不解锁 Space B）+ 2 次自动降级 + 3 次熔断器 + 全局 Agent 急停开关 + 配额不双计
 * 4. D13 受限 A2A 任务委托（depth 0→1→2 成功、depth 3 拒绝、禁止自派发/环路/越权提权、无 nodeId 任务可见）
 * 5. Critic Agent 只读初审批注（禁自审、不改审批状态）+ 空间协作准则（含 proposal.reject saveAsGuideline）
 * 6. block_acl 全通道补漏（comment.resolve/delete、portability edges.json、proposal-partial、change.undo deny_write）+ 评论 @agent 唤醒 + 评论撤销
 * 7. 块级 3-Way Merge Undo（保留人类并发编辑 + undoOf 去重）+ 审计链外部锚点 + 公开分享/已验证集合 L3 风险抬升
 */
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { migrate, type PrincipalRow } from "@syno/db";
import { OperationRegistry, syncEffectiveAccessForWorkspace, type OpContext } from "@syno/operations";
import { ulid } from "@syno/shared";
import { mintToken } from "./auth.js";
import { buildServer } from "./http.js";
import { createWorker } from "./worker.js";
import type { Config } from "./config.js";
import { readZip } from "./zip.js";

const here = dirname(fileURLToPath(import.meta.url));
const envText = readFileSync(join(here, "..", "..", "..", ".env"), "utf8");
const baseUrl = /^DATABASE_URL=(.*)$/m.exec(envText)![1]!.trim();
const TEST_DB = `syno_test_p2_gov_${Date.now().toString(36)}`;
const adminUrl = baseUrl.replace(/\/[^/]+$/, "/postgres");
const dbUrl = baseUrl.replace(/\/[^/]+$/, `/${TEST_DB}`);

const admin = new pg.Client({ connectionString: adminUrl });
let pool: pg.Pool;
let registry: OperationRegistry;
let app: ReturnType<typeof buildServer>["app"];

let wsA: string;
let wsB: string;
let ownerId: string;
let limitedHumanId: string;
let spaceAId: string;
let spaceBId: string;
let limitedHumanPat: string;

async function loadPrincipal(id: string): Promise<PrincipalRow> {
  const res = await pool.query<PrincipalRow>("select * from principals where id = $1", [id]);
  const p = res.rows[0];
  if (!p) throw new Error(`Principal not found: ${id}`);
  return p;
}

async function execAs<T = unknown>(
  principalId: string,
  op: string,
  input: Record<string, unknown>,
  extra?: Partial<OpContext>,
): Promise<T> {
  const principal = await loadPrincipal(principalId);
  const ctx: OpContext = {
    principal,
    credentialId: null,
    sessionId: null,
    pool,
    traceId: ulid(),
    audit: { audited: false },
    ...extra,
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
    port: 8787,
    databaseUrl: dbUrl,
    publicBaseUrl: "http://localhost:8787",
    mcpResource: "http://localhost:8787/mcp",
    collabPath: "/collab",
    collabDebounceMs: 2000,
    collabVerbose: false,
  };
  app = buildServer(cfg, pool, registry).app;
  await app.ready();

  wsA = ulid();
  wsB = ulid();
  ownerId = ulid();
  limitedHumanId = ulid();
  spaceAId = ulid();
  spaceBId = ulid();

  await pool.query(
    `insert into workspaces (id, slug, name)
     values ($1, $2, '治理测试工作区 A'),
            ($3, $4, '隔离对照工作区 B')`,
    [wsA, `p2-a-${wsA.slice(-6).toLowerCase()}`, wsB, `p2-b-${wsB.slice(-6).toLowerCase()}`],
  );

  await pool.query(
    `insert into principals (id, workspace_id, kind, handle, display_name, email, status)
     values ($1, $2, 'human', 'owner', '工作区管理员', 'owner@p2.test', 'active'),
            ($3, $2, 'human', 'limited', '受限协作者', 'limited@p2.test', 'active')`,
    [ownerId, wsA, limitedHumanId],
  );

  // 初始工作区 owner 授权，随后使用 grant.create / space.create 等真实 op 验证物化投影
  await pool.query(
    `insert into grants (id, workspace_id, subject, relation, object, granted_by)
     values ($1, $2, $3, 'owner', $4, $5)`,
    [ulid(), wsA, `principal:${ownerId}`, `workspace:${wsA}`, ownerId],
  );
  await pool.query(
    `insert into spaces (id, workspace_id, name, sort_key, created_by)
     values ($1, $2, '研发空间 A', 'a0', $3),
            ($4, $2, '财务保密空间 B', 'a1', $3)`,
    [spaceAId, wsA, ownerId, spaceBId],
  );

  const lTok = mintToken();
  limitedHumanPat = lTok.token;
  await pool.query(
    `insert into credentials (id, principal_id, kind, label, token_hash)
     values ($1, $2, 'pat', 'limited-pat', $3)`,
    [ulid(), limitedHumanId, lTok.hash],
  );

  // 通过真实 grant.create 授予 limitedHuman 仅空间 A 的 editor 权限
  await execAs(ownerId, "grant.create", {
    subject: `principal:${limitedHumanId}`,
    relation: "editor",
    object: `space:${spaceAId}`,
  });

  // 在隔离工作区 B 写入一条对照空间与节点，用于验证 PG RLS
  const wsBOwner = ulid();
  const wsBSpace = ulid();
  await pool.query(
    `insert into principals (id, workspace_id, kind, handle, display_name, status)
     values ($1, $2, 'human', 'b-owner', 'B 管理员', 'active')`,
    [wsBOwner, wsB],
  );
  await pool.query(
    `insert into spaces (id, workspace_id, name, sort_key, created_by)
     values ($1, $2, 'B 私有空间', 'a0', $3)`,
    [wsBSpace, wsB, wsBOwner],
  );
  await pool.query(
    `insert into nodes (id, workspace_id, space_id, type, title, props, sort_key, created_by, updated_by)
     values ($1, $2, $3, 'doc', 'B 机密文档', '{}'::jsonb, 'a0', $4, $4)`,
    [ulid(), wsB, wsBSpace, wsBOwner],
  );
});

after(async () => {
  await app?.close();
  await pool?.end();
  await admin.query(
    `select pg_terminate_backend(pid) from pg_stat_activity where datname = $1 and pid <> pg_backend_pid()`,
    [TEST_DB],
  );
  await admin.query(`drop database if exists ${TEST_DB}`).catch(() => {});
  await admin.end();
});

test("1. principal_effective_access 物化投影 + PG RLS 隔离生效", async () => {
  // limitedHuman 通过 grant.create 获得了 spaceA 的 editor → 应自动物化到 principal_effective_access
  const pea1 = await pool.query<{
    object_type: string;
    object_id: string;
    relation_rank: number;
    has_commenter: boolean;
    has_approver: boolean;
  }>(
    `select object_type, object_id, relation_rank, has_commenter, has_approver
       from principal_effective_access
      where workspace_id = $1 and principal_id = $2`,
    [wsA, limitedHumanId],
  );
  assert.deepEqual(pea1.rows, [
    {
      object_type: "space",
      object_id: spaceAId,
      relation_rank: 3,
      has_commenter: true,
      has_approver: true,
    },
  ]);

  // space.create 应同步将新空间物化给已持有 workspace 级授权的 owner
  const createdSp = await execAs<{ space: { id: string } }>(ownerId, "space.create", {
    name: "物化投影验证空间",
  });
  const ownerPea = await pool.query<{ object_id: string; relation_rank: number }>(
    `select object_id, relation_rank from principal_effective_access
      where workspace_id = $1 and principal_id = $2 and object_type = 'space' and object_id = $3`,
    [wsA, ownerId, createdSp.space.id],
  );
  assert.deepEqual(ownerPea.rows, [{ object_id: createdSp.space.id, relation_rank: 5 }]);

  // 显式全量同步函数同样幂等可用
  const client = await pool.connect();
  try {
    const count = await syncEffectiveAccessForWorkspace(client, wsA);
    assert.ok(count >= 4);
  } finally {
    client.release();
  }

  // 验证 PG RLS 策略确实启用并由非超级用户角色强制执行多租户隔离
  const polRes = await pool.query<{ cnt: string }>(
    `select count(*)::text as cnt from pg_policies
      where schemaname = 'public' and policyname like '%_workspace_isolation'`,
  );
  assert.ok(Number(polRes.rows[0]!.cnt) >= 16, "0030 应在全部 16 张核心业务表上启用 RLS 策略");

  const rlsClient = await pool.connect();
  try {
    await rlsClient.query("begin");
    // 在独立事务中临时对表所有者开启 FORCE ROW LEVEL SECURITY 验证物理行级隔离，结束后 rollback 复原
    await rlsClient.query("alter table spaces force row level security");
    await rlsClient.query("alter table nodes force row level security");
    await rlsClient.query("select set_config('syno.workspace_id', $1, true)", [wsA]);

    const visibleSpaces = await rlsClient.query<{ workspace_id: string }>("select workspace_id from spaces");
    assert.ok(visibleSpaces.rows.length >= 2);
    assert.ok(
      visibleSpaces.rows.every((r) => r.workspace_id === wsA),
      "开启 syno.workspace_id 后，无 WHERE 查询也绝不可看到工作区 B 的空间",
    );

    const visibleNodes = await rlsClient.query<{ workspace_id: string; title: string }>(
      "select workspace_id, title from nodes",
    );
    assert.ok(
      visibleNodes.rows.every((r) => r.workspace_id === wsA),
      "PG RLS 必须屏蔽工作区 B 的机密文档",
    );
    await rlsClient.query("rollback");
  } catch (err) {
    await rlsClient.query("rollback").catch(() => {});
    throw err;
  } finally {
    rlsClient.release();
  }
});

test("2. D11 防困惑代理人（Invoker ∩ Agent）+ act_by 审计 + service 主体收敛", async () => {
  // 创建一个高权共享 Agent（拥有工作区级 editor，可读写 Space A 与 Space B）
  const sharedAgent = (
    await execAs<{ agent: { id: string } }>(ownerId, "agent.create", {
      handle: "shared-bot",
      displayName: "共享助手",
      trustLevel: 3,
      initialRelation: "editor",
    })
  ).agent;

  const docA = (
    await execAs<{ node: { id: string } }>(ownerId, "node.create", {
      spaceId: spaceAId,
      title: "空间 A 公共文档",
      blocks: [{ id: "blk-a1", type: "paragraph", text: "空间 A 原文" }],
    })
  ).node.id;

  const docB = (
    await execAs<{ node: { id: string } }>(ownerId, "node.create", {
      spaceId: spaceBId,
      title: "空间 B 财务机密文档",
      blocks: [{ id: "blk-b1", type: "paragraph", text: "机密工资单" }],
    })
  ).node.id;

  const limitedPrincipal = await loadPrincipal(limitedHumanId);

  // 困惑代理人攻击拦截：Agent 本身能访问 docB，但触发人 limitedHuman 无权访问 Space B → 必须 403 拒绝
  await assert.rejects(
    execAs(sharedAgent.id, "node.get", { nodeId: docB }, { actByPrincipal: limitedPrincipal }),
    /委托权限不足/,
  );
  await assert.rejects(
    execAs(
      sharedAgent.id,
      "node.updateTitle",
      { nodeId: docB, title: "篡改机密标题" },
      { actByPrincipal: limitedPrincipal },
    ),
    /委托权限不足/,
  );

  // 正常交集委托：Agent 与 limitedHuman 均对 docA 拥有 editor → 允许执行并写入 act_by / ip / ua
  await execAs(
    sharedAgent.id,
    "node.updateTitle",
    { nodeId: docA, title: "经委托更新的标题" },
    {
      actByPrincipal: limitedPrincipal,
      clientMeta: { ip: "203.0.113.9", userAgent: "syno-test/2.0" },
    },
  );

  const actAudit = await pool.query<{
    principal_id: string;
    act_by: string | null;
    ip_addr: string | null;
    user_agent: string | null;
  }>(
    `select principal_id, act_by, ip_addr, user_agent
       from changes
      where workspace_id = $1 and node_id = $2 and op = 'node.updateTitle'
      order by seq desc limit 1`,
    [wsA, docA],
  );
  assert.deepEqual(actAudit.rows[0], {
    principal_id: sharedAgent.id,
    act_by: limitedHumanId,
    ip_addr: "203.0.113.9",
    user_agent: "syno-test/2.0",
  });

  // 提案重放时的 Invoker ∩ Agent 校验：提案提交时 limitedHuman 有权，批准前撤权则重放必须失败
  const propRes = await execAs<{ proposal: { id: string } }>(
    sharedAgent.id,
    "node.delete",
    { nodeId: docA, rationale: "受委托删除测试" },
    { actByPrincipal: limitedPrincipal },
  );
  await execAs(ownerId, "grant.revoke", {
    subject: `principal:${limitedHumanId}`,
    object: `space:${spaceAId}`,
  });
  await assert.rejects(
    execAs(ownerId, "proposal.approve", { proposalId: propRes.proposal.id }),
    /委托权限不足/,
  );
  // 恢复 limitedHuman 对 Space A 的权限并驳回该测试提案
  await execAs(ownerId, "grant.create", {
    subject: `principal:${limitedHumanId}`,
    relation: "editor",
    object: `space:${spaceAId}`,
  });
  await execAs(ownerId, "proposal.reject", { proposalId: propRes.proposal.id, reason: "测试清理" });

  // service 主体收敛：禁止调用 humanOnly，且 L2 操作遵循信任阶梯走提案
  const svcId = ulid();
  await pool.query(
    `insert into principals (id, workspace_id, kind, handle, display_name, trust_level, status)
     values ($1, $2, 'service', 'ci-svc', 'CI 服务账号', 0, 'active')`,
    [svcId, wsA],
  );
  await execAs(ownerId, "grant.create", {
    subject: `principal:${svcId}`,
    relation: "editor",
    object: `space:${spaceAId}`,
  });
  await assert.rejects(
    execAs(svcId, "workspace.setAgentsFrozen", { frozen: true }),
    /只能由人类操作/,
  );
  const svcPatch = await execAs<{ proposal?: { status: string } }>(svcId, "node.patchBlocks", {
    nodeId: docA,
    patches: [{ op: "update", blockId: "blk-a1", text: "service 改写应进提案" }],
  });
  assert.equal(svcPatch.proposal?.status, "pending_approval", "L0 service 主体的 L2 操作必须进入提案");
});

test("3. 空间级信任阶梯 + 2次自动降级 + 3次熔断 + 全局急停 + 配额不双计", async () => {
  const spaceAgent = (
    await execAs<{ agent: { id: string } }>(ownerId, "agent.create", {
      handle: "space-trust-bot",
      displayName: "空间信任测试助手",
      trustLevel: 0,
      initialRelation: "editor",
      spaceIds: [spaceAId, spaceBId],
    })
  ).agent;

  const docA = (
    await execAs<{ node: { id: string } }>(ownerId, "node.create", {
      spaceId: spaceAId,
      title: "信任阶梯文档 A",
      blocks: [{ id: "st-a", type: "paragraph", text: "v0" }],
    })
  ).node.id;
  const docB = (
    await execAs<{ node: { id: string } }>(ownerId, "node.create", {
      spaceId: spaceBId,
      title: "信任阶梯文档 B",
      blocks: [{ id: "st-b", type: "paragraph", text: "v0" }],
    })
  ).node.id;

  // 在 Space A 连续提交并批准 10 次 L2 提案 → 仅 Space A 自动升级至 L3
  let lastPromo: { spaceId?: string; from: number; to: number } | null = null;
  for (let i = 1; i <= 10; i++) {
    const p = await execAs<{ proposal: { id: string; status: string } }>(
      spaceAgent.id,
      "node.patchBlocks",
      {
        nodeId: docA,
        patches: [{ op: "update", blockId: "st-a", text: `v${i}` }],
      },
    );
    assert.equal(p.proposal.status, "pending_approval");
    const appRes = await execAs<{ promoted: { spaceId?: string; from: number; to: number } | null }>(
      ownerId,
      "proposal.approve",
      { proposalId: p.proposal.id },
    );
    lastPromo = appRes.promoted;
  }
  assert.ok(lastPromo);
  assert.equal(lastPromo.spaceId, spaceAId);
  assert.equal(lastPromo.from, 0);
  assert.equal(lastPromo.to, 3);

  // Space A 现已自动直写 L2，但 Space B 仍为 L0（必须进提案）！
  const directA = await execAs<{ node?: { id: string }; proposal?: unknown }>(
    spaceAgent.id,
    "node.patchBlocks",
    {
      nodeId: docA,
      patches: [{ op: "update", blockId: "st-a", text: "Space A 自动直写成功" }],
    },
  );
  assert.ok(directA.node, "Space A 升级后 L2 应直接执行");
  assert.equal(directA.proposal, undefined);

  const propB = await execAs<{ proposal?: { id: string; status: string } }>(
    spaceAgent.id,
    "node.patchBlocks",
    {
      nodeId: docB,
      patches: [{ op: "update", blockId: "st-b", text: "Space B 仍应走提案" }],
    },
  );
  assert.equal(propB.proposal?.status, "pending_approval", "Space A 的信任绝不能跨空间解锁 Space B");

  const statusA = (
    await execAs<{ status: { trustLevel: number; autoExecuteL2: boolean } }>(
      ownerId,
      "agent.trustStatus",
      { agentId: spaceAgent.id, spaceId: spaceAId },
    )
  ).status;
  const statusB = (
    await execAs<{ status: { trustLevel: number; autoExecuteL2: boolean } }>(
      ownerId,
      "agent.trustStatus",
      { agentId: spaceAgent.id, spaceId: spaceBId },
    )
  ).status;
  assert.equal(statusA.trustLevel, 3);
  assert.equal(statusB.trustLevel, 0);

  // 连续 2 次驳回（在 Space A 上发 L3 删除提案）→ 自动降级回 L2
  for (let i = 1; i <= 2; i++) {
    const delP = await execAs<{ proposal: { id: string } }>(spaceAgent.id, "node.delete", {
      nodeId: docA,
      rationale: `误删测试 ${i}`,
    });
    await execAs(ownerId, "proposal.reject", {
      proposalId: delP.proposal.id,
      reason: `驳回原因 ${i}`,
    });
  }
  const after2 = (
    await execAs<{ status: { trustLevel: number; consecutiveRejections: number } }>(
      ownerId,
      "agent.trustStatus",
      { agentId: spaceAgent.id, spaceId: spaceAId },
    )
  ).status;
  assert.equal(after2.trustLevel, 2, "连续 2 次驳回应自动降级至 L2");
  assert.equal(after2.consecutiveRejections, 2);

  // 降级后 L2 在 Space A 重新进入提案，再驳回 1 次（第 3 次连续驳回）→ 触发空间熔断器！
  const propA3 = await execAs<{ proposal: { id: string; status: string } }>(
    spaceAgent.id,
    "node.patchBlocks",
    {
      nodeId: docA,
      patches: [{ op: "update", blockId: "st-a", text: "第 3 次将触发熔断" }],
    },
  );
  assert.equal(propA3.proposal.status, "pending_approval");
  await execAs(ownerId, "proposal.reject", {
    proposalId: propA3.proposal.id,
    reason: "第 3 次连续驳回",
  });

  // 熔断后 Space A 内连 L1 写入也被阻断，但 Space B 不受影响
  await assert.rejects(
    execAs(spaceAgent.id, "node.updateTitle", { nodeId: docA, title: "熔断期间尝试改标题" }),
    /熔断暂停/,
  );
  const titleB = await execAs<{ node: { title: string } }>(spaceAgent.id, "node.updateTitle", {
    nodeId: docB,
    title: "Space B 正常可写",
  });
  assert.equal(titleB.node.title, "Space B 正常可写");

  // 人类调用 agent.resetTrust 解封 Space A
  await execAs(ownerId, "agent.resetTrust", {
    agentId: spaceAgent.id,
    spaceId: spaceAId,
    unfreeze: true,
  });
  const titleAAfterUnfreeze = await execAs<{ node: { title: string } }>(
    spaceAgent.id,
    "node.updateTitle",
    { nodeId: docA, title: "解封后恢复正常" },
  );
  assert.equal(titleAAfterUnfreeze.node.title, "解封后恢复正常");

  // 全局急停开关（workspace.setAgentsFrozen）
  const freezeOn = await execAs<{ agentsFrozen: boolean }>(ownerId, "workspace.setAgentsFrozen", {
    frozen: true,
    reason: "紧急排查异常 Agent",
  });
  assert.equal(freezeOn.agentsFrozen, true);
  const freezeState = await execAs<{ agentsFrozen: boolean }>(
    spaceAgent.id,
    "workspace.getAgentsFrozen",
    {},
  );
  assert.equal(freezeState.agentsFrozen, true);

  await assert.rejects(
    execAs(spaceAgent.id, "node.updateTitle", { nodeId: docA, title: "急停期禁止写" }),
    /全局急停冻结/,
  );
  // 人类操作不受全局急停影响
  await execAs(ownerId, "node.updateTitle", { nodeId: docA, title: "人类在急停期正常编辑" });

  // 解除全局急停
  await execAs(ownerId, "workspace.setAgentsFrozen", { frozen: false });
  await execAs(spaceAgent.id, "node.updateTitle", { nodeId: docA, title: "解除急停后恢复" });

  // 配额不双计验证：新建限额 1 次/小时的 Agent，提 1 条提案并被批准后，只计 1 次，第 2 次才触发限流
  const quotaBot = (
    await execAs<{ agent: { id: string } }>(ownerId, "agent.create", {
      handle: "quota-bot",
      displayName: "配额验证助手",
      trustLevel: 0,
      quota: { maxWritesPerHour: 2 },
      initialRelation: "editor",
      spaceIds: [spaceAId],
    })
  ).agent;
  const qp1 = await execAs<{ proposal: { id: string } }>(quotaBot.id, "node.patchBlocks", {
    nodeId: docA,
    patches: [{ op: "update", blockId: "st-a", text: "quota 1" }],
  });
  await execAs(ownerId, "proposal.approve", { proposalId: qp1.proposal.id });
  // 若存在双计，此时已计为 2/2 会立刻报错；修复后只计 1/2，因此第 2 次写入必须成功！
  await execAs(quotaBot.id, "node.updateTitle", { nodeId: docA, title: "配额第 2 次写入成功" });
  await assert.rejects(
    execAs(quotaBot.id, "node.updateTitle", { nodeId: docA, title: "配额第 3 次应被限流" }),
    /配额上限/,
  );
});

test("4. D13 受限 A2A 任务委托（depth 0→1→2，depth 3/自派发/越权提权被拒，无 nodeId 可见）", async () => {
  const mkAgent = async (handle: string, relation: "viewer" | "editor", spaceIds: string[]) =>
    (
      await execAs<{ agent: { id: string } }>(ownerId, "agent.create", {
        handle,
        displayName: handle,
        trustLevel: 2,
        initialRelation: relation,
        spaceIds,
      })
    ).agent.id;

  const agentA = await mkAgent("a2a-alpha", "editor", [spaceAId]);
  const agentB = await mkAgent("a2a-beta", "editor", [spaceAId, spaceBId]);
  const agentC = await mkAgent("a2a-gamma", "viewer", [spaceAId, spaceBId]);
  const agentD = await mkAgent("a2a-delta", "viewer", [spaceAId]);

  // 人类派发无 nodeId 任务（depth = 0）给 Agent A
  const t0 = await execAs<{ taskId: string; delegationDepth: number }>(
    ownerId,
    "agent.dispatchTask",
    {
      agentId: agentA,
      title: "跨空间研究整理",
      instruction: "汇总 Space A 近期资料并拆分子任务",
      spaceId: spaceAId,
      scopeRelation: "editor",
    },
  );
  assert.equal(t0.delegationDepth, 0);

  // 无 nodeId 任务通过 agent.listTasks({ mine: true }) 对 Agent A 可见
  const listA = await execAs<{ tasks: Array<{ id: string; nodeId: string | null; status: string }> }>(
    agentA,
    "agent.listTasks",
    { mine: true },
  );
  const found0 = listA.tasks.find((t) => t.id === t0.taskId);
  assert.ok(found0, "无 nodeId 的任务应出现在 agent.listTasks");
  assert.equal(found0.nodeId, null);
  assert.equal(found0.status, "queued");

  // Agent A 更新进度
  const up0 = await execAs<{ task: { status: string; progressPercent: number } }>(
    agentA,
    "agent.updateTask",
    { taskId: t0.taskId, status: "running", progressPercent: 40, progressMessage: "正在拆分" },
  );
  assert.equal(up0.task.status, "running");
  assert.equal(up0.task.progressPercent, 40);

  // 禁止自派发
  await assert.rejects(
    execAs(agentA, "agent.dispatchTask", {
      agentId: agentA,
      instruction: "派给自己",
      parentTaskId: t0.taskId,
      spaceId: spaceAId,
    }),
    /向自身派发/,
  );

  // depth 0 → 1 成功（Agent A → Agent B）
  const t1 = await execAs<{ taskId: string; delegationDepth: number }>(
    agentA,
    "agent.dispatchTask",
    {
      agentId: agentB,
      instruction: "核查 Space A 章节 1",
      parentTaskId: t0.taskId,
      spaceId: spaceAId,
      scopeRelation: "editor",
    },
  );
  assert.equal(t1.delegationDepth, 1);

  // 禁止环路（Agent B 不能反派给 Agent A）
  await assert.rejects(
    execAs(agentB, "agent.dispatchTask", {
      agentId: agentA,
      instruction: "回派形成环路",
      parentTaskId: t1.taskId,
      spaceId: spaceAId,
    }),
    /环路/,
  );

  // 禁止作用域越界（不能向仅 viewer 的 Agent C 授予 editor，也不能扩大到 Space B 或授予 owner）
  await assert.rejects(
    execAs(agentB, "agent.dispatchTask", {
      agentId: agentC,
      instruction: "越权要求 editor",
      parentTaskId: t1.taskId,
      spaceId: spaceAId,
      scopeRelation: "editor",
    }),
    /缺少目标资源的 editor 权限/,
  );
  await assert.rejects(
    execAs(agentB, "agent.dispatchTask", {
      agentId: agentC,
      instruction: "越权要求 owner",
      parentTaskId: t1.taskId,
      spaceId: spaceAId,
      scopeRelation: "owner",
    }),
    /禁止授予 owner/,
  );
  await assert.rejects(
    execAs(agentB, "agent.dispatchTask", {
      agentId: agentC,
      instruction: "越权跨到 Space B",
      parentTaskId: t1.taskId,
      spaceId: spaceBId,
      scopeRelation: "viewer",
    }),
    /作用域越界/,
  );

  // depth 1 → 2 成功（Agent B → Agent C，作用域收敛为 viewer）
  const t2 = await execAs<{ taskId: string; delegationDepth: number }>(
    agentB,
    "agent.dispatchTask",
    {
      agentId: agentC,
      instruction: "只读核验引用来源",
      parentTaskId: t1.taskId,
      spaceId: spaceAId,
      scopeRelation: "viewer",
    },
  );
  assert.equal(t2.delegationDepth, 2);

  // depth 2 → 3 必须被硬上限拒绝！
  await assert.rejects(
    execAs(agentC, "agent.dispatchTask", {
      agentId: agentD,
      instruction: "第 3 层转包",
      parentTaskId: t2.taskId,
      spaceId: spaceAId,
      scopeRelation: "viewer",
    }),
    /最大委托深度上限/,
  );
});

test("5. Critic Agent 只读初审批注 + 空间协作准则（含 proposal.reject saveAsGuideline）", async () => {
  const writerBot = (
    await execAs<{ agent: { id: string } }>(ownerId, "agent.create", {
      handle: "writer-bot",
      displayName: "撰写助手",
      trustLevel: 0,
      initialRelation: "editor",
      spaceIds: [spaceAId],
    })
  ).agent;

  const criticBot = (
    await execAs<{ agent: { id: string } }>(ownerId, "agent.create", {
      handle: "critic-bot",
      displayName: "审校 Critic",
      trustLevel: 0,
      agentKind: "critic",
      initialRelation: "viewer",
      spaceIds: [spaceAId],
    })
  ).agent;

  await pool.query("update spaces set critic_agent_id = $2 where id = $1", [spaceAId, criticBot.id]);

  const doc = (
    await execAs<{ node: { id: string } }>(ownerId, "node.create", {
      spaceId: spaceAId,
      title: "API 规范",
      blocks: [{ id: "api-1", type: "paragraph", text: "v1 规范内容" }],
    })
  ).node.id;

  await pool.query(
    "insert into space_guidelines (id,workspace_id,space_id,title,rule_text,created_by) values ($1,$2,$3,$4,$5,$6)",
    [ulid(), wsA, spaceAId, "接口规则", "禁止：破坏性修改", ownerId],
  );
  const prop = await execAs<{ proposal: { id: string } }>(writerBot.id, "node.patchBlocks", {
    nodeId: doc,
    patches: [{ op: "update", blockId: "api-1", text: "v2 破坏性修改" }],
    rationale: "更新接口字段",
  });

  const worker = createWorker(pool, { outboxBatchSize: 500 });
  await worker.runOutboxOnce();
  await worker.runOutboxOnce();
  const tasks = await pool.query<{ scope_grant: { relation: string } }>(
    "select scope_grant from agent_tasks where review_proposal_id = $1 and assignee_agent_id = $2",
    [prop.proposal.id, criticBot.id],
  );
  assert.deepEqual(tasks.rows.map((task) => task.scope_grant.relation), ["viewer"]);
  const dispatch = await pool.query<{ task_id: string }>(
    `select payload->>'taskId' as task_id from outbox_events
      where op = 'agent.dispatchTask' and payload->>'proposalId' = $1`, [prop.proposal.id],
  );
  assert.equal(dispatch.rows.length, 1);

  // 禁止自审
  await assert.rejects(
    execAs(writerBot.id, "proposal.annotateReview", {
      proposalId: prop.proposal.id,
      verdict: "pass",
      riskSummary: "自审放行",
    }),
    /禁止自审/,
  );

  // 只读 Critic Agent 提交初审批注，且提案仍保持 open（不批准不驳回）
  const rev = await execAs<{ review: { id: string; verdict: string; reviewerKind: string } }>(
    criticBot.id,
    "proposal.annotateReview",
    {
      proposalId: prop.proposal.id,
      verdict: "block_recommended",
      riskSummary: "存在破坏性接口字段删除风险",
      findings: [
        {
          severity: "high",
          category: "breaking-change",
          blockId: "api-1",
          message: "缺少向后兼容迁移说明",
        },
      ],
    },
  );
  assert.equal(rev.review.verdict, "block_recommended");
  assert.equal(rev.review.reviewerKind, "agent");

  const listed = await execAs<{
    proposals: Array<{ id: string; status: string; reviews?: Array<{ id: string; verdict: string }> }>;
  }>(ownerId, "proposal.list", { status: "open", nodeId: doc });
  const targetProp = listed.proposals.find((p) => p.id === prop.proposal.id);
  assert.ok(targetProp);
  assert.equal(targetProp.status, "open", "Critic 初审不得改变提案 open 状态");
  assert.equal(targetProp.reviews?.length, 2);
  assert.equal(targetProp.reviews?.find((review) => review.id === rev.review.id)?.verdict, "block_recommended");

  const revList = await execAs<{ reviews: Array<{ id: string; findings: Array<{ category: string; blockId?: string }> }> }>(
    criticBot.id,
    "proposal.listReviews",
    { proposalId: prop.proposal.id },
  );
  assert.equal(revList.reviews.length, 2);
  assert.deepEqual(revList.reviews.flatMap(({ findings }) => findings)
    .filter(({ category }) => category === "space_guideline").map(({ blockId }) => blockId), ["api-1"]);

  await execAs(ownerId, "blockAcl.upsert", {
    nodeId: doc, blockId: "api-1", subject: `principal:${limitedHumanId}`, effect: "deny_read",
  });
  const limitedReviews = await execAs<{ reviews: Array<{ findings: Array<{ blockId?: string }> }> }>(
    limitedHumanId, "proposal.listReviews", { proposalId: prop.proposal.id },
  );
  assert.equal(limitedReviews.reviews.length, 2);
  assert.ok(limitedReviews.reviews.every(({ findings }) => findings.every(({ blockId }) => blockId !== "api-1")));

  // 人类驳回提案并勾选 saveAsGuideline → 自动沉淀到 space_guidelines
  const rejRes = await execAs<{ ok: boolean; guidelineIds?: string[] }>(ownerId, "proposal.reject", {
    proposalId: prop.proposal.id,
    reason: "所有公开 API 变更必须附带向后兼容弃用周期",
    saveAsGuideline: { title: "API 兼容性准则" },
  });
  assert.equal(rejRes.ok, true);
  assert.equal(rejRes.guidelineIds?.length, 1);

  // Agent 可通过 space.listGuidelines 读取空间规范
  const glList = await execAs<{
    guidelines: Array<{ id: string; title: string; ruleText: string; sourceProposalId: string | null }>;
  }>(writerBot.id, "space.listGuidelines", { spaceId: spaceAId });
  const g0 = glList.guidelines.find((g) => g.title === "API 兼容性准则");
  assert.ok(g0);
  assert.equal(g0.ruleText, "所有公开 API 变更必须附带向后兼容弃用周期");
  assert.equal(g0.sourceProposalId, prop.proposal.id);

  // 手动新增与停用准则
  const addedG = await execAs<{ guideline: { id: string } }>(ownerId, "space.addGuideline", {
    spaceId: spaceAId,
    title: "术语统一",
    ruleText: "统一使用同知而非旧代号",
  });
  await execAs(ownerId, "space.deleteGuideline", {
    spaceId: spaceAId,
    guidelineId: addedG.guideline.id,
  });
  const afterDel = await execAs<{ guidelines: Array<{ id: string }> }>(
    writerBot.id,
    "space.listGuidelines",
    { spaceId: spaceAId },
  );
  assert.ok(!afterDel.guidelines.some((g) => g.id === addedG.guideline.id));
});

test("6. 评论 @agent 唤醒、评论 block_acl 防泄露、评论会话撤销与 portability edges.json 过滤", async () => {
  const mentionBot = (
    await execAs<{ agent: { id: string } }>(ownerId, "agent.create", {
      handle: "comment-bot",
      displayName: "评论唤醒助手",
      trustLevel: 2,
      initialRelation: "editor",
      spaceIds: [spaceAId],
    })
  ).agent;

  const secretDocB = (
    await execAs<{ node: { id: string } }>(ownerId, "node.create", {
      spaceId: spaceBId,
      title: "机密空间 B 节点",
      blocks: [{ id: "sec-b", type: "paragraph", text: "财务内部细节" }],
    })
  ).node.id;

  const docA = (
    await execAs<{ node: { id: string } }>(ownerId, "node.create", {
      spaceId: spaceAId,
      title: "含隐藏块与跨空间链接的文档",
      blocks: [
        { id: "vis-1", type: "paragraph", text: "公开段落" },
        {
          id: "vis-cross",
          type: "paragraph",
          content: [
            {
              type: "text",
              text: "引用机密页",
              marks: [{ type: "link", attrs: { href: `/p/${secretDocB}` } }],
            },
          ],
        },
        {
          id: "hid-1",
          type: "paragraph",
          content: [
            {
              type: "text",
              text: "隐藏段落链接",
              marks: [{ type: "link", attrs: { href: `/p/${secretDocB}` } }],
            },
          ],
        },
      ],
    })
  ).node.id;

  // 在隐藏块 hid-1 上设置对 limitedHuman 的 deny_read，并由 owner 留一条锚定评论
  await execAs(ownerId, "blockAcl.upsert", {
    nodeId: docA,
    blockId: "hid-1",
    subject: `principal:${limitedHumanId}`,
    effect: "deny_read",
  });
  const hiddenComment = await execAs<{ comment: { id: string } }>(ownerId, "comment.create", {
    nodeId: docA,
    blockId: "hid-1",
    body: "隐藏块内部讨论",
  });

  // limitedHuman 不得解决或删除隐藏块上的评论
  await assert.rejects(
    execAs(limitedHumanId, "comment.resolve", {
      nodeId: docA,
      commentId: hiddenComment.comment.id,
      resolved: true,
    }),
    /受保护或无权查看/,
  );
  await assert.rejects(
    execAs(limitedHumanId, "comment.delete", {
      nodeId: docA,
      commentId: hiddenComment.comment.id,
    }),
    /受保护或无权查看/,
  );

  // 在公开块发表评论并 @comment-bot → 应写入 node_mentions 与 agent.mention outbox
  await execAs(ownerId, "node.patchBlocks", {
    nodeId: docA, patches: [{ op: "update", blockId: "vis-1", text: "正文 @comment-bot" }],
  });
  const cmMention = await execAs<{ comment: { id: string } }>(ownerId, "comment.create", {
    nodeId: docA,
    blockId: "vis-1",
    body: "请 @comment-bot 协助补充数据口径",
  });
  const outboxEv = await pool.query<{ op: string; payload: Record<string, unknown> }>(
    `select op, payload from outbox_events
      where workspace_id = $1 and op = 'agent.mention' and node_id = $2
      order by created_at desc limit 1`,
    [wsA, docA],
  );
  assert.equal(outboxEv.rows.length, 1);
  assert.equal(outboxEv.rows[0]!.payload["agentId"], mentionBot.id);
  const bothSources = await pool.query<{ source: string }>(
    `select source from node_mentions where source_node_id = $1 and target_principal_id = $2 and block_id = 'vis-1'
     order by source`, [docA, mentionBot.id],
  );
  assert.deepEqual(bothSources.rows, [{ source: "comment" }, { source: "doc" }]);
  await execAs(ownerId, "node.patchBlocks", {
    nodeId: docA, patches: [{ op: "update", blockId: "vis-1", text: "正文重新索引" }],
  });
  const mention = await pool.query<{ source: string }>(
    "select source from node_mentions where source_node_id = $1 and target_principal_id = $2 and block_id = 'vis-1'",
    [docA, mentionBot.id],
  );
  assert.deepEqual(mention.rows, [{ source: "comment" }]);

  // Agent 在会话内发表评论并解决 owner 的评论 → session.undo 应完整撤回
  const sess = (
    await execAs<{ session: { id: string } }>(mentionBot.id, "session.create", {
      title: "评论协助会话",
    })
  ).session;
  const botComment = await execAs<{ comment: { id: string } }>(
    mentionBot.id,
    "comment.create",
    { nodeId: docA, blockId: "vis-1", body: "Agent 补充评论" },
    { sessionId: sess.id },
  );
  await execAs(
    mentionBot.id,
    "comment.resolve",
    { nodeId: docA, commentId: cmMention.comment.id, resolved: true },
    { sessionId: sess.id },
  );
  await execAs(ownerId, "session.undo", { sessionId: sess.id });

  const afterUndoComments = await execAs<{
    comments: Array<{ id: string; status: string }>;
  }>(ownerId, "comment.list", { nodeId: docA });
  assert.ok(
    !afterUndoComments.comments.some((c) => c.id === botComment.comment.id),
    "session.undo 应撤销 Agent 新建的评论",
  );
  assert.equal(
    afterUndoComments.comments.find((c) => c.id === cmMention.comment.id)?.status,
    "open",
    "session.undo 应恢复评论为 open 状态",
  );

  // portability 导出：limitedHuman 导出时 json/edges.json 必须剔除隐藏块出边和指向无权访问节点 secretDocB 的边
  const exportRes = await app.inject({
    method: "GET",
    url: "/api/export/workspace.zip",
    headers: { authorization: `Bearer ${limitedHumanPat}` },
  });
  assert.equal(exportRes.statusCode, 200);
  const entries = readZip(exportRes.rawPayload);
  const edgesEntry = entries.find((e) => e.name === "json/edges.json");
  assert.ok(edgesEntry);
  const exportedEdges = JSON.parse(edgesEntry.data.toString("utf8")) as Array<{
    src_node: string;
    src_block: string | null;
    dst_node: string | null;
  }>;
  assert.ok(
    !exportedEdges.some((e) => e.src_block === "hid-1" || e.dst_node === secretDocB),
    "json/edges.json 不得泄露隐藏块出边或无权访问的目标节点边",
  );

  // proposal-partial 脱敏：由对 hid-1 无读权的受限审批人部分批准提案时，resolution 不得泄露隐藏块原文
  const docPartial = (
    await execAs<{ node: { id: string } }>(ownerId, "node.create", {
      spaceId: spaceAId,
      title: "部分接受隐藏块保护文档",
      blocks: [
        { id: "p-vis", type: "paragraph", text: "可见段落原文" },
        { id: "p-sec", type: "paragraph", text: "TOP_SECRET_SALARY_99999" },
      ],
    })
  ).node.id;
  await execAs(ownerId, "blockAcl.upsert", {
    nodeId: docPartial,
    blockId: "p-sec",
    subject: `principal:${limitedHumanId}`,
    effect: "deny_read",
  });
  const propHidden = await execAs<{ proposal: { id: string } }>(mentionBot.id, "proposal.create", {
    title: "含隐藏块引用的多条补丁提案",
    changes: [
      {
        op: "node.patchBlocks",
        input: {
          nodeId: docPartial,
          patches: [
            { op: "update", blockId: "p-vis", text: "可见段落新版" },
            { op: "update", blockId: "p-sec", text: "试图修改隐藏块" },
          ],
        },
      },
    ],
  });
  const listedForLimited = await execAs<{
    proposals: Array<{ id: string; changes: Array<{ changeId: string }> }>;
  }>(limitedHumanId, "proposal.list", { status: "open", nodeId: docPartial });
  const targetChId = listedForLimited.proposals.find((p) => p.id === propHidden.proposal.id)
    ?.changes[0]?.changeId;
  assert.ok(targetChId);

  const partialRes = await execAs<{
    status: string;
    resolution: { acceptedItems: string[]; skippedItems: string[] } | null;
  }>(limitedHumanId, "proposal.approve", {
    proposalId: propHidden.proposal.id,
    selections: [{ changeId: targetChId, itemKeys: ["0"] }],
  });
  assert.equal(partialRes.status, "partial");
  const resText = JSON.stringify(partialRes.resolution);
  assert.ok(!resText.includes("TOP_SECRET_SALARY_99999"), "proposals.resolution 绝不能泄露 deny_read 块原文");
});

test("7. 3-Way Merge Undo + deny_write 保护 + 审计锚点 + 公开分享与已验证集合 L3 抬升", async () => {
  const undoBot = (
    await execAs<{ agent: { id: string } }>(ownerId, "agent.create", {
      handle: "undo-bot",
      displayName: "撤销测试助手",
      trustLevel: 3,
      initialRelation: "editor",
      spaceIds: [spaceAId],
    })
  ).agent;

  const doc = (
    await execAs<{ node: { id: string } }>(ownerId, "node.create", {
      spaceId: spaceAId,
      title: "三方合并撤销文档",
      blocks: [
        { id: "u-a", type: "paragraph", text: "A0" },
        { id: "u-b", type: "paragraph", text: "B0" },
        { id: "u-lock", type: "paragraph", text: "锁定块原文" },
      ],
    })
  ).node.id;

  // Agent 在会话内修改块 A → A1
  const sess = (
    await execAs<{ session: { id: string } }>(undoBot.id, "session.create", {
      title: "3-way undo 测试会话",
    })
  ).session;
  const patchA = await execAs<{ changeId: string }>(
    undoBot.id,
    "node.patchBlocks",
    {
      nodeId: doc,
      patches: [{ op: "update", blockId: "u-a", text: "A1" }],
    },
    { sessionId: sess.id },
  );

  // 人类并发修改块 B → B1
  await execAs(ownerId, "node.patchBlocks", {
    nodeId: doc,
    patches: [{ op: "update", blockId: "u-b", text: "B1-human" }],
  });

  // 3-Way Merge 撤销 patchA：块 A 回退至 A0，同时必须完整保留人类对块 B 的 B1-human！
  const attempts = await Promise.allSettled([1, 2].map(() =>
    execAs<{ ok: boolean; skippedBlocks: string[] }>(ownerId, "change.undo", { changeId: patchA.changeId }),
  ));
  const [success, duplicate] = attempts.sort((a, b) => Number(a.status === "rejected") - Number(b.status === "rejected"));
  assert.ok(success?.status === "fulfilled" && duplicate?.status === "rejected");
  assert.match(String(duplicate.reason), /该变更已被撤销/);
  const undoRes = success.value;
  assert.equal(undoRes.ok, true);
  assert.deepEqual(undoRes.skippedBlocks, []);

  const afterUndo = await execAs<{
    doc: { blocks: Record<string, { content: Array<{ text?: string }> }> };
  }>(ownerId, "node.get", { nodeId: doc });
  assert.equal(afterUndo.doc.blocks["u-a"]?.content[0]?.text, "A0");
  assert.equal(afterUndo.doc.blocks["u-b"]?.content[0]?.text, "B1-human");
  const missingBaseline = await execAs<{ changeId: string }>(ownerId, "node.patchBlocks", {
    nodeId: doc, patches: [{ op: "update", blockId: "u-b", text: "B2-human" }],
  });
  await pool.query("update changes set after_doc = null where id = $1", [missingBaseline.changeId]);
  await assert.rejects(execAs(ownerId, "change.undo", { changeId: missingBaseline.changeId }), /缺少可验证的后态快照/);

  // session.undo 应识别 payload->>'undoOf' 并跳过已被 change.undo 撤回的 patchA
  const sessUndo = await execAs<{ reverted: number; skipped: number }>(ownerId, "session.undo", {
    sessionId: sess.id,
  });
  assert.equal(sessUndo.reverted, 0);
  assert.equal(sessUndo.skipped, 1);

  // 同块冲突保护：Agent 改块 A → A2，人类随后改块 A → A3-human，非 force 撤销应跳过块 A 并在 skippedBlocks 报告
  const patchA2 = await execAs<{ changeId: string }>(undoBot.id, "node.patchBlocks", {
    nodeId: doc,
    patches: [{ op: "update", blockId: "u-a", text: "A2" }],
  });
  await execAs(ownerId, "node.patchBlocks", {
    nodeId: doc,
    patches: [{ op: "update", blockId: "u-a", text: "A3-human" }],
  });
  const conflictUndo = await execAs<{ skippedBlocks: string[] }>(ownerId, "change.undo", {
    changeId: patchA2.changeId,
  });
  assert.deepEqual(conflictUndo.skippedBlocks, ["u-a"]);
  const afterConflict = await execAs<{
    doc: { blocks: Record<string, { content: Array<{ text?: string }> }> };
  }>(ownerId, "node.get", { nodeId: doc });
  assert.equal(afterConflict.doc.blocks["u-a"]?.content[0]?.text, "A3-human");

  // block_acl deny_write 保护：受限人类编辑者不得通过 change.undo 覆写锁定块
  await execAs(ownerId, "blockAcl.upsert", {
    nodeId: doc,
    blockId: "u-lock",
    subject: `principal:${limitedHumanId}`,
    effect: "deny_write",
  });
  const lockPatch = await execAs<{ changeId: string }>(ownerId, "node.patchBlocks", {
    nodeId: doc,
    patches: [{ op: "update", blockId: "u-lock", text: "锁定块新版" }],
  });
  await assert.rejects(
    execAs(limitedHumanId, "change.undo", { changeId: lockPatch.changeId }),
    /已被锁定/,
  );

  // 公开分享链接风险抬升（L1 改标题 → L3 强制进提案）
  await execAs(ownerId, "share.create", { targetType: "node", targetId: doc });
  const sharedTitleRes = await execAs<{
    proposal?: { status: string; riskClass: number; riskReasons: string[] };
  }>(undoBot.id, "node.updateTitle", { nodeId: doc, title: "公开分享文档改标题" });
  assert.equal(sharedTitleRes.proposal?.status, "pending_approval");
  assert.equal(sharedTitleRes.proposal?.riskClass, 3);
  assert.ok(sharedTitleRes.proposal?.riskReasons.includes("内容处于公开分享范围"));

  // 已验证集合上 record.create 抬升至 L3
  const colId = (
    await execAs<{ node: { id: string } }>(ownerId, "node.create", {
      spaceId: spaceAId,
      type: "collection",
      title: "已验证规范库",
      props: { schema: { fields: [{ id: "title", name: "标题", type: "text" }] } },
    })
  ).node.id;
  await execAs(ownerId, "node.setReviewState", { nodeId: colId, reviewState: "verified" });
  const recProp = await execAs<{
    proposal?: { status: string; riskClass: number; riskReasons: string[] };
  }>(undoBot.id, "record.create", {
    collectionId: colId,
    values: { title: "新增记录应进提案" },
  });
  assert.equal(recProp.proposal?.status, "pending_approval");
  assert.equal(recProp.proposal?.riskClass, 3);
  assert.ok(recProp.proposal?.riskReasons.includes("目标已标记为「已验证」"));

  // 审计链外部锚点（change.createAnchor + change.listAnchors）+ 整链完整性校验
  const anchorRes = await execAs<{
    anchor: { id: string; anchorSeq: string; headHash: string; changeCount: number; externalRef: string | null };
  }>(ownerId, "change.createAnchor", { externalRef: "s3://syno-audit/anchor-001" });
  assert.ok(anchorRes.anchor.headHash.length === 64);
  assert.equal(anchorRes.anchor.externalRef, "s3://syno-audit/anchor-001");

  const anchorList = await execAs<{ anchors: Array<{ id: string; headHash: string }> }>(
    ownerId,
    "change.listAnchors",
    {},
  );
  assert.equal(anchorList.anchors[0]?.id, anchorRes.anchor.id);

  const verify = await execAs<{ ok: boolean; headHash: string }>(ownerId, "change.verify", {});
  assert.equal(verify.ok, true);
  assert.equal(verify.headHash, anchorRes.anchor.headHash);
});
