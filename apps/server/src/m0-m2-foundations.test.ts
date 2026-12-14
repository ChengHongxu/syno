/**
 * M0/M1/M2 基础补全集成测试：
 * 1. M0 人类首个管理员 bootstrap + Argon2id 邮箱密码登录 + HttpOnly Session Cookie + 退出吊销
 * 2. M2 Agent 配额（quota）限流执行 + MCP/REST 在线读写状态（presence） + 外部写同步 node_collab
 * 3. M2 session.undo 补齐 file.upload / file.delete / space.create / node.delete 反链恢复 + 哈希链校验
 * 4. M1 中文分词检索（Intl.Segmenter） + 本地镜像外部编辑保护与「导入提案」生成
 */
import { queryFixture } from "./test-fixtures.js";
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AddressInfo } from "node:net";
import { HocuspocusProvider, type HocuspocusProviderConfiguration } from "@hocuspocus/provider";
import pg from "pg";
import WebSocket from "ws";
import * as Y from "yjs";
import { migrate, type PrincipalRow } from "@syno/db";
import { OperationRegistry, tokenizeQuery } from "@syno/operations";
import { getSchema, treeToYDoc, yDocToTree, seedClientId } from "@syno/editor";
import { CollabStore, mirrorSpace, proposeMirrorImports } from "@syno/sync";
import { buildServer } from "./http.js";
import { loadConfig } from "./config.js";
import { mintToken, PAT_PREFIX } from "./auth.js";
import { ulid } from "@syno/shared";

const here = dirname(fileURLToPath(import.meta.url));
const baseUrl = process.env.DATABASE_URL ??
  /^DATABASE_URL=(.*)$/m.exec(readFileSync(join(here, "..", "..", "..", ".env"), "utf8"))![1]!.trim();
const TEST_DB = `syno_test_foundations_${Date.now().toString(36)}`;
const adminUrl = baseUrl.replace(/\/[^/]+$/, "/postgres");
const dbUrl = baseUrl.replace(/\/[^/]+$/, `/${TEST_DB}`);

const admin = new pg.Client({ connectionString: adminUrl });
let pool: pg.Pool;
let registry: OperationRegistry;
let app: ReturnType<typeof buildServer>["app"];

before(async () => {
  await admin.connect();
  await admin.query(`create database ${TEST_DB}`);
  await migrate(dbUrl);
  pool = new pg.Pool({ connectionString: dbUrl, max: 5 });
  registry = new OperationRegistry();
  process.env.DATABASE_URL = dbUrl;
  const cfg = {
    ...loadConfig(),
    databaseUrl: dbUrl,
    port: 0,
    publicBaseUrl: "http://localhost:8787",
    mcpResource: "http://localhost:8787/mcp",
  };
  app = buildServer(cfg, pool, registry).app;
  await app.listen({ port: 0, host: "127.0.0.1" });
});

after(async () => {
  await app?.close();
  await pool?.end();
  await admin.query(`drop database if exists ${TEST_DB} with (force)`);
  await admin.end();
});

test("1. M0 首次启动 bootstrap 创建首个管理员账号 + Argon2id 密码登录 + HttpOnly Cookie + 退出吊销", async () => {
  const status0 = await app.inject({ method: "GET", url: "/api/auth/status" });
  assert.equal(status0.statusCode, 200);
  assert.equal(status0.json().initialized, false);

  const bootRes = await app.inject({
    method: "POST",
    url: "/api/auth/bootstrap",
    payload: {
      workspaceName: "验收知识库",
      displayName: "测试管理员",
      email: "admin@syno.local",
      password: "CorrectHorseBattery9!",
    },
  });
  assert.equal(bootRes.statusCode, 201);
  const setCookie = bootRes.headers["set-cookie"];
  assert.ok(typeof setCookie === "string" && setCookie.includes("syno_session="));
  assert.ok(setCookie.includes("HttpOnly"));

  const cookiePair = setCookie.split(";")[0]!;

  // 二次 bootstrap 被 409 拒绝
  const bootAgain = await app.inject({
    method: "POST",
    url: "/api/auth/bootstrap",
    payload: { email: "evil@syno.local", password: "Password1234!" },
  });
  assert.equal(bootAgain.statusCode, 409);

  // 仅凭 HttpOnly Cookie 即可调用 /api/ops/principal.whoami
  const whoami = await app.inject({
    method: "POST",
    url: "/api/ops/principal.whoami",
    headers: { cookie: cookiePair, "content-type": "application/json" },
    payload: {},
  });
  assert.equal(whoami.statusCode, 200);
  assert.equal(whoami.json().principal.displayName, "测试管理员");

  // /mcp 不接受浏览器 Cookie（防跨站请求伪造）
  const mcpCookie = await app.inject({
    method: "POST",
    url: "/mcp",
    headers: { cookie: cookiePair, "content-type": "application/json" },
    payload: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "principal_whoami", arguments: {} } },
  });
  assert.equal(mcpCookie.statusCode, 401);

  // 错误密码被拒，正确密码签发新 Cookie
  const badLogin = await app.inject({
    method: "POST",
    url: "/api/auth/login",
    payload: { email: "admin@syno.local", password: "WrongPassword123" },
  });
  assert.equal(badLogin.statusCode, 401);

  const goodLogin = await app.inject({
    method: "POST",
    url: "/api/auth/login",
    payload: { email: "ADMIN@syno.local", password: "CorrectHorseBattery9!" },
  });
  assert.equal(goodLogin.statusCode, 200);
  const loginCookie = (goodLogin.headers["set-cookie"] as string).split(";")[0]!;

  // 退出登录后旧会话立即失效
  await app.inject({
    method: "POST",
    url: "/api/auth/logout",
    headers: { cookie: loginCookie },
  });
  const afterLogout = await app.inject({
    method: "POST",
    url: "/api/ops/principal.whoami",
    headers: { cookie: loginCookie, "content-type": "application/json" },
    payload: {},
  });
  assert.equal(afterLogout.statusCode, 401);
});

test("2. M2 Agent 配额限流 + MCP 在线状态 + 外部修改同步 node_collab + session.undo 全覆盖", async () => {
  // 给管理员签发一个 PAT 用于管理操作
  const humanRow = (await queryFixture<PrincipalRow>(pool, "select * from principals where kind = 'human' limit 1")).rows[0]!;
  const humanPat = mintToken(PAT_PREFIX);
  await queryFixture(
    pool,
    "insert into credentials (id, principal_id, kind, label, token_hash) values ($1, $2, 'pat', 'test', $3)",
    [ulid(), humanRow.id, humanPat.hash],
  );
  const hHeaders = { authorization: `Bearer ${humanPat.token}`, "content-type": "application/json" };

  const patSession = await app.inject({
    method: "POST",
    url: "/api/auth/pat-session",
    headers: { authorization: hHeaders.authorization, "x-forwarded-proto": "https" },
  });
  assert.equal(patSession.statusCode, 200, patSession.body);
  assert.deepEqual(patSession.json(), { ok: true });
  const patSetCookie = patSession.headers["set-cookie"] as string;
  assert.match(patSetCookie, /; HttpOnly; SameSite=Lax; Max-Age=604800; Secure$/);
  const patCookie = patSetCookie.split(";")[0]!;
  const newTab = await app.inject({ method: "GET", url: "/api/auth/status", headers: { cookie: patCookie } });
  assert.equal(newTab.statusCode, 200);
  assert.equal(newTab.json().session.id, humanRow.id);
  assert.equal(newTab.json().session.authKind, "session");

  const consent = await app.inject({
    method: "GET",
    url: "/api/oauth/consent-context",
    headers: { cookie: patCookie, authorization: "Bearer cookie" },
  });
  assert.equal(consent.statusCode, 200, consent.body);

  for (const authorization of [undefined, `Bearer ${mintToken(PAT_PREFIX).token}`]) {
    const badExchange = await app.inject({
      method: "POST",
      url: "/api/auth/pat-session",
      headers: { cookie: patCookie, ...(authorization ? { authorization } : {}) },
    });
    assert.equal(badExchange.statusCode, 401);
    assert.equal(badExchange.headers["set-cookie"], undefined);
  }
  await app.inject({ method: "POST", url: "/api/auth/logout", headers: { cookie: patCookie } });
  const revokedSession = await app.inject({ method: "GET", url: "/api/auth/status", headers: { cookie: patCookie } });
  assert.equal(revokedSession.json().session, null);

  // 创建信任等级 L3、配额每小时最多 4 次写操作的 Agent
  const createAgentRes = await app.inject({
    method: "POST",
    url: "/api/ops/agent.create",
    headers: hHeaders,
    payload: {
      handle: "quota-agent",
      displayName: "配额巡检助手",
      agentKind: "claude-code",
      trustLevel: 3,
      initialRelation: "editor",
      quota: { maxWritesPerHour: 4, maxWritesPerDay: 20 },
    },
  });
  assert.equal(createAgentRes.statusCode, 200);
  const agentId = createAgentRes.json().agent.id as string;
  assert.equal(createAgentRes.json().agent.quota.maxWritesPerHour, 4);

  const credRes = await app.inject({
    method: "POST",
    url: "/api/credentials",
    headers: hHeaders,
    payload: { agentId, label: "mcp-test" },
  });
  const agentPat = credRes.json().token as string;
  const aHeaders = { authorization: `Bearer ${agentPat}`, "content-type": "application/json" };

  const agentExchange = await app.inject({
    method: "POST",
    url: "/api/auth/pat-session",
    headers: { authorization: aHeaders.authorization },
  });
  assert.equal(agentExchange.statusCode, 403);
  assert.equal(agentExchange.headers["set-cookie"], undefined);

  const spacesRes = await app.inject({
    method: "POST",
    url: "/api/ops/space.list",
    headers: hHeaders,
    payload: {},
  });
  const spaceId = spacesRes.json().spaces[0].id as string;

  // 创建两篇文档并预先向 node_collab 写入旧版二进制快照
  const targetDocRes = await app.inject({
    method: "POST",
    url: "/api/ops/node.create",
    headers: hHeaders,
    payload: { spaceId, type: "doc", title: "双链目标页", blocks: [{ type: "paragraph", text: "初始目标" }] },
  });
  const targetDocId = targetDocRes.json().node.id as string;

  const docRes = await app.inject({
    method: "POST",
    url: "/api/ops/node.create",
    headers: hHeaders,
    payload: {
      spaceId,
      type: "doc",
      title: "协作同步测试页",
      blocks: [
        {
          type: "paragraph",
          content: [{ type: "text", text: "旧版正文链接", marks: [{ type: "link", attrs: { href: `/p/${targetDocId}` } }] }],
        },
      ],
    },
  });
  const docId = docRes.json().node.id as string;

  // 模拟浏览器曾打开过该文档（node_collab 已有二进制）
  const schema = getSchema();
  const initialDoc = (
    await app.inject({
      method: "POST",
      url: "/api/ops/node.get",
      headers: hHeaders,
      payload: { nodeId: docId, includeDoc: true },
    })
  ).json().doc;
  const store = new CollabStore(pool);
  const seeded = treeToYDoc(initialDoc, schema, { clientId: seedClientId(docId) });
  await store.store(humanRow.workspace_id, docId, Y.encodeStateAsUpdate(seeded), humanRow.id, null);

  // Agent 开启会话（计第 1 次写）
  const sesRes = await app.inject({
    method: "POST",
    url: "/api/ops/session.create",
    headers: aHeaders,
    payload: { title: "全量逆操作与同步测试" },
  });
  const sessionId = sesRes.json().session.id as string;
  const sesHeaders = { ...aHeaders, "x-syno-session": sessionId };

  // Agent 通过 /mcp 调用 node_setBlocks 修改正文（计第 2 次写）
  const mcpWrite = await app.inject({
    method: "POST",
    url: "/mcp",
    headers: aHeaders,
    payload: {
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: {
        name: "node_setBlocks",
        arguments: {
          nodeId: docId,
          blocks: [{ type: "paragraph", text: "Agent 经 MCP 写入的新正文" }],
          rationale: "测试协作二进制同步",
        },
        _meta: { sessionId },
      },
    },
  });
  assert.equal(mcpWrite.statusCode, 200);
  assert.equal(mcpWrite.json().result.isError, false);

  // 检查 /api/presence 立即反映该 Agent 正在写入此文档
  const presRes = await app.inject({
    method: "GET",
    url: `/api/presence?nodeId=${docId}`,
    headers: hHeaders,
  });
  assert.equal(presRes.statusCode, 200);
  const entries = presRes.json().entries as Array<{ principalId: string; activity: string }>;
  assert.ok(entries.some((e) => e.principalId === agentId && e.activity === "editing"));

  // 离线期间以 nodes.doc 为准，下一次可写连接重新对齐 node_collab。
  const reconnected = new Y.Doc();
  const options: HocuspocusProviderConfiguration & { WebSocketPolyfill: typeof WebSocket } = {
    url: `ws://127.0.0.1:${(app.server.address() as AddressInfo).port}/collab`,
    name: docId,
    document: reconnected,
    token: hHeaders.authorization.slice("Bearer ".length),
    WebSocketPolyfill: WebSocket,
  };
  const provider = new HocuspocusProvider(options);
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("等待协作重连超时")), 5000);
      provider.on("synced", () => { clearTimeout(timer); resolve(); });
    });
    assert.match(reconnected.getXmlFragment("content").toString(), /Agent 经 MCP 写入的新正文/);
  } finally {
    provider.destroy();
  }
  const syncedBytes = await store.load(humanRow.workspace_id, docId);
  assert.ok(syncedBytes);
  const checkYDoc = new Y.Doc();
  Y.applyUpdate(checkYDoc, syncedBytes);
  const projected = yDocToTree(checkYDoc, schema);
  const texts = Object.values(projected.blocks).map((b) => b.content.map((n) => n.text ?? "").join(""));
  assert.deepEqual(texts, ["Agent 经 MCP 写入的新正文"]);

  // Agent 上传文件（计第 3 次写）、创建空空间（计第 4 次写）、软删主文档（计第 5 次写，触发上限边缘）
  const upRes = await app.inject({
    method: "POST",
    url: "/api/ops/file.upload",
    headers: sesHeaders,
    payload: {
      name: "hello.txt",
      mime: "text/plain",
      dataBase64: Buffer.from("hello syno").toString("base64"),
    },
  });
  assert.equal(upRes.statusCode, 200);
  const fileId = upRes.json().file.id as string;

  const spCreateRes = await app.inject({
    method: "POST",
    url: "/api/ops/space.create",
    headers: sesHeaders,
    payload: { name: "Agent 临时空间" },
  });
  assert.equal(spCreateRes.statusCode, 200);
  const tempSpaceId = spCreateRes.json().space.id as string;

  // 把 doc 改为 L1 操作（file.delete，计第 5 次写）测试文件恢复：先把人上传的文件给它删
  const humanFileRes = await app.inject({
    method: "POST",
    url: "/api/ops/file.upload",
    headers: hHeaders,
    payload: {
      name: "keep.txt",
      mime: "text/plain",
      dataBase64: Buffer.from("keep me").toString("base64"),
    },
  });
  const humanFileId = humanFileRes.json().file.id as string;

  const delFileRes = await app.inject({
    method: "POST",
    url: "/api/ops/file.delete",
    headers: sesHeaders,
    payload: { fileId: humanFileId },
  });
  assert.equal(delFileRes.statusCode, 200);

  // 第 6 次写操作应命中 maxWritesPerHour = 5，返回 429 rate_limited
  const overQuota = await app.inject({
    method: "POST",
    url: "/api/ops/node.updateTitle",
    headers: sesHeaders,
    payload: { nodeId: docId, title: "超额写入应被拦截" },
  });
  assert.equal(overQuota.statusCode, 429);
  assert.equal(overQuota.json().error.code, "rate_limited");

  // 但 session.close 不受写配额阻断，允许优雅收尾
  const closeRes = await app.inject({
    method: "POST",
    url: "/api/ops/session.close",
    headers: aHeaders,
    payload: { sessionId },
  });
  assert.equal(closeRes.statusCode, 200);

  // 执行 session.undo：应完整回滚 node.setBlocks、file.upload、space.create、file.delete（skipped = 0）
  const undoRes = await app.inject({
    method: "POST",
    url: "/api/ops/session.undo",
    headers: hHeaders,
    payload: { sessionId },
  });
  assert.equal(undoRes.statusCode, 200);
  assert.equal(undoRes.json().reverted, 4);
  assert.equal(undoRes.json().skipped, 0);

  // 验证：1) keep.txt 已恢复可读；2) hello.txt 已被软删；3) Agent 临时空间已移除；4) 文档反链与 node_collab 已恢复旧版
  const keepGet = await app.inject({
    method: "POST",
    url: "/api/ops/file.get",
    headers: hHeaders,
    payload: { fileId: humanFileId },
  });
  assert.equal(keepGet.statusCode, 200);

  const helloGet = await app.inject({
    method: "POST",
    url: "/api/ops/file.get",
    headers: hHeaders,
    payload: { fileId },
  });
  assert.equal(helloGet.statusCode, 404);

  const spacesAfter = await app.inject({
    method: "POST",
    url: "/api/ops/space.list",
    headers: hHeaders,
    payload: {},
  });
  assert.ok(!spacesAfter.json().spaces.some((s: { id: string }) => s.id === tempSpaceId));

  const backlinksAfter = await app.inject({
    method: "POST",
    url: "/api/ops/node.backlinks",
    headers: hHeaders,
    payload: { nodeId: targetDocId },
  });
  assert.equal(backlinksAfter.json().backlinks.length, 1);

  const verifyRes = await app.inject({
    method: "POST",
    url: "/api/ops/change.verify",
    headers: hHeaders,
    payload: {},
  });
  assert.equal(verifyRes.json().ok, true);
});

test("3. M1 中文分词检索 + 本地镜像外部编辑保护与导入提案", async () => {
  assert.deepEqual(tokenizeQuery("设计看板"), ["设计", "看板"]);

  const humanRow = (await queryFixture<PrincipalRow>(pool, "select * from principals where kind = 'human' limit 1")).rows[0]!;
  const spaceRow = (await queryFixture<{ id: string }>(pool, "select id from spaces order by created_at asc limit 1")).rows[0]!;

  // 创建一篇正文里「设计」与「看板」分开出现的文档
  await registry.execute(
    "node.create",
    {
      spaceId: spaceRow.id,
      type: "doc",
      title: "迭代规划手记",
      blocks: [
        { type: "paragraph", text: "本周完成了视觉系统的交互设计评审。" },
        { type: "paragraph", text: "下一阶段重点补齐任务看板与日历排期。" },
      ],
    },
    {
      principal: humanRow,
      credentialId: null,
      sessionId: null,
      pool,
      traceId: ulid(),
      audit: { audited: false },
    },
  );

  // 搜索不带空格的「设计看板」，靠 ICU 中文分词命中该文档
  const searchOut = (await registry.execute(
    "search",
    { query: "设计看板" },
    {
      principal: humanRow,
      credentialId: null,
      sessionId: null,
      pool,
      traceId: ulid(),
      audit: { audited: false },
    },
  )) as { hits: Array<{ title: string; snippet: string }> };
  assert.ok(searchOut.hits.some((h) => h.title === "迭代规划手记"));

  // 本地镜像 + 外部编辑保护 + 导入提案
  const vaultDir = await mkdtemp(join(tmpdir(), "syno-mirror-prop-"));
  try {
    const first = await mirrorSpace(pool, spaceRow.id, vaultDir);
    assert.ok(first.written >= 1);

    // 模拟用户在外部编辑器修改了《迭代规划手记.md》并新建了《外部灵光一闪.md》
    const editedPath = join(vaultDir, "迭代规划手记.md");
    await writeFile(editedPath, "# 迭代规划手记\n\n这是在外部编辑器里补充的新段落。\n", "utf8");
    await writeFile(join(vaultDir, "外部灵光一闪.md"), "随手记下的新想法。\n", "utf8");

    // preserveExternalEdits = true 时不覆盖外部修改
    const second = await mirrorSpace(pool, spaceRow.id, vaultDir, { preserveExternalEdits: true });
    assert.ok(second.externalModified?.includes("迭代规划手记.md"));
    const diskText = await readFile(editedPath, "utf8");
    assert.match(diskText, /外部编辑器里补充的新段落/);

    // 调用 proposeMirrorImports 生成两条待审导入提案（更新 + 新建）
    const proposals = await proposeMirrorImports(pool, registry, humanRow, vaultDir, spaceRow.id);
    assert.equal(proposals.length, 2);
  } finally {
    await rm(vaultDir, { recursive: true, force: true });
  }
});
