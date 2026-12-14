/**
 * 里程碑 N5-A 端到端集成测试：
 * 1. record 节点 Yjs 协作文档读写（含 nodes.doc 为 NULL 首次播种、H2/待办/强调块写入、
 *    持久化回 BlockTree 与审计、沿 parent_id 继承集合 ACL 拒绝无写权限者、block.search 空查询命中 record）；
 * 2. inlineDatabase 块经 node.setBlocks / node.patchBlocks 完整持久化（collectionId/viewType/linked/viewConfig 无损）；
 * 3. 公开分享页 SSR 渲染含 inlineDatabase 块的文档（范围内集合表格预览 + 范围外优雅降级）以及直接分享 record 节点（标题 + 属性 + 正文）。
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
import { OperationRegistry, type OpContext } from "@syno/operations";
import { blockText, type BlockTree } from "@syno/blocks";
import { ulid, sha256Hex } from "@syno/shared";
import { buildServer } from "./http.js";
import { flushCollab } from "./collab.js";
import type { Config } from "./config.js";

const here = dirname(fileURLToPath(import.meta.url));
const envText = readFileSync(join(here, "..", "..", "..", ".env"), "utf8");
const baseUrl = /^DATABASE_URL=(.*)$/m.exec(envText)![1]!.trim();
const TEST_DB = `syno_test_n5a_${Date.now().toString(36)}`;
const adminUrl = baseUrl.replace(/\/[^/]+$/, "/postgres");
const dbUrl = baseUrl.replace(/\/[^/]+$/, `/${TEST_DB}`);

const admin = new pg.Client({ connectionString: adminUrl });
let pool: pg.Pool;
let registry: OperationRegistry;
let app: Awaited<ReturnType<typeof buildServer>>["app"];
let collab: ReturnType<typeof buildServer>["collab"];
let port = 0;

let workspaceId = "";
let spaceId = "";
let privateSpaceId = "";
let ownerId = "";
let viewerId = "";
let ownerToken = "";
let viewerToken = "";

type ProviderOptions = HocuspocusProviderConfiguration & { WebSocketPolyfill?: unknown };

function ctxFor(principalId: string): OpContext {
  return {
    principal: {
      id: principalId,
      workspace_id: workspaceId,
      kind: "human",
      status: "active",
    } as never,
    credentialId: null,
    sessionId: null,
    pool,
    traceId: ulid(),
    audit: { audited: false },
  };
}

async function execAs<T>(principalId: string, op: string, input: unknown): Promise<T> {
  return (await registry.execute(op, input, ctxFor(principalId))) as T;
}

function connectCollab(nodeId: string, tok: string): { provider: HocuspocusProvider; doc: Y.Doc } {
  const doc = new Y.Doc();
  const options: ProviderOptions = {
    url: `ws://127.0.0.1:${port}/collab`,
    name: nodeId,
    document: doc,
    token: tok,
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
    provider.on("authenticationFailed", (data: { reason: string }) => {
      clearTimeout(timer);
      reject(new Error(`鉴权失败: ${data.reason}`));
    });
  });
}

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

before(async () => {
  await admin.connect();
  await admin.query(`create database ${TEST_DB}`);
  await migrate(dbUrl, () => {});
  pool = new pg.Pool({ connectionString: dbUrl });

  workspaceId = ulid();
  spaceId = ulid();
  privateSpaceId = ulid();
  ownerId = ulid();
  viewerId = ulid();
  ownerToken = `syno_pat_${ulid()}${ulid()}`;
  viewerToken = `syno_pat_${ulid()}${ulid()}`;

  await queryFixture(pool, "insert into workspaces (id, slug, name) values ($1,$2,'N5A 测试')", [
    workspaceId,
    `n5a-${workspaceId}`,
  ]);
  await queryFixture(
    pool,
    `insert into principals (id, workspace_id, kind, handle, display_name, status) values
      ($1,$3,'human','owner','负责人','active'),
      ($2,$3,'human','viewer','只读访客','active')`,
    [ownerId, viewerId, workspaceId],
  );
  await queryFixture(
    pool,
    `insert into credentials (id, principal_id, kind, label, token_hash) values
      ($1,$2,'pat','owner-pat',$3),
      ($4,$5,'pat','viewer-pat',$6)`,
    [ulid(), ownerId, sha256Hex(ownerToken), ulid(), viewerId, sha256Hex(viewerToken)],
  );
  await queryFixture(
    pool,
    `insert into spaces (id, workspace_id, name, sort_key, created_by) values
      ($1,$3,'公共项目空间','a0',$4),
      ($2,$3,'保密财务空间','a1',$4)`,
    [spaceId, privateSpaceId, workspaceId, ownerId],
  );

  // owner 拥有两个空间的 owner；viewer 仅有 workspace viewer（稍后在集合上单独授予 viewer）
  const grants: Array<[string, string, string]> = [
    [ownerId, "owner", `space:${spaceId}`],
    [ownerId, "owner", `space:${privateSpaceId}`],
    [ownerId, "viewer", `workspace:${workspaceId}`],
    [viewerId, "viewer", `workspace:${workspaceId}`],
  ];
  for (const [pid, rel, obj] of grants) {
    await queryFixture(
      pool,
      "insert into grants (id, workspace_id, subject, relation, object, granted_by) values ($1,$2,$3,$4,$5,$6)",
      [ulid(), workspaceId, `principal:${pid}`, rel, obj, ownerId],
    );
  }

  registry = new OperationRegistry();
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
});

after(async () => {
  await app?.close();
  await pool?.end();
  await admin.query(`drop database if exists ${TEST_DB} with (force)`).catch(() => {});
  await admin.end();
});

test("1. record 节点 Yjs 协作编辑（NULL 播种 + H2/待办/强调块落库 + 继承集合 ACL + block.search 空查询）", async () => {
  const col = await execAs<{ node: { id: string } }>(ownerId, "node.create", {
    spaceId,
    type: "collection",
    title: "迭代需求池",
  });
  const collectionId = col.node.id;

  await execAs(ownerId, "collection.updateSchema", {
    collectionId,
    fields: [
      { id: "title", name: "需求标题", type: "text" },
      { id: "priority", name: "优先级", type: "select", options: ["P0", "P1"] },
    ],
  });

  // 给 viewer 授予集合级 viewer（无写权限）
  await queryFixture(
    pool,
    "insert into grants (id, workspace_id, subject, relation, object, granted_by) values ($1,$2,$3,'viewer',$4,$5)",
    [ulid(), workspaceId, `principal:${viewerId}`, `node:${collectionId}`, ownerId],
  );

  // 创建一条初始 nodes.doc 为 NULL 的记录
  const rec = await execAs<{ record: { id: string } }>(ownerId, "record.create", {
    collectionId,
    values: { title: "N5 协作记录正文", priority: "P0" },
  });
  const recordId = rec.record.id;

  const initialRow = await queryFixture<{ doc: unknown }>(pool, "select doc from nodes where id = $1", [recordId]);
  assert.equal(initialRow.rows[0]!.doc, null, "新建无正文记录的 nodes.doc 应为 NULL");

  // 合法 editor 通过真实 Hocuspocus WebSocket 连接 record 节点
  const editorConn = connectCollab(recordId, ownerToken);
  await waitSynced(editorConn.provider);

  const frag = editorConn.doc.getXmlFragment("content");
  assert.ok(frag.length >= 1, "nodes.doc 为 NULL 时应确定性播种出至少一个空段落");

  // 写入 H2 + 待办（taskList/taskItem）+ 强调块（callout）
  editorConn.doc.transact(() => {
    frag.delete(0, frag.length);

    const h2 = new Y.XmlElement("heading");
    h2.setAttribute("level", 2 as never);
    h2.insert(0, [new Y.XmlText("实现要点")]);

    const taskList = new Y.XmlElement("taskList");
    const taskItem = new Y.XmlElement("taskItem");
    taskItem.setAttribute("checked", true as never);
    const taskPara = new Y.XmlElement("paragraph");
    taskPara.insert(0, [new Y.XmlText("放开 record 协作通道")]);
    taskItem.insert(0, [taskPara]);
    taskList.insert(0, [taskItem]);

    const callout = new Y.XmlElement("callout");
    callout.setAttribute("tone", "tip");
    callout.setAttribute("icon", "🚀");
    const calloutPara = new Y.XmlElement("paragraph");
    calloutPara.insert(0, [new Y.XmlText("记录权限自动沿 parent_id 继承集合 ACL")]);
    callout.insert(0, [calloutPara]);

    frag.insert(0, [h2, taskList, callout]);
  });

  await new Promise((r) => setTimeout(r, 300));
  await flushCollab({ hocuspocus: collab.hocuspocus });
  editorConn.provider.destroy();

  // 通过 node.get 读回完整 BlockTree
  const loaded = await execAs<{ node: { id: string; type: string }; doc: BlockTree | null; text: string }>(
    ownerId,
    "node.get",
    { nodeId: recordId, includeDoc: true },
  );
  assert.equal(loaded.node.type, "record");
  assert.ok(loaded.doc, "协作落库后 record 应有完整 BlockTree");
  const rootBlocks = loaded.doc!.root.map((id) => loaded.doc!.blocks[id]!);
  assert.deepEqual(
    rootBlocks.map((b) => b.type),
    ["heading", "taskList", "callout"],
  );
  assert.equal(rootBlocks[0]!.props["level"], 2);
  assert.equal(blockText(rootBlocks[0]!), "实现要点");

  const taskItemBlock = loaded.doc!.blocks[rootBlocks[1]!.children[0]!]!;
  assert.equal(taskItemBlock.type, "taskItem");
  assert.equal(taskItemBlock.props["checked"], true);
  assert.equal(blockText(loaded.doc!.blocks[taskItemBlock.children[0]!]!), "放开 record 协作通道");

  assert.equal(rootBlocks[2]!.props["tone"], "tip");
  assert.equal(rootBlocks[2]!.props["icon"], "🚀");
  assert.equal(
    blockText(loaded.doc!.blocks[rootBlocks[2]!.children[0]!]!),
    "记录权限自动沿 parent_id 继承集合 ACL",
  );

  // 审计表留下 node.setBlocks 记录
  const changesRes = await queryFixture<{ op: string; payload: { rationale?: string } }>(
    pool,
    "select op, payload from changes where node_id = $1 order by seq",
    [recordId],
  );
  assert.ok(
    changesRes.rows.some((r) => r.op === "node.setBlocks" && r.payload.rationale === "协作编辑"),
    "record 协作编辑必须走 OperationRegistry 并记录审计",
  );

  // viewer 仅有集合的 viewer 权限（无 editor）：可建立只读协作订阅并接收正文，但一切写操作（Yjs 增量与 REST setBlocks）均被拒绝
  const viewerRead = await execAs<{ doc: BlockTree | null }>(viewerId, "node.get", {
    nodeId: recordId,
    includeDoc: true,
  });
  assert.ok(viewerRead.doc, "继承集合 viewer 权限者应能只读查看 record 正文");

  const viewerConn = connectCollab(recordId, viewerToken);
  const viewerScope = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("viewer 只读协作握手超时")), 5000);
    let authedScope = "";
    viewerConn.provider.on("authenticated", (data: { scope: string }) => {
      authedScope = data.scope;
    });
    viewerConn.provider.on("authenticationFailed", (data: { reason: string }) => {
      clearTimeout(timer);
      reject(new Error(`viewer 只读协作不应被拒绝: ${data.reason}`));
    });
    viewerConn.provider.on("synced", () => {
      clearTimeout(timer);
      resolve(authedScope);
    });
  });
  assert.equal(viewerScope, "readonly", "viewer 连接协作通道必须被 Hocuspocus 标记为 readonly");
  assert.ok(
    viewerConn.doc.getXmlFragment("content").length >= 3,
    "viewer 只读协作应能收到完整 record 正文块",
  );

  // viewer 试图通过 Yjs 写入新段落，服务端必须忽略且绝不落库
  viewerConn.doc.transact(() => {
    const frag = viewerConn.doc.getXmlFragment("content");
    const p = new Y.XmlElement("paragraph");
    p.setAttribute("blockId", ulid());
    p.insert(0, [new Y.XmlText("未授权的只读篡改尝试")]);
    frag.insert(frag.length, [p]);
  });
  await new Promise((r) => setTimeout(r, 200));
  await flushCollab({ hocuspocus: collab.hocuspocus });
  viewerConn.provider.destroy();

  const afterViewerAttempt = await execAs<{ doc: BlockTree | null; text: string }>(
    ownerId,
    "node.get",
    { nodeId: recordId, includeDoc: true },
  );
  assert.ok(
    !afterViewerAttempt.text.includes("未授权的只读篡改尝试"),
    "只读连接的 Yjs 写入绝不能进入服务端或落库",
  );

  await assert.rejects(
    () =>
      execAs(viewerId, "node.setBlocks", {
        nodeId: recordId,
        blocks: [{ type: "paragraph", text: "越权改写" }],
      }),
    /权限|无权|forbidden/i,
  );

  // block.search 空查询分支应返回 record 节点的正文块
  const searchRes = await execAs<{ blocks: Array<{ nodeId: string; snippet: string }> }>(
    viewerId,
    "block.search",
    { query: "", spaceId, limit: 20 },
  );
  assert.ok(
    searchRes.blocks.some((b) => b.nodeId === recordId && b.snippet.includes("实现要点")),
    "block.search 空查询词应覆盖 record 节点正文",
  );
});

test("2. node.setBlocks / node.patchBlocks 完整持久化 inlineDatabase 块属性无损", async () => {
  const doc = await execAs<{ node: { id: string } }>(ownerId, "node.create", {
    spaceId,
    title: "包含内联数据库的页面",
  });
  const docId = doc.node.id;

  const col = await execAs<{ node: { id: string } }>(ownerId, "node.create", {
    parentId: docId,
    type: "collection",
    title: "子任务数据库",
  });
  const colId = col.node.id;

  const viewConfig = {
    filters: [{ field: "status", op: "eq", value: "进行中" }],
    sorts: [{ field: "priority", dir: "asc" }],
    groupBy: "owner",
  };

  await execAs(ownerId, "node.setBlocks", {
    nodeId: docId,
    blocks: [
      { type: "heading", props: { level: 2 }, text: "内嵌数据库区域" },
      {
        type: "inlineDatabase",
        props: {
          collectionId: colId,
          viewType: "kanban",
          linked: true,
          viewConfig,
        },
      },
      {
        type: "inlineDatabase",
        props: {
          collectionId: colId,
        },
      },
    ],
  });

  const got = await execAs<{ doc: BlockTree }>(ownerId, "node.get", {
    nodeId: docId,
    includeDoc: true,
  });
  assert.equal(got.doc.root.length, 3);
  const firstDb = got.doc.blocks[got.doc.root[1]!]!;
  const secondDb = got.doc.blocks[got.doc.root[2]!]!;

  assert.equal(firstDb.type, "inlineDatabase");
  assert.equal(firstDb.props["collectionId"], colId);
  assert.equal(firstDb.props["viewType"], "kanban");
  assert.equal(firstDb.props["linked"], true);
  assert.deepEqual(firstDb.props["viewConfig"], viewConfig);

  assert.equal(secondDb.type, "inlineDatabase");
  assert.equal(secondDb.props["collectionId"], colId);
  assert.equal(secondDb.props["viewType"], "table");
  assert.equal(secondDb.props["linked"], false);
  assert.equal("viewConfig" in secondDb.props, false);

  // 通过 node.patchBlocks 更新第二个 inlineDatabase 块的 viewType 与 viewConfig
  await execAs(ownerId, "node.patchBlocks", {
    nodeId: docId,
    patches: [
      {
        op: "update",
        blockId: secondDb.id,
        props: {
          collectionId: colId,
          viewType: "calendar",
          linked: false,
          viewConfig: { dateField: "deadline" },
        },
      },
    ],
  });

  const afterPatch = await execAs<{ doc: BlockTree }>(ownerId, "node.get", {
    nodeId: docId,
    includeDoc: true,
  });
  const patchedSecond = afterPatch.doc.blocks[secondDb.id]!;
  assert.equal(patchedSecond.props["viewType"], "calendar");
  assert.deepEqual(patchedSecond.props["viewConfig"], { dateField: "deadline" });
});

test("3. 公开分享页 SSR 渲染 inlineDatabase（含权限隔离降级）与直接分享 record 节点", async () => {
  // 创建公开文档及其子集合（在分享范围内）
  const hostDoc = await execAs<{ node: { id: string } }>(ownerId, "node.create", {
    spaceId,
    title: "Q4 路线图总览",
  });
  const hostDocId = hostDoc.node.id;

  const childCol = await execAs<{ node: { id: string } }>(ownerId, "node.create", {
    parentId: hostDocId,
    type: "collection",
    title: "里程碑交付表",
  });
  const childColId = childCol.node.id;

  await execAs(ownerId, "collection.updateSchema", {
    collectionId: childColId,
    fields: [
      { id: "milestone", name: "里程碑", type: "text" },
      { id: "state", name: "状态", type: "status", options: ["待开始", "进行中", "已完成"] },
    ],
  });

  const rec = await execAs<{ record: { id: string } }>(ownerId, "record.create", {
    collectionId: childColId,
    values: { milestone: "N5 内联数据库", state: "进行中" },
    bodyMarkdown: "## 交付说明\n\n支持记录正文与内联数据库嵌入。",
  });
  const recordId = rec.record.id;

  // 在保密空间创建一个不在本次分享范围内的私有集合
  const secretCol = await execAs<{ node: { id: string } }>(ownerId, "node.create", {
    spaceId: privateSpaceId,
    type: "collection",
    title: "机密薪酬账本",
  });
  await execAs(ownerId, "collection.updateSchema", {
    collectionId: secretCol.node.id,
    fields: [{ id: "item", name: "条目", type: "text" }],
  });
  await execAs(ownerId, "record.create", {
    collectionId: secretCol.node.id,
    values: { item: "绝密奖金数据" },
  });

  // 写入同时包含「范围内内联数据库」和「范围外链接数据库」的文档
  await execAs(ownerId, "node.setBlocks", {
    nodeId: hostDocId,
    blocks: [
      { type: "heading", props: { level: 1 }, text: "Q4 路线图总览" },
      {
        type: "inlineDatabase",
        props: {
          collectionId: childColId,
          viewType: "table",
          linked: false,
        },
      },
      {
        type: "inlineDatabase",
        props: {
          collectionId: secretCol.node.id,
          viewType: "list",
          linked: true,
        },
      },
    ],
  });

  const docShare = await execAs<{ share: { token: string } }>(ownerId, "share.create", {
    targetType: "node",
    targetId: hostDocId,
    includeChildren: true,
  });

  const docRes = await app.inject({ method: "GET", url: `/s/${docShare.share.token}` });
  assert.equal(docRes.statusCode, 200);
  const docHtml = docRes.body;
  assert.ok(docHtml.includes("doc-inline-db"), "应渲染内联数据库区块");
  assert.ok(docHtml.includes("里程碑交付表"), "范围内内联数据库应展示集合标题");
  assert.ok(docHtml.includes("N5 内联数据库"), "范围内内联数据库应渲染表格记录预览");
  assert.ok(docHtml.includes("doc-inline-db-muted"), "范围外链接数据库应优雅降级展示占位卡片");
  assert.ok(!docHtml.includes("机密薪酬账本"), "范围外私有数据库标题绝不能泄漏");
  assert.ok(!docHtml.includes("绝密奖金数据"), "范围外私有数据库记录绝不能泄漏");

  // 直接分享 record 节点：验证标题、结构化属性与 nodes.doc 正文完整 SSR
  const recShare = await execAs<{ share: { token: string } }>(ownerId, "share.create", {
    targetType: "node",
    targetId: recordId,
    includeChildren: false,
  });
  const recRes = await app.inject({ method: "GET", url: `/s/${recShare.share.token}` });
  assert.equal(recRes.statusCode, 200);
  const recHtml = recRes.body;
  assert.ok(recHtml.includes("N5 内联数据库"), "直接分享 record 应渲染标题");
  assert.ok(recHtml.includes("record-props-card"), "直接分享 record 应渲染属性卡片");
  assert.ok(recHtml.includes("进行中"), "直接分享 record 应渲染结构化字段值");
  assert.ok(recHtml.includes("交付说明"), "直接分享 record 应渲染 nodes.doc 正文标题");
  assert.ok(recHtml.includes("支持记录正文与内联数据库嵌入"), "直接分享 record 应渲染 nodes.doc 正文内容");
});
