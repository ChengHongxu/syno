/**
 * M3 收件箱四类（待批提案、提及、过期知识、失败任务）全链路集成测试。
 */
import { queryFixture } from "./test-fixtures.js";
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { migrate, type PrincipalRow } from "@syno/db";
import {
  OperationRegistry,
  type OpContext,
  type InboxCounts,
  type MentionInboxItem,
  type StaleNodeInboxItem,
  type FailedTaskInboxItem,
  type BlockTree,
} from "@syno/operations";
import { ulid } from "@syno/shared";

const here = dirname(fileURLToPath(import.meta.url));
const envText = readFileSync(join(here, "..", "..", "..", ".env"), "utf8");
const baseUrl = /^DATABASE_URL=(.*)$/m.exec(envText)![1]!.trim();
const TEST_DB = `syno_test_inbox4_${Date.now().toString(36)}`;
const adminUrl = baseUrl.replace(/\/[^/]+$/, "/postgres");
const dbUrl = baseUrl.replace(/\/[^/]+$/, `/${TEST_DB}`);
const KEEP = process.env.SYNO_KEEP_TEST_DB === "1";

const admin = new pg.Client({ connectionString: adminUrl });
let pool: pg.Pool;
let registry: OperationRegistry;
let workspaceId: string;
let spaceId: string;
let secretSpaceId: string;
let humanId: string;
let guestId: string;
let agentId: string;

type InboxListOut = {
  counts: InboxCounts;
  mentions: MentionInboxItem[];
  staleNodes: StaleNodeInboxItem[];
  failedTasks: FailedTaskInboxItem[];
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
const asGuest = async (op: string, input: unknown) => registry.execute(op, input, await ctxFor(guestId));
const asAgent = async (op: string, input: unknown, sessionId: string | null = null) =>
  registry.execute(op, input, await ctxFor(agentId, sessionId));

before(async () => {
  await admin.connect();
  await admin.query(`create database ${TEST_DB}`);
  await migrate(dbUrl, () => {});
  pool = new pg.Pool({ connectionString: dbUrl });
  registry = new OperationRegistry();

  workspaceId = ulid();
  humanId = ulid();
  guestId = ulid();

  await queryFixture(pool, "insert into workspaces (id, slug, name) values ($1,$2,'收件箱四类验收')", [
    workspaceId,
    `inbox4-${workspaceId}`,
  ]);
  await queryFixture(
    pool,
    "insert into principals (id, workspace_id, kind, handle, display_name, status) values ($1,$2,'human','owner','林负责人','active')",
    [humanId, workspaceId],
  );
  await queryFixture(
    pool,
    "insert into grants (id, workspace_id, subject, relation, object, granted_by) values ($1,$2,$3,'owner',$4,$5)",
    [ulid(), workspaceId, `principal:${humanId}`, `workspace:${workspaceId}`, humanId],
  );

  // guest 只有主空间 viewer 权限，无权查看保密空间
  await queryFixture(
    pool,
    "insert into principals (id, workspace_id, kind, handle, display_name, status) values ($1,$2,'human','guest','外部顾问','active')",
    [guestId, workspaceId],
  );

  spaceId = ((await asHuman("space.create", { name: "研发空间" })) as { space: { id: string } }).space.id;
  await asHuman("grant.create", {
    subject: `principal:${guestId}`,
    relation: "viewer",
    object: `space:${spaceId}`,
  });

  // 保密空间：收回 workspace 级继承无关（guest 没有 workspace 级 grant，仅有 spaceId 的 viewer）
  secretSpaceId = ((await asHuman("space.create", { name: "财务保密空间" })) as { space: { id: string } }).space.id;

  const createdAgent = (await asHuman("agent.create", {
    handle: "ops-bot",
    displayName: "运维巡检 Agent",
    initialRelation: "editor",
  })) as { agent: { id: string } };
  agentId = createdAgent.agent.id;
  await asHuman("agent.update", { agentId, trustLevel: 3 });
});

after(async () => {
  await pool?.end();
  if (!KEEP) await admin.query(`drop database if exists ${TEST_DB} with (force)`).catch(() => {});
  await admin.end();
});

test("提及分栏：支持 @handle 与 /u/ 链接提取、ACL 权限隔离、已读状态保持与批量已读", async () => {
  const pubDoc = (await asAgent("node.create", {
    spaceId,
    title: "线上巡检日报",
    blocks: [
      {
        id: "m-1",
        type: "paragraph",
        text: "数据库连接池峰值达 82%，请 @owner 评估扩容窗口，并抄送 @guest 知悉。",
      },
      {
        id: "m-2",
        type: "paragraph",
        content: [
          { type: "text", text: "补充材料已同步给 " },
          { type: "text", text: "@林负责人", marks: [{ type: "link", attrs: { href: `/u/${humanId}` } }] },
          { type: "text", text: " 审阅。" },
        ],
      },
    ],
  })) as { node: { id: string } };

  // 在 guest 无权访问的保密空间提及 @guest，不得泄露进 guest 的收件箱
  await asHuman("node.create", {
    spaceId: secretSpaceId,
    title: "薪酬预算机密",
    blocks: [{ id: "sec-1", type: "paragraph", text: "内部讨论 @guest 顾问费率调整。" }],
  });

  const guestInbox = (await asGuest("inbox.list", {})) as InboxListOut;
  assert.equal(guestInbox.counts.mentions, 1, "guest 只应看到有权限空间的 1 条提及，保密空间不得泄露");
  assert.equal(guestInbox.mentions[0]?.sourceTitle, "线上巡检日报");

  const humanInbox = (await asHuman("inbox.list", {})) as InboxListOut;
  assert.equal(humanInbox.counts.mentions, 2, "林负责人在两块中被提及，计 2 条未读");
  assert.equal(humanInbox.mentions[0]?.authorName, "运维巡检 Agent");

  // 标记第一条已读后，修改该块文案但保留提及，readAt 不应被重置回未读
  const m1Item = humanInbox.mentions.find((m) => m.blockId === "m-1")!;
  await asHuman("inbox.markMentionRead", { mentionIds: [m1Item.id] });

  await asAgent("node.patchBlocks", {
    nodeId: pubDoc.node.id,
    patches: [
      {
        op: "update",
        blockId: "m-1",
        text: "数据库连接池峰值达 85%（已复核），请 @owner 评估扩容窗口，并抄送 @guest 知悉。",
      },
    ],
  });

  const afterEdit = (await asHuman("inbox.list", {})) as InboxListOut;
  assert.equal(afterEdit.counts.mentions, 1, "已读块编辑文案后保持已读，仅剩 m-2 一条未读");
  assert.ok(afterEdit.mentions.find((m) => m.blockId === "m-1")?.readAt !== null);

  // 批量全部标为已读
  const batchRes = (await asHuman("inbox.markMentionRead", { all: true })) as { updated: number };
  assert.equal(batchRes.updated, 1);
  const afterAllRead = (await asHuman("inbox.summary", {})) as { counts: InboxCounts };
  assert.equal(afterAllRead.counts.mentions, 0);

  // 删除提及所在块后，对应提及记录自动清理
  await asAgent("node.patchBlocks", {
    nodeId: pubDoc.node.id,
    patches: [{ op: "delete", blockId: "m-2" }],
  });
  const afterDeleteBlock = (await asHuman("inbox.list", { includeReadMentions: true })) as InboxListOut;
  assert.equal(afterDeleteBlock.mentions.length, 1);
});

test("过期知识分栏：复盘日期到期自动降级为 stale 进入收件箱，支持批量复盘签署顺延", async () => {
  const pastIso = new Date(Date.now() - 3 * 86_400_000).toISOString();
  const docA = (await asHuman("node.create", {
    spaceId,
    title: "生产值班 SOP（复盘已到期）",
    blocks: [{ type: "paragraph", text: "值班工程师需在 10 分钟内响应 P1 告警。" }],
  })) as { node: { id: string } };
  await asHuman("node.setReviewState", {
    nodeId: docA.node.id,
    reviewState: "verified",
    reviewDueAt: pastIso,
  });

  const docB = (await asHuman("node.create", {
    spaceId,
    title: "旧版限流阈值表（人工标过期）",
    blocks: [
      {
        type: "paragraph",
        content: [
          { type: "text", text: "参见 " },
          { type: "text", text: "生产值班 SOP", marks: [{ type: "link", attrs: { href: `/p/${docA.node.id}` } }] },
        ],
      },
    ],
  })) as { node: { id: string } };
  await asHuman("node.setReviewState", {
    nodeId: docB.node.id,
    reviewState: "stale",
  });

  // 调用 inbox.list 时自动将已过复盘期的 docA 从 verified 降级为 stale
  const inbox = (await asHuman("inbox.list", {})) as InboxListOut;
  assert.equal(inbox.counts.stale, 2);
  const itemA = inbox.staleNodes.find((s) => s.nodeId === docA.node.id)!;
  assert.ok(itemA.reason.includes("到期"), `预期包含到期原因，实际为: ${itemA.reason}`);
  assert.equal(itemA.backlinkCount, 1);
  assert.equal(itemA.verifiedByName, "林负责人");

  // Agent 不能伪造人工复盘签署
  await assert.rejects(
    asAgent("inbox.reverifyStale", { nodeIds: [docA.node.id, docB.node.id], extendDays: 90 }),
    /人类/,
  );

  // 人类批量复盘顺延 90 天，两篇全部恢复为 verified 并清空过期计数
  const rev = (await asHuman("inbox.reverifyStale", {
    nodeIds: [docA.node.id, docB.node.id],
    extendDays: 90,
  })) as { updated: number; reviewDueAt: string };
  assert.equal(rev.updated, 2);

  const afterSummary = (await asHuman("inbox.summary", {})) as { counts: InboxCounts };
  assert.equal(afterSummary.counts.stale, 0);

  const reloadedA = (await asHuman("node.get", { nodeId: docA.node.id, includeDoc: false })) as {
    node: { reviewState: string; reviewDueAt: string | null };
  };
  assert.equal(reloadedA.node.reviewState, "verified");
  assert.ok(reloadedA.node.reviewDueAt && new Date(reloadedA.node.reviewDueAt).getTime() > Date.now());
});

test("失败任务分栏：session.fail 上报错误，支持在收件箱一键回滚部分变更或批量确认归档", async () => {
  const targetDoc = (await asHuman("node.create", {
    spaceId,
    title: "接口变更台账",
    blocks: [{ id: "api-1", type: "paragraph", text: "v1 接口稳定运行中。" }],
  })) as { node: { id: string } };

  // 任务 1：写入一段后失败 → 一键 session.undo 回滚并自动消警
  const s1 = ((await asAgent("session.create", { title: "同步网关 OpenAPI 文档" })) as { session: { id: string } })
    .session;
  await asAgent(
    "node.patchBlocks",
    {
      nodeId: targetDoc.node.id,
      patches: [{ op: "insert", afterId: "api-1", block: { id: "api-dirty", type: "paragraph", text: "半截未完成的脏数据" } }],
    },
    s1.id,
  );
  await asAgent("session.fail", {
    sessionId: s1.id,
    errorMessage: "拉取上游 OpenAPI 规范超时（HTTP 504），同步中断",
    failedOp: "node.patchBlocks",
    nodeId: targetDoc.node.id,
  });

  // 任务 2：未产生写操作即失败 → 批量确认归档
  const s2 = ((await asAgent("session.create", { title: "周度账单聚合归档" })) as { session: { id: string } })
    .session;
  await asAgent("session.fail", {
    sessionId: s2.id,
    errorMessage: "账单对象存储桶返回 403 AccessDenied",
  });

  const inbox = (await asHuman("inbox.list", {})) as InboxListOut;
  assert.equal(inbox.counts.failedTasks, 2);
  const task1 = inbox.failedTasks.find((t) => t.sessionId === s1.id)!;
  assert.equal(task1.reversibleChangeCount, 1);
  assert.equal(task1.targetNodeTitle, "接口变更台账");
  assert.equal(task1.failedOp, "node.patchBlocks");

  // 对任务 1 执行会话撤销：既回滚了半截脏数据，又从待处理失败任务中消除
  const undoRes = (await asHuman("session.undo", { sessionId: s1.id })) as { reverted: number };
  assert.equal(undoRes.reverted, 1);
  const docAfterUndo = (await asHuman("node.get", { nodeId: targetDoc.node.id, includeDoc: true })) as {
    doc: BlockTree;
  };
  assert.equal(docAfterUndo.doc.blocks["api-dirty"], undefined);

  const afterUndo = (await asHuman("inbox.summary", {})) as { counts: InboxCounts };
  assert.equal(afterUndo.counts.failedTasks, 1);

  // 对剩余失败任务批量确认归档
  const ackRes = (await asHuman("inbox.ackFailedTask", { all: true })) as { updated: number };
  assert.equal(ackRes.updated, 1);

  const afterAck = (await asHuman("inbox.list", { includeAckedTasks: true })) as InboxListOut;
  assert.equal(afterAck.counts.failedTasks, 0);
  assert.ok(afterAck.failedTasks.find((t) => t.sessionId === s2.id)?.acknowledgedAt !== null);

  // 再提交一条主动提案，验证总计数汇总与哈希审计链完整
  await asAgent("proposal.create", {
    title: "补充接口状态说明",
    changes: [{ op: "node.updateTitle", input: { nodeId: targetDoc.node.id, title: "接口变更台账（2026）" } }],
  });
  const finalSummary = (await asHuman("inbox.summary", {})) as { counts: InboxCounts };
  assert.equal(finalSummary.counts.proposals, 1);
  assert.equal(finalSummary.counts.total, 1);

  const verify = (await asHuman("change.verify", {})) as { ok: boolean };
  assert.equal(verify.ok, true, "全流程后哈希审计链必须完整无断链");
});
