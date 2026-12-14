/**
 * P0-3 & P0-5 安全与正确性回归测试：
 * 1. P0-3：Yjs /collab 对 Agent 强制只读（防止绕过风险引擎与提案审批）；
 * 2. P0-3：含 block_acl deny_write 的人类在 /collab 强制只读，禁止投毒 node_collab；
 * 3. P0-3：persistDocument 安全处理 node.setBlocks 返回提案不崩溃；onStoreDocument 先落真相再写 node_collab，失败时回滚活体 Y.Doc 且不污染 node_collab；
 * 4. P0-5：CIMD 真实抓取、SSRF 防护（含 DNS 解析）、64 KiB 限制与严格元数据校验；
 * 5. P0-5：DCR /oauth/register 按 IP 限流（429）与 /oauth/revoke 审计哈希链完整。
 */
import { queryFixture } from "./test-fixtures.js";
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import * as Y from "yjs";
import WebSocket from "ws";
import { HocuspocusProvider, type HocuspocusProviderConfiguration } from "@hocuspocus/provider";
import { migrate, type PrincipalRow } from "@syno/db";
import type { BlockTree } from "@syno/blocks";
import { getSchema, treeToYDoc, yDocToTree } from "@syno/editor";
import { OperationRegistry, type OpContext } from "@syno/operations";
import { CollabStore, persistDocument } from "@syno/sync";
import { sha256Hex, ulid } from "@syno/shared";
import { buildServer } from "./http.js";
import { flushCollab } from "./collab.js";
import { fetchAndVerifyCimdMetadata, setCimdFetchDepsForTest } from "./oauth.js";
import { resolveBearer } from "./auth.js";
import type { Config } from "./config.js";

const here = dirname(fileURLToPath(import.meta.url));
const envText = readFileSync(join(here, "..", "..", "..", ".env"), "utf8");
const baseUrl = /^DATABASE_URL=(.*)$/m.exec(envText)![1]!.trim();
const TEST_DB = `syno_test_p0_co_${Date.now().toString(36)}`;
const adminUrl = baseUrl.replace(/\/[^/]+$/, "/postgres");
const dbUrl = baseUrl.replace(/\/[^/]+$/, `/${TEST_DB}`);

const PUBLIC_BASE = "http://127.0.0.1:8787";
const MCP_RESOURCE = `${PUBLIC_BASE}/mcp`;

const admin = new pg.Client({ connectionString: adminUrl });
let pool: pg.Pool;
let registry: OperationRegistry;
let app: ReturnType<typeof buildServer>["app"];
let collab: ReturnType<typeof buildServer>["collab"];
let port = 0;

let workspaceId = "";
let spaceId = "";
let ownerId = "";
let ownerToken = "";
let agentId = "";
let agentToken = "";
let restrictedHumanId = "";
let restrictedHumanToken = "";
let midSessionHumanId = "";
let midSessionHumanToken = "";

type ProviderOptions = HocuspocusProviderConfiguration & { WebSocketPolyfill?: unknown };

function pkceChallenge(verifier: string): string {
  return createHash("sha256").update(verifier, "ascii").digest("base64url");
}

async function loadPrincipal(id: string): Promise<PrincipalRow> {
  const res = await queryFixture<PrincipalRow>(pool, "select * from principals where id = $1", [id]);
  return res.rows[0]!;
}

async function execAs<T = unknown>(
  principalId: string,
  op: string,
  input: Record<string, unknown>,
): Promise<T> {
  const principal = await loadPrincipal(principalId);
  const ctx: OpContext = {
    principal,
    credentialId: null,
    sessionId: null,
    pool,
    traceId: ulid(),
    audit: { audited: false },
  };
  return (await registry.execute(op, input, ctx)) as T;
}

async function createTestDoc(
  title: string,
  p1: string,
  p2: string,
): Promise<{ nodeId: string; blockIds: string[] }> {
  const created = await execAs<{ node: { id: string } }>(ownerId, "node.create", {
    spaceId,
    title,
    blocks: [
      { type: "heading", props: { level: 1 }, text: title },
      { type: "paragraph", text: p1 },
      { type: "paragraph", text: p2 },
    ],
  });
  const got = await execAs<{ doc: BlockTree }>(ownerId, "node.get", {
    nodeId: created.node.id,
    includeDoc: true,
  });
  return { nodeId: created.node.id, blockIds: [...got.doc.root] };
}

async function readNodeDoc(nodeId: string): Promise<BlockTree> {
  const res = await queryFixture<{ doc: BlockTree }>(pool, "select doc from nodes where id = $1", [nodeId]);
  return res.rows[0]!.doc;
}

const treeAllText = (doc: BlockTree) =>
  doc.root.map((id) => doc.blocks[id]!.content.map((n) => n.text ?? "").join("")).join("\n");

function connectCollab(nodeId: string, token: string) {
  const doc = new Y.Doc();
  let authScope: string | null = null;
  const statelessMessages: Array<Record<string, unknown>> = [];

  const options: ProviderOptions = {
    url: `ws://127.0.0.1:${port}/collab`,
    name: nodeId,
    document: doc,
    token,
    WebSocketPolyfill: WebSocket,
    onAuthenticated({ scope }) {
      authScope = scope;
    },
    onStateless({ payload }) {
      try {
        statelessMessages.push(JSON.parse(payload) as Record<string, unknown>);
      } catch {
        /* ignore */
      }
    },
  };
  const provider = new HocuspocusProvider(options);
  return {
    provider,
    doc,
    getScope: () => authScope,
    statelessMessages,
  };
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

function editParagraph(doc: Y.Doc, index: number, text: string) {
  doc.transact(() => {
    const el = doc.getXmlFragment("content").get(index) as Y.XmlElement;
    el.delete(0, el.length);
    el.insert(0, [new Y.XmlText(text)]);
  });
}

before(async () => {
  await admin.connect();
  await admin.query(`create database ${TEST_DB}`);
  await migrate(dbUrl, () => {});
  pool = new pg.Pool({ connectionString: dbUrl });

  workspaceId = ulid();
  spaceId = ulid();
  ownerId = ulid();
  agentId = ulid();
  restrictedHumanId = ulid();
  midSessionHumanId = ulid();

  ownerToken = `syno_pat_${ulid()}${ulid()}`;
  agentToken = `syno_pat_${ulid()}${ulid()}`;
  restrictedHumanToken = `syno_pat_${ulid()}${ulid()}`;
  midSessionHumanToken = `syno_pat_${ulid()}${ulid()}`;

  await queryFixture(pool, "insert into workspaces (id, slug, name) values ($1, $2, 'P0 安全测试空间')", [
    workspaceId,
    `p0-co-${workspaceId.slice(-6).toLowerCase()}`,
  ]);

  await queryFixture(
    pool,
    `insert into principals (id, workspace_id, kind, handle, display_name, status)
     values ($1, $4, 'human', 'owner', '管理员', 'active'),
            ($2, $4, 'human', 'restricted-ed', '受限编辑者', 'active'),
            ($3, $4, 'human', 'mid-ed', '会中降权编辑者', 'active')`,
    [ownerId, restrictedHumanId, midSessionHumanId, workspaceId],
  );

  await queryFixture(
    pool,
    `insert into principals (id, workspace_id, kind, handle, display_name, owner_id, agent_kind, trust_level, status)
     values ($1, $2, 'agent', 'collab-bot', '测试 Agent', $3, 'mcp-test', 0, 'active')`,
    [agentId, workspaceId, ownerId],
  );

  await queryFixture(
    pool,
    `insert into credentials (id, principal_id, kind, label, token_hash)
     values ($1, $2, 'pat', 'owner', $3),
            ($4, $5, 'pat', 'agent', $6),
            ($7, $8, 'pat', 'restricted', $9),
            ($10, $11, 'pat', 'mid-session', $12)`,
    [
      ulid(),
      ownerId,
      sha256Hex(ownerToken),
      ulid(),
      agentId,
      sha256Hex(agentToken),
      ulid(),
      restrictedHumanId,
      sha256Hex(restrictedHumanToken),
      ulid(),
      midSessionHumanId,
      sha256Hex(midSessionHumanToken),
    ],
  );

  await queryFixture(
    pool,
    "insert into spaces (id, workspace_id, name, sort_key, created_by) values ($1, $2, '协作安全区', 'a0', $3)",
    [spaceId, workspaceId, ownerId],
  );

  const grants: Array<[string, string, string]> = [
    [ownerId, "owner", `workspace:${workspaceId}`],
    [ownerId, "owner", `space:${spaceId}`],
    // 故意给 Agent 授予 space editor，验证 /collab 仍强制只读，绝不绕过提案引擎！
    [agentId, "viewer", `workspace:${workspaceId}`],
    [agentId, "editor", `space:${spaceId}`],
    [restrictedHumanId, "viewer", `workspace:${workspaceId}`],
    [restrictedHumanId, "editor", `space:${spaceId}`],
    [midSessionHumanId, "viewer", `workspace:${workspaceId}`],
    [midSessionHumanId, "editor", `space:${spaceId}`],
  ];
  for (const [pid, rel, obj] of grants) {
    await queryFixture(
      pool,
      "insert into grants (id, workspace_id, subject, relation, object, granted_by) values ($1, $2, $3, $4, $5, $6)",
      [ulid(), workspaceId, `principal:${pid}`, rel, obj, ownerId],
    );
  }

  registry = new OperationRegistry();
  const cfg: Config = {
    port: 0,
    databaseUrl: dbUrl,
    publicBaseUrl: PUBLIC_BASE,
    mcpResource: MCP_RESOURCE,
    collabPath: "/collab",
    collabDebounceMs: 80,
    collabVerbose: false,
  };
  const built = buildServer(cfg, pool, registry);
  app = built.app;
  collab = built.collab;
  await app.listen({ port: 0, host: "127.0.0.1" });
  const addr = app.server.address();
  port = typeof addr === "object" && addr ? addr.port : 0;
});

after(async () => {
  setCimdFetchDepsForTest(null);
  await app?.close();
  await pool?.end();
  await admin.query(`drop database if exists ${TEST_DB} with (force)`).catch(() => {});
  await admin.end();
});

test("P0-3.1: Agent 连接 /collab 强制 readOnly，无法通过 Yjs 篡改 nodes.doc 或污染 node_collab", async () => {
  const { nodeId } = await createTestDoc("Agent 只读测试", "原始第一段", "原始第二段");

  const agentClient = connectCollab(nodeId, agentToken);
  await waitSynced(agentClient.provider);
  await new Promise((r) => setTimeout(r, 80));

  assert.equal(agentClient.getScope(), "readonly", "即使 Agent 拥有 editor 权限，/collab 也必须强制 readonly");
  assert.ok(
    agentClient.statelessMessages.some(
      (m) => m.type === "collab-readonly" && m.reason === "agent-read-only",
    ),
    "服务端应告知 Agent 只读原因",
  );

  // Agent 仍可以只读观察正文
  const agentReadTree = yDocToTree(agentClient.doc, getSchema(), { authorFallback: agentId });
  assert.match(treeAllText(agentReadTree), /原始第一段/);

  // 尝试在客户端本地强改 Y.Doc，推送给服务端
  editParagraph(agentClient.doc, 1, "Agent 试图绕过提案的非法修改");
  await new Promise((r) => setTimeout(r, 250));
  await flushCollab({ hocuspocus: collab.hocuspocus });

  const dbText = treeAllText(await readNodeDoc(nodeId));
  assert.match(dbText, /原始第一段/);
  assert.doesNotMatch(dbText, /非法修改/);

  // node_collab 也不得被只读 Agent 写入或污染
  const store = new CollabStore(pool);
  const collabBin = await store.load(workspaceId, nodeId);
  if (collabBin) {
    const checkDoc = new Y.Doc();
    Y.applyUpdate(checkDoc, collabBin);
    const collabText = treeAllText(yDocToTree(checkDoc, getSchema(), { authorFallback: ownerId }));
    assert.doesNotMatch(collabText, /非法修改/, "node_collab 不得包含 Agent 的未授权修改");
  }

  agentClient.provider.destroy();

  // 随后人类编辑者打开同一文档，看到的仍是干净原稿
  const humanClient = connectCollab(nodeId, ownerToken);
  await waitSynced(humanClient.provider);
  const humanText = treeAllText(yDocToTree(humanClient.doc, getSchema(), { authorFallback: ownerId }));
  assert.match(humanText, /原始第一段/);
  assert.doesNotMatch(humanText, /非法修改/);
  humanClient.provider.destroy();
});

test("P0-3.2: 含 block_acl deny_write 的人类在 /collab 强制 readOnly，禁止投毒 node_collab", async () => {
  const { nodeId, blockIds } = await createTestDoc("块写保护测试", "受保护核心段落", "普通段落");
  const lockedBlockId = blockIds[1]!;

  // 管理员先建立干净的协作基线快照
  const ownerClient = connectCollab(nodeId, ownerToken);
  await waitSynced(ownerClient.provider);
  ownerClient.provider.destroy();

  // 对受限人类添加块级 deny_write
  await execAs(ownerId, "blockAcl.upsert", {
    nodeId,
    blockId: lockedBlockId,
    subject: `principal:${restrictedHumanId}`,
    effect: "deny_write",
  });

  const restrictedClient = connectCollab(nodeId, restrictedHumanToken);
  await waitSynced(restrictedClient.provider);
  await new Promise((r) => setTimeout(r, 80));

  assert.equal(restrictedClient.getScope(), "readonly", "存在 deny_write 时 /collab 必须降级为 readonly");
  assert.ok(
    restrictedClient.statelessMessages.some(
      (m) => m.type === "collab-readonly" && m.reason === "block-write-restricted",
    ),
    "服务端应告知受限编辑者 block-write-restricted 原因",
  );

  // 受限编辑者尝试篡改锁定块
  editParagraph(restrictedClient.doc, 1, "受限人类试图投毒锁定块");
  await new Promise((r) => setTimeout(r, 250));
  await flushCollab({ hocuspocus: collab.hocuspocus });

  const dbText = treeAllText(await readNodeDoc(nodeId));
  assert.match(dbText, /受保护核心段落/);
  assert.doesNotMatch(dbText, /试图投毒锁定块/);

  const store = new CollabStore(pool);
  const collabBin = await store.load(workspaceId, nodeId);
  assert.ok(collabBin);
  const checkDoc = new Y.Doc();
  Y.applyUpdate(checkDoc, collabBin);
  const collabText = treeAllText(yDocToTree(checkDoc, getSchema(), { authorFallback: ownerId }));
  assert.match(collabText, /受保护核心段落/);
  assert.doesNotMatch(collabText, /试图投毒锁定块/);

  restrictedClient.provider.destroy();
});

test("P0-3.3: Agent 不能落库；协作撤权剔除连接并回滚尚未落库的更新", async () => {
  // Part A：即使 Agent 具有编辑权限，也无法调用协作落库管线
  const { nodeId: proposalNodeId } = await createTestDoc("提案分流测试", "原稿内容", "第二段");
  const baseTree = await readNodeDoc(proposalNodeId);
  const schema = getSchema();
  const agentYDoc = treeToYDoc(baseTree, schema);
  editParagraph(agentYDoc, 1, "Agent 提议的修改内容");

  const agentPrincipal = await loadPrincipal(agentId);
  const agentCredential = (await queryFixture<{ id: string }>(pool, "select id from credentials where principal_id = $1", [agentId])).rows[0]!.id;
  await assert.rejects(persistDocument(
    { pool, registry, schema },
    { nodeId: proposalNodeId, ydoc: agentYDoc, principal: agentPrincipal, credentialId: agentCredential },
  ), /文档权限已失效/);

  // 数据库真相未被动过
  assert.match(treeAllText(await readNodeDoc(proposalNodeId)), /原稿内容/);
  assert.doesNotMatch(treeAllText(await readNodeDoc(proposalNodeId)), /Agent 提议的修改内容/);

  // Part B：会话中途施加 deny_write 导致 persistDocument 抛错时，node_collab 不被覆盖，且活体 Y.Doc 回滚并广播 persist-failed
  const { nodeId: midNodeId, blockIds } = await createTestDoc("会中降权测试", "初始第一段", "初始第二段");
  const targetBlockId = blockIds[1]!;

  const editorClient = connectCollab(midNodeId, midSessionHumanToken);
  await waitSynced(editorClient.provider);
  assert.equal(editorClient.getScope(), "read-write");

  // 1) 正常编辑并落库，形成干净的基线 nodes.doc + node_collab
  editParagraph(editorClient.doc, 1, "基线已保存段落");
  await new Promise((r) => setTimeout(r, 200));
  await flushCollab({ hocuspocus: collab.hocuspocus });
  assert.match(treeAllText(await readNodeDoc(midNodeId)), /基线已保存段落/);

  // The writer submits an update, then loses access inside the debounce window.
  const remainingClient = connectCollab(midNodeId, ownerToken);
  await waitSynced(remainingClient.provider);
  editParagraph(editorClient.doc, 1, "绝不能写进node_collab的投毒文本");
  editParagraph(remainingClient.doc, 0, "管理员独立编辑");
  const dirtyLiveDoc = collab.hocuspocus.documents.get(midNodeId)!;
  for (let i = 0; i < 40 && !(/投毒文本/.test(dirtyLiveDoc.getXmlFragment("content").toString()) && /管理员独立编辑/.test(dirtyLiveDoc.getXmlFragment("content").toString())); i++) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.match(dirtyLiveDoc.getXmlFragment("content").toString(), /投毒文本/);
  await execAs(ownerId, "blockAcl.upsert", {
    nodeId: midNodeId,
    blockId: targetBlockId,
    subject: `principal:${midSessionHumanId}`,
    effect: "deny_write",
  });
  await flushCollab({ hocuspocus: collab.hocuspocus });
  assert.equal(dirtyLiveDoc.getConnections().some((connection) => connection.context.principal.id === midSessionHumanId), false);

  // 验证 nodes.doc 保持基线
  const afterFailDb = treeAllText(await readNodeDoc(midNodeId));
  assert.match(afterFailDb, /基线已保存段落/);
  assert.match(afterFailDb, /管理员独立编辑/);
  assert.doesNotMatch(afterFailDb, /绝不能写进node_collab的投毒文本/);

  // 验证 node_collab 二进制未被投毒覆盖！
  const store = new CollabStore(pool);
  const collabBin = await store.load(workspaceId, midNodeId);
  assert.ok(collabBin);
  const decodedCollab = new Y.Doc();
  Y.applyUpdate(decodedCollab, collabBin);
  const collabText = treeAllText(yDocToTree(decodedCollab, schema, { authorFallback: ownerId }));
  assert.match(collabText, /基线已保存段落/);
  assert.match(collabText, /管理员独立编辑/);
  assert.doesNotMatch(collabText, /绝不能写进node_collab的投毒文本/);

  // 验证服务端活体 Y.Doc 已回滚，后续管理员编辑不会洗白投毒文本
  const liveDoc = collab.hocuspocus.documents.get(midNodeId);
  assert.ok(liveDoc);
  const liveText = treeAllText(yDocToTree(liveDoc, schema, { authorFallback: ownerId }));
  assert.match(liveText, /基线已保存段落/);
  assert.doesNotMatch(liveText, /绝不能写进node_collab的投毒文本/);

  editorClient.provider.destroy();
  remainingClient.provider.destroy();
});

test("Bearer session saves collaborative text after a concurrent title change", async () => {
  const { nodeId } = await createTestDoc("会话编辑", "第一段", "第二段");
  const token = `syno_ses_${ulid()}${ulid()}`;
  const credentialId = ulid();
  await queryFixture(pool, "insert into credentials (id,principal_id,kind,token_hash) values ($1,$2,'password',$1)", [credentialId, ownerId]);
  await queryFixture(pool, `insert into human_sessions (id,credential_id,principal_id,session_token_hash,expires_at)
    values ($1,$2,$3,$4,now()+interval '1 day')`, [ulid(), credentialId, ownerId, sha256Hex(token)]);
  const client = connectCollab(nodeId, token);
  try {
    await waitSynced(client.provider);
    await execAs(ownerId, "node.updateTitle", { nodeId, title: "新标题" });
    editParagraph(client.doc, 1, "正文与标题并发");
    await new Promise((resolve) => setTimeout(resolve, 150));
    await flushCollab({ hocuspocus: collab.hocuspocus });
    assert.match(treeAllText(await readNodeDoc(nodeId)), /正文与标题并发/);
    assert.equal((await queryFixture(pool, "select title from nodes where id=$1", [nodeId])).rows[0]?.title, "新标题");
  } finally {
    client.provider.destroy();
  }
});

test("P0-3.4: persistDocument 与 diffTrees 联动：仅变更 lastEdit 或 provenance（含清除）也会真实落库", async () => {
  const { nodeId, blockIds } = await createTestDoc("元数据落库测试", "带溯源段落", "对照段落");
  const targetBlockId = blockIds[1]!;
  const schema = getSchema();
  const ownerPrincipal = await loadPrincipal(ownerId);

  // 1) 从库中构造 Y.Doc，仅改写第 2 块的 lastEdit 与 provenance，不改正文
  const initialTree = await readNodeDoc(nodeId);
  const ydoc = treeToYDoc(initialTree, schema);
  ydoc.transact(() => {
    const el = ydoc.getXmlFragment("content").get(1) as Y.XmlElement;
    el.setAttribute("lastEdit", restrictedHumanId);
    // y-prosemirror 在运行时允许对象类型属性，而 Yjs 的 .d.ts 将 setAttribute 签名为 string
    (el as unknown as { setAttribute(k: string, v: unknown): void }).setAttribute("provenance", {
      source: "human",
      tool: "manual-citation",
      rationale: "人工补充证据",
    });
  });

  const ownerCredential = (await queryFixture<{ id: string }>(pool, "select id from credentials where principal_id = $1 and kind = 'pat'", [ownerId])).rows[0]!.id;
  const first = await persistDocument(
    { pool, registry, schema },
    { nodeId, ydoc, principal: ownerPrincipal, credentialId: ownerCredential, rationale: "仅更新元数据" },
  );
  assert.ok(first && first.persisted, "仅修改 lastEdit/provenance 时必须落库");
  assert.equal(first.changed, 1);

  const afterFirst = await readNodeDoc(nodeId);
  assert.equal(afterFirst.blocks[targetBlockId]!.lastEdit, restrictedHumanId);
  assert.equal(afterFirst.blocks[targetBlockId]!.provenance?.rationale, "人工补充证据");

  // 2) 再次仅清除 provenance，验证不会在 fromCollab 下被旧 provenance 覆写回来
  ydoc.transact(() => {
    const el = ydoc.getXmlFragment("content").get(1) as Y.XmlElement;
    el.removeAttribute("provenance");
  });

  const second = await persistDocument(
    { pool, registry, schema },
    { nodeId, ydoc, principal: ownerPrincipal, credentialId: ownerCredential, rationale: "清除证据来源" },
  );
  assert.ok(second && second.persisted, "清除 provenance 时也必须落库");
  const afterSecond = await readNodeDoc(nodeId);
  assert.equal(afterSecond.blocks[targetBlockId]!.provenance, undefined);
});

test("P0-5.1: CIMD 真实抓取与严格校验（拒绝不可达/伪造/错配/SSRF/超大文档；放行合法元数据并审计 /oauth/revoke）", async () => {
  let fetchCalls = 0;
  const validClientId = "https://verified-ide.example.com/.well-known/oauth-client.json";
  const validRedirect = "http://127.0.0.1:49152/oauth/cb";
  const mismatchIdClient = "https://mismatch.example.com/oauth/client.json";
  const omittedRedirectClient = "https://omit-redir.example.com/oauth/client.json";
  const oversizedClient = "https://oversized.example.com/oauth/client.json";
  const badNameClient = "https://bad-name.example.com/oauth/client.json";
  const unreachableClient = "https://down.example.com/oauth/client.json";
  const dnsRebindClient = "https://rebind-private.example.com/oauth/client.json";

  setCimdFetchDepsForTest({
    lookupHost: async (host) => {
      if (host === "rebind-private.example.com") {
        return [{ address: "10.0.12.34" }];
      }
      if (host.endsWith(".example.com")) {
        return [{ address: "93.184.216.34" }];
      }
      return [];
    },
    fetchFn: async (url) => {
      fetchCalls += 1;
      if (url === validClientId) {
        return new Response(
          JSON.stringify({
            client_id: validClientId,
            client_name: "Verified IDE Client",
            client_uri: "https://verified-ide.example.com",
            redirect_uris: [validRedirect, "https://verified-ide.example.com/callback"],
            grant_types: ["authorization_code", "refresh_token"],
            response_types: ["code"],
            token_endpoint_auth_method: "none",
          }),
          { status: 200, headers: { "content-type": "application/json; charset=utf-8" } },
        );
      }
      if (url === mismatchIdClient) {
        return new Response(
          JSON.stringify({
            client_id: "https://some-other-app.example.com/client.json",
            client_name: "Spoofed Client",
            redirect_uris: [validRedirect],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url === omittedRedirectClient) {
        return new Response(
          JSON.stringify({
            client_id: omittedRedirectClient,
            client_name: "Strict Redirect Client",
            redirect_uris: ["https://omit-redir.example.com/official-cb"],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url === oversizedClient) {
        return new Response(
          JSON.stringify({
            client_id: oversizedClient,
            client_name: "Too Big",
            redirect_uris: [validRedirect],
            padding: "x".repeat(70 * 1024),
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url === badNameClient) {
        return new Response(
          JSON.stringify({
            client_id: badNameClient,
            client_name: "A".repeat(120),
            redirect_uris: [validRedirect],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    },
  });

  try {
    // 1) SSRF 与 URL 卫生拦截：全部 fail-closed，且绝不发起 HTTP fetch！
    const ssrfAndBadUrls = [
      "http://verified-ide.example.com/.well-known/oauth-client.json", // 非 HTTPS
      "https://verified-ide.example.com/client.json#frag", // 含 fragment
      "https://user:pass@verified-ide.example.com/client.json", // 含 userinfo
      "https://127.0.0.1/client.json",
      "https://169.254.169.254/latest/meta-data/client.json",
      "https://[::1]/client.json",
      "https://10.0.0.1/client.json",
      "https://localhost/client.json",
      dnsRebindClient, // DNS 解析到私网 10.0.12.34
    ];
    for (const badUrl of ssrfAndBadUrls) {
      const res = await fetchAndVerifyCimdMetadata(badUrl, validRedirect);
      assert.equal(res, null, `应拦截非法/SSRF CIMD URL: ${badUrl}`);
    }
    assert.equal(fetchCalls, 0, "SSRF 与非法 URL 必须在发起 HTTP 抓取前直接阻断");

    const verifier = "k".repeat(52);
    const challenge = pkceChallenge(verifier);

    // 2) 元数据不可达（404）、client_id 不匹配、redirect_uri 未列入白名单、响应体 > 64KiB、client_name 越界 → 全部拒绝（400）
    for (const [cid, redir, desc] of [
      [unreachableClient, validRedirect, "不可达 404"],
      [mismatchIdClient, validRedirect, "client_id 不匹配"],
      [omittedRedirectClient, validRedirect, "redirect_uri 不在元数据白名单"],
      [oversizedClient, validRedirect, "响应体超过 64 KiB"],
      [badNameClient, validRedirect, "client_name 超长"],
    ] as const) {
      const resp = await app.inject({
        method: "GET",
        url: `/oauth/authorize?response_type=code&client_id=${encodeURIComponent(cid)}&redirect_uri=${encodeURIComponent(redir)}&code_challenge=${encodeURIComponent(challenge)}&code_challenge_method=S256&resource=${encodeURIComponent(MCP_RESOURCE)}`,
        headers: { host: "127.0.0.1:8787" },
      });
      assert.equal(resp.statusCode, 400, `CIMD 应拒绝 ${desc}`);
    }

    // 3) 合法且经校验的 CIMD 文档 → 放行，页面展示校验后的真实 client_name
    const okAuthorize = await app.inject({
      method: "GET",
      url: `/oauth/authorize?response_type=code&client_id=${encodeURIComponent(validClientId)}&redirect_uri=${encodeURIComponent(validRedirect)}&code_challenge=${encodeURIComponent(challenge)}&code_challenge_method=S256&resource=${encodeURIComponent(MCP_RESOURCE)}&state=st1`,
      headers: { host: "127.0.0.1:8787" },
    });
    assert.equal(okAuthorize.statusCode, 200);
    assert.match(okAuthorize.body, /Verified IDE Client/);

    // 已缓存的 CIMD 客户端若使用未在元数据白名单中的 redirect_uri，仍必须拒绝！
    const evilRedirOnCached = await app.inject({
      method: "GET",
      url: `/oauth/authorize?response_type=code&client_id=${encodeURIComponent(validClientId)}&redirect_uri=${encodeURIComponent("http://127.0.0.1:59999/steal")}&code_challenge=${encodeURIComponent(challenge)}&code_challenge_method=S256&resource=${encodeURIComponent(MCP_RESOURCE)}`,
      headers: { host: "127.0.0.1:8787" },
    });
    assert.equal(evilRedirOnCached.statusCode, 400, "不得绕过已校验的 CIMD redirect_uris 白名单");

    // 4) 完成授权 → 换票 → /oauth/revoke 吊销并验证审计哈希链
    const decision = await app.inject({
      method: "POST",
      url: "/oauth/authorize/decision",
      headers: {
        host: "127.0.0.1:8787",
        authorization: `Bearer ${ownerToken}`,
      },
      payload: {
        decision: "approve",
        clientId: validClientId,
        redirectUri: validRedirect,
        resource: MCP_RESOURCE,
        codeChallenge: challenge,
        codeChallengeMethod: "S256",
        installMode: "create",
        agentHandle: "verified-cimd-agent",
        agentDisplayName: "Verified CIMD Agent",
        presetRelation: "viewer",
        scopeMode: "spaces",
        spaceIds: [spaceId],
      },
    });
    assert.equal(decision.statusCode, 200);
    const code = new URL((decision.json() as { redirectTo: string }).redirectTo).searchParams.get("code")!;

    const tokRes = await app.inject({
      method: "POST",
      url: "/oauth/token",
      payload: {
        grant_type: "authorization_code",
        client_id: validClientId,
        code,
        redirect_uri: validRedirect,
        code_verifier: verifier,
        resource: MCP_RESOURCE,
      },
    });
    assert.equal(tokRes.statusCode, 200);
    const accessToken = (tokRes.json() as { access_token: string }).access_token;

    const revokeRes = await app.inject({
      method: "POST",
      url: "/oauth/revoke",
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: { token: accessToken },
    });
    assert.equal(revokeRes.statusCode, 200);
    assert.equal(await resolveBearer(pool, `Bearer ${accessToken}`, MCP_RESOURCE), null);

    // 检查审计记录与工作空间哈希链完整
    const revokeAudit = await queryFixture<{ op: string }>(
      pool,
      "select op from changes where workspace_id = $1 and op in ('oauth.token.issue', 'oauth.revoke')",
      [workspaceId],
    );
    const ops = new Set(revokeAudit.rows.map((r) => r.op));
    assert.ok(ops.has("oauth.token.issue"), "应记录 oauth.token.issue 审计");
    assert.ok(ops.has("oauth.revoke"), "应记录 oauth.revoke 审计");

    const verifiedChain = await execAs<{ ok: boolean; checked: number }>(ownerId, "change.verify", {});
    assert.equal(verifiedChain.ok, true, "审计哈希链必须保持完整");
  } finally {
    setCimdFetchDepsForTest(null);
  }
});

test("P0-5.2: DCR /oauth/register 按 IP 限流，超额突发返回 429 且不影响其他 IP", async () => {
  const floodIp = "198.51.100.42";
  const cleanIp = "198.51.100.99";

  for (let i = 0; i < 20; i++) {
    const res = await app.inject({
      method: "POST",
      url: "/oauth/register",
      remoteAddress: floodIp,
      payload: {
        client_name: `Burst Client ${i}`,
        redirect_uris: ["http://127.0.0.1:41000/cb"],
      },
    });
    assert.equal(res.statusCode, 201, `第 ${i + 1} 次注册应在限额内成功`);
  }

  const limited = await app.inject({
    method: "POST",
    url: "/oauth/register",
    remoteAddress: floodIp,
    payload: {
      client_name: "Burst Client 21",
      redirect_uris: ["http://127.0.0.1:41000/cb"],
    },
  });
  assert.equal(limited.statusCode, 429, "超过 20 次/15 分钟必须返回 429");
  assert.equal((limited.json() as { error: string }).error, "too_many_requests");
  assert.ok(Number(limited.headers["retry-after"]) >= 1, "429 响应应携带 retry-after 头");

  // 不同 IP 不受影响
  const otherIpRes = await app.inject({
    method: "POST",
    url: "/oauth/register",
    remoteAddress: cleanIp,
    payload: {
      client_name: "Independent Client",
      redirect_uris: ["http://127.0.0.1:41001/cb"],
    },
  });
  assert.equal(otherIpRes.statusCode, 201, "不同 IP 应独立计数放行");
});
