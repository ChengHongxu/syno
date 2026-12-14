/**
 * M3 OAuth 2.1 + DCR（动态客户端注册）+ PKCE S256 + RFC 8707/9728 + MCP 安装即授权端到端集成测试。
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
import { ulid } from "@syno/shared";
import { mintToken, resolveBearer } from "./auth.js";
import { buildServer } from "./http.js";
import { setCimdFetchDepsForTest } from "./oauth.js";
import type { Config } from "./config.js";

const here = dirname(fileURLToPath(import.meta.url));
const envText = readFileSync(join(here, "..", "..", "..", ".env"), "utf8");
const baseDbUrl = /^DATABASE_URL=(.*)$/m.exec(envText)![1]!.trim();
const TEST_DB = `syno_test_oauth_${Date.now().toString(36)}`;
const adminUrl = baseDbUrl.replace(/\/[^/]+$/, "/postgres");
const dbUrl = baseDbUrl.replace(/\/[^/]+$/, `/${TEST_DB}`);

const PUBLIC_BASE = "http://localhost:8787";
const MCP_RESOURCE = `${PUBLIC_BASE}/mcp`;

const admin = new pg.Client({ connectionString: adminUrl });
let pool: pg.Pool;
let registry: OperationRegistry;
let app: ReturnType<typeof buildServer>["app"];

let workspaceId: string;
let allowedSpaceId: string;
let isolatedSpaceId: string;
let humanId: string;
let humanPat: string;

function pkceChallenge(verifier: string): string {
  return createHash("sha256").update(verifier, "ascii").digest("base64url");
}

async function runAsHuman<T = unknown>(op: string, input: Record<string, unknown>): Promise<T> {
  const p = (
    await queryFixture<PrincipalRow>(pool, "select * from principals where id = $1", [humanId])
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
  allowedSpaceId = ulid();
  isolatedSpaceId = ulid();
  humanId = ulid();

  await queryFixture(pool, "insert into workspaces (id, slug, name) values ($1, $2, $3)", [
    workspaceId,
    `ws-oa-${workspaceId.slice(-6).toLowerCase()}`,
    "OAuth 安装即授权测试空间",
  ]);
  await queryFixture(
    pool,
    `insert into principals (id, workspace_id, kind, handle, display_name, status)
     values ($1, $2, 'human', 'admin', '空间管理员', 'active')`,
    [humanId, workspaceId],
  );
  await queryFixture(
    pool,
    `insert into grants (id, workspace_id, subject, relation, object, granted_by)
     values ($1, $2, $3, 'owner', $4, $5)`,
    [ulid(), workspaceId, `principal:${humanId}`, `workspace:${workspaceId}`, humanId],
  );
  await queryFixture(
    pool,
    `insert into spaces (id, workspace_id, name, sort_key, created_by)
     values ($1, $2, '公开协作区', 'a0', $3),
            ($4, $2, '核心机密区', 'a1', $3)`,
    [allowedSpaceId, workspaceId, humanId, isolatedSpaceId],
  );

  const minted = mintToken();
  humanPat = minted.token;
  await queryFixture(
    pool,
    `insert into credentials (id, principal_id, kind, label, token_hash)
     values ($1, $2, 'pat', '管理员 PAT', $3)`,
    [ulid(), humanId, minted.hash],
  );
});

after(async () => {
  if (app) await app.close();
  if (pool) await pool.end();
  await admin.query(
    `select pg_terminate_backend(pid) from pg_stat_activity where datname = $1 and pid <> pg_backend_pid()`,
    [TEST_DB],
  );
  await admin.query(`drop database if exists ${TEST_DB}`);
  await admin.end();
});

test("1. 未认证调用 /mcp 返回 401 WWW-Authenticate 且暴露 RFC 9728 / RFC 8414 元数据", async () => {
  const unauthMcp = await app.inject({
    method: "POST",
    url: "/mcp",
    headers: { host: "localhost:8787" },
    payload: {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "principal_whoami", arguments: {} },
    },
  });
  assert.equal(unauthMcp.statusCode, 401);
  const wwwAuth = String(unauthMcp.headers["www-authenticate"] ?? "");
  assert.match(wwwAuth, /resource_metadata="http:\/\/localhost:8787\/\.well-known\/oauth-protected-resource"/);

  const prm = await app.inject({
    method: "GET",
    url: "/.well-known/oauth-protected-resource",
    headers: { host: "localhost:8787" },
  });
  assert.equal(prm.statusCode, 200);
  const prmJson = prm.json() as { resource: string; authorization_servers: string[] };
  assert.equal(prmJson.resource, MCP_RESOURCE);
  assert.deepEqual(prmJson.authorization_servers, [PUBLIC_BASE]);

  const asm = await app.inject({
    method: "GET",
    url: "/.well-known/oauth-authorization-server",
    headers: { host: "localhost:8787" },
  });
  assert.equal(asm.statusCode, 200);
  const asmJson = asm.json() as {
    issuer: string;
    registration_endpoint: string;
    code_challenge_methods_supported: string[];
    client_id_metadata_document_supported: boolean;
  };
  assert.equal(asmJson.issuer, PUBLIC_BASE);
  assert.equal(asmJson.registration_endpoint, `${PUBLIC_BASE}/oauth/register`);
  assert.deepEqual(asmJson.code_challenge_methods_supported, ["S256"]);
  assert.equal(asmJson.client_id_metadata_document_supported, true);
});

test("2. DCR 注册校验 + 强制 PKCE S256 + 安装即授权仅开放勾选空间 + MCP 工具与资源读写 + 轮换", async () => {
  // 拒绝非本地明文 HTTP redirect_uri
  const badDcr = await app.inject({
    method: "POST",
    url: "/oauth/register",
    payload: {
      client_name: "恶意客户端",
      redirect_uris: ["http://evil.example.com/callback"],
    },
  });
  assert.equal(badDcr.statusCode, 400);

  const redirectUri = "http://127.0.0.1:43115/oauth/callback";
  const goodDcr = await app.inject({
    method: "POST",
    url: "/oauth/register",
    payload: {
      client_name: "Claude Code 测试客户端",
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: "none",
    },
  });
  assert.equal(goodDcr.statusCode, 201);
  const { client_id: clientId } = goodDcr.json() as { client_id: string };
  assert.match(clientId, /^syno_cli_/);

  // 缺少 PKCE S256 必须拦截
  const noPkce = await app.inject({
    method: "GET",
    url: `/oauth/authorize?response_type=code&client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent(redirectUri)}`,
    headers: { host: "localhost:8787" },
  });
  assert.equal(noPkce.statusCode, 400);

  const verifier = "v".repeat(52) + "_syno_oauth21_pkce_test";
  const challenge = pkceChallenge(verifier);

  // 渲染中文安装同意页
  const consentPage = await app.inject({
    method: "GET",
    url: `/oauth/authorize?response_type=code&client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent(redirectUri)}&code_challenge=${encodeURIComponent(challenge)}&code_challenge_method=S256&resource=${encodeURIComponent(MCP_RESOURCE)}&state=xyz123`,
    headers: { host: "localhost:8787" },
  });
  assert.equal(consentPage.statusCode, 200);
  assert.match(consentPage.body, /安装并授权「Claude Code 测试客户端」/);

  // 人类批准安装并仅勾选 allowedSpaceId（受控可编辑）
  const decision = await app.inject({
    method: "POST",
    url: "/oauth/authorize/decision",
    headers: {
      host: "localhost:8787",
      authorization: `Bearer ${humanPat}`,
    },
    payload: {
      decision: "approve",
      clientId,
      redirectUri,
      resource: MCP_RESOURCE,
      scope: "mcp:tools mcp:resources",
      state: "xyz123",
      codeChallenge: challenge,
      codeChallengeMethod: "S256",
      installMode: "create",
      agentHandle: "claude-remote",
      agentDisplayName: "Claude 远程助手",
      presetRelation: "editor",
      scopeMode: "spaces",
      spaceIds: [allowedSpaceId],
      expiresInHours: 168,
    },
  });
  assert.equal(decision.statusCode, 200);
  const decisionBody = decision.json() as {
    redirectTo: string;
    agent: { id: string; handle: string; displayName: string };
  };
  assert.equal(decisionBody.agent.handle, "claude-remote");

  const cbUrl = new URL(decisionBody.redirectTo);
  const code = cbUrl.searchParams.get("code")!;
  assert.match(code, /^syno_oac_/);
  assert.equal(cbUrl.searchParams.get("state"), "xyz123");
  assert.equal(cbUrl.searchParams.get("iss"), PUBLIC_BASE);

  // 错误的 code_verifier 被拒
  const wrongVerifierRes = await app.inject({
    method: "POST",
    url: "/oauth/token",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    payload: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: clientId,
      code,
      redirect_uri: redirectUri,
      code_verifier: "w".repeat(56),
      resource: MCP_RESOURCE,
    }).toString(),
  });
  assert.equal(wrongVerifierRes.statusCode, 400);

  // 错误的 resource（RFC 8707 跨资源防混用）被拒
  const wrongResourceRes = await app.inject({
    method: "POST",
    url: "/oauth/token",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    payload: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: clientId,
      code,
      redirect_uri: redirectUri,
      code_verifier: verifier,
      resource: "https://other.example.com/mcp",
    }).toString(),
  });
  assert.equal(wrongResourceRes.statusCode, 400);
  assert.equal((wrongResourceRes.json() as { error: string }).error, "invalid_target");

  // 正确的 PKCE S256 表单换取 15 分钟短时效令牌
  const tokenRes = await app.inject({
    method: "POST",
    url: "/oauth/token",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    payload: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: clientId,
      code,
      redirect_uri: redirectUri,
      code_verifier: verifier,
      resource: MCP_RESOURCE,
    }).toString(),
  });
  assert.equal(tokenRes.statusCode, 200);
  const tokens = tokenRes.json() as {
    access_token: string;
    refresh_token: string;
    expires_in: number;
    resource: string;
  };
  assert.match(tokens.access_token, /^syno_oat_/);
  assert.match(tokens.refresh_token, /^syno_ort_/);
  assert.equal(tokens.expires_in, 900);
  assert.equal(tokens.resource, MCP_RESOURCE);

  // Audience 严格绑定：对其它 expectedResource 解析必须返回 null
  const crossResourceAuth = await resolveBearer(
    pool,
    `Bearer ${tokens.access_token}`,
    "https://another-service.internal/mcp",
  );
  assert.equal(crossResourceAuth, null);

  // 使用 OAuth 2.1 短时效令牌调用 MCP：开启会话、在授权空间新建文档、读取 syno:// 资源投影
  const sessionMcp = await app.inject({
    method: "POST",
    url: "/mcp",
    headers: {
      host: "localhost:8787",
      authorization: `Bearer ${tokens.access_token}`,
    },
    payload: {
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: { name: "session_create", arguments: { title: "OAuth 远程整理笔记" } },
    },
  });
  assert.equal(sessionMcp.statusCode, 200);
  const sessionId = (
    sessionMcp.json() as { result: { structuredContent: { session: { id: string } } } }
  ).result.structuredContent.session.id;

  const createDocMcp = await app.inject({
    method: "POST",
    url: "/mcp",
    headers: {
      host: "localhost:8787",
      authorization: `Bearer ${tokens.access_token}`,
    },
    payload: {
      jsonrpc: "2.0",
      id: 11,
      method: "tools/call",
      params: {
        name: "node_create",
        _meta: { sessionId },
        arguments: {
          spaceId: allowedSpaceId,
          type: "doc",
          title: "OAuth 2.1 写入测试文档",
          blocks: [{ type: "paragraph", content: [{ type: "text", text: "受控写入成功" }] }],
        },
      },
    },
  });
  assert.equal(createDocMcp.statusCode, 200);
  const createdDocId = (
    createDocMcp.json() as { result: { structuredContent: { node: { id: string } } } }
  ).result.structuredContent.node.id;

  // 未勾选的 isolatedSpaceId 必须严格隔离拒绝！
  const forbiddenMcp = await app.inject({
    method: "POST",
    url: "/mcp",
    headers: {
      host: "localhost:8787",
      authorization: `Bearer ${tokens.access_token}`,
    },
    payload: {
      jsonrpc: "2.0",
      id: 12,
      method: "tools/call",
      params: {
        name: "node_list",
        arguments: { spaceId: isolatedSpaceId },
      },
    },
  });
  assert.equal(forbiddenMcp.statusCode, 200);
  assert.equal((forbiddenMcp.json() as { result: { isError: boolean } }).result.isError, true);

  // 读取 MCP Resources：tree 仅返回授权空间，md 投影返回刚写的 Markdown
  const treeRead = await app.inject({
    method: "POST",
    url: "/mcp",
    headers: {
      host: "localhost:8787",
      authorization: `Bearer ${tokens.access_token}`,
    },
    payload: {
      jsonrpc: "2.0",
      id: 13,
      method: "resources/read",
      params: { uri: `syno://workspace/${workspaceId}/tree` },
    },
  });
  const treePayload = JSON.parse(
    (treeRead.json() as { result: { contents: Array<{ text: string }> } }).result.contents[0]!.text,
  ) as { tree: Array<{ space: { id: string } }> };
  assert.deepEqual(
    treePayload.tree.map((t) => t.space.id),
    [allowedSpaceId],
  );

  const mdRead = await app.inject({
    method: "POST",
    url: "/mcp",
    headers: {
      host: "localhost:8787",
      authorization: `Bearer ${tokens.access_token}`,
    },
    payload: {
      jsonrpc: "2.0",
      id: 14,
      method: "resources/read",
      params: { uri: `syno://node/${createdDocId}/md` },
    },
  });
  const mdText = (mdRead.json() as { result: { contents: Array<{ text: string }> } }).result
    .contents[0]!.text;
  assert.match(mdText, /# OAuth 2\.1 写入测试文档/);
  assert.match(mdText, /受控写入成功/);

  // Refresh Token 轮换：旧 access_token 与旧 refresh_token 立即作废
  const refreshRes = await app.inject({
    method: "POST",
    url: "/oauth/token",
    payload: {
      grant_type: "refresh_token",
      client_id: clientId,
      refresh_token: tokens.refresh_token,
      resource: MCP_RESOURCE,
    },
  });
  assert.equal(refreshRes.statusCode, 200);
  const nextTokens = refreshRes.json() as { access_token: string; refresh_token: string };
  assert.notEqual(nextTokens.access_token, tokens.access_token);

  const oldTokenMcp = await app.inject({
    method: "POST",
    url: "/mcp",
    headers: {
      host: "localhost:8787",
      authorization: `Bearer ${tokens.access_token}`,
    },
    payload: {
      jsonrpc: "2.0",
      id: 15,
      method: "tools/call",
      params: { name: "principal_whoami", arguments: {} },
    },
  });
  assert.equal(oldTokenMcp.statusCode, 401);

  const newTokenMcp = await app.inject({
    method: "POST",
    url: "/mcp",
    headers: {
      host: "localhost:8787",
      authorization: `Bearer ${nextTokens.access_token}`,
    },
    payload: {
      jsonrpc: "2.0",
      id: 16,
      method: "tools/call",
      params: { name: "principal_whoami", arguments: {} },
    },
  });
  assert.equal(newTokenMcp.statusCode, 200);
});

test("3. CIMD 客户端自动识别 + 授权码二次重放自动吊销已签发令牌 + 审计哈希链完整", async () => {
  const cimdClientId = "https://cursor.example.com/.well-known/oauth-client.json";
  const redirectUri = "http://localhost:52100/cb";
  const verifier = "c".repeat(55);
  const challenge = pkceChallenge(verifier);

  setCimdFetchDepsForTest({
    lookupHost: async (host) =>
      host === "cursor.example.com" ? [{ address: "93.184.216.34" }] : [],
    fetchFn: async (url) => {
      if (url === cimdClientId) {
        return new Response(
          JSON.stringify({
            client_id: cimdClientId,
            client_name: "Cursor IDE",
            client_uri: "https://cursor.example.com",
            redirect_uris: [redirectUri],
            grant_types: ["authorization_code", "refresh_token"],
            response_types: ["code"],
            token_endpoint_auth_method: "none",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    },
  });

  try {
    const dec = await app.inject({
      method: "POST",
      url: "/oauth/authorize/decision",
      headers: {
        host: "localhost:8787",
        authorization: `Bearer ${humanPat}`,
      },
      payload: {
        decision: "approve",
        clientId: cimdClientId,
        redirectUri,
        resource: MCP_RESOURCE,
        codeChallenge: challenge,
        codeChallengeMethod: "S256",
        installMode: "create",
        agentHandle: "cursor-cimd",
        agentDisplayName: "Cursor CIMD 助手",
        presetRelation: "viewer",
        scopeMode: "spaces",
        spaceIds: [allowedSpaceId],
      },
    });
    assert.equal(dec.statusCode, 200);
    const code = new URL((dec.json() as { redirectTo: string }).redirectTo).searchParams.get("code")!;

    const firstExchange = await app.inject({
      method: "POST",
      url: "/oauth/token",
      payload: {
        grant_type: "authorization_code",
        client_id: cimdClientId,
        code,
        redirect_uri: redirectUri,
        code_verifier: verifier,
        resource: MCP_RESOURCE,
      },
    });
    assert.equal(firstExchange.statusCode, 200);
    const issuedAccess = (firstExchange.json() as { access_token: string }).access_token;

    // 二次重放同一授权码：返回 400 且立即吊销第一次签发的 access_token！
    const replayExchange = await app.inject({
      method: "POST",
      url: "/oauth/token",
      payload: {
        grant_type: "authorization_code",
        client_id: cimdClientId,
        code,
        redirect_uri: redirectUri,
        code_verifier: verifier,
        resource: MCP_RESOURCE,
      },
    });
    assert.equal(replayExchange.statusCode, 400);

    const afterReplayAuth = await resolveBearer(pool, `Bearer ${issuedAccess}`, MCP_RESOURCE);
    assert.equal(afterReplayAuth, null);

    // 验证整个工作空间哈希链未受破坏
    const verified = await runAsHuman<{ ok: boolean; checked: number }>("change.verify", {});
    assert.equal(verified.ok, true);
    assert.ok(verified.checked >= 3);
  } finally {
    setCimdFetchDepsForTest(null);
  }
});
