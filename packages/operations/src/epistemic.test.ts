/**
 * Phase 2 Epistemic & Semantic Chunking 单元测试：
 * 1. chunkBlockTree：H1/H2 面包屑、deny_read 块剥离、1800 字滑窗 15% 重叠切分与 64 块上限
 * 2. computeEpistemicTier / epistemicWeight / meetsMinTrustTier
 * 3. recordPropsToPlainText / buildNodePlainText
 */
import test from "node:test";
import assert from "node:assert/strict";
import { normalizeTree, type BlockTree } from "@syno/blocks";
import {
  CHUNK_MAX_CHARS,
  CHUNK_OVERLAP_CHARS,
  MAX_CHUNKS_PER_DOC,
  chunkBlockTree,
} from "./embedding-indexer.js";
import {
  EPISTEMIC_TIER_WEIGHT,
  computeEpistemicTier,
  detectUnreviewedAgentBlocks,
  epistemicWeight,
  estimateTokenCount,
  meetsMinTrustTier,
} from "./epistemic.js";
import { buildNodePlainText, recordPropsToPlainText } from "./plain-text.js";

test("chunkBlockTree 按 H1/H2 切分语义块并保留实时标题面包屑前缀", () => {
  const doc: BlockTree = normalizeTree(
    [
      { id: "B0", type: "paragraph", text: "文档引言概述。" },
      { id: "H1_1", type: "heading", props: { level: 1 }, text: "架构设计" },
      { id: "H2_1", type: "heading", props: { level: 2 }, text: "权限模型" },
      { id: "P1", type: "paragraph", text: "基于 Zanzibar 关系表与物化投影实现行级鉴权。" },
      { id: "H2_2", type: "heading", props: { level: 2 }, text: "检索引擎" },
      { id: "P2", type: "paragraph", text: "采用 BM25 与向量分块 RRF 混合排序。" },
      { id: "H1_2", type: "heading", props: { level: 1 }, text: "运维指南" },
      { id: "P3", type: "paragraph", text: "每日自动备份并演练主备切换。" },
    ],
    "human-1",
  );

  const chunks = chunkBlockTree("核心技术白皮书", doc);
  assert.equal(chunks.length, 4);

  assert.equal(chunks[0]!.chunkIndex, 0);
  assert.equal(chunks[0]!.headingPath, "");
  assert.equal(chunks[0]!.content, "核心技术白皮书\n文档引言概述。");

  assert.equal(chunks[1]!.chunkIndex, 1);
  assert.equal(chunks[1]!.headingPath, "架构设计 > 权限模型");
  assert.ok(chunks[1]!.content.startsWith("核心技术白皮书 / 架构设计 > 权限模型\n"));
  assert.ok(chunks[1]!.content.includes("Zanzibar"));

  assert.equal(chunks[2]!.chunkIndex, 2);
  assert.equal(chunks[2]!.headingPath, "架构设计 > 检索引擎");
  assert.ok(chunks[2]!.content.startsWith("核心技术白皮书 / 架构设计 > 检索引擎\n"));

  // 新 H1 应清空上一章节的 H2 面包屑
  assert.equal(chunks[3]!.chunkIndex, 3);
  assert.equal(chunks[3]!.headingPath, "运维指南");
  assert.ok(chunks[3]!.content.startsWith("核心技术白皮书 / 运维指南\n"));
});

test("chunkBlockTree 在分块前剥离 deny_read 块及其子块", () => {
  const doc: BlockTree = normalizeTree(
    [
      { id: "H1", type: "heading", props: { level: 1 }, text: "对外说明" },
      { id: "PUB", type: "paragraph", text: "公开可见内容" },
      {
        id: "SEC_CONTAINER",
        type: "callout",
        text: "绝密父块 SECRET_PARENT",
        children: [{ id: "SEC_CHILD", type: "paragraph", text: "绝密子块 SECRET_CHILD" }],
      },
    ],
    "human-1",
  );

  const chunks = chunkBlockTree("协作文档", doc, new Set(["SEC_CONTAINER"]));
  const full = chunks.map((c) => c.content).join("\n");
  assert.ok(full.includes("公开可见内容"));
  assert.ok(!full.includes("SECRET_PARENT"));
  assert.ok(!full.includes("SECRET_CHILD"));
});

test("chunkBlockTree 对超长章节执行滑窗切分并保留 15% 重叠且不截断 6000 字后的深层内容", () => {
  assert.equal(CHUNK_MAX_CHARS, 1800);
  assert.equal(CHUNK_OVERLAP_CHARS, 270);

  const longSection = Array.from({ length: 120 }, (_, i) => `段落编号${String(i).padStart(3, "0")}：${"甲乙丙丁戊己庚辛壬癸".repeat(6)}。`).join("\n");
  assert.ok(longSection.length > 8000, `expected > 8000 chars, got ${longSection.length}`);

  const doc: BlockTree = normalizeTree(
    [
      { id: "H1", type: "heading", props: { level: 1 }, text: "长章节" },
      { id: "H2", type: "heading", props: { level: 2 }, text: "深层细节" },
      { id: "P_LONG", type: "paragraph", text: longSection + "\nDEEP_TAIL_MARKER_9000" },
    ],
    "human-1",
  );

  const chunks = chunkBlockTree("超长手册", doc);
  assert.ok(chunks.length >= 5, `expected >= 5 chunks, got ${chunks.length}`);
  assert.ok(chunks.length <= MAX_CHUNKS_PER_DOC);

  for (let i = 0; i < chunks.length; i++) {
    assert.equal(chunks[i]!.chunkIndex, i);
    assert.equal(chunks[i]!.headingPath, "长章节 > 深层细节");
    assert.ok(chunks[i]!.content.startsWith("超长手册 / 长章节 > 深层细节\n"));
    assert.ok(
      chunks[i]!.content.length <= CHUNK_MAX_CHARS,
      `chunk ${i} exceeded max chars: ${chunks[i]!.content.length}`,
    );
  }

  // 验证相邻滑窗块之间存在有效重叠
  const prefix = "超长手册 / 长章节 > 深层细节\n";
  const body0 = chunks[0]!.content.slice(prefix.length);
  const body1 = chunks[1]!.content.slice(prefix.length);
  const tail0 = body0.slice(-120);
  assert.ok(body1.includes(tail0), "相邻滑窗块必须保留重叠上下文");

  // 验证 6,000 字之后的末尾标记完整保留在最后的分块中
  assert.ok(
    chunks.some((c) => c.content.includes("DEEP_TAIL_MARKER_9000")),
    "超过 6000 字的深层内容不得被截断丢弃",
  );
});

test("chunkBlockTree 严格受 maxChunks 上限保护（默认 64）", () => {
  const blocks = Array.from({ length: 90 }, (_, i) => ({
    id: `H_${i}`,
    type: "heading",
    props: { level: 1 },
    text: `章节 ${i}`,
  }));
  const doc = normalizeTree(blocks, "human-1");
  const chunks = chunkBlockTree("超大目录", doc);
  assert.equal(chunks.length, MAX_CHUNKS_PER_DOC);
});

test("computeEpistemicTier、权重与 minTrustTier 过滤行为准确", () => {
  assert.equal(computeEpistemicTier({ reviewState: "verified", updatedByKind: "agent" }), "verified");
  assert.equal(computeEpistemicTier({ reviewState: "reviewed", updatedByKind: "agent" }), "reviewed");
  assert.equal(computeEpistemicTier({ reviewState: "stale", updatedByKind: "human" }), "stale");
  assert.equal(computeEpistemicTier({ reviewState: "draft", updatedByKind: "human" }), "human_draft");
  assert.equal(computeEpistemicTier({ reviewState: "draft", updatedByKind: "agent" }), "agent_unreviewed");
  assert.equal(
    computeEpistemicTier({
      reviewState: "draft",
      updatedByKind: "human",
      hasUnreviewedAgentBlocks: true,
    }),
    "agent_unreviewed",
  );

  assert.deepEqual(EPISTEMIC_TIER_WEIGHT, {
    verified: 1.35,
    reviewed: 1.15,
    human_draft: 1.0,
    agent_unreviewed: 0.72,
    stale: 0.55,
  });
  assert.ok(epistemicWeight("verified") > epistemicWeight("reviewed"));
  assert.ok(epistemicWeight("reviewed") > epistemicWeight("human_draft"));
  assert.ok(epistemicWeight("human_draft") > epistemicWeight("agent_unreviewed"));
  assert.ok(epistemicWeight("agent_unreviewed") > epistemicWeight("stale"));

  assert.equal(meetsMinTrustTier("stale", "any"), true);
  assert.equal(meetsMinTrustTier("stale", "human_or_reviewed"), false);
  assert.equal(meetsMinTrustTier("agent_unreviewed", "human_or_reviewed"), false);
  assert.equal(meetsMinTrustTier("human_draft", "human_or_reviewed"), true);
  assert.equal(meetsMinTrustTier("human_draft", "reviewed"), false);
  assert.equal(meetsMinTrustTier("reviewed", "reviewed"), true);
  assert.equal(meetsMinTrustTier("reviewed", "verified"), false);
  assert.equal(meetsMinTrustTier("verified", "verified"), true);

  const agentDoc = normalizeTree(
    [{ id: "A1", type: "paragraph", text: "Agent 起草内容", author: "agent-1" }],
    "agent-1",
  );
  assert.equal(detectUnreviewedAgentBlocks(agentDoc, new Set(["agent-1"])), true);
  assert.equal(detectUnreviewedAgentBlocks(agentDoc, new Set(["other-agent"])), false);
  assert.equal(estimateTokenCount("abcdefg"), 2);
});

test("recordPropsToPlainText 与 buildNodePlainText 精准抽取业务字段并忽略内部元信息", () => {
  const props = {
    customer: "星河金融科技",
    priority: "P0",
    budget: 250000,
    tags: ["信创", "私有化部署"],
    deadline: { start: "2026-06-01", end: "2026-06-30", includeTime: false },
    homepage: "https://star-fintech.example.com",
    stage: { label: "商务谈判", color: "purple" },
    isVip: true,
    // 以下内部键应全部跳过
    pageStyle: { fullWidth: true, font: "serif", locked: false },
    icon: "🚀",
    cover: "https://cdn.example.com/cover.png",
    coverPos: 50,
    favorite: true,
    savedViews: [{ id: "v1", name: "INTERNAL_VIEW_SHOULD_SKIP" }],
    schema: { fields: [{ id: "f1", name: "INTERNAL_SCHEMA_SHOULD_SKIP" }] },
    templates: [{ id: "t1", name: "INTERNAL_TEMPLATE_SHOULD_SKIP" }],
    _revisionLabel: "INTERNAL_REV_LABEL",
  };

  const text = recordPropsToPlainText(props);
  assert.ok(text.includes("星河金融科技"));
  assert.ok(text.includes("P0"));
  assert.ok(text.includes("250000"));
  assert.ok(text.includes("信创"));
  assert.ok(text.includes("私有化部署"));
  assert.ok(text.includes("2026-06-01"));
  assert.ok(text.includes("2026-06-30"));
  assert.ok(text.includes("https://star-fintech.example.com"));
  assert.ok(text.includes("商务谈判"));

  assert.ok(!text.includes("purple"));
  assert.ok(!text.includes("serif"));
  assert.ok(!text.includes("cover.png"));
  assert.ok(!text.includes("INTERNAL_VIEW_SHOULD_SKIP"));
  assert.ok(!text.includes("INTERNAL_SCHEMA_SHOULD_SKIP"));
  assert.ok(!text.includes("INTERNAL_TEMPLATE_SHOULD_SKIP"));
  assert.ok(!text.includes("INTERNAL_REV_LABEL"));

  // 纯内部属性返回空串
  assert.equal(recordPropsToPlainText({ icon: "📄", pageStyle: { fullWidth: true } }), "");

  // buildNodePlainText 组合正文与 props
  const doc = normalizeTree([{ id: "P1", type: "paragraph", text: "客户回访纪要" }], "human-1");
  assert.equal(buildNodePlainText(doc, { icon: "📄" }), "客户回访纪要");
  assert.equal(buildNodePlainText(doc, { customer: "星河金融科技" }), "客户回访纪要\n星河金融科技");
  assert.equal(buildNodePlainText(null, { customer: "星河金融科技" }), "星河金融科技");
  assert.equal(buildNodePlainText(null, { icon: "📄" }), null);
});

test("日记与任务系统属性不进入可检索纯文本", () => {
  for (const props of [
    { journalFolder: "root" },
    { journalFolder: "year", journalPeriod: "2026" },
    { journalFolder: "month", journalPeriod: "2026-12" },
    { journalDate: "2026-12-18", synoTaskBoard: true },
  ]) {
    assert.equal(recordPropsToPlainText(props), "");
    assert.equal(buildNodePlainText(normalizeTree([], "human-1"), props), "");
  }
});
