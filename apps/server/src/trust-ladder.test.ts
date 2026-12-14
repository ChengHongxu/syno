/**
 * M3-B 信任阶梯端到端（连真实 Postgres，走 OperationRegistry 全链路）。
 *
 * 盯住的是：
 * - Agent 的 L2 在 L0 时进提案、不执行；L3 无论等级都进提案
 * - 驳回理由回传给 Agent（proposal.list mine → rejectReason），不覆盖 rationale
 * - Agent 不能自己批准提案、不能改自己的信任等级（humanOnly）
 * - 批准以提案作者身份重放；作者被暂停后批准失败，提案保持待审
 * - 批准满 10 次且驳回 < 2 次 → 自动升到 L3，L2 改为直接执行
 * - 一键降级 → 统计窗口清零，L2 重新进提案
 *
 * 每次运行建一个临时库，结束时删除。设 SYNO_KEEP_TEST_DB=1 可保留，便于事后用 psql 复核。
 */
import { queryFixture } from "./test-fixtures.js";
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { migrate, type PrincipalRow } from "@syno/db";
import { OperationRegistry, type OpContext } from "@syno/operations";
import { ulid } from "@syno/shared";

const here = dirname(fileURLToPath(import.meta.url));
const envText = readFileSync(join(here, "..", "..", "..", ".env"), "utf8");
const baseUrl = /^DATABASE_URL=(.*)$/m.exec(envText)![1]!.trim();
const TEST_DB = `syno_test_trust_${Date.now().toString(36)}`;
const adminUrl = baseUrl.replace(/\/[^/]+$/, "/postgres");
const dbUrl = baseUrl.replace(/\/[^/]+$/, `/${TEST_DB}`);
const KEEP = process.env.SYNO_KEEP_TEST_DB === "1";

const admin = new pg.Client({ connectionString: adminUrl });
let pool: pg.Pool;
let registry: OperationRegistry;
let workspaceId: string;
let humanId: string;
let agentId: string;
let docId: string;

type ProposalResult = { proposal: { id: string; status: string } };
type ProposalItem = { id: string; title: string; status: string; rationale: string | null; rejectReason: string | null; reviewerName: string | null };
type Promotion = { agentId: string; from: number; to: number; approvals: number; rejections: number } | null;
type TrustStatus = { trustLevel: number; autoExecuteL2: boolean; approvals: number; rejections: number; resetAt: string | null };

/** 每次调用都重新从库里读主体——服务端每个请求也是这样，避免拿着过期的 trust_level */
async function ctxFor(principalId: string): Promise<OpContext> {
  const row = await queryFixture<PrincipalRow>(pool, "select * from principals where id = $1", [principalId]);
  return {
    principal: row.rows[0]!,
    credentialId: null,
    sessionId: null,
    pool,
    traceId: ulid(),
    audit: { audited: false },
  };
}

const asHuman = async (op: string, input: unknown) => registry.execute(op, input, await ctxFor(humanId));
const asAgent = async (op: string, input: unknown) => registry.execute(op, input, await ctxFor(agentId));

async function spaceCount(): Promise<number> {
  const r = await queryFixture<{ n: string }>(pool, "select count(*) as n from spaces where workspace_id = $1", [workspaceId]);
  return Number(r.rows[0]!.n);
}

async function trustStatus(): Promise<TrustStatus> {
  return ((await asHuman("agent.trustStatus", { agentId })) as { status: TrustStatus }).status;
}

before(async () => {
  await admin.connect();
  await admin.query(`create database ${TEST_DB}`);
  await migrate(dbUrl, () => {});
  pool = new pg.Pool({ connectionString: dbUrl });
  registry = new OperationRegistry();

  workspaceId = ulid();
  humanId = ulid();
  const spaceId = ulid();
  docId = ulid();
  await queryFixture(pool, "insert into workspaces (id, slug, name) values ($1,$2,'信任阶梯验收')", [
    workspaceId,
    `trust-${workspaceId}`,
  ]);
  await queryFixture(
    pool,
    "insert into principals (id, workspace_id, kind, handle, display_name, status) values ($1,$2,'human','owner','验收人','active')",
    [humanId, workspaceId],
  );
  await queryFixture(
    pool,
    "insert into grants (id, workspace_id, subject, relation, object, granted_by) values ($1,$2,$3,'owner',$4,$5)",
    [ulid(), workspaceId, `principal:${humanId}`, `workspace:${workspaceId}`, humanId],
  );
  await queryFixture(
    pool,
    "insert into spaces (id, workspace_id, name, sort_key, created_by) values ($1,$2,'笔记',$3,$4)",
    [spaceId, workspaceId, "a0", humanId],
  );
  await queryFixture(
    pool,
    `insert into nodes (id, workspace_id, space_id, parent_id, type, title, props, sort_key, created_by, updated_by)
     values ($1,$2,$3,null,'doc','被大量引用的设计文档','{}'::jsonb,'a',$4,$4)`,
    [docId, workspaceId, spaceId, humanId],
  );

  // 通过真实 op 创建 Agent（显式授予 workspace editor 以测试提案与信任阶梯）
  const created = (await asHuman("agent.create", {
    handle: "test-agent",
    displayName: "测试 Agent",
    agentKind: "custom",
    initialRelation: "editor",
  })) as { agent: { id: string; trustLevel: number } };
  agentId = created.agent.id;
  assert.equal(created.agent.trustLevel, 0);
});

after(async () => {
  await pool?.end();
  if (KEEP) {
    console.log(`[trust-ladder] 已保留测试库 ${TEST_DB}`);
  } else {
    await admin.query(`drop database if exists ${TEST_DB} with (force)`).catch(() => {});
  }
  await admin.end();
});

test("L0 Agent 的 L2 操作进提案，不执行", async () => {
  const before = await spaceCount();
  const res = (await asAgent("space.create", { name: "Agent 空间 0" })) as ProposalResult;
  assert.equal(res.proposal.status, "pending_approval");
  assert.equal(await spaceCount(), before, "提案未批准前不应建出空间");

  const ch = await queryFixture<{ status: string; proposal_id: string; principal_id: string }>(
    pool,
    "select status, proposal_id, principal_id from changes where proposal_id = $1",
    [res.proposal.id],
  );
  assert.deepEqual(ch.rows, [{ status: "pending_approval", proposal_id: res.proposal.id, principal_id: agentId }]);
});

test("Agent 删除文档（L3）进提案；驳回后文档仍在，理由回传给 Agent", async () => {
  const res = (await asAgent("node.delete", { nodeId: docId })) as ProposalResult;
  assert.equal(res.proposal.status, "pending_approval");
  const node = await queryFixture(pool, "select deleted_at from nodes where id = $1", [docId]);
  assert.equal(node.rows[0]!.deleted_at, null);

  await asHuman("proposal.reject", { proposalId: res.proposal.id, reason: "  这篇被 40 处引用，别删，改成归档  " });

  const mine = (await asAgent("proposal.list", { mine: true, status: "rejected" })) as { proposals: ProposalItem[] };
  assert.equal(mine.proposals.length, 1);
  const p = mine.proposals[0]!;
  assert.equal(p.id, res.proposal.id);
  assert.equal(p.rejectReason, "这篇被 40 处引用，别删，改成归档", "理由应去掉首尾空白后原样回传");
  assert.equal(p.rationale, null, "驳回理由不应覆盖 rationale");
  assert.equal(p.reviewerName, "验收人");

  const after = await queryFixture(pool, "select deleted_at from nodes where id = $1", [docId]);
  assert.equal(after.rows[0]!.deleted_at, null);
});

test("Agent 不能批准提案，也不能改自己的信任等级", async () => {
  const open = (await asHuman("proposal.list", { status: "open" })) as { proposals: ProposalItem[] };
  await assert.rejects(asAgent("proposal.approve", { proposalId: open.proposals[0]!.id }), /只能由人类操作/);
  await assert.rejects(asAgent("agent.update", { agentId, trustLevel: 4 }), /只能由人类操作/);
  // humanOnly 在提案闸门之前拦截：不应因此多出提案
  const after = (await asHuman("proposal.list", { status: "open" })) as { proposals: ProposalItem[] };
  assert.equal(after.proposals.length, open.proposals.length);
  assert.equal((await trustStatus()).trustLevel, 0);
});

test("作者被暂停后批准失败，提案保持待审；恢复后可批准，变更记在 Agent 名下", async () => {
  const open = (await asHuman("proposal.list", { status: "open" })) as { proposals: ProposalItem[] };
  const pid = open.proposals[0]!.id;

  await asHuman("agent.update", { agentId, status: "suspended" });
  try {
    await assert.rejects(asHuman("proposal.approve", { proposalId: pid }), { code: "forbidden", message: /提案作者已停用/ });
    const still = await queryFixture<{ status: string }>(pool, "select status from proposals where id = $1", [pid]);
    assert.equal(still.rows[0]!.status, "open");
  } finally {
    await asHuman("agent.update", { agentId, status: "active" });
  }
  const before = await spaceCount();
  const res = (await asHuman("proposal.approve", { proposalId: pid })) as { appliedCount: number; promoted: Promotion };
  assert.equal(res.appliedCount, 1);
  assert.equal(res.promoted, null);
  assert.equal(await spaceCount(), before + 1);

  const applied = await queryFixture<{ principal_id: string }>(
    pool,
    "select principal_id from changes where proposal_id = $1 and op = 'space.create' and status = 'applied'",
    [pid],
  );
  assert.deepEqual(applied.rows, [{ principal_id: agentId }], "重放的变更应记在提案作者名下");
  const approveAudit = await queryFixture<{ principal_id: string }>(
    pool,
    "select principal_id from changes where op = 'proposal.approve' and payload->>'proposalId' = $1",
    [pid],
  );
  assert.deepEqual(approveAudit.rows, [{ principal_id: humanId }]);
});

test("累计批准 10 次（驳回 1 次）→ 自动升到 L3", async () => {
  // 已批准 1 次、驳回 1 次；再提 9 个 L2 提案并逐一批准
  let last: Promotion = null;
  for (let i = 1; i <= 9; i++) {
    const p = (await asAgent("space.create", { name: `Agent 空间 ${i}` })) as ProposalResult;
    assert.equal(p.proposal.status, "pending_approval", `第 ${i} 个仍应进提案`);
    const r = (await asHuman("proposal.approve", { proposalId: p.proposal.id })) as { promoted: Promotion };
    if (i < 9) assert.equal(r.promoted, null, `批准第 ${i + 1} 次时不应升级`);
    last = r.promoted;
  }
  assert.deepEqual(last, { agentId, from: 0, to: 3, approvals: 10, rejections: 1 });

  const promoteAudit = await queryFixture<{ principal_id: string }>(
    pool,
    "select principal_id from changes where op = 'agent.trust.promote' and payload->>'agentId' = $1",
    [agentId],
  );
  assert.deepEqual(promoteAudit.rows, [{ principal_id: humanId }]);

  const s = await trustStatus();
  assert.equal(s.trustLevel, 3);
  assert.equal(s.autoExecuteL2, true);
  assert.equal(s.approvals, 10);
  assert.equal(s.rejections, 1);
});

test("L3 Agent：L2 直接执行，L3 仍进提案", async () => {
  const before = await spaceCount();
  const res = (await asAgent("space.create", { name: "升级后直接建的空间" })) as { space?: { id: string }; proposal?: unknown };
  assert.ok(res.space, "L2 应直接执行");
  assert.equal(res.proposal, undefined);
  assert.equal(await spaceCount(), before + 1);

  const del = (await asAgent("node.delete", { nodeId: docId })) as ProposalResult;
  assert.equal(del.proposal.status, "pending_approval", "L3 无论等级都要审批");
  await asHuman("proposal.reject", { proposalId: del.proposal.id, reason: "仍然不许删" });
});

test("一键降级到 L0：统计清零，L2 重新进提案", async () => {
  await asHuman("agent.update", { agentId, trustLevel: 0 });

  const s = await trustStatus();
  assert.equal(s.trustLevel, 0);
  assert.equal(s.autoExecuteL2, false);
  assert.equal(s.approvals, 0);
  assert.equal(s.rejections, 0);
  assert.ok(s.resetAt, "降级应写入 trust_reset_at");

  const demoteAudit = await queryFixture<{ principal_id: string }>(
    pool,
    "select principal_id from changes where op = 'agent.trust.demote' and payload->>'agentId' = $1",
    [agentId],
  );
  assert.deepEqual(demoteAudit.rows, [{ principal_id: humanId }]);

  const before = await spaceCount();
  const res = (await asAgent("space.create", { name: "降级后再试" })) as ProposalResult;
  assert.equal(res.proposal.status, "pending_approval");
  assert.equal(await spaceCount(), before);
});

test("提案标题写明对象、去向与影响面", async () => {
  const sid = (await queryFixture<{ id: string }>(pool, "select id from spaces where workspace_id = $1 order by sort_key limit 1", [workspaceId])).rows[0]!.id;
  const folder = ((await asHuman("node.create", { spaceId: sid, title: "归档夹" })) as { node: { id: string } }).node.id;
  await asHuman("node.create", { parentId: folder, title: "旧记录" });

  const del = (await asAgent("node.delete", { nodeId: folder })) as ProposalResult;
  const mv = (await asAgent("node.move", { nodeId: docId, parentId: folder })) as ProposalResult;
  const open = (await asHuman("proposal.list", { status: "open", limit: 50 })) as { proposals: ProposalItem[] };
  const title = (id: string) => open.proposals.find((p) => p.id === id)?.title;

  assert.equal(title(del.proposal.id), "删除「归档夹」（连同 1 个子页面）");
  assert.equal(title(mv.proposal.id), "移动「被大量引用的设计文档」到「归档夹」");
  assert.ok(open.proposals.some((p) => p.title === "新建空间「降级后再试」"), "space.create 标题带空间名");
});

test("提案带上 Agent 的理由与逐条影响说明", async () => {
  type Effect = { kind: string; text: string };
  type Described = ProposalItem & { changes: { op: string; effects: Effect[] }[] };
  const sid = (await queryFixture<{ id: string }>(pool, "select id from spaces where workspace_id = $1 order by sort_key limit 1", [workspaceId])).rows[0]!.id;
  const create = async (input: Record<string, unknown>) =>
    ((await asHuman("node.create", { spaceId: sid, ...input })) as { node: { id: string } }).node.id;

  const target = await create({
    title: "接口规范",
    blocks: [
      { id: "keep", type: "paragraph", text: "保留的段落" },
      { id: "old", type: "blockquote", children: [{ id: "old-1", type: "paragraph", text: "过时的说明" }] },
      { id: "edit", type: "paragraph", text: "旧措辞" },
    ],
  });
  await create({
    title: "引用方",
    blocks: [{ type: "paragraph", content: [{ type: "text", text: "见接口规范", marks: [{ type: "link", attrs: { href: `/p/${target}` } }] }] }],
  });

  const del = (await asAgent("node.delete", { nodeId: target, rationale: "已被 v2 取代" })) as ProposalResult;
  const patch = (await asAgent("node.patchBlocks", {
    nodeId: target,
    rationale: "清理过时内容",
    patches: [
      { op: "delete", blockId: "old" },
      { op: "update", blockId: "edit", text: "新措辞" },
      { op: "insert", block: { type: "paragraph", text: "补充说明" } },
    ],
  })) as ProposalResult;

  const open = (await asHuman("proposal.list", { status: "open", limit: 50 })) as { proposals: Described[] };
  const find = (id: string) => open.proposals.find((p) => p.id === id)!;

  const d = find(del.proposal.id);
  assert.equal(d.rationale, "已被 v2 取代", "node.delete 本身没有 rationale 字段，注册表应统一补上");
  assert.deepEqual(d.changes[0]!.effects, [
    { kind: "remove", text: "「接口规范」移入回收站，可从回收站恢复" },
    { kind: "warn", text: "被 1 篇文档引用（「引用方」），删除后这些链接会失效" },
  ]);

  const p = find(patch.proposal.id);
  assert.equal(p.rationale, "清理过时内容");
  assert.deepEqual(p.changes[0]!.effects, [
    { kind: "remove", text: "删除：过时的说明（连同 1 个子块）" },
    { kind: "change", text: "旧措辞 → 新措辞" },
    { kind: "add", text: "插入：补充说明" },
  ]);

  // 已处理的提案不再按当前数据描述
  await asHuman("proposal.reject", { proposalId: patch.proposal.id, reason: "先别动" });
  const rejected = (await asHuman("proposal.list", { status: "rejected", limit: 50 })) as { proposals: Described[] };
  assert.deepEqual(rejected.proposals.find((x) => x.id === patch.proposal.id)!.changes, []);
});

test("MCP 工具契约里，可转提案的操作都声明了 rationale", () => {
  const tools = registry.toMcpTools() as { name: string; inputSchema: { properties: Record<string, unknown> } }[];
  for (const name of ["node_delete", "node_move", "space_create"]) {
    const t = tools.find((x) => x.name === name);
    assert.ok(t, `缺少工具 ${name}`);
    assert.ok("rationale" in t.inputSchema.properties, `${name} 应声明 rationale`);
  }
  const approve = tools.find((x) => x.name === "proposal_approve");
  if (approve) assert.ok(!("rationale" in approve.inputSchema.properties), "humanOnly 操作不需要 rationale");
});

test("审计链在整个流程后仍然完整", async () => {
  const res = (await asHuman("change.verify", {})) as { ok: boolean };
  assert.equal(res.ok, true);
});
