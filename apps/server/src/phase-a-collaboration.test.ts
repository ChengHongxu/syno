/**
 * Phase A 端到端集成测试：
 * 1. node.list({ includeExcerpt: true }) 从 nodes.plain_text 返回摘要，且严格遵循 block_acl (deny_read) 脱敏
 * 2. proposal.list({ status: "open", nodeId }) 按节点过滤并生成 blockSuggestions（覆盖单/多 patchBlocks、setBlocks 与 block_acl 脱敏）
 * 3. AgentActivityTracker 结构化 op / summary / sessionId / steps 写入、/api/presence 暴露、session.fail 即时清场
 * 4. change.undo 单条正文变更一键回滚、防二次撤销、Agent/viewer 权限拦截与审计哈希链保持完整
 * 5. 协作 WebSocket 房间实时广播：Agent 写入推送富元数据 external-doc-updated；提案创建/处理推送 proposal-updated
 */
import { queryFixture } from "./test-fixtures.js";
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import * as Y from "yjs";
import WebSocket from "ws";
import { HocuspocusProvider, type HocuspocusProviderConfiguration } from "@hocuspocus/provider";
import { migrate } from "@syno/db";
import { OperationRegistry, type InlineBlockSuggestion } from "@syno/operations";
import { ulid, sha256Hex } from "@syno/shared";
import { buildServer } from "./http.js";
import type { Config } from "./config.js";

const here = dirname(fileURLToPath(import.meta.url));
const envText = readFileSync(join(here, "..", "..", "..", ".env"), "utf8");
const baseUrl = /^DATABASE_URL=(.*)$/m.exec(envText)![1]!.trim();
const TEST_DB = `syno_test_phase_a_${Date.now().toString(36)}`;
const adminUrl = baseUrl.replace(/\/[^/]+$/, "/postgres");
const dbUrl = baseUrl.replace(/\/[^/]+$/, `/${TEST_DB}`);

const admin = new pg.Client({ connectionString: adminUrl });
let pool: pg.Pool;
let app: Awaited<ReturnType<typeof buildServer>>["app"];
let port = 0;

let workspaceId = "";
let spaceId = "";
let ownerId = "";
let viewerId = "";
let outsiderId = "";
let trustedAgentId = "";
let guardedAgentId = "";

let ownerToken = "";
let viewerToken = "";
let outsiderToken = "";
let trustedAgentToken = "";
let guardedAgentToken = "";

type ProviderOptions = HocuspocusProviderConfiguration & { WebSocketPolyfill?: unknown };

function connectWs(nodeId: string, token: string): { provider: HocuspocusProvider; doc: Y.Doc } {
  const doc = new Y.Doc();
  const options: ProviderOptions = {
    url: `ws://127.0.0.1:${port}/collab`,
    name: nodeId,
    document: doc,
    token,
    WebSocketPolyfill: WebSocket,
  };
  return { provider: new HocuspocusProvider(options), doc };
}

function waitSynced(provider: HocuspocusProvider, ms = 5000): Promise<void> {
  return new Promise((resolve, reject) => {
    if (provider.isSynced) return resolve();
    const timer = setTimeout(() => reject(new Error("等待协作同步超时")), ms);
    provider.on("synced", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

async function callHttpOp<T = unknown>(
  token: string,
  op: string,
  input: Record<string, unknown>,
  sessionId?: string | null,
): Promise<{ status: number; body: T }> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    authorization: `Bearer ${token}`,
  };
  if (sessionId) headers["x-syno-session"] = sessionId;
  const res = await fetch(`http://127.0.0.1:${port}/api/ops/${op}`, {
    method: "POST",
    headers,
    body: JSON.stringify(input),
  });
  const body = (await res.json()) as T;
  return { status: res.status, body };
}

before(async () => {
  await admin.connect();
  await admin.query(`create database ${TEST_DB}`);
  await migrate(dbUrl, () => {});
  pool = new pg.Pool({ connectionString: dbUrl });

  workspaceId = ulid();
  spaceId = ulid();
  ownerId = ulid();
  viewerId = ulid();
  outsiderId = ulid();
  trustedAgentId = ulid();
  guardedAgentId = ulid();

  ownerToken = `syno_pat_own_${ulid()}`;
  viewerToken = `syno_pat_viw_${ulid()}`;
  outsiderToken = `syno_pat_out_${ulid()}`;
  trustedAgentToken = `syno_pat_tag_${ulid()}`;
  guardedAgentToken = `syno_pat_gag_${ulid()}`;

  await queryFixture(pool, "insert into workspaces (id, slug, name) values ($1,$2,'Phase A 测试空间')", [
    workspaceId,
    `phase-a-${workspaceId.slice(-8).toLowerCase()}`,
  ]);

  await queryFixture(
    pool,
    `insert into principals (id, workspace_id, kind, handle, display_name, email, agent_kind, owner_id, trust_level, status)
     values ($1, $2, 'human', 'owner', '负责人', 'owner@pa.test', null, null, 4, 'active'),
            ($3, $2, 'human', 'viewer', '普通成员', 'viewer@pa.test', null, null, 0, 'active'),
            ($4, $2, 'human', 'outsider', '外部访客', 'outsider@pa.test', null, null, 0, 'active'),
            ($5, $2, 'agent', 'claude-l1', 'Claude 直写', null, 'claude-code', $1, 3, 'active'),
            ($6, $2, 'agent', 'codex-l2', 'Codex 提案', null, 'codex', $1, 0, 'active')`,
    [ownerId, workspaceId, viewerId, outsiderId, trustedAgentId, guardedAgentId],
  );

  for (const [pid, tok] of [
    [ownerId, ownerToken],
    [viewerId, viewerToken],
    [outsiderId, outsiderToken],
    [trustedAgentId, trustedAgentToken],
    [guardedAgentId, guardedAgentToken],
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
     values ($1, $2, $3, 'owner', $4, $7),
            ($5, $2, $6, 'viewer', $8, $7),
            ($9, $2, $10, 'editor', $8, $7),
            ($11, $2, $12, 'editor', $8, $7)`,
    [
      ulid(),
      workspaceId,
      `principal:${ownerId}`,
      `workspace:${workspaceId}`,
      ulid(),
      `principal:${viewerId}`,
      ownerId,
      `space:${spaceId}`,
      ulid(),
      `principal:${trustedAgentId}`,
      ulid(),
      `principal:${guardedAgentId}`,
    ],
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

test("1. node.list({ includeExcerpt: true }) 复用 plain_text 返回摘要并在 block_acl deny_read 下零泄露", async () => {
  const pubRes = await callHttpOp<{ node: { id: string } }>(ownerToken, "node.create", {
    spaceId,
    title: "公开摘要文档",
    blocks: [{ type: "paragraph", text: "这是首页公开可见的纯文本摘要内容，不应额外触发 N+1。" }],
  });
  assert.equal(pubRes.status, 200);

  const secBlockId = ulid();
  const secRes = await callHttpOp<{ node: { id: string } }>(ownerToken, "node.create", {
    spaceId,
    title: "含受限块文档",
    blocks: [
      { id: secBlockId, type: "paragraph", text: "SECRET_TOKEN_SHOULD_NOT_LEAK 机密密钥" },
      { type: "paragraph", text: "普通段落" },
    ],
  });
  assert.equal(secRes.status, 200);

  const aclRes = await callHttpOp(ownerToken, "blockAcl.upsert", {
    nodeId: secRes.body.node.id,
    blockId: secBlockId,
    subject: `principal:${viewerId}`,
    effect: "deny_read",
  });
  assert.equal(aclRes.status, 200);

  // 普通成员拉列表：公开文档拿到摘要，含 deny_read 块的文档摘要强制置空
  const memberList = await callHttpOp<{ nodes: Array<{ id: string; excerpt?: string }> }>(
    viewerToken,
    "node.list",
    { spaceId, includeExcerpt: true },
  );
  assert.equal(memberList.status, 200);
  const pubView = memberList.body.nodes.find((n) => n.id === pubRes.body.node.id)!;
  const secView = memberList.body.nodes.find((n) => n.id === secRes.body.node.id)!;
  assert.ok(pubView.excerpt?.includes("首页公开可见"));
  assert.equal(secView.excerpt, "");

  // owner 自己拉列表：不受 block_acl 拦截，可正常看到摘要
  const ownerList = await callHttpOp<{ nodes: Array<{ id: string; excerpt?: string }> }>(
    ownerToken,
    "node.list",
    { spaceId, includeExcerpt: true },
  );
  const ownerSec = ownerList.body.nodes.find((n) => n.id === secRes.body.node.id)!;
  assert.ok(ownerSec.excerpt?.includes("SECRET_TOKEN_SHOULD_NOT_LEAK"));

  // 未传 includeExcerpt 时，不附带 excerpt 字段
  const plainList = await callHttpOp<{ nodes: Array<{ id: string; excerpt?: string }> }>(
    ownerToken,
    "node.list",
    { spaceId },
  );
  assert.equal("excerpt" in plainList.body.nodes[0]!, false);
});

test("2. proposal.list({ status: 'open', nodeId }) 按文档过滤并产出 blockSuggestions 与权限/块ACL脱敏", async () => {
  const b1 = ulid();
  const b2 = ulid();
  const bSecret = ulid();
  const docA = await callHttpOp<{ node: { id: string } }>(ownerToken, "node.create", {
    spaceId,
    title: "提案目标文档 A",
    blocks: [
      { id: b1, type: "paragraph", text: "第一段原文" },
      { id: b2, type: "paragraph", text: "第二段原文" },
      { id: bSecret, type: "paragraph", text: "绝密口令_HIDDEN" },
    ],
  });
  const docB = await callHttpOp<{ node: { id: string } }>(ownerToken, "node.create", {
    spaceId,
    title: "另一篇文档 B",
    blocks: [{ type: "paragraph", text: "无关正文" }],
  });

  const nodeA = docA.body.node.id;
  const nodeB = docB.body.node.id;

  // 对 viewerId 隐藏 bSecret
  await callHttpOp(ownerToken, "blockAcl.upsert", {
    nodeId: nodeA,
    blockId: bSecret,
    subject: `principal:${viewerId}`,
    effect: "deny_read",
  });

  // 1) 单补丁 node.patchBlocks（L2 提案：1 条 patch，items 应仍为 undefined，blockSuggestions 为 1 条）
  const pSingle = await callHttpOp<{ proposal: { id: string } }>(guardedAgentToken, "node.patchBlocks", {
    nodeId: nodeA,
    rationale: "修正第一段措辞",
    patches: [{ op: "update", blockId: b1, text: "第一段建议修改后" }],
  });
  assert.equal(pSingle.status, 200);
  assert.ok(pSingle.body.proposal.id);

  // 2) 多补丁 node.patchBlocks（2 条 patch，含受限块与追加）
  const pMulti = await callHttpOp<{ proposal: { id: string } }>(guardedAgentToken, "node.patchBlocks", {
    nodeId: nodeA,
    rationale: "批量优化二三段并补充新段",
    patches: [
      { op: "update", blockId: bSecret, text: "尝试改写绝密块" },
      { op: "insert", afterId: b2, block: { type: "paragraph", text: "Agent 建议插入的新段落" } },
    ],
  });
  assert.equal(pMulti.status, 200);

  // 3) node.setBlocks 提案
  const pSet = await callHttpOp<{ proposal: { id: string } }>(guardedAgentToken, "node.setBlocks", {
    nodeId: nodeA,
    rationale: "整篇微调结构",
    blocks: [
      { id: b1, type: "paragraph", text: "setBlocks 改写第一段" },
      { id: b2, type: "paragraph", text: "第二段原文" },
      { id: bSecret, type: "paragraph", text: "绝密口令_HIDDEN" },
      { type: "paragraph", text: "setBlocks 新增末尾段" },
    ],
  });
  assert.equal(pSet.status, 200);

  // 4) 文档 B 的另一条提案（用于验证 nodeId 过滤隔离）
  await callHttpOp(guardedAgentToken, "node.patchBlocks", {
    nodeId: nodeB,
    rationale: "修改 B 文档",
    patches: [{ op: "insert", block: { type: "paragraph", text: "B 新增" } }],
  });

  // 越权访客传 nodeId 必须 403
  const unauth = await callHttpOp(outsiderToken, "proposal.list", {
    status: "open",
    nodeId: nodeA,
  });
  assert.equal(unauth.status, 403);

  // owner 查文档 A 的待审提案
  const listA = await callHttpOp<{
    proposals: Array<{
      id: string;
      changes: Array<{
        changeId: string;
        op: string;
        items?: unknown[];
        blockSuggestions?: InlineBlockSuggestion[];
      }>;
    }>;
  }>(ownerToken, "proposal.list", { status: "open", nodeId: nodeA });
  assert.equal(listA.status, 200);
  const idsA = new Set(listA.body.proposals.map((p) => p.id));
  assert.ok(idsA.has(pSingle.body.proposal.id));
  assert.ok(idsA.has(pMulti.body.proposal.id));
  assert.ok(idsA.has(pSet.body.proposal.id));
  assert.equal(listA.body.proposals.length, 3, "不应混入文档 B 的提案");

  const singleDesc = listA.body.proposals.find((p) => p.id === pSingle.body.proposal.id)!.changes[0]!;
  assert.equal(singleDesc.items, undefined, "单补丁不产生 items，保持部分接受阈值合约");
  assert.equal(singleDesc.blockSuggestions?.length, 1);
  assert.equal(singleDesc.blockSuggestions![0]!.op, "update");
  assert.equal(singleDesc.blockSuggestions![0]!.beforeText, "第一段原文");
  assert.equal(singleDesc.blockSuggestions![0]!.afterText, "第一段建议修改后");

  const multiDesc = listA.body.proposals.find((p) => p.id === pMulti.body.proposal.id)!.changes[0]!;
  assert.equal(multiDesc.items?.length, 2);
  assert.equal(multiDesc.blockSuggestions?.length, 2);
  assert.equal(multiDesc.blockSuggestions![1]!.op, "insert");
  assert.equal(multiDesc.blockSuggestions![1]!.afterBlockId, b2);

  const setDesc = listA.body.proposals.find((p) => p.id === pSet.body.proposal.id)!.changes[0]!;
  assert.ok((setDesc.blockSuggestions?.length ?? 0) >= 2);

  // viewer 查同一提案，block_acl deny_read 的块必须在 blockSuggestions 中脱敏
  const viewerList = await callHttpOp<{
    proposals: Array<{ id: string; changes: Array<{ blockSuggestions?: InlineBlockSuggestion[] }> }>;
  }>(viewerToken, "proposal.list", { status: "open", nodeId: nodeA });
  assert.equal(viewerList.status, 200);
  const viewerMulti = viewerList.body.proposals.find((p) => p.id === pMulti.body.proposal.id)!.changes[0]!;
  assert.equal(viewerMulti.blockSuggestions![0]!.beforeText, "（受限块）");
  assert.equal(viewerMulti.blockSuggestions![0]!.afterText, undefined);
});

test("3. AgentActivityTracker 产出中文步骤流并在 session.fail 后立即清除在线状态", async () => {
  const b1 = ulid();
  const docRes = await callHttpOp<{ node: { id: string } }>(ownerToken, "node.create", {
    spaceId,
    title: "实时动态测试文档",
    blocks: [{ id: b1, type: "paragraph", text: "原始内容" }],
  });
  const nid = docRes.body.node.id;

  const sessRes = await callHttpOp<{ session: { id: string } }>(trustedAgentToken, "session.create", {
    title: "整理大纲任务",
  });
  assert.equal(sessRes.status, 200);
  const sid = sessRes.body.session.id;

  await callHttpOp(trustedAgentToken, "search", { query: "实时动态" }, sid);
  await callHttpOp(trustedAgentToken, "node.get", { nodeId: nid, includeDoc: true }, sid);
  await callHttpOp(
    trustedAgentToken,
    "node.patchBlocks",
    {
      nodeId: nid,
      rationale: "测试步骤流",
      patches: [{ op: "update", blockId: b1, text: "已修改内容" }],
    },
    sid,
  );

  const presRes = await fetch(`http://127.0.0.1:${port}/api/presence?nodeId=${nid}`, {
    headers: { authorization: `Bearer ${ownerToken}` },
  });
  assert.equal(presRes.status, 200);
  const presBody = (await presRes.json()) as {
    entries: Array<{
      principalId: string;
      op: string;
      summary: string;
      sessionId: string | null;
      steps: Array<{ op: string; summary: string }>;
    }>;
  };
  const agentEntry = presBody.entries.find((e) => e.principalId === trustedAgentId);
  assert.ok(agentEntry, "应查到活跃 Agent 在线条目");
  assert.equal(agentEntry.op, "node.patchBlocks");
  assert.equal(agentEntry.summary, "正在修改 1 个块");
  assert.equal(agentEntry.sessionId, sid);
  assert.ok(agentEntry.steps.length >= 3);
  assert.ok(agentEntry.steps.some((s) => s.summary.includes("正在检索")));

  // 人类在文档内中断任务 → /api/presence 立即清除
  const failRes = await callHttpOp(ownerToken, "session.fail", {
    sessionId: sid,
    errorMessage: "人类手动中断",
    failedOp: agentEntry.op,
    nodeId: nid,
  });
  assert.equal(failRes.status, 200);

  const afterPresRes = await fetch(`http://127.0.0.1:${port}/api/presence?nodeId=${nid}`, {
    headers: { authorization: `Bearer ${ownerToken}` },
  });
  const afterPresBody = (await afterPresRes.json()) as { entries: Array<{ principalId: string }> };
  assert.equal(
    afterPresBody.entries.some((e) => e.principalId === trustedAgentId),
    false,
    "session.fail 后应立即从 /api/presence 移除该 Agent",
  );
});

test("4. change.undo 撤销单条 L1 Agent 修改并保持审计链完整性", async () => {
  const b1 = ulid();
  const docRes = await callHttpOp<{ node: { id: string } }>(ownerToken, "node.create", {
    spaceId,
    title: "5秒后悔药测试文档",
    blocks: [{ id: b1, type: "paragraph", text: "稳定原文" }],
  });
  const nid = docRes.body.node.id;

  const patchRes = await callHttpOp<{ changeId: string }>(trustedAgentToken, "node.patchBlocks", {
    nodeId: nid,
    rationale: "L1 直接润色",
    patches: [{ op: "update", blockId: b1, text: "Agent 润色后的新版本" }],
  });
  assert.equal(patchRes.status, 200);
  const changeId = patchRes.body.changeId;

  // Agent 自己不能调用 change.undo
  const agentUndo = await callHttpOp(trustedAgentToken, "change.undo", { changeId });
  assert.equal(agentUndo.status, 403);

  // viewer 不能撤销需要 editor 权限的文档
  const viewerUndo = await callHttpOp(viewerToken, "change.undo", { changeId });
  assert.equal(viewerUndo.status, 403);

  // owner 一键撤销
  const ownerUndo = await callHttpOp<{
    ok: boolean;
    nodeId: string;
    revertedChangeId: string;
    undoChangeId: string;
  }>(ownerToken, "change.undo", { changeId });
  assert.equal(ownerUndo.status, 200);
  assert.equal(ownerUndo.body.ok, true);
  assert.equal(ownerUndo.body.nodeId, nid);
  assert.equal(ownerUndo.body.revertedChangeId, changeId);

  // 正文与 plain_text 必须已回到「稳定原文」
  const got = await callHttpOp<{ doc: { blocks: Record<string, { content: Array<{ text?: string }> }> } }>(
    ownerToken,
    "node.get",
    { nodeId: nid, includeDoc: true },
  );
  assert.equal(got.status, 200);
  assert.equal(got.body.doc.blocks[b1]?.content[0]?.text, "稳定原文");
  const ptRow = await queryFixture<{ plain_text: string }>(pool, "select plain_text from nodes where id = $1", [nid]);
  assert.equal(ptRow.rows[0]?.plain_text.trim(), "稳定原文");

  // 二次撤销同一条变更应报错
  const secondUndo = await callHttpOp(ownerToken, "change.undo", { changeId });
  assert.equal(secondUndo.status, 400);

  // 审计哈希链必须完整无篡改
  const verify = await callHttpOp<{ ok: boolean }>(ownerToken, "change.verify", {});
  assert.equal(verify.status, 200);
  assert.equal(verify.body.ok, true);
});

test("5. 实时 WS 房间广播富元数据 external-doc-updated 与 proposal-updated", async () => {
  const b1 = ulid();
  const docRes = await callHttpOp<{ node: { id: string } }>(ownerToken, "node.create", {
    spaceId,
    title: "实时广播测试文档",
    blocks: [{ id: b1, type: "paragraph", text: "初始文本" }],
  });
  const nid = docRes.body.node.id;

  const client = connectWs(nid, ownerToken);
  await waitSynced(client.provider);

  const statelessEvents: Array<Record<string, unknown>> = [];
  client.provider.on("stateless", ({ payload }: { payload: string }) => {
    try {
      statelessEvents.push(JSON.parse(payload) as Record<string, unknown>);
    } catch {}
  });

  // L1 Agent 写入应推送带 editorKind/editorName/changeId/touchedBlocks/rationale 的 external-doc-updated
  const patchRes = await callHttpOp<{ changeId: string }>(trustedAgentToken, "node.patchBlocks", {
    nodeId: nid,
    rationale: "广播测试理由",
    patches: [{ op: "update", blockId: b1, text: "广播更新后文本" }],
  });
  assert.equal(patchRes.status, 200);

  // L2 Agent 提交修改会转为提案，应推送 proposal-updated
  const propRes = await callHttpOp<{ proposal: { id: string } }>(guardedAgentToken, "node.patchBlocks", {
    nodeId: nid,
    rationale: "待审行内建议",
    patches: [{ op: "insert", afterId: b1, block: { type: "paragraph", text: "行内建议新增段落" } }],
  });
  assert.equal(propRes.status, 200);

  // 等待两条广播到达客户端
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    const hasDoc = statelessEvents.some(
      (e) => e.type === "external-doc-updated" && e.changeId === patchRes.body.changeId,
    );
    const hasProp = statelessEvents.some(
      (e) => e.type === "proposal-updated" && e.nodeId === nid,
    );
    if (hasDoc && hasProp) break;
    await new Promise((r) => setTimeout(r, 40));
  }

  const docEv = statelessEvents.find(
    (e) => e.type === "external-doc-updated" && e.changeId === patchRes.body.changeId,
  );
  assert.ok(docEv, "应收到包含 changeId 的 external-doc-updated 广播");
  assert.equal(docEv.editorKind, "agent");
  assert.equal(docEv.editorName, "Claude 直写");
  assert.equal(docEv.touchedBlocks, 1);
  assert.equal(docEv.rationale, "广播测试理由");

  const propEv = statelessEvents.find((e) => e.type === "proposal-updated" && e.nodeId === nid);
  assert.ok(propEv, "应收到 proposal-updated 广播");

  client.provider.destroy();
});
