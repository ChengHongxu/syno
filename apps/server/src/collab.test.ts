/**
 * 协作层端到端：真实 WebSocket、真实 Postgres、真实审计。
 * 证明「两个人同时打字 → 收敛 → 落进块树 → changes 里有记录」整条链路是通的。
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
import type { BlockTree } from "@syno/blocks";
import { OperationRegistry } from "@syno/operations";
import { ulid, sha256Hex } from "@syno/shared";
import { buildServer } from "./http.js";
import { flushCollab } from "./collab.js";
import type { Config } from "./config.js";

const here = dirname(fileURLToPath(import.meta.url));
const envText = readFileSync(join(here, "..", "..", "..", ".env"), "utf8");
const baseUrl = /^DATABASE_URL=(.*)$/m.exec(envText)![1]!.trim();
const TEST_DB = `syno_test_collab_${Date.now().toString(36)}`;
const adminUrl = baseUrl.replace(/\/[^/]+$/, "/postgres");
const dbUrl = baseUrl.replace(/\/[^/]+$/, `/${TEST_DB}`);

const admin = new pg.Client({ connectionString: adminUrl });
let pool: pg.Pool;
let app: Awaited<ReturnType<typeof buildServer>>["app"];
let port = 0;
let token = "";
let workspaceId = "";
let spaceId = "";
let principalId = "";
let nodeId = "";
let collab!: ReturnType<typeof buildServer>["collab"];

before(async () => {
  await admin.connect();
  await admin.query(`create database ${TEST_DB}`);
  await migrate(dbUrl, () => {});
  pool = new pg.Pool({ connectionString: dbUrl });

  workspaceId = ulid();
  spaceId = ulid();
  principalId = ulid();
  token = `syno_pat_${ulid()}${ulid()}`;

  await queryFixture(pool, "insert into workspaces (id, slug, name) values ($1,$2,'协作测试')", [workspaceId, `collab-${workspaceId}`]);
  await queryFixture(
    pool,
    "insert into principals (id, workspace_id, kind, handle, display_name, status) values ($1,$2,'human','a','甲','active')",
    [principalId, workspaceId],
  );
  await queryFixture(
    pool,
    "insert into credentials (id, principal_id, kind, label, token_hash) values ($1,$2,'pat','test',$3)",
    [ulid(), principalId, sha256Hex(token)],
  );
  await queryFixture(
    pool,
    "insert into spaces (id, workspace_id, name, sort_key, created_by) values ($1,$2,'协作',$3,$4)",
    [spaceId, workspaceId, "a0", principalId],
  );
  for (const [relation, object] of [["owner", `space:${spaceId}`], ["viewer", `workspace:${workspaceId}`]] as const) {
    await queryFixture(
      pool,
      "insert into grants (id, workspace_id, subject, relation, object, granted_by) values ($1,$2,$3,$4,$5,$6)",
      [ulid(), workspaceId, `principal:${principalId}`, relation, object, principalId],
    );
  }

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
  collab = built.collab;
  await app.listen({ port: 0, host: "127.0.0.1" });
  const addr = app.server.address();
  port = typeof addr === "object" && addr ? addr.port : 0;

  const created = await registry.execute(
    "node.create",
    {
      spaceId,
      title: "协作文档",
      blocks: [
        { type: "heading", props: { level: 1 }, text: "协作文档" },
        { type: "paragraph", text: "第一段" },
        { type: "paragraph", text: "第二段" },
      ],
    },
    {
      principal: { id: principalId, workspace_id: workspaceId, kind: "human", status: "active" } as never,
      credentialId: null,
      sessionId: null,
      pool,
      traceId: ulid(),
      audit: { audited: false },
    },
  );
  nodeId = (created as { node: { id: string } }).node.id;
});

after(async () => {
  await app?.close();
  await pool?.end();
  await admin.query(`drop database if exists ${TEST_DB} with (force)`).catch(() => {});
  await admin.end();
});

/**
 * WebSocketPolyfill 运行时会由 provider 透传给内部的 websocketProvider，
 * 但类型的 url 分支只声明了 url / preserveTrailingSlash —— 交叉一下补上这个键，
 * 避免为了一个纯类型缺口在调用处写 `as never`（那会把整份配置的类型检查一起关掉）。
 */
type ProviderOptions = HocuspocusProviderConfiguration & { WebSocketPolyfill?: unknown };

function connect(name = nodeId, tok = token): { provider: HocuspocusProvider; doc: Y.Doc } {
  const doc = new Y.Doc();
  // 直接给 url：provider 内部会自建 websocketProvider 并在构造末尾 attach，
  // 比手动分体构造少一个「连接早于事件注册」的竞态。
  const options: ProviderOptions = {
    url: `ws://127.0.0.1:${port}/collab`,
    name,
    document: doc,
    token: tok,
    WebSocketPolyfill: WebSocket,
  };
  return { provider: new HocuspocusProvider(options), doc };
}

function waitSynced(provider: HocuspocusProvider, ms = 5000): Promise<void> {
  return new Promise((resolve, reject) => {
    if (provider.isSynced) return resolve();
    const timer = setTimeout(() => reject(new Error("等待同步超时")), ms);
    provider.on("synced", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

async function nodeDoc(): Promise<BlockTree> {
  const res = await queryFixture<{ doc: BlockTree }>(
    pool,
    "select doc from nodes where id = $1",
    [nodeId],
  );
  return res.rows[0]!.doc;
}

const allText = (doc: Awaited<ReturnType<typeof nodeDoc>>) =>
  doc.root.map((id) => doc.blocks[id]!.content.map((n) => n.text ?? "").join("")).join("\n");

test("两个客户端并发编辑不同段落 → 收敛、落库、审计有记录", async () => {
  const revision = async () => Number((await queryFixture<{ revision: string }>(
    pool,
    "select revision from nodes where id = $1", [nodeId])).rows[0]!.revision);
  const beforeRevision = await revision();
  const a = connect();
  const b = connect();
  await Promise.all([waitSynced(a.provider), waitSynced(b.provider)]);

  // 甲乙各改一段：按下标定位 XML 节点（顺序与块树 root 一致）
  const edit = (doc: Y.Doc, index: number, text: string) => {
    doc.transact(() => {
      const el = doc.getXmlFragment("content").get(index) as Y.XmlElement;
      el.delete(0, el.length);
      el.insert(0, [new Y.XmlText(text)]);
    });
  };
  edit(a.doc, 1, "甲写的第一段");
  edit(b.doc, 2, "乙写的第二段");

  await new Promise((r) => setTimeout(r, 400)); // 让更新在两端之间往返
  await flushCollab({ hocuspocus: collab.hocuspocus });

  assert.ok(await revision() > beforeRevision, "Collaboration persistence increments the node revision");
  const text = allText(await nodeDoc());
  assert.match(text, /甲写的第一段/);
  assert.match(text, /乙写的第二段/);

  const changes = await queryFixture<{ op: string; payload: { rationale?: string } }>(
    pool,
    "select op, payload from changes where node_id = $1 order by seq",
    [nodeId],
  );
  const collabWrites = changes.rows.filter((r) => r.op === "node.setBlocks" && r.payload.rationale === "协作编辑");
  assert.ok(collabWrites.length >= 1, "协作编辑必须经过注册表，留下 node.setBlocks 审计");

  a.provider.destroy();
  b.provider.destroy();
});

/**
 * Hocuspocus 的 hooks() 在 hook 抛错时会 console.error(`[onLoadDocument]`, err)。
 * 「没权限」用例里这条是预期输出，吞掉它，免得整段测试输出看起来像失败。
 * 只过滤这一个前缀，其余错误照常打印 —— 静默整个 console.error 会掩盖真问题。
 */
async function muteHookErrors<T>(run: () => Promise<T>): Promise<T> {
  const original = console.error;
  console.error = (...args: unknown[]) => {
    if (typeof args[0] === "string" && args[0].startsWith("[onLoadDocument]")) return;
    original(...args);
  };
  try {
    return await run();
  } finally {
    console.error = original;
  }
}

test("没有写权限的 token 连不上", async () => {
  const otherId = ulid();
  const otherToken = `syno_pat_${ulid()}${ulid()}`;
  await queryFixture(
    pool,
    "insert into principals (id, workspace_id, kind, handle, display_name, status) values ($1,$2,'human','b','乙','active')",
    [otherId, workspaceId],
  );
  await queryFixture(
    pool,
    "insert into credentials (id, principal_id, kind, label, token_hash) values ($1,$2,'pat','test',$3)",
    [ulid(), otherId, sha256Hex(otherToken)],
  );

  const doc = new Y.Doc();
  const options: ProviderOptions = {
    url: `ws://127.0.0.1:${port}/collab`,
    name: nodeId,
    document: doc,
    token: otherToken,
    WebSocketPolyfill: WebSocket,
  };
  const provider = new HocuspocusProvider(options);
  const failed = await muteHookErrors(() => new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("应被拒绝却一直挂着")), 5000);
    provider.on("authenticationFailed", (data: { reason: string }) => {
      clearTimeout(timer);
      resolve(data.reason);
    });
    provider.on("synced", () => {
      clearTimeout(timer);
      reject(new Error("无权限主体不应同步成功"));
    });
  }));
  assert.equal(failed, "syno:acl-denied");
  provider.destroy();
});

test("协作握手区分凭据失效与文档加载错误", async () => {
  const collectionId = ulid();
  await queryFixture(
    pool,
    `insert into nodes (id, workspace_id, space_id, type, title, sort_key, created_by, updated_by)
     values ($1,$2,$3,'collection','协作测试集合','a1',$4,$4)`,
    [collectionId, workspaceId, spaceId, principalId],
  );

  for (const [name, credential, expectedReason] of [
    [nodeId, `syno_pat_${ulid()}${ulid()}`, "syno:auth-denied"],
    [collectionId, token, "syno:doc-load-error"],
  ] as const) {
    const client = connect(name, credential);
    try {
      const reason = await muteHookErrors(() => new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("未收到协作拒绝原因")), 5000);
        client.provider.on("authenticationFailed", (event: { reason: string }) => {
          clearTimeout(timer);
          resolve(event.reason);
        });
      }));
      assert.equal(reason, expectedReason);
    } finally {
      client.provider.destroy();
      client.doc.destroy();
    }
  }
});

test("syncExternalDoc 增量合并：不覆写未改动块且通知在线连接", async () => {
  const client = connect();
  await waitSynced(client.provider);

  const before = await nodeDoc();
  const [headId, p1Id, p2Id] = before.root;
  assert.ok(headId && p1Id && p2Id);

  // 外部（模拟 MCP/REST）仅改写 p2 并新增末尾块，同时保留 p1 原样
  const externalTree: BlockTree = {
    version: 1,
    root: [headId, p1Id, p2Id, "01EXTBLK000000000000000001"],
    blocks: {
      ...before.blocks,
      [p2Id]: {
        ...before.blocks[p2Id]!,
        content: [{ type: "text", text: "外部增量改写的第二段" }],
      },
      "01EXTBLK000000000000000001": {
        id: "01EXTBLK000000000000000001",
        type: "paragraph",
        content: [{ type: "text", text: "外部追加块" }],
        props: {},
        author: principalId,
        lastEdit: principalId,
        children: [],
      },
    },
  };

  const notified = new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), 3000);
    client.provider.on("stateless", ({ payload }: { payload: string }) => {
      try {
        const msg = JSON.parse(payload) as { type?: string };
        if (msg.type === "external-doc-updated") {
          clearTimeout(timer);
          resolve(true);
        }
      } catch {}
    });
  });

  await queryFixture(pool, "update nodes set doc = $2::jsonb, updated_at = clock_timestamp() where id = $1", [
    nodeId,
    JSON.stringify(externalTree),
  ]);
  await collab.syncExternalDoc(workspaceId, nodeId, externalTree, principalId);
  assert.equal(await notified, true, "在线连接应收到 external-doc-updated 通知");

  await new Promise((r) => setTimeout(r, 150));
  const clientFrag = client.doc.getXmlFragment("content");
  assert.equal(clientFrag.length, 4);
  assert.equal((clientFrag.get(1) as Y.XmlElement).getAttribute("blockId"), p1Id);
  assert.equal((clientFrag.get(3) as Y.XmlElement).getAttribute("blockId"), "01EXTBLK000000000000000001");
  client.provider.destroy();
});
