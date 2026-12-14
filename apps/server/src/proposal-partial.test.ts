/**
 * M3 提案流（proposal.create 主动提交多变更提案 + 按条目部分接受 status = 'partial'）集成测试。
 *
 * 覆盖：
 * 1. proposal.create（propose_change）：支持标准点号与 MCP 下划线操作名，连 L3 免审 Agent 也能主动提交多条变更进收件箱，不直接落库；自动汇总动态风险与生成中文标题；拒绝只读/humanOnly/嵌套治理操作。
 * 2. node.patchBlocks 块级部分接受：4 条块补丁只勾选 2 条 → 仅被勾选块生效并标上 Agent 作者痕迹，status = 'partial'，resolution 与说明回传给 Agent，且不虚增信任阶梯批准次数；session.undo 可干净回滚实际生效的那 2 条。
 * 3. record.update 与 collection.updateSchema 字段级部分接受：接受普通字段修改而跳过敏感列改值、接受新增列而跳过删含数据列。
 * 4. 多变更提案跨卡片+子项混合部分接受，以及全选 selections 自动归一为 approved；哈希审计链全程完整。
 */
import { queryFixture } from "./test-fixtures.js";
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { migrate, type PrincipalRow, type ProposalResolution } from "@syno/db";
import { OperationRegistry, type OpContext, type BlockTree } from "@syno/operations";
import { ulid } from "@syno/shared";

const here = dirname(fileURLToPath(import.meta.url));
const envText = readFileSync(join(here, "..", "..", "..", ".env"), "utf8");
const baseUrl = /^DATABASE_URL=(.*)$/m.exec(envText)![1]!.trim();
const TEST_DB = `syno_test_partial_${Date.now().toString(36)}`;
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

type ProposalListOut = {
  proposals: Array<{
    id: string;
    title: string;
    status: string;
    riskClass: number;
    baseRisk: number;
    riskReasons: string[];
    rejectReason: string | null;
    resolution: ProposalResolution | null;
    changes: Array<{
      changeId: string;
      op: string;
      targetTitle?: string;
      effects: Array<{ kind: string; text: string }>;
      items?: Array<{ key: string; kind: string; text: string }>;
    }>;
  }>;
};

async function ctxFor(principalId: string, sessionId: string | null = null): Promise<OpContext> {
  const row = await queryFixture<PrincipalRow>(pool, "select * from principals where id = $1", [principalId]);
  return {
    principal: row.rows[0]!,
    credentialId: null,
    sessionId,
    pool,
    traceId: ulid(),
    audit: { audited: false },
  };
}

const asHuman = async (op: string, input: unknown) => registry.execute(op, input, await ctxFor(humanId));
const asL0 = async (op: string, input: unknown, sessionId: string | null = null) =>
  registry.execute(op, input, await ctxFor(l0AgentId, sessionId));
const asL3 = async (op: string, input: unknown) => registry.execute(op, input, await ctxFor(l3AgentId));

before(async () => {
  await admin.connect();
  await admin.query(`create database ${TEST_DB}`);
  await migrate(dbUrl, () => {});
  pool = new pg.Pool({ connectionString: dbUrl });
  registry = new OperationRegistry();

  workspaceId = ulid();
  humanId = ulid();

  await queryFixture(pool, "insert into workspaces (id, slug, name) values ($1,$2,'部分接受验收')", [
    workspaceId,
    `partial-${workspaceId}`,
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
  spaceId = ((await asHuman("space.create", { name: "产品空间" })) as { space: { id: string } }).space.id;

  const createdL0 = (await asHuman("agent.create", {
    handle: "partial-l0",
    displayName: "整理助手 L0",
    initialRelation: "editor",
  })) as { agent: { id: string } };
  l0AgentId = createdL0.agent.id;

  const createdL3 = (await asHuman("agent.create", {
    handle: "partial-l3",
    displayName: "巡检助手 L3",
    initialRelation: "editor",
  })) as { agent: { id: string } };
  l3AgentId = createdL3.agent.id;
  await asHuman("agent.update", { agentId: l3AgentId, trustLevel: 3 });
});

after(async () => {
  await pool?.end();
  if (!KEEP) await admin.query(`drop database if exists ${TEST_DB} with (force)`).catch(() => {});
  await admin.end();
});

test("proposal.create：拒绝只读/humanOnly/嵌套操作；L3 Agent 主动提交多变更提案不直接落库且兼容 MCP 工具名", async () => {
  await assert.rejects(
    asL3("proposal.create", { changes: [{ op: "node.list", input: {} }] }),
    /只读操作/,
  );
  await assert.rejects(
    asL3("proposal.create", { changes: [{ op: "agent.update", input: { agentId: l3AgentId, trustLevel: 4 } }] }),
    /只能由人类直接执行/,
  );
  await assert.rejects(
    asL3("proposal.create", { changes: [{ op: "proposal.create", input: { changes: [] } }] }),
    /不能嵌套放入提案/,
  );

  const docA = ((await asHuman("node.create", {
    spaceId,
    title: "双周周报",
    blocks: [{ id: "w-1", type: "paragraph", text: "本周完成项" }],
  })) as { node: { id: string } }).node.id;

  // L3 Agent 直接调 node.patchBlocks 会自动执行，但通过 proposal.create 主动打包 2 项变更（含 MCP 下划线名）应进收件箱
  const submitted = (await asL3("proposal.create", {
    rationale: "汇总双周进展并同步归档页，请负责人过目后再落库",
    changes: [
      {
        op: "node_patchBlocks",
        input: {
          nodeId: docA,
          patches: [{ op: "insert", block: { id: "w-2", type: "paragraph", text: "下周计划项" } }],
        },
      },
      {
        op: "node_create",
        input: {
          spaceId,
          title: "双周归档索引",
          blocks: [{ type: "paragraph", text: "归档说明" }],
        },
      },
    ],
  })) as { proposal: { id: string; status: string; changeCount: number; riskClass: number } };

  assert.equal(submitted.proposal.status, "pending_approval");
  assert.equal(submitted.proposal.changeCount, 2);
  assert.equal(submitted.proposal.riskClass, 2);

  // 验证尚未落库
  const docNow = (await asHuman("node.get", { nodeId: docA })) as { doc: BlockTree };
  assert.equal(docNow.doc.root.length, 1, "批准前正文不应改变");

  const open = (await asHuman("proposal.list", { status: "open" })) as ProposalListOut;
  const found = open.proposals.find((p) => p.id === submitted.proposal.id)!;
  assert.equal(found.title, "修改「双周周报」的 1 处内容 等 2 项变更");
  assert.equal(found.changes.length, 2);
  assert.equal(found.changes[0]!.targetTitle, "「双周周报」");
  assert.equal(found.changes[1]!.targetTitle, "「双周归档索引」");
});

test("node.patchBlocks 块级部分接受：仅应用勾选补丁，status=partial 回传明细，支持会话撤销且不虚增信任升级", async () => {
  const docId = ((await asHuman("node.create", {
    spaceId,
    title: "发版检查清单",
    blocks: [
      { id: "b-keep", type: "paragraph", text: "背景：灰度范围与回滚预案必须保留。" },
      { id: "b-wording", type: "paragraph", text: "旧版发版窗口：周五晚" },
      {
        id: "tl-1",
        type: "taskList",
        children: [
          {
            id: "b-todo",
            type: "taskItem",
            props: { checked: false },
            children: [{ id: "b-todo-p", type: "paragraph", text: "核对数据库迁移脚本" }],
          },
        ],
      },
    ],
  })) as { node: { id: string } }).node.id;

  const sess = ((await asL0("session.create", { title: "整理发版清单" })) as { session: { id: string } }).session.id;

  const res = (await asL0(
    "node.patchBlocks",
    {
      nodeId: docId,
      rationale: "精简背景并更新发版窗口、勾选迁移待办、补一条压测结论",
      patches: [
        { op: "delete", blockId: "b-keep" },
        { op: "update", blockId: "b-wording", text: "新版发版窗口：周三下午 15:00" },
        { op: "update", blockId: "b-todo", props: { checked: true } },
        { op: "insert", block: { id: "b-extra", type: "paragraph", text: "未经核实的压测数据" } },
      ],
    },
    sess,
  )) as { proposal: { id: string } };

  const open = (await asHuman("proposal.list", { status: "open" })) as ProposalListOut;
  const prop = open.proposals.find((p) => p.id === res.proposal.id)!;
  const ch = prop.changes[0]!;
  assert.ok(ch.changeId);
  assert.equal(ch.items?.length, 4, "4 条块补丁应全部作为可勾选子项返回");

  // 人类只勾选第 1、2 项（更新发版窗口 + 勾选待办），跳过第 0 项（删背景）和第 3 项（未经核实的压测数据）
  const approved = (await asHuman("proposal.approve", {
    proposalId: prop.id,
    selections: [{ changeId: ch.changeId, itemKeys: ["1", "2"] }],
    reason: "保留回滚预案背景，且压测数据待压测平台出报告后再补",
  })) as { status: string; appliedCount: number; resolution: ProposalResolution; promoted: unknown };

  assert.equal(approved.status, "partial");
  assert.equal(approved.appliedCount, 1);
  assert.equal(approved.promoted, null);
  assert.equal(approved.resolution.acceptedCount, 2);
  assert.equal(approved.resolution.skippedCount, 2);

  // 验证文档实际块树：b-keep 仍在，b-wording 与 b-todo 已改且 lastEdit 为 Agent，b-extra 未插入
  const afterDoc = ((await asHuman("node.get", { nodeId: docId })) as { doc: BlockTree }).doc;
  assert.deepEqual(afterDoc.root, ["b-keep", "b-wording", "tl-1"]);
  assert.equal(afterDoc.blocks["b-wording"]!.content[0]?.text, "新版发版窗口：周三下午 15:00");
  assert.equal(afterDoc.blocks["b-wording"]!.lastEdit, l0AgentId);
  assert.equal(afterDoc.blocks["b-todo"]!.props?.checked, true);
  assert.equal(afterDoc.blocks["b-keep"]!.lastEdit, humanId, "未接受的块作者痕迹不应变为 Agent");

  // Agent 通过 proposal.list(mine: true, status: 'partial') 拿到完整回执
  const mine = (await asL0("proposal.list", { mine: true, status: "partial" })) as ProposalListOut;
  const feedback = mine.proposals.find((p) => p.id === prop.id)!;
  assert.equal(feedback.status, "partial");
  assert.equal(feedback.rejectReason, "保留回滚预案背景，且压测数据待压测平台出报告后再补");
  assert.equal(feedback.resolution?.acceptedCount, 2);
  assert.equal(feedback.resolution?.skippedCount, 2);
  assert.ok(feedback.resolution?.skippedItems.some((s) => s.includes("删除：背景：灰度范围")));

  // 信任阶梯：partial 不计入完整批准次数
  const trust = ((await asHuman("agent.trustStatus", { agentId: l0AgentId })) as { status: { approvals: number; rejections: number } }).status;
  assert.equal(trust.approvals, 0);
  assert.equal(trust.rejections, 0);

  // 会话一键撤销：精确回滚被接受的那 2 处修改
  await asHuman("session.undo", { sessionId: sess });
  const revertedDoc = ((await asHuman("node.get", { nodeId: docId })) as { doc: BlockTree }).doc;
  assert.equal(revertedDoc.blocks["b-wording"]!.content[0]?.text, "旧版发版窗口：周五晚");
  assert.equal(revertedDoc.blocks["b-todo"]!.props?.checked, false);
});

test("record.update 与 collection.updateSchema 字段级部分接受：放行安全变更，拦截敏感列改值与删列丢数据", async () => {
  const colId = ((await asHuman("node.create", {
    spaceId,
    type: "collection",
    title: "采购合同表",
  })) as { node: { id: string } }).node.id;

  await asHuman("collection.updateSchema", {
    collectionId: colId,
    fields: [
      { id: "title", name: "合同名", type: "text" },
      { id: "stage", name: "阶段", type: "select", options: ["评审中", "已签署"] },
      { id: "amount", name: "签约额", type: "number", sensitive: true },
    ],
  });

  const recId = ((await asHuman("record.create", {
    collectionId: colId,
    values: { title: "对象存储年框", stage: "评审中", amount: 100000 },
  })) as { record: { id: string } }).record.id;

  // 1. L3 Agent 同时改普通字段 stage 与敏感字段 amount → 抬升 L3 进提案 → 人类只勾选 stage
  const recProp = (await asL3("record.update", {
    recordId: recId,
    values: { stage: "已签署", amount: 250000 },
    rationale: "状态改为已签署并调整金额",
  })) as { proposal: { id: string } };

  let open = (await asHuman("proposal.list", { status: "open" })) as ProposalListOut;
  const rp = open.proposals.find((p) => p.id === recProp.proposal.id)!;
  assert.equal(rp.changes[0]!.items?.length, 2);

  const rApprove = (await asHuman("proposal.approve", {
    proposalId: rp.id,
    selections: [{ changeId: rp.changes[0]!.changeId, itemKeys: ["stage"] }],
    reason: "签约额需财务终审后单独改",
  })) as { status: string };
  assert.equal(rApprove.status, "partial");

  const recAfter = (await asHuman("node.get", { nodeId: recId })) as { node: { props: Record<string, unknown> } };
  assert.equal(recAfter.node.props.stage, "已签署");
  assert.equal(recAfter.node.props.amount, 100000, "未勾选的敏感字段值必须原样保留");

  // 2. L3 Agent 提议删掉含数据的 amount 列并新增 owner 列与 remark 列 → 人类只接受新增两列，跳过删列
  const schemaProp = (await asL3("collection.updateSchema", {
    collectionId: colId,
    rationale: "补充经办人与备注列，并清理签约额列",
    fields: [
      { id: "title", name: "合同名", type: "text" },
      { id: "stage", name: "阶段", type: "select", options: ["评审中", "已签署"] },
      { id: "owner", name: "经办人", type: "text" },
      { id: "remark", name: "备注", type: "text" },
    ],
  })) as { proposal: { id: string } };

  open = (await asHuman("proposal.list", { status: "open" })) as ProposalListOut;
  const sp = open.proposals.find((p) => p.id === schemaProp.proposal.id)!;
  assert.deepEqual(
    sp.changes[0]!.items?.map((i) => i.key),
    ["remove:amount", "add:owner", "add:remark"],
  );

  await asHuman("proposal.approve", {
    proposalId: sp.id,
    selections: [{ changeId: sp.changes[0]!.changeId, itemKeys: ["add:owner", "add:remark"] }],
  });

  const colAfter = (await asHuman("node.get", { nodeId: colId })) as {
    node: { props: { schema: { fields: Array<{ id: string }> } } };
  };
  assert.deepEqual(
    colAfter.node.props.schema.fields.map((f) => f.id),
    ["title", "stage", "amount", "owner", "remark"],
  );
  const recStillIntact = (await asHuman("node.get", { nodeId: recId })) as { node: { props: Record<string, unknown> } };
  assert.equal(recStillIntact.node.props.amount, 100000, "跳过删列后原有记录的签约额毫发无损");
});

test("多变更提案混合部分接受 + 全选自动归一为 approved + 哈希审计链完整", async () => {
  const keepVictim = ((await asHuman("node.create", {
    spaceId,
    title: "历史会议纪要",
    blocks: [{ id: "m-1", type: "paragraph", text: "决议一" }],
  })) as { node: { id: string } }).node.id;

  const targetDoc = ((await asHuman("node.create", {
    spaceId,
    title: "迭代看板说明",
    blocks: [
      { id: "k-1", type: "paragraph", text: "旧引言" },
      { id: "k-2", type: "paragraph", text: "保留条款" },
    ],
  })) as { node: { id: string } }).node.id;

  const batch = (await asL0("proposal.create", {
    title: "迭代收尾批量整理",
    rationale: "更新看板引言、新建复盘模板、清理历史纪要",
    changes: [
      {
        op: "node.patchBlocks",
        input: {
          nodeId: targetDoc,
          patches: [
            { op: "update", blockId: "k-1", text: "新引言" },
            { op: "delete", blockId: "k-2" },
          ],
        },
      },
      {
        op: "node.create",
        input: { spaceId, title: "下期复盘模板", blocks: [{ type: "paragraph", text: "模板正文" }] },
      },
      {
        op: "node.delete",
        input: { nodeId: keepVictim },
      },
    ],
  })) as { proposal: { id: string } };

  const open = (await asHuman("proposal.list", { status: "open" })) as ProposalListOut;
  const bp = open.proposals.find((p) => p.id === batch.proposal.id)!;
  assert.equal(bp.changes.length, 3);

  // 接受第 0 张卡的子项 "0"（改引言，不删保留条款）+ 整张接受第 1 张卡（新建模板），完全跳过第 2 张卡（删历史纪要）
  const res = (await asHuman("proposal.approve", {
    proposalId: bp.id,
    selections: [
      { changeId: bp.changes[0]!.changeId, itemKeys: ["0"] },
      { changeId: bp.changes[1]!.changeId },
    ],
  })) as { status: string; appliedCount: number; resolution: ProposalResolution };

  assert.equal(res.status, "partial");
  assert.equal(res.appliedCount, 2);
  assert.equal(res.resolution.acceptedCount, 2);
  assert.equal(res.resolution.skippedCount, 2);

  // 历史会议纪要未被删除
  const victimRow = await queryFixture<{ deleted_at: Date | null }>(pool, "select deleted_at from nodes where id = $1", [
    keepVictim,
  ]);
  assert.equal(victimRow.rows[0]!.deleted_at, null);

  // 若传入 selections 覆盖了全部变更与全部子项，应自动归一为 approved
  const fullBatch = (await asL0("proposal.create", {
    changes: [{ op: "node.updateTitle", input: { nodeId: targetDoc, title: "迭代看板说明（定稿）" } }],
  })) as { proposal: { id: string } };
  const open2 = (await asHuman("proposal.list", { status: "open" })) as ProposalListOut;
  const fp = open2.proposals.find((p) => p.id === fullBatch.proposal.id)!;
  const fullRes = (await asHuman("proposal.approve", {
    proposalId: fp.id,
    selections: [{ changeId: fp.changes[0]!.changeId }],
  })) as { status: string; resolution: ProposalResolution | null };
  assert.equal(fullRes.status, "approved");
  assert.equal(fullRes.resolution, null);

  // 全流程结束后校验哈希审计链完整性
  const verify = (await asHuman("change.verify", {})) as { ok: boolean };
  assert.equal(verify.ok, true);
});
