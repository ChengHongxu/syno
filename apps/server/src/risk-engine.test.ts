/**
 * M3 风险分级引擎端到端集成测试（连真实 Postgres，走 OperationRegistry 全链路）。
 *
 * 覆盖四维公式 risk = max(baseRisk[op], sensitivity, blastRadius, reversibility)：
 * 1. 高引用文档（≥3 篇引用）：已获自动执行资格的 L3 Agent 改正文、以及 L0 Agent 改标题（L1），均抬升为 L3 进提案
 * 2. 已验证知识（verified）：Agent 不能自行改审阅状态（humanOnly）；修改已验证文档强制抬升 L3 进提案
 * 3. 敏感字段（sensitive）：改普通列保持 L1 直通；改敏感列或企图关闭敏感开关一律抬升 L3 进提案
 * 4. 影响面（blastRadius）：单次删除 ≥5 个块、移动含 ≥3 个子页面的目录，L3 Agent 同样抬升 L3 进提案
 * 5. 动态不可逆（reversibility）：新增列保持 L1 直通；删掉已有数据的列抬升 L3 进提案，批准后真正生效且审计链记录抬升后的 L3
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
const TEST_DB = `syno_test_risk_${Date.now().toString(36)}`;
const adminUrl = baseUrl.replace(/\/[^/]+$/, "/postgres");
const dbUrl = baseUrl.replace(/\/[^/]+$/, `/${TEST_DB}`);
const KEEP = process.env.SYNO_KEEP_TEST_DB === "1";

const admin = new pg.Client({ connectionString: adminUrl });
let pool: pg.Pool;
let registry: OperationRegistry;
let workspaceId: string;
let spaceId: string;
let humanId: string;
let l0AgentId: string;
let l3AgentId: string;

type ProposalReturn = {
  proposal: {
    id: string;
    status: string;
    riskClass: number;
    baseRisk: number;
    riskReasons: string[];
  };
};

type ProposalRowView = {
  id: string;
  title: string;
  rationale: string | null;
  riskClass: number;
  baseRisk: number;
  riskReasons: string[];
  changes: { op: string; effects: { kind: string; text: string }[] }[];
};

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
const asL0 = async (op: string, input: unknown) => registry.execute(op, input, await ctxFor(l0AgentId));
const asL3 = async (op: string, input: unknown) => registry.execute(op, input, await ctxFor(l3AgentId));

before(async () => {
  await admin.connect();
  await admin.query(`create database ${TEST_DB}`);
  await migrate(dbUrl, () => {});
  pool = new pg.Pool({ connectionString: dbUrl });
  registry = new OperationRegistry();

  workspaceId = ulid();
  humanId = ulid();
  spaceId = ulid();
  await queryFixture(pool, "insert into workspaces (id, slug, name) values ($1,$2,'风险分级验收')", [
    workspaceId,
    `risk-${workspaceId}`,
  ]);
  await queryFixture(
    pool,
    "insert into principals (id, workspace_id, kind, handle, display_name, status) values ($1,$2,'human','owner','负责人','active')",
    [humanId, workspaceId],
  );
  await queryFixture(
    pool,
    "insert into grants (id, workspace_id, subject, relation, object, granted_by) values ($1,$2,$3,'owner',$4,$5)",
    [ulid(), workspaceId, `principal:${humanId}`, `workspace:${workspaceId}`, humanId],
  );
  await queryFixture(
    pool,
    "insert into spaces (id, workspace_id, name, sort_key, created_by) values ($1,$2,'知识库','a0',$3)",
    [spaceId, workspaceId, humanId],
  );

  const a0 = (await asHuman("agent.create", {
    handle: "junior-agent",
    displayName: "实习助手",
    agentKind: "custom",
    initialRelation: "editor",
  })) as { agent: { id: string } };
  l0AgentId = a0.agent.id;

  const a3 = (await asHuman("agent.create", {
    handle: "trusted-agent",
    displayName: "资深助手",
    agentKind: "custom",
    initialRelation: "editor",
  })) as { agent: { id: string } };
  l3AgentId = a3.agent.id;
  await asHuman("agent.update", { agentId: l3AgentId, trustLevel: 3 });
});

after(async () => {
  await pool?.end();
  if (KEEP) {
    console.log(`[risk-engine] 已保留测试库 ${TEST_DB}`);
  } else {
    await admin.query(`drop database if exists ${TEST_DB} with (force)`).catch(() => {});
  }
  await admin.end();
});

test("高引用文档（≥3 篇引用）：L3 授信 Agent 改正文与 L0 Agent 改标题均抬升为 L3 转提案", async () => {
  const coreDoc = ((await asHuman("node.create", {
    spaceId,
    title: "核心架构规范",
    blocks: [{ id: "b1", type: "paragraph", text: "第一版架构说明" }],
  })) as { node: { id: string } }).node.id;

  // 未被大量引用前：L3 Agent 局部修改（baseRisk=2）直接自动执行
  const direct = (await asL3("node.patchBlocks", {
    nodeId: coreDoc,
    patches: [{ op: "update", blockId: "b1", text: "日常小修（无高引用时直通）" }],
  })) as { node?: { id: string }; proposal?: unknown };
  assert.ok(direct.node && !direct.proposal, "普通文档上 L3 Agent 的小范围编辑应直接生效");

  // 建立 3 篇未删除文档引用《核心架构规范》
  for (let i = 1; i <= 3; i++) {
    await asHuman("node.create", {
      spaceId,
      title: `业务模块设计 ${i}`,
      blocks: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "遵循核心架构规范", marks: [{ type: "link", attrs: { href: `/p/${coreDoc}` } }] },
          ],
        },
      ],
    });
  }

  // 现在连 L3 授信 Agent 改正文也会被抬升到 L3 拦截进提案
  const blockedEdit = (await asL3("node.patchBlocks", {
    nodeId: coreDoc,
    rationale: "补充缓存一致性章节",
    patches: [{ op: "update", blockId: "b1", text: "未经审批不得直接覆盖高引用规范" }],
  })) as ProposalReturn;
  assert.ok(blockedEdit.proposal, "高引用文档上 L3 Agent 的修改应被拦截为提案");
  assert.equal(blockedEdit.proposal.baseRisk, 2);
  assert.equal(blockedEdit.proposal.riskClass, 3);
  assert.deepEqual(blockedEdit.proposal.riskReasons, ["被 3 篇文档引用"]);

  // L0 Agent 调用 baseRisk=1 的改标题操作，同样被抬升到 L3 并保留 rationale
  const blockedRename = (await asL0("node.updateTitle", {
    nodeId: coreDoc,
    title: "旧版架构草稿",
    rationale: "尝试统一命名",
  })) as ProposalReturn;
  assert.ok(blockedRename.proposal, "高引用文档改标题（baseRisk=1）应被抬升为 L3 提案");
  assert.equal(blockedRename.proposal.baseRisk, 1);
  assert.equal(blockedRename.proposal.riskClass, 3);
  assert.deepEqual(blockedRename.proposal.riskReasons, ["被 3 篇文档引用"]);

  // 确认原文档标题与正文均未被篡改
  const untouched = (await asHuman("node.get", { nodeId: coreDoc })) as {
    node: { title: string };
    text: string;
  };
  assert.equal(untouched.node.title, "核心架构规范");
  assert.equal(untouched.text, "日常小修（无高引用时直通）");

  // proposal.list 透传 baseRisk、riskReasons 与中文说明
  const open = (await asHuman("proposal.list", { status: "open", limit: 20 })) as { proposals: ProposalRowView[] };
  const renameProp = open.proposals.find((p) => p.id === blockedRename.proposal.id)!;
  assert.equal(renameProp.title, "重命名「核心架构规范」为「旧版架构草稿」");
  assert.equal(renameProp.rationale, "尝试统一命名");
  assert.equal(renameProp.baseRisk, 1);
  assert.equal(renameProp.riskClass, 3);
  assert.equal(renameProp.changes[0]!.effects[0]!.text, "标题：「核心架构规范」 → 「旧版架构草稿」");
});

test("已验证（verified）节点：Agent 禁止篡改状态，L3 Agent 修改正文被抬升为 L3", async () => {
  const docId = ((await asHuman("node.create", {
    spaceId,
    title: "线上发布红线",
    blocks: [{ id: "p1", type: "paragraph", text: "周五下午禁止非紧急发布" }],
  })) as { node: { id: string } }).node.id;

  await assert.rejects(
    asL3("node.setReviewState", { nodeId: docId, reviewState: "verified" }),
    /只能由人类操作/,
  );

  await asHuman("node.setReviewState", { nodeId: docId, reviewState: "verified" });
  await assert.rejects(
    asL3("node.setReviewState", { nodeId: docId, reviewState: "draft" }),
    /只能由人类操作/,
  );

  const res = (await asL3("node.setBlocks", {
    nodeId: docId,
    rationale: "放宽发布时间限制",
    blocks: [{ type: "paragraph", text: "随时可以发布" }],
  })) as ProposalReturn;
  assert.equal(res.proposal.baseRisk, 2);
  assert.equal(res.proposal.riskClass, 3);
  assert.deepEqual(res.proposal.riskReasons, ["目标已标记为「已验证」"]);
});

test("敏感字段（sensitive）：改普通列保持 L1 直通，改敏感列或企图关闭敏感标记抬升 L3", async () => {
  const colId = ((await asHuman("node.create", {
    spaceId,
    type: "collection",
    title: "供应商合同台账",
  })) as { node: { id: string } }).node.id;

  await asHuman("collection.updateSchema", {
    collectionId: colId,
    fields: [
      { id: "title", name: "供应商", type: "text" },
      { id: "note", name: "跟进备注", type: "text" },
      { id: "amount", name: "合同金额", type: "number", sensitive: true },
    ],
  });

  const rec = ((await asHuman("record.create", {
    collectionId: colId,
    values: { title: "云服务商 A", note: "初谈", amount: 120000 },
  })) as { record: { id: string } }).record;

  // 修改普通字段 note：保持 L1 直接生效
  const okNote = (await asL0("record.update", {
    recordId: rec.id,
    values: { note: "已完成法务初审" },
  })) as { record?: { props: Record<string, unknown> }; proposal?: unknown };
  assert.ok(okNote.record && !okNote.proposal, "修改非敏感字段应保持 L1 直接执行");
  assert.equal(okNote.record.props.note, "已完成法务初审");

  // L3 Agent 修改敏感字段 amount：抬升为 L3 转提案
  const sensUpdate = (await asL3("record.update", {
    recordId: rec.id,
    values: { amount: 280000 },
    rationale: "补充增购模块报价",
  })) as ProposalReturn;
  assert.equal(sensUpdate.proposal.baseRisk, 1);
  assert.equal(sensUpdate.proposal.riskClass, 3);
  assert.deepEqual(sensUpdate.proposal.riskReasons, ["触及敏感字段「合同金额」"]);

  // L3 Agent 企图通过 collection.updateSchema 把 sensitive 改成 false：同样抬升 L3 拦截
  const stripAttempt = (await asL3("collection.updateSchema", {
    collectionId: colId,
    rationale: "清理字段属性",
    fields: [
      { id: "title", name: "供应商", type: "text" },
      { id: "note", name: "跟进备注", type: "text" },
      { id: "amount", name: "合同金额", type: "number", sensitive: false },
    ],
  })) as ProposalReturn;
  assert.equal(stripAttempt.proposal.riskClass, 3);
  assert.deepEqual(stripAttempt.proposal.riskReasons, ["触及敏感字段「合同金额」"]);
});

test("影响面（blastRadius）：单次删除 ≥5 个块、移动含 ≥3 个子页面的目录均将 L2 抬升为 L3", async () => {
  const bigDoc = ((await asHuman("node.create", {
    spaceId,
    title: "季度复盘长文",
    blocks: Array.from({ length: 6 }, (_, i) => ({
      id: `blk-${i + 1}`,
      type: "paragraph",
      text: `第 ${i + 1} 节核心结论`,
    })),
  })) as { node: { id: string } }).node.id;

  const massDelete = (await asL3("node.patchBlocks", {
    nodeId: bigDoc,
    rationale: "精简前五节",
    patches: Array.from({ length: 5 }, (_, i) => ({ op: "delete", blockId: `blk-${i + 1}` })),
  })) as ProposalReturn;
  assert.equal(massDelete.proposal.baseRisk, 2);
  assert.equal(massDelete.proposal.riskClass, 3);
  assert.deepEqual(massDelete.proposal.riskReasons, ["单次删除 5 个块（大范围删改）"]);

  const folder = ((await asHuman("node.create", { spaceId, title: "研发周报汇总" })) as { node: { id: string } }).node.id;
  for (let i = 1; i <= 3; i++) {
    await asHuman("node.create", { parentId: folder, title: `第 ${i} 周周报` });
  }
  const archive = ((await asHuman("node.create", { spaceId, title: "历史归档" })) as { node: { id: string } }).node.id;

  const subtreeMove = (await asL3("node.move", {
    nodeId: folder,
    parentId: archive,
    rationale: "归档旧周报目录",
  })) as ProposalReturn;
  assert.equal(subtreeMove.proposal.baseRisk, 2);
  assert.equal(subtreeMove.proposal.riskClass, 3);
  assert.deepEqual(subtreeMove.proposal.riskReasons, ["连带移动 3 个子页面（影响面大）"]);
});

test("动态不可逆（reversibility）：新增字段保持 L1 直通；删掉含数据的字段抬升 L3，批准后生效且审计链完整", async () => {
  const colId = ((await asHuman("node.create", {
    spaceId,
    type: "collection",
    title: "立项评审表",
  })) as { node: { id: string } }).node.id;

  await asHuman("collection.updateSchema", {
    collectionId: colId,
    fields: [
      { id: "title", name: "项目名", type: "text" },
      { id: "owner_name", name: "负责人", type: "text" },
    ],
  });
  await asHuman("record.create", { collectionId: colId, values: { title: "搜索重构", owner_name: "张三" } });
  await asHuman("record.create", { collectionId: colId, values: { title: "权限矩阵", owner_name: "李四" } });

  // 纯新增列：L1 直接生效
  const addCol = (await asL0("collection.updateSchema", {
    collectionId: colId,
    fields: [
      { id: "title", name: "项目名", type: "text" },
      { id: "owner_name", name: "负责人", type: "text" },
      { id: "remark", name: "备注", type: "text" },
    ],
  })) as { fields?: unknown[]; proposal?: unknown };
  assert.ok(addCol.fields && !addCol.proposal, "纯新增普通字段不丢数据，保持 L1 直接执行");

  // 删除已有数据的列 owner_name：动态不可逆 → L1 抬升到 L3 转提案
  const dropCol = (await asL3("collection.updateSchema", {
    collectionId: colId,
    rationale: "负责人改由外部系统维护",
    fields: [
      { id: "title", name: "项目名", type: "text" },
      { id: "remark", name: "备注", type: "text" },
    ],
  })) as ProposalReturn;
  assert.equal(dropCol.proposal.baseRisk, 1);
  assert.equal(dropCol.proposal.riskClass, 3);
  assert.ok(
    dropCol.proposal.riskReasons.some((r) => r.includes("删除字段「负责人」将永久清除 2 条记录中的数据（不可逆）")),
  );

  // 批准前记录数据完好无损
  const beforeApprove = (await asHuman("collection.query", { collectionId: colId })) as {
    rows: { props: Record<string, unknown> }[];
  };
  assert.equal(beforeApprove.rows.length, 2);
  assert.equal(beforeApprove.rows[0]!.props.owner_name, "张三");

  // 人类批准后真正重放生效，且重放产生的 change 记录为抬升后的 L3
  await asHuman("proposal.approve", { proposalId: dropCol.proposal.id });
  const afterApprove = (await asHuman("collection.query", { collectionId: colId })) as {
    rows: { props: Record<string, unknown> }[];
  };
  assert.equal(afterApprove.rows[0]!.props.owner_name, undefined);

  const changes = await queryFixture<{ risk_class: number; status: string }>(
    pool,
    "select risk_class, status from changes where proposal_id = $1 order by seq",
    [dropCol.proposal.id],
  );
  assert.equal(changes.rows.length, 2);
  assert.deepEqual(
    changes.rows.map((r) => ({ risk: r.risk_class, status: r.status })),
    [
      { risk: 3, status: "pending_approval" },
      { risk: 3, status: "applied" },
    ],
  );

  const verified = (await asHuman("change.verify", {})) as { ok: boolean; brokenAtSeq: string | null };
  assert.equal(verified.ok, true);
  assert.equal(verified.brokenAtSeq, null);
});
