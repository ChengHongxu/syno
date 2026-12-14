/**
 * Phase 0（Wave 0A）安全与数据正确性端到端验收测试（连接真实 Postgres）：
 *
 * 覆盖：
 * 1. P0-1: diffTrees 准确捕获仅 lastEdit / 仅 provenance 变更，无误报；
 * 2. P0-2: Agent 调用 space.create 仅获 editor，其人类 owner 获 space owner（绝不给 Agent owner）；
 *          且 DB 约束 principals_agent_owner_required 拒绝无 owner_id 的 Agent；
 * 3. P0-6: agent.create 默认最小权限 viewer（禁止写操作），支持 initialRelation 与 spaceIds 收敛；
 * 4. P0-4: 提案创建记录 base_snapshots，并发编辑未触碰块时 patchBlocks 与 setBlocks(3-way merge)
 *          无缝共存不覆盖人类编辑，同块冲突报 PROPOSAL_STALE_CONFLICT 并通过 proposal.list 暴露
 *          stale / staleConflicts，支持部分接受避开冲突块与 force: true 显式覆盖；
 * 5. Hygiene: 空间级 approver 可审批本空间提案、不能越权审批其他空间或工作空间级提案；
 *             proposal.approve/reject 不再暴露在 MCP 工具中；node.createRevision 为 L1 可逆操作不抬升 L3。
 */
import { queryFixture } from "./test-fixtures.js";
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { migrate, type PrincipalRow } from "@syno/db";
import { diffTrees, normalizeTree, patchTree, type BlockTree } from "@syno/blocks";
import { OperationRegistry, type OpContext } from "@syno/operations";
import { AppError, ulid } from "@syno/shared";

const here = dirname(fileURLToPath(import.meta.url));
const envText = readFileSync(join(here, "..", "..", "..", ".env"), "utf8");
const baseUrl = /^DATABASE_URL=(.*)$/m.exec(envText)![1]!.trim();
const TEST_DB = `syno_test_p0_sec_${Date.now().toString(36)}`;
const adminUrl = baseUrl.replace(/\/[^/]+$/, "/postgres");
const dbUrl = baseUrl.replace(/\/[^/]+$/, `/${TEST_DB}`);
const KEEP = process.env.SYNO_KEEP_TEST_DB === "1";

const admin = new pg.Client({ connectionString: adminUrl });
let pool: pg.Pool;
let registry: OperationRegistry;
let workspaceId: string;
let ownerId: string;
let spaceApproverId: string;
let spaceAId: string;
let spaceBId: string;
let l0EditorAgentId: string;
let l3EditorAgentId: string;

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

async function runAs<T = unknown>(principalId: string, op: string, input: unknown): Promise<T> {
  return (await registry.execute(op, input, await ctxFor(principalId))) as T;
}

before(async () => {
  await admin.connect();
  await admin.query(`create database ${TEST_DB}`);
  await migrate(dbUrl, () => {});
  pool = new pg.Pool({ connectionString: dbUrl });
  registry = new OperationRegistry();

  workspaceId = ulid();
  ownerId = ulid();
  spaceApproverId = ulid();

  await queryFixture(pool, "insert into workspaces (id, slug, name) values ($1, $2, 'P0 安全与正确性验收')", [
    workspaceId,
    `p0-sec-${workspaceId.slice(-6).toLowerCase()}`,
  ]);
  await queryFixture(
    pool,
    `insert into principals (id, workspace_id, kind, handle, display_name, status)
     values ($1, $3, 'human', 'owner', '空间管理员', 'active'),
            ($2, $3, 'human', 'space-approver', '空间 A 审批人', 'active')`,
    [ownerId, spaceApproverId, workspaceId],
  );
  await queryFixture(
    pool,
    "insert into grants (id, workspace_id, subject, relation, object, granted_by) values ($1, $2, $3, 'owner', $4, $5)",
    [ulid(), workspaceId, `principal:${ownerId}`, `workspace:${workspaceId}`, ownerId],
  );

  spaceAId = (await runAs<{ space: { id: string } }>(ownerId, "space.create", { name: "研发空间 A" })).space.id;
  spaceBId = (await runAs<{ space: { id: string } }>(ownerId, "space.create", { name: "机密空间 B" })).space.id;

  // spaceApproverId 仅持有 spaceAId 的 approver（没有任何工作空间级或空间 B 授权）
  await runAs(ownerId, "grant.create", {
    subject: `principal:${spaceApproverId}`,
    relation: "approver",
    object: `space:${spaceAId}`,
  });

  l0EditorAgentId = (
    await runAs<{ agent: { id: string } }>(ownerId, "agent.create", {
      handle: "p0-l0-editor",
      displayName: "L0 编辑助手",
      initialRelation: "editor",
      trustLevel: 0,
    })
  ).agent.id;

  l3EditorAgentId = (
    await runAs<{ agent: { id: string } }>(ownerId, "agent.create", {
      handle: "p0-l3-editor",
      displayName: "L3 编辑助手",
      initialRelation: "editor",
      trustLevel: 3,
    })
  ).agent.id;
});

after(async () => {
  await pool?.end();
  if (!KEEP) {
    await admin.query(`drop database if exists ${TEST_DB} with (force)`).catch(() => {});
  }
  await admin.end();
});

test("1. P0-1：diffTrees 捕获仅 lastEdit 变更与仅 provenance 变更，且 node.setBlocks 持久化生效", async () => {
  const beforeTree = normalizeTree(
    [{ id: "P1", type: "paragraph", text: "Agent 撰写的结论", author: l3EditorAgentId, lastEdit: l3EditorAgentId }],
    l3EditorAgentId,
  );
  const reviewedTree = normalizeTree(
    [{ id: "P1", type: "paragraph", text: "Agent 撰写的结论", author: l3EditorAgentId, lastEdit: ownerId }],
    ownerId,
  );
  assert.deepEqual(diffTrees(beforeTree, reviewedTree).changed, ["P1"]);

  const withProvTree = patchTree(
    beforeTree,
    [{ op: "update", blockId: "P1", provenance: { source: "mcp:codex", tool: "node_patchBlocks", rationale: "溯源" } }],
    l3EditorAgentId,
  );
  assert.deepEqual(diffTrees(beforeTree, withProvTree).changed, ["P1"]);

  // 端到端 node.setBlocks 仅更新 lastEdit（模拟人类「标记已复核」）：diff.changed 必须含 P1 且落库生效
  const docId = (
    await runAs<{ node: { id: string } }>(l3EditorAgentId, "node.create", {
      spaceId: spaceAId,
      title: "复核测试页",
      blocks: [{ id: "P1", type: "paragraph", text: "Agent 撰写的结论" }],
    })
  ).node.id;

  const setOut = await runAs<{ diff: { changed: string[] } }>(ownerId, "node.setBlocks", {
    nodeId: docId,
    blocks: [{ id: "P1", type: "paragraph", text: "Agent 撰写的结论", author: l3EditorAgentId, lastEdit: ownerId }],
  });
  assert.deepEqual(setOut.diff.changed, ["P1"]);
  const loaded = await runAs<{ doc: BlockTree }>(ownerId, "node.get", { nodeId: docId });
  assert.equal(loaded.doc.blocks["P1"]!.lastEdit, ownerId);
});

test("2. P0-2：Agent 调用 space.create 仅获 editor，人类 owner 获 space owner；DB 强制 Agent 必须有 owner_id", async () => {
  // L3 Agent 直接执行 space.create
  const created = await runAs<{ space: { id: string } }>(l3EditorAgentId, "space.create", {
    name: "Agent 自建空间",
  });
  const newSpaceId = created.space.id;

  const grantsRes = await queryFixture<{ subject: string; relation: string }>(
    pool,
    `select subject, relation from grants
      where workspace_id = $1 and object = $2
      order by subject, relation`,
    [workspaceId, `space:${newSpaceId}`],
  );
  assert.ok(
    !grantsRes.rows.some((r) => r.subject === `principal:${l3EditorAgentId}` && r.relation === "owner"),
    "Agent 绝不可通过 space.create 拿到 owner 权限",
  );
  assert.ok(
    grantsRes.rows.some((r) => r.subject === `principal:${l3EditorAgentId}` && r.relation === "editor"),
    "Agent 应获得新建空间的 editor 权限",
  );
  assert.ok(
    grantsRes.rows.some((r) => r.subject === `principal:${ownerId}` && r.relation === "owner"),
    "Agent 的人类责任人必须成为新建空间的 owner",
  );

  // 数据库层 CHECK 约束：禁止插入 owner_id 为空的 Agent
  await assert.rejects(
    () =>
      queryFixture(
        pool,
        `insert into principals (id, workspace_id, kind, handle, display_name, owner_id, status)
         values ($1, $2, 'agent', 'orphan-agent', '无主 Agent', null, 'active')`,
        [ulid(), workspaceId],
      ),
    /principals_agent_owner_required/,
  );
});

test("3. P0-6：agent.create 默认授予 viewer 最小权限，支持 spaceIds 空间收敛与显式 initialRelation", async () => {
  // 默认不传 initialRelation → workspace viewer
  const defaultAgentId = (
    await runAs<{ agent: { id: string } }>(ownerId, "agent.create", {
      handle: "default-ro-agent",
      displayName: "默认只读助手",
      trustLevel: 3,
    })
  ).agent.id;

  const defaultGrants = await queryFixture<{ relation: string; object: string }>(
    pool,
    "select relation, object from grants where workspace_id = $1 and subject = $2",
    [workspaceId, `principal:${defaultAgentId}`],
  );
  assert.deepEqual(defaultGrants.rows, [{ relation: "viewer", object: `workspace:${workspaceId}` }]);

  // 默认只读 Agent 可以列空间、读文档，但禁止写操作
  const spaces = await runAs<{ spaces: Array<{ id: string }> }>(defaultAgentId, "space.list", {});
  assert.ok(spaces.spaces.length >= 2);
  await assert.rejects(
    () => runAs(defaultAgentId, "node.create", { spaceId: spaceAId, title: "越权新建" }),
    (err: unknown) => err instanceof AppError && err.code === "forbidden",
  );

  // 显式指定 spaceIds + initialRelation: "editor" → 仅能编辑 spaceAId，无法访问 spaceBId
  const scopedAgentId = (
    await runAs<{ agent: { id: string } }>(ownerId, "agent.create", {
      handle: "space-a-editor",
      displayName: "空间 A 专属编辑助手",
      initialRelation: "editor",
      spaceIds: [spaceAId],
      trustLevel: 3,
    })
  ).agent.id;

  const docInA = await runAs<{ node: { id: string } }>(scopedAgentId, "node.create", {
    spaceId: spaceAId,
    title: "空间 A 授权内文档",
  });
  assert.ok(docInA.node.id);
  await assert.rejects(
    () => runAs(scopedAgentId, "node.create", { spaceId: spaceBId, title: "空间 B 越权文档" }),
    (err: unknown) => err instanceof AppError && err.code === "forbidden",
  );
});

test("4. P0-4 (patchBlocks)：并发修改未触碰块无缝共存；同块漂移报 PROPOSAL_STALE_CONFLICT；部分接受与 force 均生效", async () => {
  const docId = (
    await runAs<{ node: { id: string } }>(ownerId, "node.create", {
      spaceId: spaceAId,
      title: "并发补丁测试页",
      blocks: [
        { id: "PB1", type: "paragraph", text: "首段原文" },
        { id: "PB2", type: "paragraph", text: "次段原文" },
        { id: "PB3", type: "paragraph", text: "末段原文" },
      ],
    })
  ).node.id;

  // L0 Agent 提议修改 PB2 与 PB3
  const prop = await runAs<{ proposal: { id: string } }>(l0EditorAgentId, "node.patchBlocks", {
    nodeId: docId,
    rationale: "改写次段与末段",
    patches: [
      { op: "update", blockId: "PB2", text: "Agent 改写次段" },
      { op: "update", blockId: "PB3", text: "Agent 改写末段" },
    ],
  });

  // 校验 base_snapshots 已入库
  const snapRow = await queryFixture<{ base_snapshots: Record<string, { nodeId: string; blockHashes: Record<string, string> }> | null }>(
    pool,
    "select base_snapshots from proposals where id = $1",
    [prop.proposal.id],
  );
  assert.ok(snapRow.rows[0]?.base_snapshots?.[docId]?.blockHashes?.["PB2"]);

  // 4a. 人类并发修改未触碰块 PB1 → 提案不应判定 stale
  await runAs(ownerId, "node.patchBlocks", {
    nodeId: docId,
    patches: [{ op: "update", blockId: "PB1", text: "人类并发修改的首段" }],
  });

  type ListedProposal = {
    id: string;
    stale?: boolean;
    staleConflicts?: Array<{ nodeId: string; blockIds: string[] }>;
    changes: Array<{ changeId: string; stale?: boolean; staleBlockIds?: string[] }>;
  };
  let listRes = await runAs<{ proposals: ListedProposal[] }>(ownerId, "proposal.list", { status: "open", nodeId: docId });
  let listed = listRes.proposals.find((p) => p.id === prop.proposal.id)!;
  assert.equal(listed.stale, false);
  assert.deepEqual(listed.staleConflicts, []);

  // 4b. 人类再并发修改 PB2 → 提案必须标为 stale 且 staleConflicts 精确列出 PB2
  await runAs(ownerId, "node.patchBlocks", {
    nodeId: docId,
    patches: [{ op: "update", blockId: "PB2", text: "人类并发修改的次段" }],
  });

  listRes = await runAs<{ proposals: ListedProposal[] }>(ownerId, "proposal.list", { status: "open", nodeId: docId });
  listed = listRes.proposals.find((p) => p.id === prop.proposal.id)!;
  assert.equal(listed.stale, true);
  assert.deepEqual(listed.staleConflicts, [{ nodeId: docId, blockIds: ["PB2"] }]);
  assert.equal(listed.changes[0]!.stale, true);
  assert.deepEqual(listed.changes[0]!.staleBlockIds, ["PB2"]);

  // 直接整批批准必须被 PROPOSAL_STALE_CONFLICT 拦截，且人类编辑不被覆盖
  await assert.rejects(
    () => runAs(ownerId, "proposal.approve", { proposalId: prop.proposal.id }),
    (err: unknown) =>
      err instanceof AppError &&
      err.code === "conflict" &&
      err.message.includes("PROPOSAL_STALE_CONFLICT") &&
      err.message.includes("PB2"),
  );
  const afterBlocked = await runAs<{ doc: BlockTree }>(ownerId, "node.get", { nodeId: docId });
  assert.equal(afterBlocked.doc.blocks["PB2"]!.content[0]!.text, "人类并发修改的次段");

  // 4c. 部分接受仅勾选无冲突的第 1 条补丁（PB3）→ 成功落地，同时保留人类对 PB1 / PB2 的并发修改！
  const partialRes = await runAs<{ status: string }>(ownerId, "proposal.approve", {
    proposalId: prop.proposal.id,
    selections: [{ changeId: listed.changes[0]!.changeId, itemKeys: ["1"] }],
    reason: "PB2 我已手动改完，仅接受 PB3",
  });
  assert.equal(partialRes.status, "partial");

  const afterPartial = await runAs<{ doc: BlockTree }>(ownerId, "node.get", { nodeId: docId });
  assert.equal(afterPartial.doc.blocks["PB1"]!.content[0]!.text, "人类并发修改的首段");
  assert.equal(afterPartial.doc.blocks["PB2"]!.content[0]!.text, "人类并发修改的次段");
  assert.equal(afterPartial.doc.blocks["PB3"]!.content[0]!.text, "Agent 改写末段");

  // 4d. 显式 proposal.create 提交冲突补丁，使用 force: true 可显式强制覆盖
  const explicitProp = await runAs<{ proposal: { id: string } }>(l0EditorAgentId, "proposal.create", {
    rationale: "显式提案测试强制覆盖",
    changes: [
      {
        op: "node.patchBlocks",
        input: { nodeId: docId, patches: [{ op: "update", blockId: "PB1", text: "Agent 强制版本" }] },
      },
    ],
  });
  await runAs(ownerId, "node.patchBlocks", {
    nodeId: docId,
    patches: [{ op: "update", blockId: "PB1", text: "人类新首段" }],
  });
  await assert.rejects(
    () => runAs(ownerId, "proposal.approve", { proposalId: explicitProp.proposal.id }),
    /PROPOSAL_STALE_CONFLICT/,
  );
  await runAs(ownerId, "proposal.approve", { proposalId: explicitProp.proposal.id, force: true });
  const afterForce = await runAs<{ doc: BlockTree }>(ownerId, "node.get", { nodeId: docId });
  assert.equal(afterForce.doc.blocks["PB1"]!.content[0]!.text, "Agent 强制版本");
});

test("5. P0-4 (setBlocks 3-Way Merge)：人类并发编辑未触碰块自动合并保留，同块修改拒绝静默覆盖", async () => {
  const docId = (
    await runAs<{ node: { id: string } }>(ownerId, "node.create", {
      spaceId: spaceAId,
      title: "整树三方合并测试页",
      blocks: [
        { id: "SB1", type: "paragraph", text: "第一章原文" },
        { id: "SB2", type: "paragraph", text: "第二章原文" },
      ],
    })
  ).node.id;

  // L0 Agent 用 node.setBlocks 只改 SB2
  const prop1 = await runAs<{ proposal: { id: string } }>(l0EditorAgentId, "node.setBlocks", {
    nodeId: docId,
    rationale: "重写第二章",
    blocks: [
      { id: "SB1", type: "paragraph", text: "第一章原文" },
      { id: "SB2", type: "paragraph", text: "Agent 重写的第二章" },
    ],
  });

  // 人类并发改 SB1 并在文末新增 H_ADD
  await runAs(ownerId, "node.setBlocks", {
    nodeId: docId,
    blocks: [
      { id: "SB1", type: "paragraph", text: "人类并发修改的第一章" },
      { id: "SB2", type: "paragraph", text: "第二章原文" },
      { id: "H_ADD", type: "paragraph", text: "人类新增的附录" },
    ],
  });

  // 批准 prop1：3-way merge 必须同时保留人类对 SB1 的修改、人类新增的 H_ADD，以及 Agent 对 SB2 的改写！
  const okRes = await runAs<{ status: string }>(ownerId, "proposal.approve", { proposalId: prop1.proposal.id });
  assert.equal(okRes.status, "approved");

  const mergedDoc = await runAs<{ doc: BlockTree }>(ownerId, "node.get", { nodeId: docId });
  assert.equal(mergedDoc.doc.blocks["SB1"]!.content[0]!.text, "人类并发修改的第一章");
  assert.equal(mergedDoc.doc.blocks["SB1"]!.lastEdit, ownerId);
  assert.equal(mergedDoc.doc.blocks["SB2"]!.content[0]!.text, "Agent 重写的第二章");
  assert.equal(mergedDoc.doc.blocks["SB2"]!.lastEdit, l0EditorAgentId);
  assert.equal(mergedDoc.doc.blocks["H_ADD"]!.content[0]!.text, "人类新增的附录");

  // 同块冲突：Agent 和人类同时用 setBlocks 修改 SB2
  const prop2 = await runAs<{ proposal: { id: string } }>(l0EditorAgentId, "node.setBlocks", {
    nodeId: docId,
    rationale: "再次改第二章",
    blocks: [
      { id: "SB1", type: "paragraph", text: "人类并发修改的第一章" },
      { id: "SB2", type: "paragraph", text: "Agent 第二版第二章" },
      { id: "H_ADD", type: "paragraph", text: "人类新增的附录" },
    ],
  });
  await runAs(ownerId, "node.patchBlocks", {
    nodeId: docId,
    patches: [{ op: "update", blockId: "SB2", text: "人类修订的第二章" }],
  });

  await assert.rejects(
    () => runAs(ownerId, "proposal.approve", { proposalId: prop2.proposal.id }),
    (err: unknown) =>
      err instanceof AppError &&
      err.code === "conflict" &&
      err.message.includes("PROPOSAL_STALE_CONFLICT") &&
      err.message.includes("SB2"),
  );
});

test("6. Ops Hygiene：空间级 approver 审批范围、MCP 移除 proposal_approve/reject、node.createRevision 直接保存快照", async () => {
  // 6a. proposal.approve / proposal.reject 不在 MCP 工具目录与 mcpNameMap 中
  const mcpMap = registry.mcpNameMap();
  assert.equal(mcpMap.has("proposal_approve"), false);
  assert.equal(mcpMap.has("proposal_reject"), false);
  const mcpToolNames = new Set((registry.toMcpTools() as Array<{ name: string }>).map((t) => t.name));
  assert.equal(mcpToolNames.has("proposal_approve"), false);
  assert.equal(mcpToolNames.has("proposal_reject"), false);

  // 6b. 空间 A 的 approver 可批准与驳回空间 A 内提案，但无权审批空间 B、跨空间或工作空间级提案
  const docA = (
    await runAs<{ node: { id: string } }>(ownerId, "node.create", {
      spaceId: spaceAId,
      title: "空间 A 待审文档",
      blocks: [{ id: "SA1", type: "paragraph", text: "旧内容 A" }],
    })
  ).node.id;
  const docB = (
    await runAs<{ node: { id: string } }>(ownerId, "node.create", {
      spaceId: spaceBId,
      title: "空间 B 待审文档",
      blocks: [{ id: "SB_B1", type: "paragraph", text: "旧内容 B" }],
    })
  ).node.id;

  const propA1 = await runAs<{ proposal: { id: string } }>(l0EditorAgentId, "node.patchBlocks", {
    nodeId: docA,
    patches: [{ op: "update", blockId: "SA1", text: "空间 A 审批人放行的新内容" }],
  });
  const approvedBySpaceApprover = await runAs<{ status: string }>(spaceApproverId, "proposal.approve", {
    proposalId: propA1.proposal.id,
  });
  assert.equal(approvedBySpaceApprover.status, "approved");

  const propA2 = await runAs<{ proposal: { id: string } }>(l0EditorAgentId, "node.patchBlocks", {
    nodeId: docA,
    patches: [{ op: "update", blockId: "SA1", text: "会被驳回的内容" }],
  });
  await runAs(spaceApproverId, "proposal.reject", {
    proposalId: propA2.proposal.id,
    reason: "空间 A 审批人驳回",
  });

  // 空间 B 提案：空间 A approver 审批/驳回均应被拒
  const propB = await runAs<{ proposal: { id: string } }>(l0EditorAgentId, "node.patchBlocks", {
    nodeId: docB,
    patches: [{ op: "update", blockId: "SB_B1", text: "空间 B 改动" }],
  });
  await assert.rejects(
    () => runAs(spaceApproverId, "proposal.approve", { proposalId: propB.proposal.id }),
    (err: unknown) => err instanceof AppError && err.code === "forbidden",
  );
  await assert.rejects(
    () => runAs(spaceApproverId, "proposal.reject", { proposalId: propB.proposal.id }),
    (err: unknown) => err instanceof AppError && err.code === "forbidden",
  );

  // 跨空间提案（A + B）：空间 A approver 仅覆盖部分空间，必须被拒
  const crossProp = await runAs<{ proposal: { id: string } }>(l0EditorAgentId, "proposal.create", {
    changes: [
      { op: "node.updateTitle", input: { nodeId: docA, title: "改 A" } },
      { op: "node.updateTitle", input: { nodeId: docB, title: "改 B" } },
    ],
  });
  await assert.rejects(
    () => runAs(spaceApproverId, "proposal.approve", { proposalId: crossProp.proposal.id }),
    (err: unknown) => err instanceof AppError && err.code === "forbidden",
  );

  // 工作空间级提案（space.create）：空间 A approver 必须被拒
  const wsProp = await runAs<{ proposal: { id: string } }>(l0EditorAgentId, "space.create", {
    name: "需要工作区审批的新空间",
  });
  await assert.rejects(
    () => runAs(spaceApproverId, "proposal.approve", { proposalId: wsProp.proposal.id }),
    (err: unknown) => err instanceof AppError && err.code === "forbidden",
  );

  const revOp = registry.get("node.createRevision");
  assert.equal(revOp.baseRisk, 1);
  assert.equal(revOp.reversible, false);

  const revRes = await runAs<{ revision?: { id: string }; proposal?: { id: string } }>(
    l0EditorAgentId,
    "node.createRevision",
    { nodeId: docA, label: "里程碑快照" },
  );
  assert.ok(revRes.revision?.id);
  assert.equal(revRes.proposal, undefined);
  const revisionAudit = await queryFixture<{ risk_class: number; inverse: unknown }>(
    pool,
    "select risk_class, inverse from changes where op = 'node.createRevision' and payload->>'revisionId' = $1",
    [revRes.revision.id],
  );
  assert.deepEqual(revisionAudit.rows, [{ risk_class: 1, inverse: null }]);

  // 全流程结束后哈希审计链完整
  const verify = await runAs<{ ok: boolean }>(ownerId, "change.verify", {});
  assert.equal(verify.ok, true);
});
