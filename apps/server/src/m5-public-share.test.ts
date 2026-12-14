/**
 * M5 公开分享页（SSR / SEO / 密码解锁 / 有效期 / 空间分享 / 访客评论 / 附件隔离）集成测试。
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
  type ShareCommentView,
  type ShareLinkView,
} from "@syno/operations";
import { ulid } from "@syno/shared";
import { buildServer } from "./http.js";
import type { Config } from "./config.js";

const here = dirname(fileURLToPath(import.meta.url));
const envText = readFileSync(join(here, "..", "..", "..", ".env"), "utf8");
const baseUrl = /^DATABASE_URL=(.*)$/m.exec(envText)![1]!.trim();
const TEST_DB = `syno_test_m5_share_${Date.now().toString(36)}`;
const adminUrl = baseUrl.replace(/\/[^/]+$/, "/postgres");
const dbUrl = baseUrl.replace(/\/[^/]+$/, `/${TEST_DB}`);

const admin = new pg.Client({ connectionString: adminUrl });
let pool: pg.Pool;
let registry: OperationRegistry;
let server: ReturnType<typeof buildServer>;

let workspaceId: string;
let spaceId: string;
let ownerId: string;
let agentId: string;
let rootDocId: string;
let childDocId: string;
let sharedFileId: string;
let privateFileId: string;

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

  const cfg: Config = {
    port: 0,
    databaseUrl: dbUrl,
    publicBaseUrl: "https://syno.example.com",
    mcpResource: "https://syno.example.com/mcp",
    collabPath: "/collab",
    collabDebounceMs: 2000,
    collabVerbose: false,
  };
  server = buildServer(cfg, pool, registry);

  workspaceId = ulid();
  spaceId = ulid();
  ownerId = ulid();
  agentId = ulid();

  await queryFixture(pool, "insert into workspaces (id, slug, name) values ($1, $2, $3)", [
    workspaceId,
    `ws-m5-share-${workspaceId.slice(-6).toLowerCase()}`,
    "M5 分享验收空间",
  ]);
  await queryFixture(
    pool,
    `insert into principals (id, workspace_id, kind, handle, display_name, owner_id, status)
     values ($1, $2, 'human', 'owner', '产品负责人', null, 'active'),
            ($3, $2, 'agent', 'helper', '协作助手', $1, 'active')`,
    [ownerId, workspaceId, agentId],
  );
  await queryFixture(
    pool,
    `insert into grants (id, workspace_id, subject, relation, object, granted_by)
     values ($1, $2, $3, 'owner', $4, $5),
            ($6, $2, $7, 'editor', $4, $5)`,
    [
      ulid(),
      workspaceId,
      `principal:${ownerId}`,
      `workspace:${workspaceId}`,
      ownerId,
      ulid(),
      `principal:${agentId}`,
    ],
  );
  await queryFixture(
    pool,
    "insert into spaces (id, workspace_id, name, sort_key, created_by) values ($1, $2, $3, 'a0', $4)",
    [spaceId, workspaceId, "公开知识库", ownerId],
  );

  // 上传一个公开引用的附件 + 一个未被引用的私密附件
  const png1x1 =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
  const f1 = await runAs<{ file: { id: string } }>(ownerId, "file.upload", {
    name: "shared-diagram.png",
    mime: "image/png",
    dataBase64: png1x1,
  });
  sharedFileId = f1.file.id;

  const f2 = await runAs<{ file: { id: string } }>(ownerId, "file.upload", {
    name: "internal-secret.txt",
    mime: "text/plain",
    dataBase64: Buffer.from("TOP_SECRET_INTERNAL_FILE").toString("base64"),
  });
  privateFileId = f2.file.id;

  // 创建父文档和子文档
  const rootRes = await runAs<{ node: { id: string } }>(ownerId, "node.create", {
    spaceId,
    type: "doc",
    title: "同知 M5 架构公开手册",
  });
  rootDocId = rootRes.node.id;

  const childRes = await runAs<{ node: { id: string } }>(ownerId, "node.create", {
    spaceId,
    parentId: rootDocId,
    type: "doc",
    title: "部署与升级指南",
  });
  childDocId = childRes.node.id;

  await runAs(ownerId, "node.setBlocks", {
    nodeId: rootDocId,
    blocks: [
      { type: "heading", props: { level: 2 }, text: "设计目标" },
      {
        type: "paragraph",
        content: [
          { type: "text", text: "这是一份面向外部读者的 SSR 公开文档，详见 " },
          {
            type: "text",
            text: "部署与升级指南",
            marks: [{ type: "link", attrs: { href: `/p/${childDocId}` } }],
          },
          { type: "text", text: "。" },
        ],
      },
      { type: "heading", props: { level: 2 }, text: "架构配图" },
      {
        type: "image",
        props: { src: `/api/files/${sharedFileId}`, alt: "架构示意图" },
      },
    ],
  });

  await runAs(ownerId, "node.setBlocks", {
    nodeId: childDocId,
    blocks: [
      { type: "paragraph", text: "一条命令即可完成数据库迁移与零停机升级。" },
    ],
  });
});

after(async () => {
  await server.app.close();
  await pool.end();
  await admin.query(
    `select pg_terminate_backend(pid) from pg_stat_activity where datname = $1 and pid <> pg_backend_pid()`,
    [TEST_DB],
  );
  await admin.query(`drop database if exists ${TEST_DB}`);
  await admin.end();
});

test("Agent 不能创建公开分享链接（humanOnly 治理边界）", async () => {
  await assert.rejects(
    () =>
      runAs(agentId, "share.create", {
        targetType: "node",
        targetId: rootDocId,
      }),
    /人类/,
  );
});

test("节点公开分享：SSR HTML、SEO 元信息、子页导航、附件隔离、Sitemap 与访客评论治理", async () => {
  const created = await runAs<{ share: ShareLinkView }>(ownerId, "share.create", {
    targetType: "node",
    targetId: rootDocId,
    includeChildren: true,
    allowComments: true,
    allowIndexing: true,
  });
  const token = created.share.token;
  assert.equal(created.share.urlPath, `/s/${token}`);

  // 1. 无登录态 SSR 读取（模拟反代域名与 HTTPS）
  const res = await server.app.inject({
    method: "GET",
    url: `/s/${token}`,
    headers: { host: "syno.example.com", "x-forwarded-proto": "https" },
  });
  assert.equal(res.statusCode, 200);
  assert.match(res.headers["content-type"] as string, /text\/html/);
  assert.equal(res.headers["x-robots-tag"], "index, follow");
  const html = res.body;
  assert.match(html, /同知 M5 架构公开手册/);
  assert.match(html, /og:title/);
  assert.match(html, /application\/ld\+json/);
  assert.match(html, /<link rel="canonical" href="https:\/\/syno\.example\.com\/s\//);
  assert.match(html, new RegExp(`/s/${token}/n/${childDocId}`));
  assert.match(html, new RegExp(`/s/${token}/files/${sharedFileId}`));

  // 2. 子页直达
  const childRes = await server.app.inject({ method: "GET", url: `/s/${token}/n/${childDocId}` });
  assert.equal(childRes.statusCode, 200);
  assert.match(childRes.body, /一条命令即可完成数据库迁移与零停机升级/);

  // 3. Sitemap 与 robots.txt
  const sitemapRes = await server.app.inject({ method: "GET", url: `/s/${token}/sitemap.xml` });
  assert.equal(sitemapRes.statusCode, 200);
  assert.match(sitemapRes.body, new RegExp(`/s/${token}</loc>`));
  assert.match(sitemapRes.body, new RegExp(`/s/${token}/n/${childDocId}</loc>`));

  const robotsRes = await server.app.inject({ method: "GET", url: "/robots.txt" });
  assert.equal(robotsRes.statusCode, 200);
  assert.match(robotsRes.body, /Allow: \/s\//);

  // 4. 附件隔离：被引用的可读，未被该分享引用的私密附件拒绝
  const sharedFileRes = await server.app.inject({
    method: "GET",
    url: `/s/${token}/files/${sharedFileId}`,
  });
  assert.equal(sharedFileRes.statusCode, 200);
  assert.equal(sharedFileRes.headers["content-type"], "image/png");

  const privateFileRes = await server.app.inject({
    method: "GET",
    url: `/s/${token}/files/${privateFileId}`,
  });
  assert.equal(privateFileRes.statusCode, 404);

  // 5. 访客发表评论（JSON API），联系方式不对外泄露
  const commentPost = await server.app.inject({
    method: "POST",
    url: `/s/${token}/comments`,
    headers: { "content-type": "application/json", accept: "application/json" },
    payload: {
      nodeId: rootDocId,
      authorName: "外部架构师李明",
      authorContact: "liming@private.example",
      body: "SSR 渲染速度非常快，目录导航很清晰！",
    },
  });
  assert.equal(commentPost.statusCode, 201);
  const posted = commentPost.json() as { ok: boolean; comment: { id: string } };
  assert.equal(posted.ok, true);

  const afterComment = await server.app.inject({ method: "GET", url: `/s/${token}` });
  assert.match(afterComment.body, /外部架构师李明/);
  assert.match(afterComment.body, /SSR 渲染速度非常快/);
  assert.doesNotMatch(afterComment.body, /liming@private\.example/);

  // 6. 管理员列表可看到联系方式，并可隐藏/恢复评论
  const listRes = await runAs<{ canModerate: boolean; comments: ShareCommentView[] }>(
    ownerId,
    "share.comments.list",
    { nodeId: rootDocId },
  );
  assert.equal(listRes.canModerate, true);
  assert.equal(listRes.comments[0]?.authorContact, "liming@private.example");

  await runAs(ownerId, "share.comment.moderate", {
    commentId: posted.comment.id,
    action: "hide",
  });
  const hiddenView = await server.app.inject({ method: "GET", url: `/s/${token}` });
  assert.doesNotMatch(hiddenView.body, /SSR 渲染速度非常快/);

  await runAs(ownerId, "share.comment.moderate", {
    commentId: posted.comment.id,
    action: "show",
  });
  const shownView = await server.app.inject({ method: "GET", url: `/s/${token}` });
  assert.match(shownView.body, /SSR 渲染速度非常快/);
});

test("空间分享：密码保护、解锁 Cookie、改密即时失效、撤销与过期返回 410", async () => {
  const expiresAt = new Date(Date.now() + 3600_000).toISOString();
  const created = await runAs<{ share: ShareLinkView }>(ownerId, "share.create", {
    targetType: "space",
    targetId: spaceId,
    title: "同知外部预览空间",
    password: "syno-pass-2026",
    expiresAt,
    allowComments: false,
    allowIndexing: true,
  });
  const share = created.share;
  assert.equal(share.hasPassword, true);

  // 未解锁访问：返回密码门禁页，不泄露正文且强制 noindex
  const locked = await server.app.inject({ method: "GET", url: `/s/${share.token}` });
  assert.equal(locked.statusCode, 200);
  assert.equal(locked.headers["x-robots-tag"], "noindex, nofollow");
  assert.match(locked.body, /访问密码/);
  assert.doesNotMatch(locked.body, /面向外部读者的 SSR 公开文档/);

  // 密码保护链接禁止输出 sitemap
  const noSitemap = await server.app.inject({
    method: "GET",
    url: `/s/${share.token}/sitemap.xml`,
  });
  assert.equal(noSitemap.statusCode, 404);

  // 错误密码被拒
  const badUnlock = await server.app.inject({
    method: "POST",
    url: `/s/${share.token}/unlock`,
    headers: { "content-type": "application/json", accept: "application/json" },
    payload: { password: "wrong-password" },
  });
  assert.equal(badUnlock.statusCode, 403);

  // 正确密码解锁并签发 HttpOnly Cookie
  const goodUnlock = await server.app.inject({
    method: "POST",
    url: `/s/${share.token}/unlock`,
    headers: { "content-type": "application/json", accept: "application/json" },
    payload: { password: "syno-pass-2026" },
  });
  assert.equal(goodUnlock.statusCode, 200);
  const rawSetCookie = goodUnlock.headers["set-cookie"];
  const cookieHeader = Array.isArray(rawSetCookie) ? rawSetCookie[0]! : String(rawSetCookie);
  assert.match(cookieHeader, /HttpOnly/i);
  const cookiePair = cookieHeader.split(";")[0]!;

  // 携带解锁 Cookie 访问空间首页和子页面
  const unlockedHome = await server.app.inject({
    method: "GET",
    url: `/s/${share.token}`,
    headers: { cookie: cookiePair },
  });
  assert.equal(unlockedHome.statusCode, 200);
  assert.match(unlockedHome.body, /空间只读分享/);
  assert.match(unlockedHome.body, /面向外部读者的 SSR 公开文档/);

  // 修改密码后旧 Cookie 立即失效
  await runAs(ownerId, "share.update", {
    shareId: share.id,
    password: "new-pass-9999",
  });
  const afterRotate = await server.app.inject({
    method: "GET",
    url: `/s/${share.token}`,
    headers: { cookie: cookiePair },
  });
  assert.equal(afterRotate.statusCode, 200);
  assert.match(afterRotate.body, /请输入分享密码/);
  assert.doesNotMatch(afterRotate.body, /面向外部读者的 SSR 公开文档/);

  // 撤销链接后立即 410 Gone
  await runAs(ownerId, "share.revoke", { shareId: share.id });
  const revokedRes = await server.app.inject({ method: "GET", url: `/s/${share.token}` });
  assert.equal(revokedRes.statusCode, 410);
  assert.match(revokedRes.body, /此公开分享已关闭/);

  // 过期链接同样返回 410 Gone
  const expShare = await runAs<{ share: ShareLinkView }>(ownerId, "share.create", {
    targetType: "node",
    targetId: rootDocId,
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  });
  await queryFixture(pool, "update share_links set expires_at = now() - interval '1 minute' where id = $1", [
    expShare.share.id,
  ]);
  const expiredRes = await server.app.inject({ method: "GET", url: `/s/${expShare.share.token}` });
  assert.equal(expiredRes.statusCode, 410);
  assert.match(expiredRes.body, /此分享链接已过期/);
});
