/**
 * Commit 7 集成回归测试：
 * 1. nodes.plain_text 在 node.create / setBlocks / patchBlocks / duplicate / restoreRevision / session.undo 全路径同步维护
 * 2. search 消除 JSON 键名误命中（如 "paragraph" / "blockId"）、支持中文分词检索、block_acl (deny_read) 脱敏及 legacy null 回退
 * 3. Agent 写入自动打标 block.provenance（source / tool / rationale），人类写入不误打标且保留未改动块原有 provenance
 * 4. change.verify（verifyAuditChain 分页校验）在正常链路与篡改场景下结果准确
 * 5. node.updateTitle / node.updateProps 事务提交后触发 onExternalMetaChange
 */
import { queryFixture } from "./test-fixtures.js";
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { migrate, type PrincipalRow } from "@syno/db";
import { OperationRegistry, syncPendingNodeEmbeddings, type OpContext } from "@syno/operations";
import type { BlockTree } from "@syno/blocks";
import { ulid } from "@syno/shared";

const here = dirname(fileURLToPath(import.meta.url));
const envText = readFileSync(join(here, "..", "..", "..", ".env"), "utf8");
const baseDbUrl = /^DATABASE_URL=(.*)$/m.exec(envText)![1]!.trim();
const TEST_DB = `syno_test_c7_${Date.now().toString(36)}`;
const adminUrl = baseDbUrl.replace(/\/[^/]+$/, "/postgres");
const dbUrl = baseDbUrl.replace(/\/[^/]+$/, `/${TEST_DB}`);

const admin = new pg.Client({ connectionString: adminUrl });
let pool: pg.Pool;
let registry: OperationRegistry;

let workspaceId: string;
let spaceId: string;
let ownerId: string;
let memberId: string;
let agentId: string;

async function runAs<T = unknown>(
  principalId: string,
  op: string,
  input: Record<string, unknown>,
  opts?: {
    embeddingProvider?: OpContext["embeddingProvider"];
    sessionId?: string | null;
    onExternalMetaChange?: (nodeId: string, editorId: string) => void;
  },
): Promise<T> {
  const p = (
    await queryFixture<PrincipalRow>(pool, "select * from principals where id = $1", [principalId])
  ).rows[0]!;
  const ctx: OpContext = {
    principal: p,
    credentialId: null,
    sessionId: opts?.sessionId ?? null,
    pool,
    traceId: ulid(),
    audit: { audited: false },
    embeddingProvider: opts?.embeddingProvider,
    onExternalMetaChange: opts?.onExternalMetaChange,
  };
  return (await registry.execute(op, input, ctx)) as T;
}

before(async () => {
  await admin.connect();
  await admin.query(`create database ${TEST_DB}`);
  await migrate(dbUrl, () => {});
  pool = new pg.Pool({ connectionString: dbUrl });
  registry = new OperationRegistry();

  workspaceId = ulid();
  spaceId = ulid();
  ownerId = ulid();
  memberId = ulid();
  agentId = ulid();

  await queryFixture(pool, "insert into workspaces (id, slug, name) values ($1, $2, $3)", [
    workspaceId,
    `ws-c7-${workspaceId.slice(-6).toLowerCase()}`,
    "Commit 7 测试空间",
  ]);
  await queryFixture(
    pool,
    `insert into principals (id, workspace_id, kind, handle, display_name, email, agent_kind, owner_id, trust_level, status)
     values ($1, $2, 'human', 'owner', '负责人', 'owner@c7.test', null, null, 4, 'active'),
            ($3, $2, 'human', 'reader', '成员', 'reader@c7.test', null, null, 0, 'active'),
            ($4, $2, 'agent', 'claude-bot', 'Claude 助手', null, 'claude-code', $1, 3, 'active')`,
    [ownerId, workspaceId, memberId, agentId],
  );
  await queryFixture(
    pool,
    `insert into spaces (id, workspace_id, name, sort_key, created_by)
     values ($1, $2, '研发知识库', 'a0', $3)`,
    [spaceId, workspaceId, ownerId],
  );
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
      `space:${spaceId}`,
      ulid(),
      `principal:${agentId}`,
    ],
  );
});

after(async () => {
  await pool.end();
  await admin.query(
    `select pg_terminate_backend(pid) from pg_stat_activity where datname = $1 and pid <> pg_backend_pid()`,
    [TEST_DB],
  );
  await admin.query(`drop database if exists ${TEST_DB}`);
  await admin.end();
});

test("1. plain_text 在 create / setBlocks / patchBlocks / duplicate / restoreRevision / session.undo 全链路保持同步", async () => {
  const created = await runAs<{ node: { id: string } }>(ownerId, "node.create", {
    spaceId,
    title: "架构演进记录",
    blocks: [{ id: "BLK_INIT", type: "paragraph", text: "初版纯文本内容" }],
  });
  const nodeId = created.node.id;

  const readPlain = async (id: string) =>
    (await queryFixture<{ plain_text: string | null }>(pool, "select plain_text from nodes where id = $1", [id]))
      .rows[0]?.plain_text ?? null;

  assert.equal(await readPlain(nodeId), "初版纯文本内容");

  // 创建修订快照以验证 restoreRevision
  const rev = await runAs<{ revision: { id: string } }>(ownerId, "node.createRevision", {
    nodeId,
    label: "初版快照",
  });

  // setBlocks 更新 plain_text
  await runAs(ownerId, "node.setBlocks", {
    nodeId,
    blocks: [{ id: "BLK_V2", type: "paragraph", text: "第二版索引性能调优" }],
  });
  assert.equal(await readPlain(nodeId), "第二版索引性能调优");

  // patchBlocks 更新 plain_text
  await runAs(ownerId, "node.patchBlocks", {
    nodeId,
    patches: [{ op: "update", blockId: "BLK_V2", text: "第三版分布式缓存策略" }],
  });
  assert.equal(await readPlain(nodeId), "第三版分布式缓存策略");

  // duplicate 继承 plain_text
  const dup = await runAs<{ node: { id: string } }>(ownerId, "node.duplicate", { nodeId });
  assert.equal(await readPlain(dup.node.id), "第三版分布式缓存策略");

  // restoreRevision 同步恢复 plain_text
  await runAs(ownerId, "node.restoreRevision", { nodeId, revisionId: rev.revision.id });
  assert.equal(await readPlain(nodeId), "初版纯文本内容");

  // session.undo 同步回滚 plain_text
  const sess = await runAs<{ session: { id: string } }>(agentId, "session.create", {
    title: "整理术语",
  });
  await runAs(
    agentId,
    "node.setBlocks",
    {
      nodeId,
      blocks: [{ id: "BLK_AGENT", type: "paragraph", text: "Agent 会话改写后的段落" }],
    },
    { sessionId: sess.session.id },
  );
  assert.equal(await readPlain(nodeId), "Agent 会话改写后的段落");

  await runAs(ownerId, "session.undo", { sessionId: sess.session.id });
  assert.equal(await readPlain(nodeId), "初版纯文本内容");
});

test("2. search 不误命中 JSON 键名，支持中文词检索、deny_read 脱敏及 legacy null 回退", async () => {
  const doc = await runAs<{ node: { id: string } }>(ownerId, "node.create", {
    spaceId,
    title: "索引排查笔记",
    blocks: [
      { id: "PUB_BLK", type: "paragraph", text: "PostgreSQL 物化纯文本检索方案与异步队列压测" },
      { id: "SEC_BLK", type: "paragraph", text: "机密薪资预算表 SECRET_SALARY_TOKEN_99" },
    ],
  });

  // 搜索 JSON 结构键名不应命中（旧版 doc::text ILIKE 会误命中所有文档）
  const fpParagraph = await runAs<{ hits: Array<{ nodeId: string }> }>(ownerId, "search", {
    query: "paragraph",
    spaceId,
  });
  assert.equal(
    fpParagraph.hits.some((h) => h.nodeId === doc.node.id),
    false,
    '不应误命中 JSON type 键名 "paragraph"',
  );

  const fpBlockId = await runAs<{ hits: Array<{ nodeId: string }> }>(ownerId, "search", {
    query: "blockId",
    spaceId,
  });
  assert.equal(
    fpBlockId.hits.some((h) => h.nodeId === doc.node.id),
    false,
    '不应误命中 JSON 键名 "blockId"',
  );

  // 中文正常检索应命中并产出片段
  const zhHits = await runAs<{ hits: Array<{ nodeId: string; blockId: string | null; snippet: string }> }>(
    ownerId,
    "search",
    { query: "物化纯文本 压测", spaceId },
  );
  const hit = zhHits.hits.find((h) => h.nodeId === doc.node.id);
  assert.ok(hit, "应命中正文中文关键词");
  assert.equal(hit.blockId, "PUB_BLK");
  assert.ok(hit.snippet.includes("物化纯文本"));

  // block_acl deny_read 生效：对普通成员隐藏 SEC_BLK 后，搜机密词不得泄露
  await runAs(ownerId, "blockAcl.upsert", {
    nodeId: doc.node.id,
    blockId: "SEC_BLK",
    subject: `principal:${memberId}`,
    effect: "deny_read",
  });
  const memberSecret = await runAs<{ hits: Array<{ nodeId: string }> }>(memberId, "search", {
    query: "SECRET_SALARY_TOKEN_99",
    spaceId,
  });
  assert.equal(memberSecret.hits.length, 0, "deny_read 块内容不得在搜索中泄露给被拒绝主体");

  // 模拟尚未回填 plain_text 的 legacy 行，依然可检索且不误命中 JSON 键名
  await queryFixture(pool, "update nodes set plain_text = null where id = $1", [doc.node.id]);
  const legacyHit = await runAs<{ hits: Array<{ nodeId: string }> }>(ownerId, "search", {
    query: "异步队列压测",
    spaceId,
  });
  assert.ok(legacyHit.hits.some((h) => h.nodeId === doc.node.id), "plain_text 为 null 时应回退并命中");
  const legacyFp = await runAs<{ hits: Array<{ nodeId: string }> }>(ownerId, "search", {
    query: "paragraph",
    spaceId,
  });
  assert.equal(
    legacyFp.hits.some((h) => h.nodeId === doc.node.id),
    false,
    "legacy 回退路径同样不得误命中 JSON 键名",
  );
});

test("3. Agent 写入自动打标 provenance，人类写入不打标且保留未改动块原有 provenance", async () => {
  const getDoc = async (nodeId: string): Promise<BlockTree> => {
    const res = await runAs<{ doc: BlockTree }>(ownerId, "node.get", { nodeId, includeDoc: true });
    return res.doc;
  };

  // 人类创建文档：无 provenance
  const humanDoc = await runAs<{ node: { id: string } }>(ownerId, "node.create", {
    spaceId,
    title: "人机共创文档",
    blocks: [{ id: "H1", type: "paragraph", text: "人类首段" }],
  });
  assert.equal((await getDoc(humanDoc.node.id)).blocks["H1"]!.provenance, undefined);

  // Agent 在会话内通过 patchBlocks 插入新块并带 rationale
  const sess = await runAs<{ session: { id: string } }>(agentId, "session.create", {
    title: "补充背景调研",
  });
  await runAs(
    agentId,
    "node.patchBlocks",
    {
      nodeId: humanDoc.node.id,
      rationale: "补充竞品对比数据",
      patches: [
        {
          op: "insert",
          parentId: null,
          afterId: "H1",
          block: { id: "A1", type: "paragraph", text: "Agent 补充的竞品分析" },
        },
      ],
    },
    { sessionId: sess.session.id },
  );
  const afterPatch = await getDoc(humanDoc.node.id);
  // 人类原块 H1 不应被篡改出 provenance
  assert.equal(afterPatch.blocks["H1"]!.provenance, undefined);
  // Agent 新增块 A1 自动带 provenance（session 来源 + node.patchBlocks 工具 + rationale）
  assert.deepEqual(afterPatch.blocks["A1"]!.provenance, {
    source: `session:${sess.session.id}`,
    tool: "node.patchBlocks",
    rationale: "补充竞品对比数据",
  });

  // Agent 无会话通过 setBlocks 仅修改 H1、不改 A1 时，A1 保留原 provenance，H1 获得 agent:<handle> 来源
  await runAs(agentId, "node.setBlocks", {
    nodeId: humanDoc.node.id,
    rationale: "润色首段表述",
    blocks: [
      { id: "H1", type: "paragraph", text: "Agent 润色后的首段" },
      { id: "A1", type: "paragraph", text: "Agent 补充的竞品分析" },
    ],
  });
  const afterSet = await getDoc(humanDoc.node.id);
  assert.deepEqual(afterSet.blocks["A1"]!.provenance, {
    source: `session:${sess.session.id}`,
    tool: "node.patchBlocks",
    rationale: "补充竞品对比数据",
  });
  assert.deepEqual(afterSet.blocks["H1"]!.provenance, {
    source: "agent:claude-bot",
    tool: "node.setBlocks",
    rationale: "润色首段表述",
  });
});

test("4. node.updateTitle 与 node.updateProps 提交后触发 onExternalMetaChange 回调", async () => {
  const created = await runAs<{ node: { id: string } }>(ownerId, "node.create", {
    spaceId,
    title: "原标题",
  });
  const events: Array<{ nodeId: string; editorId: string }> = [];
  const cb = (nodeId: string, editorId: string) => events.push({ nodeId, editorId });

  await runAs(
    agentId,
    "node.updateTitle",
    { nodeId: created.node.id, title: "Agent 改后的新标题" },
    { onExternalMetaChange: cb },
  );
  await runAs(
    agentId,
    "node.updateProps",
    { nodeId: created.node.id, props: { icon: "🤖" } },
    { onExternalMetaChange: cb },
  );

  assert.equal(events.length, 2);
  assert.deepEqual(events[0], { nodeId: created.node.id, editorId: agentId });
  assert.deepEqual(events[1], { nodeId: created.node.id, editorId: agentId });
});

test("5. change.verify 分页哈希链校验正常通过并能检出篡改", async () => {
  const okRes = await runAs<{ ok: boolean; checked: number; headHash: string | null }>(
    ownerId,
    "change.verify",
    {},
  );
  assert.equal(okRes.ok, true);
  assert.ok(okRes.checked > 0, "应至少校验到前面测试产生的多条变更记录");
  assert.ok(okRes.headHash, "应返回最新链尾哈希");

  // 篡改最早一条记录的 hash 并验证检出断裂，随后恢复以保持库干净
  const first = (
    await queryFixture<{ id: string; seq: string; hash: string }>(
      pool,
      "select id, seq, hash from changes where workspace_id = $1 order by seq asc limit 1",
      [workspaceId],
    )
  ).rows[0]!;
  await queryFixture(pool, "update changes set hash = $1 where id = $2", ["0".repeat(64), first.id]);
  try {
    const broken = await runAs<{ ok: boolean; brokenAtSeq: string | null; headHash: string | null }>(
      ownerId,
      "change.verify",
      {},
    );
    assert.equal(broken.ok, false);
    assert.equal(broken.brokenAtSeq, first.seq);
    assert.equal(broken.headHash, okRes.headHash);
  } finally {
    await queryFixture(pool, "update changes set hash = $1 where id = $2", [first.hash, first.id]);
  }
});


test("中文混合检索保留复合词和高置信度语义召回", async () => {
  async function create(title: string, text: string) {
    const { node } = await runAs<{ node: { id: string } }>(ownerId, "node.create", {
      spaceId, title, blocks: [{ type: "paragraph", text }],
    });
    return node.id;
  }

  const titleMatch = await create("长文档", "阅读与维护指南");
  const bodyMatch = await create("排版笔记", "用目录快速定位长文档内的章节。");
  const near = await create("巨篇排版", "多章节合订本的阅读导航。");
  const noise = await create("文档模板", "按团队标准选择项目标题。");
  const embeddingProvider = {
    model: "mock-cjk-recall",
    async embed(texts: string[]) {
      return texts.map((text) => {
        if (text === "长文档") return [1, 0];
        if (text.includes("巨篇排版")) return [0.8, 0.6];
        return [0.4, Math.sqrt(0.84)];
      });
    },
  };
  await syncPendingNodeEmbeddings(pool, embeddingProvider, {
    workspaceId, nodeIds: [titleMatch, bodyMatch, near, noise],
  });

  async function hits(mode: "hybrid" | "semantic", withEmbeddings: boolean, query = "长文档") {
    const result = await runAs<{ hits: Array<{ nodeId: string; matchSource: string }> }>(
      ownerId, "search", { query, spaceId, mode },
      withEmbeddings ? { embeddingProvider } : undefined,
    );
    return result.hits;
  }

  const degraded = await hits("hybrid", false);
  assert.deepEqual(new Set(degraded.map((hit) => hit.nodeId)), new Set([titleMatch, bodyMatch]));
  for (const query of ["「长文档」", "长文档！"]) {
    const punctuationHits = await hits("hybrid", false, query);
    assert.deepEqual(new Set(punctuationHits.map((hit) => hit.nodeId)), new Set([titleMatch, bodyMatch]), query);
  }
  for (const query of ["长文档，排版", "长文档 ， 排版"]) {
    assert.deepEqual((await hits("hybrid", false, query)).map((hit) => hit.nodeId), [bodyMatch], query);
  }
  const mixed = await hits("hybrid", true);
  assert.equal(mixed[0]?.nodeId, titleMatch);
  assert.deepEqual(new Set(mixed.map((hit) => hit.nodeId)), new Set([titleMatch, bodyMatch, near]));
  assert.equal(mixed.find((hit) => hit.nodeId === near)?.matchSource, "semantic");
  assert.equal(mixed.find((hit) => hit.nodeId === bodyMatch)?.matchSource, "hybrid");
  assert.ok((await hits("semantic", true)).some((hit) => hit.nodeId === noise));
});
