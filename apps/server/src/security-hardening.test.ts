/**
 * P0 安全加固综合回归测试（Commit 3）：
 * 覆盖 MCP 工具边界、OAuth 受众隔离/Scope/CIMD、node.updateProps/move/duplicate 越权与风险抬升、
 * block_acl (deny_read) 全通道脱敏、敏感字段分享隔离、凭据 ACL+审计链、文件下载 XSS+ACL、
 * Presence ACL、Session 归属校验、CSRF 同源校验、登录与分享解锁限流、改密校验与会话轮换。
 */
import { queryFixture } from "./test-fixtures.js";
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { migrate, type PrincipalRow } from "@syno/db";
import { OperationRegistry, type OpContext } from "@syno/operations";
import { sha256Hex, ulid } from "@syno/shared";
import { hashPassword, mintToken, OAUTH_ACCESS_PREFIX, SESSION_COOKIE_NAME } from "./auth.js";
import { buildServer } from "./http.js";
import type { Config } from "./config.js";

const here = dirname(fileURLToPath(import.meta.url));
const envText = readFileSync(join(here, "..", "..", "..", ".env"), "utf8");
const baseDbUrl = /^DATABASE_URL=(.*)$/m.exec(envText)![1]!.trim();
const TEST_DB = `syno_test_sec_${Date.now().toString(36)}`;
const adminUrl = baseDbUrl.replace(/\/[^/]+$/, "/postgres");
const dbUrl = baseDbUrl.replace(/\/[^/]+$/, `/${TEST_DB}`);

const PUBLIC_BASE = "http://localhost:8787";
const MCP_RESOURCE = `${PUBLIC_BASE}/mcp`;

const admin = new pg.Client({ connectionString: adminUrl });
let pool: pg.Pool;
let registry: OperationRegistry;
let app: ReturnType<typeof buildServer>["app"];

let workspaceId: string;
let spaceAId: string;
let spaceBId: string;
let ownerId: string;
let ownerPat: string;
let memberId: string;
let memberPat: string;
let agentId: string;
let agentPat: string;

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
  await admin.connect();
  await admin.query(`create database ${TEST_DB}`);
  await migrate(dbUrl, () => {});
  pool = new pg.Pool({ connectionString: dbUrl });
  registry = new OperationRegistry();

  const cfg: Config = {
    port: 8787,
    databaseUrl: dbUrl,
    publicBaseUrl: PUBLIC_BASE,
    mcpResource: MCP_RESOURCE,
    collabPath: "/collab",
    collabDebounceMs: 2000,
    collabVerbose: false,
  };
  app = buildServer(cfg, pool, registry).app;
  await app.ready();

  workspaceId = ulid();
  spaceAId = ulid();
  spaceBId = ulid();
  ownerId = ulid();
  memberId = ulid();
  agentId = ulid();

  await queryFixture(pool, "insert into workspaces (id, slug, name) values ($1, $2, $3)", [
    workspaceId,
    `ws-sec-${workspaceId.slice(-6).toLowerCase()}`,
    "安全加固测试空间",
  ]);
  await queryFixture(
    pool,
    `insert into principals (id, workspace_id, kind, handle, display_name, email, owner_id, trust_level, status)
     values ($1, $2, 'human', 'owner', '管理员', 'owner@sec.test', null, 0, 'active'),
            ($3, $2, 'human', 'member', '普通成员', 'member@sec.test', null, 0, 'active'),
            ($4, $2, 'agent', 'sec-agent', '测试助手', null, $1, 2, 'active')`,
    [ownerId, workspaceId, memberId, agentId],
  );
  await queryFixture(
    pool,
    `insert into spaces (id, workspace_id, name, sort_key, created_by)
     values ($1, $2, '公开研发空间', 'a0', $3),
            ($4, $2, '机密财务空间', 'a1', $3)`,
    [spaceAId, workspaceId, ownerId, spaceBId],
  );
  // owner: 工作空间 owner；member: 仅空间 A viewer；agent: 空间 A editor
  await queryFixture(
    pool,
    `insert into grants (id, workspace_id, subject, relation, object, granted_by)
     values ($1, $2, $3, 'owner', $4, $5),
            ($6, $2, $7, 'viewer', $8, $5),
            ($9, $2, $10, 'editor', $8, $5)`,
    [
      ulid(),
      workspaceId,
      `principal:${ownerId}`,
      `workspace:${workspaceId}`,
      ownerId,
      ulid(),
      `principal:${memberId}`,
      `space:${spaceAId}`,
      ulid(),
      `principal:${agentId}`,
    ],
  );

  const oM = mintToken();
  ownerPat = oM.token;
  const mM = mintToken();
  memberPat = mM.token;
  const aM = mintToken();
  agentPat = aM.token;
  await queryFixture(
    pool,
    `insert into credentials (id, principal_id, kind, label, token_hash)
     values ($1, $2, 'pat', 'owner-pat', $3),
            ($4, $5, 'pat', 'member-pat', $6),
            ($7, $8, 'pat', 'agent-pat', $9)`,
    [ulid(), ownerId, oM.hash, ulid(), memberId, mM.hash, ulid(), agentId, aM.hash],
  );
});

after(async () => {
  await app.close();
  await pool.end();
  await admin.query(
    `select pg_terminate_backend(pid) from pg_stat_activity where datname = $1 and pid <> pg_backend_pid()`,
    [TEST_DB],
  );
  await admin.query(`drop database if exists ${TEST_DB}`);
  await admin.end();
});

test("1. MCP mcpNameMap 严格过滤 mcp: false 操作，且 humanOnly 操作禁止 Agent 经 /mcp 执行", async () => {
  const map = registry.mcpNameMap();
  assert.equal(map.has("grant_create"), false);
  assert.equal(map.has("agent_create"), false);
  assert.equal(map.has("blockAcl_upsert"), false);
  assert.equal(map.has("node_setReviewState"), false);
  assert.equal(map.has("share_create"), false);
  assert.equal(map.has("webhook_create"), false);
  assert.equal(map.has("proposal_approve"), false);
  assert.equal(map.has("proposal_reject"), false);
  assert.equal(map.has("node_get"), true);

  const res = await app.inject({
    method: "POST",
    url: "/mcp",
    headers: { authorization: `Bearer ${ownerPat}` },
    payload: {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "agent_create", arguments: { handle: "evil", displayName: "Evil" } },
    },
  });
  assert.equal(res.statusCode, 200);
  const body = res.json();
  assert.ok(body.error, "调用 mcp: false 操作必须被拒绝");
  assert.match(body.error.message, /未知工具/);

  // proposal_approve / proposal_reject 已从 MCP 暴露移除；Agent 经 /mcp 应报未知工具，经 REST 应被 humanOnly 拒绝
  const approveMcpRes = await app.inject({
    method: "POST",
    url: "/mcp",
    headers: { authorization: `Bearer ${agentPat}` },
    payload: {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "proposal_approve", arguments: { proposalId: "nonexistent" } },
    },
  });
  assert.equal(approveMcpRes.statusCode, 200);
  const approveMcpBody = approveMcpRes.json();
  assert.ok(approveMcpBody.error, "proposal_approve 不应暴露在 MCP 工具中");
  assert.match(approveMcpBody.error.message, /未知工具/);

  const approveRestRes = await app.inject({
    method: "POST",
    url: "/api/ops/proposal.approve",
    headers: { authorization: `Bearer ${agentPat}` },
    payload: { proposalId: "nonexistent" },
  });
  assert.equal(approveRestRes.statusCode, 403);
  assert.match(String(approveRestRes.json().error?.message ?? ""), /只能由人类操作/);
});

test("2. OAuth 受众隔离（MCP 令牌禁止调 REST）与 Scope 强制校验", async () => {
  const clientId = `client_${ulid()}`;
  await queryFixture(
    pool,
    `insert into oauth_clients (client_id, client_name, redirect_uris, registration_kind, token_endpoint_auth_method)
     values ($1, 'Scope Test', '["http://localhost:9999/cb"]'::jsonb, 'dcr', 'none')`,
    [clientId],
  );

  const mintOAuth = async (scope: string) => {
    const tok = mintToken(OAUTH_ACCESS_PREFIX);
    const credId = ulid();
    await queryFixture(
      pool,
      `insert into credentials (id, principal_id, kind, label, token_hash, expires_at)
       values ($1, $2, 'oauth', 'test-oauth', $3, now() + interval '1 hour')`,
      [credId, agentId, tok.hash],
    );
    await queryFixture(
      pool,
      `insert into oauth_tokens (credential_id, client_id, workspace_id, principal_id, authorized_by, resource, scope, refresh_token_hash, refresh_expires_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, now() + interval '7 days')`,
      [credId, clientId, workspaceId, agentId, ownerId, MCP_RESOURCE, scope, sha256Hex(ulid())],
    );
    return tok.token;
  };

  const resOnlyToken = await mintOAuth("mcp:resources");
  const toolsOnlyToken = await mintOAuth("mcp:tools");

  // 受众隔离：/mcp OAuth 令牌不得调用 REST /api/ops/*
  const restRes = await app.inject({
    method: "POST",
    url: "/api/ops/principal.whoami",
    headers: { authorization: `Bearer ${toolsOnlyToken}` },
    payload: {},
  });
  assert.equal(restRes.statusCode, 401);

  // Scope 隔离：mcp:resources 不能调 tools/call，但能调 resources/list
  const callDenied = await app.inject({
    method: "POST",
    url: "/mcp",
    headers: { authorization: `Bearer ${resOnlyToken}` },
    payload: {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "principal_whoami", arguments: {} },
    },
  });
  assert.match(callDenied.json().error?.message ?? "", /mcp:tools/);

  const resAllowed = await app.inject({
    method: "POST",
    url: "/mcp",
    headers: { authorization: `Bearer ${resOnlyToken}` },
    payload: { jsonrpc: "2.0", id: 2, method: "resources/list", params: {} },
  });
  assert.ok(resAllowed.json().result?.resources?.length > 0);

  // Scope 隔离：mcp:tools 不能调 resources/list，但能调 tools/call
  const resDenied = await app.inject({
    method: "POST",
    url: "/mcp",
    headers: { authorization: `Bearer ${toolsOnlyToken}` },
    payload: { jsonrpc: "2.0", id: 3, method: "resources/list", params: {} },
  });
  assert.match(resDenied.json().error?.message ?? "", /mcp:resources/);

  const callAllowed = await app.inject({
    method: "POST",
    url: "/mcp",
    headers: { authorization: `Bearer ${toolsOnlyToken}` },
    payload: {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "principal_whoami", arguments: {} },
    },
  });
  assert.equal(callAllowed.json().result?.isError, false);
});

test("3. node.updateProps 拦截 schema/record 绕过，并对已验证或解锁文档触发 L3 风险抬升", async () => {
  const { node: col } = await runAs<{ node: { id: string } }>(ownerId, "node.create", {
    spaceId: spaceAId,
    type: "collection",
    title: "敏感薪资表",
  });
  await runAs(ownerId, "collection.updateSchema", {
    collectionId: col.id,
    fields: [
      { id: "name", name: "姓名", type: "text" },
      { id: "salary", name: "薪资", type: "number", sensitive: true },
      { id: "internal_note", name: "内部备注", type: "text", hidden: true },
    ],
  });
  const { record } = await runAs<{ record: { id: string } }>(ownerId, "record.create", {
    collectionId: col.id,
    values: { name: "张三", salary: 50000, internal_note: "机密评估" },
  });

  // 禁止通过 node.updateProps 修改 collection.props.schema
  await assert.rejects(
    () =>
      runAs(ownerId, "node.updateProps", {
        nodeId: col.id,
        props: { schema: { fields: [{ id: "name", name: "姓名", type: "text" }] } },
      }),
    /collection\.updateSchema/,
  );

  // 禁止通过 node.updateProps 修改 record 业务字段
  await assert.rejects(
    () =>
      runAs(ownerId, "node.updateProps", {
        nodeId: record.id,
        props: { salary: 999999 },
      }),
    /record\.update/,
  );

  // 允许修改 record 展示元信息（icon）
  const updatedRec = await runAs<{ node: { props: Record<string, unknown> } }>(
    ownerId,
    "node.updateProps",
    { nodeId: record.id, props: { icon: "💼" } },
  );
  assert.equal(updatedRec.node.props.icon, "💼");

  // 已验证文档被 Agent 修改 props 必须抬升 L3 进入待审提案
  const { node: verifiedDoc } = await runAs<{ node: { id: string } }>(ownerId, "node.create", {
    spaceId: spaceAId,
    type: "doc",
    title: "已验证规范",
    blocks: [{ type: "paragraph", text: "核心规范" }],
  });
  await runAs(ownerId, "node.setReviewState", { nodeId: verifiedDoc.id, reviewState: "verified" });
  const propRes = await runAs<{ proposal?: { status?: string; riskClass?: number } }>(
    agentId,
    "node.updateProps",
    {
      nodeId: verifiedDoc.id,
      props: { pageStyle: { fullWidth: true } },
    },
  );
  assert.equal(propRes.proposal?.status, "pending_approval");
  assert.equal(propRes.proposal?.riskClass, 3);

  // 已锁定文档被 Agent 解锁同样必须抬升 L3
  const { node: lockedDoc } = await runAs<{ node: { id: string } }>(ownerId, "node.create", {
    spaceId: spaceAId,
    type: "doc",
    title: "锁定页面",
    blocks: [{ type: "paragraph", text: "锁定正文" }],
  });
  await runAs(ownerId, "node.updateProps", {
    nodeId: lockedDoc.id,
    props: { pageStyle: { locked: true } },
  });
  const unlockRes = await runAs<{
    proposal?: { status?: string; riskClass?: number; riskReasons?: string[] };
  }>(agentId, "node.updateProps", {
    nodeId: lockedDoc.id,
    props: { pageStyle: { locked: false } },
  });
  assert.equal(unlockRes.proposal?.status, "pending_approval");
  assert.equal(unlockRes.proposal?.riskClass, 3);
  assert.ok(unlockRes.proposal?.riskReasons?.some((r) => r.includes("解锁")));
});

test("4. node.move 与 node.duplicate 校验目标父容器 ACL，且 duplicate 重生成全新 blockId", async () => {
  const { node: parentB } = await runAs<{ node: { id: string } }>(ownerId, "node.create", {
    spaceId: spaceBId,
    type: "doc",
    title: "机密父页",
    blocks: [{ type: "paragraph", text: "机密父页正文" }],
  });
  const { node: childB } = await runAs<{ node: { id: string } }>(ownerId, "node.create", {
    spaceId: spaceBId,
    parentId: parentB.id,
    type: "doc",
    title: "单独授权子页",
    blocks: [{ type: "paragraph", text: "子页块正文" }],
  });
  // 仅给 member 对 childB 单节点 editor，不给 parentB 或 spaceB 权限
  await queryFixture(
    pool,
    `insert into grants (id, workspace_id, subject, relation, object, granted_by)
     values ($1, $2, $3, 'editor', $4, $5)`,
    [ulid(), workspaceId, `principal:${memberId}`, `node:${childB.id}`, ownerId],
  );

  // member 不能将 childB 移到 spaceB 根目录（无 spaceB editor 权限）
  await assert.rejects(
    () => runAs(memberId, "node.move", { nodeId: childB.id, parentId: null }),
    /权限/,
  );

  // member 不能在 parentB 下复制 childB（无 parentB editor 权限）
  await assert.rejects(() => runAs(memberId, "node.duplicate", { nodeId: childB.id }), /权限/);

  // owner 复制 childB 成功，且新副本的 blockId 与原文档完全不重叠
  const srcFull = await runAs<{ doc: { blocks: Record<string, unknown> } }>(ownerId, "node.get", {
    nodeId: childB.id,
    includeDoc: true,
  });
  const dup = await runAs<{ node: { id: string } }>(ownerId, "node.duplicate", { nodeId: childB.id });
  const dupFull = await runAs<{ doc: { blocks: Record<string, unknown> } }>(ownerId, "node.get", {
    nodeId: dup.node.id,
    includeDoc: true,
  });
  const srcIds = new Set(Object.keys(srcFull.doc.blocks));
  const dupIds = Object.keys(dupFull.doc.blocks);
  assert.ok(dupIds.length > 0);
  for (const id of dupIds) {
    assert.equal(srcIds.has(id), false, `副本块 ID ${id} 不得与原文档碰撞`);
  }
});

test("5. block_acl (deny_read) 在版本/提案/评论/反链/收件箱/审计/公开分享全通道严格脱敏", async () => {
  const SECRET = "绝密预算口令-OMEGA-9981";
  const { node: doc } = await runAs<{ node: { id: string } }>(ownerId, "node.create", {
    spaceId: spaceAId,
    type: "doc",
    title: "含机密块文档",
    blocks: [
      { type: "paragraph", text: "公开可见段落" },
      { type: "paragraph", text: `${SECRET} 请联系 @sec-agent 审阅` },
    ],
  });
  const full = await runAs<{ doc: { root: string[] } }>(ownerId, "node.get", {
    nodeId: doc.id,
    includeDoc: true,
  });
  const secretBlockId = full.doc.root[1]!;

  // 对 agent:* 标记 deny_read
  await runAs(ownerId, "blockAcl.upsert", {
    nodeId: doc.id,
    blockId: secretBlockId,
    subject: "agent:*",
    effect: "deny_read",
  });

  // 触发手动版本快照 + 块级评论 + 另一篇文档对该机密块的块级引用
  const { revision: rev } = await runAs<{ revision: { id: string } }>(ownerId, "node.createRevision", {
    nodeId: doc.id,
    label: "v1",
  });
  await runAs(ownerId, "comment.create", {
    nodeId: doc.id,
    blockId: secretBlockId,
    quote: SECRET,
    body: `针对 ${SECRET} 的秘密讨论`,
  });
  await runAs(ownerId, "node.create", {
    spaceId: spaceAId,
    type: "doc",
    title: "引用机密块的文档",
    blocks: [{ type: "paragraph", text: `参见 ((${secretBlockId}))` }],
  });

  // 5a. 版本快照脱敏（listRevisions & getRevision）
  const revList = await runAs<{ revisions: Array<{ previewText: string }> }>(
    agentId,
    "node.listRevisions",
    { nodeId: doc.id },
  );
  assert.equal(JSON.stringify(revList).includes(SECRET), false);
  const revDetail = await runAs<{ revision: { doc: unknown } }>(agentId, "node.getRevision", {
    nodeId: doc.id,
    revisionId: rev.id,
  });
  assert.equal(JSON.stringify(revDetail).includes(SECRET), false);

  // 5b. 提案差异预览脱敏（Agent 建空 setBlocks 提案 + proposal.list 不得泄密）
  await runAs(agentId, "proposal.create", {
    title: "探测提案",
    changes: [{ op: "node.setBlocks", input: { nodeId: doc.id, blocks: [{ type: "paragraph", text: "x" }] } }],
  });
  const proposals = await runAs<{ proposals: unknown[] }>(agentId, "proposal.list", { mine: true });
  assert.equal(JSON.stringify(proposals).includes(SECRET), false);

  // 5c. 评论脱敏与拦截
  const comments = await runAs<{ comments: unknown[] }>(agentId, "comment.list", { nodeId: doc.id });
  assert.equal(comments.comments.length, 0);
  await assert.rejects(
    () =>
      runAs(agentId, "comment.create", {
        nodeId: doc.id,
        blockId: secretBlockId,
        body: "尝试往隐藏块写评论",
      }),
    /受保护|无权/,
  );

  // 5d. 反链与物化边过滤
  const backlinks = await runAs<{ backlinks: unknown[] }>(agentId, "node.backlinks", { nodeId: doc.id });
  assert.equal(backlinks.backlinks.length, 0);
  const edges = await runAs<{ edges: unknown[] }>(agentId, "node.edges", { nodeId: doc.id });
  assert.equal(edges.edges.length, 0);

  // 5e. 收件箱 @提及过滤（含未读计数）
  const inbox = await runAs<{ counts: { mentions: number }; mentions: unknown[] }>(
    agentId,
    "inbox.list",
    { includeReadMentions: true },
  );
  assert.equal(inbox.counts.mentions, 0);
  assert.equal(inbox.mentions.length, 0);

  // 5f. 审计列表脱敏
  const changes = await runAs<{ changes: unknown[] }>(agentId, "change.list", { nodeId: doc.id });
  assert.equal(JSON.stringify(changes).includes(SECRET), false);

  // 5g. 公开分享 SSR 剥离 deny_read 块 + 剥离集合 sensitive/hidden 字段
  const { share: docShare } = await runAs<{ share: { token: string } }>(ownerId, "share.create", {
    targetType: "node",
    targetId: doc.id,
  });
  const shareHtml = await app.inject({ method: "GET", url: `/s/${docShare.token}` });
  assert.equal(shareHtml.statusCode, 200);
  assert.equal(shareHtml.body.includes("公开可见段落"), true);
  assert.equal(shareHtml.body.includes(SECRET), false);

  // 集合公开分享不得泄漏 sensitive 或 hidden 字段
  const { node: col } = await runAs<{ node: { id: string } }>(ownerId, "node.create", {
    spaceId: spaceAId,
    type: "collection",
    title: "公开分享集合脱敏测试",
  });
  await runAs(ownerId, "collection.updateSchema", {
    collectionId: col.id,
    fields: [
      { id: "pub", name: "公开字段", type: "text" },
      { id: "sec", name: "机密字段", type: "text", sensitive: true },
      { id: "hid", name: "隐藏字段", type: "text", hidden: true },
    ],
  });
  await runAs(ownerId, "record.create", {
    collectionId: col.id,
    values: { pub: "公开值OK", sec: "绝密值SECRET", hid: "隐藏值HIDDEN" },
  });
  const { share: colShare } = await runAs<{ share: { token: string } }>(ownerId, "share.create", {
    targetType: "node",
    targetId: col.id,
  });
  const colHtml = await app.inject({ method: "GET", url: `/s/${colShare.token}` });
  assert.equal(colHtml.statusCode, 200);
  assert.equal(colHtml.body.includes("公开值OK"), true);
  assert.equal(colHtml.body.includes("绝密值SECRET"), false);
  assert.equal(colHtml.body.includes("隐藏值HIDDEN"), false);
});

test("6. 凭据管理 ACL 与审计 hash 链完整入账", async () => {
  // 非 owner 人类 & Agent 均不得列出凭据
  const memberList = await app.inject({
    method: "GET",
    url: `/api/credentials?agentId=${agentId}`,
    headers: { authorization: `Bearer ${memberPat}` },
  });
  assert.equal(memberList.statusCode, 403);

  const agentList = await app.inject({
    method: "GET",
    url: `/api/credentials?agentId=${agentId}`,
    headers: { authorization: `Bearer ${agentPat}` },
  });
  assert.equal(agentList.statusCode, 403);

  // owner 创建并吊销凭据，必须写入审计链且 hash 链校验通过
  const created = await app.inject({
    method: "POST",
    url: "/api/credentials",
    headers: { authorization: `Bearer ${ownerPat}` },
    payload: { agentId, label: "audit-test-pat" },
  });
  assert.equal(created.statusCode, 200);
  const credId = created.json().credentialId as string;

  const revoked = await app.inject({
    method: "DELETE",
    url: `/api/credentials/${credId}`,
    headers: { authorization: `Bearer ${ownerPat}` },
  });
  assert.equal(revoked.statusCode, 200);

  const ops = await queryFixture<{ op: string }>(
    pool,
    "select op from changes where workspace_id = $1 and op in ('credential.create', 'credential.revoke')",
    [workspaceId],
  );
  assert.deepEqual(
    new Set(ops.rows.map((r) => r.op)),
    new Set(["credential.create", "credential.revoke"]),
  );
  const verified = await runAs<{ ok: boolean }>(ownerId, "change.verify", {});
  assert.equal(verified.ok, true);
});

test("7. 文件下载防存储型 XSS（SVG 强制 attachment+nosniff+sandbox）与节点 ACL 拦截", async () => {
  const svgBase64 = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>').toString(
    "base64",
  );
  const pngBase64 = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).toString("base64");

  const { file: svgFile } = await runAs<{ file: { id: string } }>(ownerId, "file.upload", {
    name: "xss.svg",
    mime: "image/svg+xml",
    dataBase64: svgBase64,
  });
  const { file: pngFile } = await runAs<{ file: { id: string } }>(ownerId, "file.upload", {
    name: "ok.png",
    mime: "image/png",
    dataBase64: pngBase64,
  });

  // 把 svgFile 挂到机密空间 B 的文档中
  const { node: secretDoc } = await runAs<{ node: { id: string } }>(ownerId, "node.create", {
    spaceId: spaceBId,
    type: "doc",
    title: "机密附件文档",
    blocks: [{ type: "fileBlock", props: { fileId: svgFile.id, name: "xss.svg" } }],
  });

  // owner 下载 SVG：强制 attachment + nosniff + sandbox CSP
  const svgRes = await app.inject({
    method: "GET",
    url: `/api/files/${svgFile.id}`,
    headers: { authorization: `Bearer ${ownerPat}` },
  });
  assert.equal(svgRes.statusCode, 200);
  assert.match(String(svgRes.headers["content-disposition"]), /^attachment;/);
  assert.equal(svgRes.headers["x-content-type-options"], "nosniff");
  assert.match(String(svgRes.headers["content-security-policy"]), /sandbox/);

  // owner 下载 PNG：允许 inline + nosniff + sandbox CSP
  const pngRes = await app.inject({
    method: "GET",
    url: `/api/files/${pngFile.id}`,
    headers: { authorization: `Bearer ${ownerPat}` },
  });
  assert.equal(pngRes.statusCode, 200);
  assert.match(String(pngRes.headers["content-disposition"]), /^inline;/);
  assert.equal(pngRes.headers["x-content-type-options"], "nosniff");

  // member 无权访问 spaceB，下载该文件必须被拒 403
  const memberFileRes = await app.inject({
    method: "GET",
    url: `/api/files/${svgFile.id}`,
    headers: { authorization: `Bearer ${memberPat}` },
  });
  assert.equal(memberFileRes.statusCode, 403);

  // 公开分享下载 SVG 同样强制 attachment + nosniff + sandbox CSP
  const { share } = await runAs<{ share: { token: string } }>(ownerId, "share.create", {
    targetType: "node",
    targetId: secretDoc.id,
  });
  const pubSvg = await app.inject({
    method: "GET",
    url: `/s/${share.token}/files/${svgFile.id}`,
  });
  assert.equal(pubSvg.statusCode, 200);
  assert.match(String(pubSvg.headers["content-disposition"]), /^attachment;/);
  assert.equal(pubSvg.headers["x-content-type-options"], "nosniff");
  assert.match(String(pubSvg.headers["content-security-policy"]), /sandbox/);
});

test("8. Presence 节点 ACL 过滤、x-syno-session 归属校验与 Cookie CSRF 拦截", async () => {
  // 在 spaceB 创建机密文档并经 HTTP 访问触发 presence 记录
  const { node: privDoc } = await runAs<{ node: { id: string } }>(ownerId, "node.create", {
    spaceId: spaceBId,
    type: "doc",
    title: "私密活动页",
  });
  await app.inject({
    method: "POST",
    url: "/api/ops/node.get",
    headers: { authorization: `Bearer ${ownerPat}` },
    payload: { nodeId: privDoc.id },
  });

  // member 无 spaceB 权限，/api/presence 不得泄露 privDoc
  const presRes = await app.inject({
    method: "GET",
    url: "/api/presence",
    headers: { authorization: `Bearer ${memberPat}` },
  });
  assert.equal(presRes.statusCode, 200);
  const leaked = (presRes.json().entries as Array<{ nodeId?: string }>).some(
    (e) => e.nodeId === privDoc.id,
  );
  assert.equal(leaked, false);

  // x-syno-session 校验：不存在的 session 报 400；他人 session 报 403
  const { session } = await runAs<{ session: { id: string } }>(agentId, "session.create", {
    title: "Agent 会话",
  });
  const badSes = await app.inject({
    method: "POST",
    url: "/api/ops/principal.whoami",
    headers: { authorization: `Bearer ${ownerPat}`, "x-syno-session": "nonexistent_session" },
    payload: {},
  });
  assert.equal(badSes.statusCode, 400);

  const foreignSes = await app.inject({
    method: "POST",
    url: "/api/ops/principal.whoami",
    headers: { authorization: `Bearer ${ownerPat}`, "x-syno-session": session.id },
    payload: {},
  });
  assert.equal(foreignSes.statusCode, 403);

  // Cookie CSRF 拦截：仅带 Cookie 且 Origin 跨站时返回 403
  const pwHash = await hashPassword("Password123!");
  const pwCredId = ulid();
  await queryFixture(
    pool,
    `insert into credentials (id, principal_id, kind, label, token_hash)
     values ($1, $2, 'password', 'pw', $3)`,
    [pwCredId, ownerId, pwHash],
  );
  const loginRes = await app.inject({
    method: "POST",
    url: "/api/auth/login",
    payload: { email: "owner@sec.test", password: "Password123!" },
  });
  assert.equal(loginRes.statusCode, 200);
  const sessionToken = loginRes.json().sessionToken as string;

  const csrfRes = await app.inject({
    method: "POST",
    url: "/api/ops/node.create",
    headers: {
      cookie: `${SESSION_COOKIE_NAME}=${encodeURIComponent(sessionToken)}`,
      origin: "https://evil.attacker",
    },
    payload: { spaceId: spaceAId, type: "doc", title: "CSRF" },
  });
  assert.equal(csrfRes.statusCode, 403);
  assert.match(csrfRes.json().error.message, /CSRF/);
});

test("9. OAuth CIMD 开放重定向拦截、Loopback fail-closed、登录/解锁限流与改密会话轮换", async () => {
  // 9a. CIMD 拒绝第三方任意域名 redirect_uri
  const challenge = createHash("sha256").update("v".repeat(48), "ascii").digest("base64url");
  const cimdBad = await app.inject({
    method: "GET",
    url:
      `/oauth/authorize?client_id=${encodeURIComponent("https://cursor.example.com/.well-known/oauth-client.json")}` +
      `&redirect_uri=${encodeURIComponent("https://evil.attacker/steal")}` +
      `&response_type=code&code_challenge=${challenge}&code_challenge_method=S256` +
      `&resource=${encodeURIComponent(MCP_RESOURCE)}`,
  });
  assert.equal(cimdBad.statusCode, 400);

  // 9b. /oauth/callback/demo 不得使用 innerHTML 拼接错误文本
  const cbHtml = await app.inject({ method: "GET", url: "/oauth/callback/demo" });
  assert.equal(cbHtml.statusCode, 200);
  assert.equal(cbHtml.body.includes(".innerHTML"), false);

  // 9c. Webhook loopback 端点默认 fail-closed
  const prevLocal = process.env.SYNO_ALLOW_LOCAL_WEBHOOKS;
  delete process.env.SYNO_ALLOW_LOCAL_WEBHOOKS;
  try {
    const lb = await app.inject({
      method: "POST",
      url: "/api/webhooks/loopback/test",
      payload: { ok: true },
    });
    assert.equal(lb.statusCode, 403);
  } finally {
    if (prevLocal !== undefined) process.env.SYNO_ALLOW_LOCAL_WEBHOOKS = prevLocal;
  }

  // 9d. 改密必须提供正确当前密码，且保留当前会话、吊销其他会话
  const login1 = await app.inject({
    method: "POST",
    url: "/api/auth/login",
    payload: { email: "owner@sec.test", password: "Password123!" },
  });
  const ses1 = login1.json().sessionToken as string;
  const login2 = await app.inject({
    method: "POST",
    url: "/api/auth/login",
    payload: { email: "owner@sec.test", password: "Password123!" },
  });
  const ses2 = login2.json().sessionToken as string;

  // 缺少 currentPassword 必须被拒绝
  const noCur = await app.inject({
    method: "POST",
    url: "/api/auth/set-password",
    headers: { authorization: `Bearer ${ses1}` },
    payload: { email: "owner@sec.test", password: "NewPassword456!" },
  });
  assert.equal(noCur.statusCode, 403);

  // 提供正确 currentPassword：成功，且 ses1 仍有效，ses2 已吊销
  const rotated = await app.inject({
    method: "POST",
    url: "/api/auth/set-password",
    headers: { authorization: `Bearer ${ses1}` },
    payload: {
      email: "owner@sec.test",
      currentPassword: "Password123!",
      password: "NewPassword456!",
    },
  });
  assert.equal(rotated.statusCode, 200);

  const check1 = await app.inject({
    method: "POST",
    url: "/api/ops/principal.whoami",
    headers: { authorization: `Bearer ${ses1}` },
    payload: {},
  });
  assert.equal(check1.statusCode, 200);

  const check2 = await app.inject({
    method: "POST",
    url: "/api/ops/principal.whoami",
    headers: { authorization: `Bearer ${ses2}` },
    payload: {},
  });
  assert.equal(check2.statusCode, 401);

  // 9e. 登录限流：连续 10 次失败后返回 429
  for (let i = 0; i < 10; i++) {
    const r = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { email: "bruteforce@sec.test", password: "wrongpassword" },
    });
    assert.equal(r.statusCode, 401);
  }
  const limitedLogin = await app.inject({
    method: "POST",
    url: "/api/auth/login",
    payload: { email: "bruteforce@sec.test", password: "wrongpassword" },
  });
  assert.equal(limitedLogin.statusCode, 429);

  // 9f. 公开分享密码解锁限流：连续 10 次失败后返回 429
  const { node: pwDoc } = await runAs<{ node: { id: string } }>(ownerId, "node.create", {
    spaceId: spaceAId,
    type: "doc",
    title: "密码保护文档",
  });
  const { share: pwShare } = await runAs<{ share: { token: string } }>(ownerId, "share.create", {
    targetType: "node",
    targetId: pwDoc.id,
    password: "CorrectSharePassword",
  });
  for (let i = 0; i < 10; i++) {
    const r = await app.inject({
      method: "POST",
      url: `/s/${pwShare.token}/unlock`,
      headers: { accept: "application/json" },
      payload: { password: "WrongPassword" },
    });
    assert.equal(r.statusCode, 403);
  }
  const limitedUnlock = await app.inject({
    method: "POST",
    url: `/s/${pwShare.token}/unlock`,
    headers: { accept: "application/json" },
    payload: { password: "WrongPassword" },
  });
  assert.equal(limitedUnlock.statusCode, 429);
});

test("委托下载要求 Agent 和委托人看见同一个附件引用节点", async () => {
  const ownerHeaders = { authorization: `Bearer ${ownerPat}` };
  const write = await app.inject({ method: "POST", url: "/api/ops/file.upload", headers: ownerHeaders,
    payload: { name: "delegated.txt", mime: "text/plain", dataBase64: Buffer.from("delegated attachment").toString("base64") } });
  assert.equal(write.statusCode, 200);
  assert.equal(write.headers["x-syno-op-mutated"], "1");
  const fileId: string = write.json().file.id;
  const reference = (spaceId: string) => runAs<{ node: { id: string } }>(ownerId, "node.create", {
    spaceId, title: "附件引用", blocks: [{ type: "fileBlock", props: { fileId, name: "delegated.txt" } }],
  });
  const { node } = await reference(spaceBId);
  const grant = async (principalId: string, spaceId: string) => {
    const id = ulid();
    await queryFixture(pool, `insert into grants (id, workspace_id, subject, relation, object, granted_by)
      values ($1, $2, $3, 'viewer', $4, $5)`, [id, workspaceId, `principal:${principalId}`, `space:${spaceId}`, ownerId]);
    return id;
  };
  const agentGrant = await grant(agentId, spaceBId);
  const issued = await app.inject({ method: "POST", url: "/api/auth/agent-token", headers: ownerHeaders,
    payload: { agentId, actByPrincipalId: memberId, resource: `${PUBLIC_BASE}/api` } });
  assert.equal(issued.statusCode, 200, issued.body);
  const delegatedToken: string = issued.json().access_token;
  const download = (token: string) => app.inject({ url: `/api/files/${fileId}`, headers: { authorization: `Bearer ${token}` } });
  assert.equal((await download(agentPat)).statusCode, 200);
  assert.equal((await download(delegatedToken)).statusCode, 403);

  const memberGrant = await grant(memberId, spaceBId);
  try {
    const response = await download(delegatedToken);
    assert.equal(response.statusCode, 200);
    assert.equal(response.body, "delegated attachment");
    for (const [op, payload] of [["search", { query: "附件" }], ["node.get", { nodeId: node.id }], ["space.list", {}]] as const) {
      const read = await app.inject({ method: "POST", url: `/api/ops/${op}`, headers: ownerHeaders, payload });
      assert.equal(read.statusCode, 200, read.body);
      assert.equal(read.headers["x-syno-op-mutated"], undefined);
    }
  } finally {
    await queryFixture(pool, "delete from grants where id = any($1::text[])", [[agentGrant, memberGrant]]);
  }
});

test("工作空间临时 owner 授权过期后无法导出审计", async () => {
  const grantId = ulid();
  await queryFixture(pool, `insert into grants (id, workspace_id, subject, relation, object, granted_by, expires_at)
    values ($1, $2, $3, 'owner', $4, $5, now() + interval '1 hour')`,
    [grantId, workspaceId, `principal:${memberId}`, `workspace:${workspaceId}`, ownerId]);
  const exportAudit = () => app.inject({ url: "/api/export/audit", headers: { authorization: `Bearer ${memberPat}` } });
  try {
    assert.equal((await exportAudit()).statusCode, 200);
    await queryFixture(pool, "update grants set expires_at = now() - interval '1 minute' where id = $1", [grantId]);
    assert.equal((await exportAudit()).statusCode, 403);
  } finally {
    await queryFixture(pool, "delete from grants where id = $1", [grantId]);
  }
});

test("同一邮箱可用各租户的密码登录，状态仅返回会话所属的工作区名称", async () => {
  const otherWorkspace = ulid();
  const firstUser = ulid();
  const secondUser = ulid();
  const email = "multi-workspace@sec.test";
  const passwords = ["FirstTestPassword", "SecondTestPassword", "ExpiredTestPassword"];
  const hashes = await Promise.all(passwords.map(hashPassword));
  await queryFixture(pool, "insert into workspaces (id, slug, name) values ($1,$1,'另一工作区')", [otherWorkspace]);
  await queryFixture(pool, `insert into principals (id, workspace_id, kind, handle, display_name, email)
    values ($1,$2,'human','same-email','甲',$5), ($3,$4,'human','same-email','乙',$5)`,
    [firstUser, workspaceId, secondUser, otherWorkspace, email]);
  await queryFixture(pool, `insert into credentials (id, principal_id, kind, token_hash, created_at, expires_at)
    values ($1,$2,'password',$3,now() - interval '2 minutes',null),
           ($4,$5,'password',$6,now() - interval '1 minute',null),
           ($7,$5,'password',$8,now(),now() - interval '1 second')`,
    [ulid(), firstUser, hashes[0], ulid(), secondUser, hashes[1], ulid(), hashes[2]]);

  assert.equal((await app.inject("/api/auth/status")).json().workspaceName, null);
  const login = (password: string) => app.inject({ method: "POST", url: "/api/auth/login", payload: { email, password } });
  for (const [password, principalId, name] of [
    [passwords[0]!, firstUser, "安全加固测试空间"],
    [passwords[1]!, secondUser, "另一工作区"],
  ]) {
    const response = await login(password!);
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(response.json().principal.id, principalId);
    const cookie = String(response.headers["set-cookie"]).split(";")[0]!;
    const status = await app.inject({ url: "/api/auth/status", headers: { cookie } });
    assert.equal(status.json().workspaceName, name);
  }
  assert.equal((await login(passwords[2]!)).statusCode, 401);
});
