/**
 * Phase 2 Epistemic Retrieval, H1/H2 Semantic Chunking, Record Props Indexing,
 * Dependency Cascade Staleness & Context Pack Compiler 集成测试。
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
  syncPendingNodeEmbeddings,
  type EmbeddingProviderLike,
  type OpContext,
} from "@syno/operations";
import { ulid } from "@syno/shared";
import { contextPack } from "../../../packages/operations/src/epistemic.js";

const here = dirname(fileURLToPath(import.meta.url));
const envText = readFileSync(join(here, "..", "..", "..", ".env"), "utf8");
const baseDbUrl = /^DATABASE_URL=(.*)$/m.exec(envText)![1]!.trim();
const TEST_DB = `syno_test_p2_epistemic_${Date.now().toString(36)}`;
const adminUrl = baseDbUrl.replace(/\/[^/]+$/, "/postgres");
const dbUrl = baseDbUrl.replace(/\/[^/]+$/, `/${TEST_DB}`);

const admin = new pg.Client({ connectionString: adminUrl });
let pool!: pg.Pool;
let registry!: OperationRegistry;

let workspaceId = "";
let spaceAId = "";
let spaceBId = "";
let ownerId = "";
let agentId = "";

/**
 * 确定性模拟向量提供器：
 * - 维度 0：长文档深层灾备切换（位于 >6000 字符后）
 * - 维度 1：可信层级排序测试主题
 * - 维度 2：上下文打包主题
 * - 维度 3：普通/填充背景内容
 */
const mockProvider: EmbeddingProviderLike = {
  model: "mock-phase2-embed-v1",
  async embed(texts) {
    return texts.map((raw) => {
      const t = raw.toLowerCase();
      if (
        t.includes("disaster_failover_playbook") ||
        t.includes("异地双活灾备切换演练") ||
        t.includes("rto_sub_30_seconds")
      ) {
        return [1, 0, 0, 0];
      }
      if (t.includes("epistemic_rank_benchmark") || t.includes("可信度排序测试")) {
        return [0, 1, 0, 0];
      }
      if (t.includes("context_pack_topic") || t.includes("网关限流规范")) {
        return [0, 0, 1, 0];
      }
      return [0, 0, 0, 1];
    });
  },
};

async function runAs<T = unknown>(
  principalId: string,
  op: string,
  input: Record<string, unknown>,
  opts?: { embeddingProvider?: EmbeddingProviderLike | null },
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
    embeddingProvider: opts?.embeddingProvider ?? mockProvider,
  };
  return (await registry.execute(op, input, ctx)) as T;
}

before(async () => {
  await admin.connect();
  await admin.query(`create database ${TEST_DB}`);
  await migrate(dbUrl, () => {});
  pool = new pg.Pool({ connectionString: dbUrl });

  const baseReg = new OperationRegistry();
  const baseOps = baseReg.list();
  registry = baseOps.some((o) => o.name === "context.pack")
    ? baseReg
    : new OperationRegistry([...baseOps, contextPack]);

  workspaceId = ulid();
  spaceAId = ulid();
  spaceBId = ulid();
  ownerId = ulid();
  agentId = ulid();

  await queryFixture(pool, "insert into workspaces (id, slug, name) values ($1, $2, $3)", [
    workspaceId,
    `ws-p2-${workspaceId.slice(-6).toLowerCase()}`,
    "Phase 2 知识检索测试空间",
  ]);
  await queryFixture(
    pool,
    `insert into principals (id, workspace_id, kind, handle, display_name, email, agent_kind, owner_id, trust_level, status)
     values ($1, $2, 'human', 'owner', '架构负责人', 'owner@p2.test', null, null, 4, 'active'),
            ($3, $2, 'agent', 'research-bot', '研究助手', null, 'claude-code', $1, 3, 'active')`,
    [ownerId, workspaceId, agentId],
  );
  await queryFixture(
    pool,
    `insert into spaces (id, workspace_id, name, sort_key, created_by)
     values ($1, $2, '研发知识库', 'a0', $4),
            ($3, $2, '董事会机密库', 'a1', $4)`,
    [spaceAId, workspaceId, spaceBId, ownerId],
  );
  await queryFixture(
    pool,
    `insert into grants (id, workspace_id, subject, relation, object, granted_by)
     values ($1, $2, $3, 'owner', $4, $5),
            ($6, $2, $7, 'editor', $8, $5)`,
    [
      ulid(),
      workspaceId,
      `principal:${ownerId}`,
      `workspace:${workspaceId}`,
      ownerId,
      ulid(),
      `principal:${agentId}`,
      `space:${spaceAId}`,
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

test("1. 超长文档（>8,000 字多 H1/H2 章节）产出多条 node_chunks 并通过语义检索召回 6,000 字之后的深层章节", async () => {
  const fillerParaA = "基础部署说明与日常巡检常规步骤记录。".repeat(240); // 4,320 chars
  const fillerParaB = "监控指标采集与告警阈值常规配置说明。".repeat(240); // 4,320 chars
  const deepPara =
    "本章节详述核心交易链路在主数据中心整体断网时的异地双活灾备切换演练步骤，确保 RTO_SUB_30_SECONDS 指标稳定达标。";

  assert.ok(fillerParaA.length + fillerParaB.length > 8000);

  const created = await runAs<{ node: { id: string } }>(ownerId, "node.create", {
    spaceId: spaceAId,
    title: "生产平台运维大手册",
    blocks: [
      { id: "H1_DEPLOY", type: "heading", props: { level: 1 }, text: "部署与监控" },
      { id: "H2_BASE", type: "heading", props: { level: 2 }, text: "基础部署" },
      { id: "P_BASE", type: "paragraph", text: fillerParaA },
      { id: "H2_MON", type: "heading", props: { level: 2 }, text: "指标监控" },
      { id: "P_MON", type: "paragraph", text: fillerParaB },
      { id: "H1_OPS", type: "heading", props: { level: 1 }, text: "运维手册" },
      { id: "H2_DR", type: "heading", props: { level: 2 }, text: "灾备切换演练" },
      { id: "P_DR", type: "paragraph", text: deepPara },
    ],
  });
  const docId = created.node.id;

  const syncRes = await syncPendingNodeEmbeddings(pool, mockProvider, {
    workspaceId,
    nodeIds: [docId],
  });
  assert.equal(syncRes.indexed, 1);
  assert.equal(syncRes.failed, 0);

  // 验证 node_chunks 落库多块且同时维护了向后兼容的 node_embeddings
  const chunksRes = await queryFixture<{
    chunk_index: number;
    heading_path: string;
    content: string;
  }>(
    pool,
    "select chunk_index, heading_path, content from node_chunks where node_id = $1 order by chunk_index asc",
    [docId],
  );
  assert.ok(chunksRes.rows.length >= 5, `expected >= 5 chunks, got ${chunksRes.rows.length}`);
  assert.ok(
    chunksRes.rows.some(
      (r) => r.heading_path === "运维手册 > 灾备切换演练" && r.content.includes("RTO_SUB_30_SECONDS"),
    ),
    "应存在 6000 字之后的深层章节分块",
  );

  const embRes = await queryFixture<{ node_id: string }>(
    pool,
    "select node_id from node_embeddings where node_id = $1",
    [docId],
  );
  assert.equal(embRes.rows.length, 1, "应同时保留 node_embeddings 首块摘要向量保持向后兼容");

  // 使用纯语义检索（无字面关键词重叠）召回 6,000 字之后的深层章节
  const semSearch = await runAs<{
    hits: Array<{
      nodeId: string;
      snippet: string;
      matchedHeadingPath: string | null;
      matchSource?: string;
    }>;
    engine?: string;
  }>(agentId, "search", {
    query: "disaster_failover_playbook",
    spaceId: spaceAId,
    mode: "semantic",
  });
  assert.equal(semSearch.engine, "vector");
  const hit = semSearch.hits.find((h) => h.nodeId === docId);
  assert.ok(hit, "纯语义检索必须通过 node_chunks 召回超过 6000 字的深层章节");
  assert.equal(hit.matchedHeadingPath, "运维手册 > 灾备切换演练");
  assert.ok(hit.snippet.includes("异地双活灾备切换演练"), `unexpected snippet: ${hit.snippet}`);

  // 文档大幅缩短后重新索引，应清理多余的旧 chunk_index
  await runAs(ownerId, "node.setBlocks", {
    nodeId: docId,
    blocks: [{ id: "P_SHORT", type: "paragraph", text: "精简后的单段运维概要。" }],
  });
  await syncPendingNodeEmbeddings(pool, mockProvider, { workspaceId, nodeIds: [docId] });
  const shrunkChunks = await queryFixture<{ cnt: string }>(
    pool,
    "select count(*)::text as cnt from node_chunks where node_id = $1",
    [docId],
  );
  assert.equal(Number(shrunkChunks.rows[0]?.cnt), 1, "文档缩短后应自动清理多余旧分块");
});

test("2. 集合记录（record）结构化 props 属性值进入检索索引且跳过内部元信息键", async () => {
  const col = await runAs<{ node: { id: string } }>(ownerId, "node.create", {
    spaceId: spaceAId,
    type: "collection",
    title: "企业客户台账",
    props: {
      schema: {
        fields: [
          { id: "name", name: "客户名", type: "text" },
          { id: "region", name: "区域", type: "text" },
          { id: "tier", name: "级别", type: "select", options: ["战略大客户", "标准客户"] },
        ],
      },
    },
  });

  // 通过 node.create(type=record) 创建带结构化 props 的记录
  const rec = await runAs<{ node: { id: string } }>(ownerId, "node.create", {
    spaceId: spaceAId,
    parentId: col.node.id,
    type: "record",
    title: "客户记录 A",
    props: {
      region: "华东金融核心区",
      code: "CLIENT_ALPHA_9527",
      contractAmount: 880000,
      pageStyle: { fullWidth: true },
      icon: "🏢",
    },
  });

  const plainRow = await queryFixture<{ plain_text: string | null }>(
    pool,
    "select plain_text from nodes where id = $1",
    [rec.node.id],
  );
  assert.ok(plainRow.rows[0]?.plain_text?.includes("CLIENT_ALPHA_9527"));
  assert.ok(plainRow.rows[0]?.plain_text?.includes("华东金融核心区"));
  assert.ok(!plainRow.rows[0]?.plain_text?.includes("fullWidth"));

  // search 立即能按结构化 props 值查到该记录
  const found = await runAs<{
    hits: Array<{ nodeId: string; snippet: string }>;
  }>(agentId, "search", {
    query: "CLIENT_ALPHA_9527",
    spaceId: spaceAId,
    mode: "keyword",
  });
  const recHit = found.hits.find((h) => h.nodeId === rec.node.id);
  assert.ok(recHit, "search 必须能按结构化记录属性值召回记录");
  assert.ok(recHit.snippet.includes("CLIENT_ALPHA_9527"));

  // 同时验证普通 doc 通过 node.updateProps 写入的业务属性可被检索，且内部键 pageStyle 不触发误命中
  const docWithProps = await runAs<{ node: { id: string } }>(ownerId, "node.create", {
    spaceId: spaceAId,
    title: "项目立项卡",
    blocks: [{ id: "P_PROJ", type: "paragraph", text: "立项背景说明" }],
  });
  await runAs(ownerId, "node.updateProps", {
    nodeId: docWithProps.node.id,
    props: {
      projectCode: "PROJ_QUANTUM_2026",
      pageStyle: { fullWidth: true, font: "mono" },
    },
  });

  const propSearch = await runAs<{ hits: Array<{ nodeId: string }> }>(ownerId, "search", {
    query: "PROJ_QUANTUM_2026",
    spaceId: spaceAId,
    mode: "keyword",
  });
  assert.ok(propSearch.hits.some((h) => h.nodeId === docWithProps.node.id));

  const internalFp = await runAs<{ hits: Array<{ nodeId: string }> }>(ownerId, "search", {
    query: "fullWidth",
    spaceId: spaceAId,
    mode: "keyword",
  });
  assert.equal(
    internalFp.hits.some((h) => h.nodeId === docWithProps.node.id || h.nodeId === rec.node.id),
    false,
    "内部 pageStyle 键/值不得污染全文检索结果",
  );
});

test("3. Epistemic 可信层级加权排序、minTrustTier 过滤与 node.get 字段完整性", async () => {
  const sharedText = "可信度排序测试 epistemic_rank_benchmark 核心 SLA 承诺 99.99%";

  // 故意先建 verified（时间最早），后建 stale 和 agent_unreviewed（时间更新），确保排序靠可信权重而非时间
  const verifiedDoc = await runAs<{ node: { id: string } }>(ownerId, "node.create", {
    spaceId: spaceAId,
    title: "SLA 承诺规范",
    blocks: [{ id: "B_VER", type: "paragraph", text: sharedText }],
  });
  await runAs(ownerId, "node.setReviewState", {
    nodeId: verifiedDoc.node.id,
    reviewState: "verified",
  });

  const reviewedDoc = await runAs<{ node: { id: string } }>(ownerId, "node.create", {
    spaceId: spaceAId,
    title: "SLA 承诺规范",
    blocks: [{ id: "B_REV", type: "paragraph", text: sharedText }],
  });
  await runAs(ownerId, "node.setReviewState", {
    nodeId: reviewedDoc.node.id,
    reviewState: "reviewed",
  });

  const staleDoc = await runAs<{ node: { id: string } }>(ownerId, "node.create", {
    spaceId: spaceAId,
    title: "SLA 承诺规范",
    blocks: [{ id: "B_STL", type: "paragraph", text: sharedText }],
  });
  await runAs(ownerId, "node.setReviewState", {
    nodeId: staleDoc.node.id,
    reviewState: "stale",
  });

  const agentDoc = await runAs<{ node: { id: string } }>(agentId, "node.create", {
    spaceId: spaceAId,
    title: "SLA 承诺规范",
    blocks: [{ id: "B_AGT", type: "paragraph", text: sharedText }],
  });

  await syncPendingNodeEmbeddings(pool, mockProvider, {
    workspaceId,
    nodeIds: [verifiedDoc.node.id, reviewedDoc.node.id, staleDoc.node.id, agentDoc.node.id],
  });

  // 混合检索：排序必须严格满足 verified > reviewed > agent_unreviewed > stale
  const hyb = await runAs<{
    hits: Array<{
      nodeId: string;
      epistemicTier: string;
      reviewState: string;
      staleReason: string | null;
      matchedHeadingPath: string | null;
    }>;
  }>(ownerId, "search", {
    query: "epistemic_rank_benchmark",
    spaceId: spaceAId,
    mode: "hybrid",
    limit: 10,
  });

  const ids = hyb.hits.map((h) => h.nodeId);
  assert.deepEqual(ids, [
    verifiedDoc.node.id,
    reviewedDoc.node.id,
    agentDoc.node.id,
    staleDoc.node.id,
  ]);
  assert.deepEqual(
    hyb.hits.map((h) => h.epistemicTier),
    ["verified", "reviewed", "agent_unreviewed", "stale"],
  );
  assert.equal(hyb.hits[0]!.reviewState, "verified");
  assert.equal(hyb.hits[0]!.staleReason, null);

  // minTrustTier: "verified" 只返回 verified 文档
  const onlyVerified = await runAs<{ hits: Array<{ nodeId: string; epistemicTier: string }> }>(
    ownerId,
    "search",
    {
      query: "epistemic_rank_benchmark",
      spaceId: spaceAId,
      mode: "hybrid",
      minTrustTier: "verified",
    },
  );
  assert.deepEqual(
    onlyVerified.hits.map((h) => h.nodeId),
    [verifiedDoc.node.id],
  );

  // minTrustTier: "human_or_reviewed" 过滤掉 agent_unreviewed 与 stale
  const humanOrRev = await runAs<{ hits: Array<{ nodeId: string }> }>(ownerId, "search", {
    query: "epistemic_rank_benchmark",
    spaceId: spaceAId,
    mode: "hybrid",
    minTrustTier: "human_or_reviewed",
  });
  assert.deepEqual(
    humanOrRev.hits.map((h) => h.nodeId),
    [verifiedDoc.node.id, reviewedDoc.node.id],
  );

  // node.get 返回 epistemicTier / staleReason / taintedByNodeId
  const gotAgent = await runAs<{
    node: { epistemicTier: string; staleReason: string | null; taintedByNodeId: string | null };
  }>(ownerId, "node.get", { nodeId: agentDoc.node.id });
  assert.equal(gotAgent.node.epistemicTier, "agent_unreviewed");
  assert.equal(gotAgent.node.staleReason, null);
  assert.equal(gotAgent.node.taintedByNodeId, null);
});

test("4. 依赖感知级联过期（Cascade Staleness）与人工复核清除污染标记", async () => {
  const source = await runAs<{ node: { id: string } }>(ownerId, "node.create", {
    spaceId: spaceAId,
    title: "API 鉴权协议基线",
    blocks: [{ id: "SRC_B1", type: "paragraph", text: "v1 令牌有效期 24 小时" }],
  });
  await runAs(ownerId, "node.setReviewState", {
    nodeId: source.node.id,
    reviewState: "verified",
  });

  // 下游已验证文档通过内部双链（/p/<sourceId>）引用源文档
  const linkedDownstream = await runAs<{ node: { id: string } }>(ownerId, "node.create", {
    spaceId: spaceAId,
    title: "移动端登录集成指南",
    blocks: [
      {
        id: "DS_B1",
        type: "paragraph",
        content: [
          { type: "text", text: "请严格遵循 " },
          {
            type: "text",
            text: "API 鉴权协议基线",
            marks: [{ type: "link", attrs: { href: `/p/${source.node.id}` } }],
          },
          { type: "text", text: " 实现令牌刷新。" },
        ],
      },
    ],
  });
  await runAs(ownerId, "node.setReviewState", {
    nodeId: linkedDownstream.node.id,
    reviewState: "verified",
  });

  // 另一个下游已验证文档通过 block.provenance.source 引用源文档 ID
  const provDownstream = await runAs<{ node: { id: string } }>(ownerId, "node.create", {
    spaceId: spaceAId,
    title: "SDK 安全审计摘要",
    blocks: [
      {
        id: "PROV_B1",
        type: "paragraph",
        text: "基于基线推导出的安全核查清单",
        provenance: { source: `node:${source.node.id}`, rationale: "自动摘录" },
      },
    ],
  });
  await runAs(ownerId, "node.setReviewState", {
    nodeId: provDownstream.node.id,
    reviewState: "reviewed",
  });

  // 草稿下游文档同样引用源文档，但草稿不应被误标为 stale
  const draftDownstream = await runAs<{ node: { id: string } }>(ownerId, "node.create", {
    spaceId: spaceAId,
    title: "未完成草稿",
    blocks: [
      {
        id: "DR_B1",
        type: "paragraph",
        content: [
          {
            type: "text",
            text: "参考基线",
            marks: [{ type: "link", attrs: { href: `/p/${source.node.id}` } }],
          },
        ],
      },
    ],
  });

  // 修改已验证源文档正文 -> 应自动级联污染已验证/已审阅的下游文档
  await runAs(ownerId, "node.patchBlocks", {
    nodeId: source.node.id,
    patches: [{ op: "update", blockId: "SRC_B1", text: "v2 令牌有效期缩短为 2 小时" }],
  });

  const gotLinked = await runAs<{
    node: {
      reviewState: string;
      epistemicTier: string;
      staleReason: string | null;
      taintedByNodeId: string | null;
    };
  }>(ownerId, "node.get", { nodeId: linkedDownstream.node.id });
  assert.equal(gotLinked.node.reviewState, "stale");
  assert.equal(gotLinked.node.epistemicTier, "stale");
  assert.ok(gotLinked.node.staleReason?.includes("API 鉴权协议基线"));
  assert.equal(gotLinked.node.taintedByNodeId, source.node.id);

  const gotProv = await runAs<{
    node: { reviewState: string; taintedByNodeId: string | null };
  }>(ownerId, "node.get", { nodeId: provDownstream.node.id });
  assert.equal(gotProv.node.reviewState, "stale");
  assert.equal(gotProv.node.taintedByNodeId, source.node.id);

  const gotDraft = await runAs<{ node: { reviewState: string } }>(ownerId, "node.get", {
    nodeId: draftDownstream.node.id,
  });
  assert.equal(gotDraft.node.reviewState, "draft");

  // 验证 outbox_events 写入了 node.taintedStale 事件
  const outboxRes = await queryFixture<{ op: string; node_id: string }>(
    pool,
    "select op, node_id from outbox_events where workspace_id = $1 and op = 'node.taintedStale'",
    [workspaceId],
  );
  const outboxNodeIds = new Set(outboxRes.rows.map((r) => r.node_id));
  assert.ok(outboxNodeIds.has(linkedDownstream.node.id));
  assert.ok(outboxNodeIds.has(provDownstream.node.id));

  // 人类重新验证下游文档 -> 清空 staleReason 与 taintedByNodeId
  await runAs(ownerId, "node.setReviewState", {
    nodeId: linkedDownstream.node.id,
    reviewState: "verified",
  });
  const afterReverify = await runAs<{
    node: { reviewState: string; staleReason: string | null; taintedByNodeId: string | null };
  }>(ownerId, "node.get", { nodeId: linkedDownstream.node.id });
  assert.equal(afterReverify.node.reviewState, "verified");
  assert.equal(afterReverify.node.staleReason, null);
  assert.equal(afterReverify.node.taintedByNodeId, null);

  // 显式将源文档降级为 stale -> 再次级联污染已重新验证的下游文档
  await runAs(ownerId, "node.setReviewState", {
    nodeId: source.node.id,
    reviewState: "stale",
  });
  const taintedAgain = await runAs<{
    node: { reviewState: string; staleReason: string | null; taintedByNodeId: string | null };
  }>(ownerId, "node.get", { nodeId: linkedDownstream.node.id });
  assert.equal(taintedAgain.node.reviewState, "stale");
  assert.ok(taintedAgain.node.staleReason?.includes("API 鉴权协议基线"));
  assert.equal(taintedAgain.node.taintedByNodeId, source.node.id);
});

test("5. context.pack 遵守 ACL、block_acl、tokenBudget、可信度优先级并加载空间协作准则", async () => {
  // 写入 spaceA（启用 + 禁用）和 spaceB（无权空间）的协作准则
  await queryFixture(
    pool,
    `insert into space_guidelines (id, workspace_id, space_id, title, rule_text, created_by, enabled)
     values ($1, $2, $3, '术语统一规范', '所有限流指标统一以 QPS 与 P99 毫秒为单位。', $5, true),
            ($6, $2, $3, '已废弃旧规则', '这条禁用准则不应返回。', $5, false),
            ($7, $2, $4, '机密空间准则', 'SECRET_SPACE_B_GUIDELINE 不得泄露给无权 Agent。', $5, true)`,
    [ulid(), workspaceId, spaceAId, spaceBId, ownerId, ulid(), ulid()],
  );

  // 创建 1-hop 邻接文档（verified + 含 deny_read 机密块）
  const neighborVerified = await runAs<{ node: { id: string } }>(ownerId, "node.create", {
    spaceId: spaceAId,
    title: "网关限流规范（权威版）",
    blocks: [
      {
        id: "CP_VER_PUB",
        type: "paragraph",
        text: "context_pack_topic 网关限流规范：核心接口单租户默认限流 1000 QPS，突发容忍 2 倍。",
        provenance: { source: "arch-committee", rationale: "正式评审通过" },
      },
      {
        id: "CP_VER_SECRET",
        type: "paragraph",
        text: "INTERNAL_BYPASS_TOKEN_TOP_SECRET_888 绝对禁止暴露给 Agent",
      },
    ],
  });
  await runAs(ownerId, "node.setReviewState", {
    nodeId: neighborVerified.node.id,
    reviewState: "verified",
  });
  await runAs(ownerId, "blockAcl.upsert", {
    nodeId: neighborVerified.node.id,
    blockId: "CP_VER_SECRET",
    subject: "agent:*",
    effect: "deny_read",
  });

  // 无权空间 spaceB 中的同名主题文档（绝不能进入 Agent 上下文包）
  const secretSpaceDoc = await runAs<{ node: { id: string } }>(ownerId, "node.create", {
    spaceId: spaceBId,
    title: "董事会网关限流预算",
    blocks: [
      {
        id: "CP_B_SEC",
        type: "paragraph",
        text: "context_pack_topic 网关限流规范 SECRET_BOARD_BUDGET_999",
      },
    ],
  });
  await runAs(ownerId, "node.setReviewState", {
    nodeId: secretSpaceDoc.node.id,
    reviewState: "verified",
  });

  // Agent 起草的未审阅种子节点（指向 verified 邻居，且写了一段较长正文以便测试 tokenBudget 截断）
  const seedAgentDoc = await runAs<{ node: { id: string } }>(agentId, "node.create", {
    spaceId: spaceAId,
    title: "网关限流草稿提案",
    blocks: [
      {
        id: "CP_SEED_1",
        type: "paragraph",
        content: [
          { type: "text", text: "context_pack_topic 本草稿参考 " },
          {
            type: "text",
            text: "网关限流规范（权威版）",
            marks: [{ type: "link", attrs: { href: `/p/${neighborVerified.node.id}` } }],
          },
          { type: "text", text: " 拟定边缘节点限流方案。" + "补充背景分析详情。".repeat(80) },
        ],
      },
    ],
  });

  await syncPendingNodeEmbeddings(pool, mockProvider, {
    workspaceId,
    nodeIds: [neighborVerified.node.id, secretSpaceDoc.node.id, seedAgentDoc.node.id],
  });

  // 5a. 充裕预算下打包：验证 guidelines、ACL、block_acl、可信排序与 provenanceCount
  const fullPack = await runAs<{
    guidelines: Array<{ title: string; ruleText: string; spaceId: string }>;
    items: Array<{
      nodeId: string;
      title: string;
      epistemicTier: string;
      reviewState: string;
      staleReason: string | null;
      provenanceCount: number;
      content: string;
    }>;
    estimatedTokens: number;
    truncatedCount: number;
  }>(agentId, "context.pack", {
    nodeId: seedAgentDoc.node.id,
    query: "context_pack_topic",
    spaceId: spaceAId,
    tokenBudget: 4000,
    includeGuidelines: true,
  });

  assert.equal(fullPack.guidelines.length, 1);
  assert.equal(fullPack.guidelines[0]!.title, "术语统一规范");
  assert.ok(!JSON.stringify(fullPack.guidelines).includes("SECRET_SPACE_B_GUIDELINE"));

  // 无权空间文档严禁出现
  assert.ok(!fullPack.items.some((it) => it.nodeId === secretSpaceDoc.node.id));
  assert.ok(!JSON.stringify(fullPack.items).includes("SECRET_BOARD_BUDGET_999"));

  // verified 邻居必须排在 agent_unreviewed 种子节点之前
  assert.ok(fullPack.items.length >= 2);
  assert.equal(fullPack.items[0]!.nodeId, neighborVerified.node.id);
  assert.equal(fullPack.items[0]!.epistemicTier, "verified");
  assert.equal(fullPack.items[0]!.reviewState, "verified");
  assert.equal(fullPack.items[0]!.provenanceCount, 1);
  assert.ok(fullPack.items[0]!.content.includes("1000 QPS"));
  // deny_read 机密块必须被彻底脱敏
  assert.ok(!fullPack.items[0]!.content.includes("INTERNAL_BYPASS_TOKEN_TOP_SECRET_888"));

  assert.equal(fullPack.items[1]!.nodeId, seedAgentDoc.node.id);
  assert.equal(fullPack.items[1]!.epistemicTier, "agent_unreviewed");
  assert.ok(fullPack.estimatedTokens > 0 && fullPack.estimatedTokens <= 4000);
  assert.equal(fullPack.truncatedCount, 0);

  // 5b. 紧缩 tokenBudget（如 120 tokens）：验证严格控预算与截断计数
  const tightPack = await runAs<{
    guidelines: Array<{ title: string }>;
    items: Array<{ nodeId: string; content: string }>;
    estimatedTokens: number;
    truncatedCount: number;
  }>(agentId, "context.pack", {
    nodeId: seedAgentDoc.node.id,
    query: "context_pack_topic",
    spaceId: spaceAId,
    tokenBudget: 120,
    includeGuidelines: true,
  });

  assert.ok(
    tightPack.estimatedTokens <= 120,
    `estimatedTokens (${tightPack.estimatedTokens}) must not exceed tokenBudget (120)`,
  );
  assert.ok(tightPack.truncatedCount >= 1, "紧缩预算下应报告 truncatedCount >= 1");
  assert.equal(tightPack.items[0]?.nodeId, neighborVerified.node.id, "紧缩预算优先保留 verified 权威内容");

  // 5c. minTrustTier: "verified" 只打包 verified 节点
  const verifiedOnlyPack = await runAs<{
    items: Array<{ nodeId: string; epistemicTier: string }>;
  }>(agentId, "context.pack", {
    nodeId: seedAgentDoc.node.id,
    query: "context_pack_topic",
    spaceId: spaceAId,
    minTrustTier: "verified",
  });
  assert.deepEqual(
    verifiedOnlyPack.items.map((it) => it.nodeId),
    [neighborVerified.node.id],
  );
});
