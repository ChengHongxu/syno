/**
 * M4 关系物化（edges）、块级引用（((blockId)) / /p/nodeId#blockId）、同步嵌入块（embedBlock）、
 * 未创建页（uncreated -> 自动绑定）与跨空间 ACL 隔离集成测试。
 */
import { queryFixture } from "./test-fixtures.js";
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { migrate, type PrincipalRow } from "@syno/db";
import { markdownToInput, treeToMarkdown } from "@syno/editor";
import { OperationRegistry, uncreatedRefHref, type BlockTree, type OpContext } from "@syno/operations";
import { ulid } from "@syno/shared";

const here = dirname(fileURLToPath(import.meta.url));
const envText = readFileSync(join(here, "..", "..", "..", ".env"), "utf8");
const baseUrl = /^DATABASE_URL=(.*)$/m.exec(envText)![1]!.trim();
const TEST_DB = `syno_test_m4_edges_${Date.now().toString(36)}`;
const adminUrl = baseUrl.replace(/\/[^/]+$/, "/postgres");
const dbUrl = baseUrl.replace(/\/[^/]+$/, `/${TEST_DB}`);

const admin = new pg.Client({ connectionString: adminUrl });
let pool: pg.Pool;
let registry: OperationRegistry;

let workspaceId: string;
let publicSpaceId: string;
let secretSpaceId: string;
let ownerId: string;
let viewerId: string;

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

  workspaceId = ulid();
  publicSpaceId = ulid();
  secretSpaceId = ulid();
  ownerId = ulid();
  viewerId = ulid();

  await queryFixture(pool, "insert into workspaces (id, slug, name) values ($1, $2, $3)", [
    workspaceId,
    `ws-m4-edges-${workspaceId.slice(-6).toLowerCase()}`,
    "M4 关系图谱测试空间",
  ]);
  await queryFixture(
    pool,
    `insert into principals (id, workspace_id, kind, handle, display_name, status)
     values ($1, $2, 'human', 'owner', '负责人', 'active'),
            ($3, $2, 'human', 'public-reader', '公开读者', 'active')`,
    [ownerId, workspaceId, viewerId],
  );
  await queryFixture(
    pool,
    `insert into spaces (id, workspace_id, name, sort_key, created_by)
     values ($1, $3, '研发公开区', 'a0', $4),
            ($2, $3, '核心机密区', 'a1', $4)`,
    [publicSpaceId, secretSpaceId, workspaceId, ownerId],
  );
  await queryFixture(
    pool,
    `insert into grants (id, workspace_id, subject, relation, object, granted_by)
     values ($1, $2, $3, 'owner', $4, $5),
            ($6, $2, $7, 'viewer', $8, $5)`,
    [
      ulid(),
      workspaceId,
      `principal:${ownerId}`,
      `workspace:${workspaceId}`,
      ownerId,
      ulid(),
      `principal:${viewerId}`,
      `space:${publicSpaceId}`,
    ],
  );
});

after(async () => {
  await pool?.end();
  await admin.query(
    `select pg_terminate_backend(pid) from pg_stat_activity where datname = $1`,
    [TEST_DB],
  );
  await admin.query(`drop database if exists ${TEST_DB}`);
  await admin.end();
});

test("块级引用 ((blockId))、同步嵌入块、未创建页自动绑定与集合关系边物化 + 跨空间 ACL 隔离", async () => {
  const anchorBlockId = ulid();
  const secondBlockId = ulid();

  // 1. 创建源文档（含稳定块 ID）
  const srcDoc = await runAs<{ node: { id: string; title: string } }>(ownerId, "node.create", {
    spaceId: publicSpaceId,
    type: "doc",
    title: "底层共识规范",
    blocks: [
      { id: anchorBlockId, type: "paragraph", text: "所有写操作必须经过统一注册表并写入不可篡改审计链。" },
      { id: secondBlockId, type: "paragraph", text: "读查询在 SQL 层强制先行执行 ACL 过滤。" },
    ],
  });

  // 2. 创建保密空间文档，引用源文档块（验证后续公开读者反链绝对不泄漏）
  await runAs(ownerId, "node.create", {
    spaceId: secretSpaceId,
    type: "doc",
    title: "机密内审报告",
    blocks: [
      {
        type: "paragraph",
        text: `机密核查见 ((${anchorBlockId}))`,
      },
    ],
  });

  // 3. 创建公开空间总结页：同时包含
  //    - 行内块级引用链接 (/p/<nodeId>#<blockId>)
  //    - 纯文本 ((blockId)) 原生语法
  //    - 同步嵌入块 embedBlock
  //    - 未创建页链接 (/p/_uncreated?title=2027路线草案)
  const summaryDoc = await runAs<{ node: { id: string } }>(ownerId, "node.create", {
    spaceId: publicSpaceId,
    type: "doc",
    title: "架构周报总结",
    blocks: [
      {
        type: "paragraph",
        content: [
          { type: "text", text: "核心铁律参见 " },
          {
            type: "text",
            text: "((所有写操作必须经过统一注册表…))",
            marks: [{ type: "link", attrs: { href: `/p/${srcDoc.node.id}#${anchorBlockId}` } }],
          },
          { type: "text", text: ` 以及原生块引用 ((${secondBlockId}))。后续规划见 ` },
          {
            type: "text",
            text: "2027路线草案",
            marks: [{ type: "link", attrs: { href: uncreatedRefHref("2027路线草案") } }],
          },
        ],
      },
      {
        type: "embedBlock",
        props: {
          targetNodeId: srcDoc.node.id,
          targetBlockId: anchorBlockId,
        },
      },
    ],
  });

  // 4. 验证 block.search 能按关键词搜到块，且 viewer 搜不到机密空间块
  const searchBlocksViewer = await runAs<{
    blocks: Array<{ nodeId: string; blockId: string; snippet: string }>;
  }>(viewerId, "block.search", { query: "审计链" });
  assert.ok(searchBlocksViewer.blocks.some((b) => b.blockId === anchorBlockId));

  const secretSearchViewer = await runAs<{
    blocks: Array<{ nodeId: string; blockId: string; snippet: string }>;
  }>(viewerId, "block.search", { query: "机密核查" });
  assert.equal(secretSearchViewer.blocks.length, 0, "公开读者绝不能通过 block.search 看到保密空间块");

  // 5. 验证源文档的反向链接：owner 看到「架构周报总结」（block_ref + embeds）和「机密内审报告」，viewer 看不到「机密内审报告」
  const ownerBacklinks = await runAs<{
    backlinks: Array<{ sourceNodeId: string; title: string; kind: string; targetBlockId: string | null }>;
  }>(ownerId, "node.backlinks", { nodeId: srcDoc.node.id });
  assert.ok(ownerBacklinks.backlinks.some((b) => b.title === "机密内审报告" && b.kind === "block_ref"));
  assert.ok(ownerBacklinks.backlinks.some((b) => b.sourceNodeId === summaryDoc.node.id && b.kind === "block_ref" && b.targetBlockId === anchorBlockId));
  assert.ok(ownerBacklinks.backlinks.some((b) => b.sourceNodeId === summaryDoc.node.id && b.kind === "embeds" && b.targetBlockId === anchorBlockId));

  const viewerBacklinks = await runAs<{
    backlinks: Array<{ sourceNodeId: string; title: string; kind: string }>;
  }>(viewerId, "node.backlinks", { nodeId: srcDoc.node.id });
  assert.ok(
    viewerBacklinks.backlinks.every((b) => b.title !== "机密内审报告"),
    "反向链接绝不能向公开读者泄漏保密空间来源",
  );

  // 6. 验证「未创建页」物化边与创建同名页面后的自动绑定！
  const summaryEdgesBefore = await runAs<{
    edges: Array<{ direction: string; kind: string; counterpartNodeId: string | null; counterpartTitle: string }>;
  }>(viewerId, "node.edges", { nodeId: summaryDoc.node.id });
  const uncreatedEdge = summaryEdgesBefore.edges.find(
    (e) => e.direction === "outgoing" && e.kind === "uncreated" && e.counterpartTitle === "2027路线草案",
  );
  assert.ok(uncreatedEdge, "应记录未创建页出边");
  assert.equal(uncreatedEdge.counterpartNodeId, null);

  // 现在真正创建《2027路线草案》页面 —— 无需重存《架构周报总结》，它的反向链接应立即自动绑定生效！
  const roadmap2027 = await runAs<{ node: { id: string } }>(ownerId, "node.create", {
    spaceId: publicSpaceId,
    type: "doc",
    title: "2027路线草案",
  });
  const roadmapBacklinks = await runAs<{
    backlinks: Array<{ sourceNodeId: string; title: string; kind: string }>;
  }>(viewerId, "node.backlinks", { nodeId: roadmap2027.node.id });
  assert.equal(roadmapBacklinks.backlinks.length, 1);
  assert.equal(roadmapBacklinks.backlinks[0]!.sourceNodeId, summaryDoc.node.id);

  // 7. 验证集合 relation 字段物化为 rel_field 边
  const colTarget = await runAs<{ node: { id: string } }>(ownerId, "node.create", {
    spaceId: publicSpaceId,
    type: "collection",
    title: "里程碑目标库",
  });
  await runAs(ownerId, "collection.updateSchema", {
    collectionId: colTarget.node.id,
    fields: [{ id: "name", name: "名称", type: "text" }],
  });
  const targetRec = await runAs<{ record: { id: string } }>(ownerId, "record.create", {
    collectionId: colTarget.node.id,
    values: { name: "M4 图谱引擎交付" },
  });

  const colTasks = await runAs<{ node: { id: string } }>(ownerId, "node.create", {
    spaceId: publicSpaceId,
    type: "collection",
    title: "研发子项",
  });
  await runAs(ownerId, "collection.updateSchema", {
    collectionId: colTasks.node.id,
    fields: [
      { id: "name", name: "任务", type: "text" },
      { id: "milestone", name: "归属里程碑", type: "relation", relationTarget: colTarget.node.id },
    ],
  });
  const taskRec = await runAs<{ record: { id: string } }>(ownerId, "record.create", {
    collectionId: colTasks.node.id,
    values: { name: "实现 edges 物化表", milestone: [targetRec.record.id] },
  });

  const targetRecBacklinks = await runAs<{
    backlinks: Array<{ sourceNodeId: string; kind: string; fieldName: string | null }>;
  }>(viewerId, "node.backlinks", { nodeId: targetRec.record.id });
  assert.equal(targetRecBacklinks.backlinks.length, 1);
  assert.equal(targetRecBacklinks.backlinks[0]!.sourceNodeId, taskRec.record.id);
  assert.equal(targetRecBacklinks.backlinks[0]!.kind, "rel_field");
  assert.equal(targetRecBacklinks.backlinks[0]!.fieldName, "归属里程碑");

  // 8. 验证 embedBlock 的 Markdown 导出（![[p:nodeId#blockId]]）与导入还原无损
  const summaryLoaded = await runAs<{ doc: BlockTree }>(ownerId, "node.get", {
    nodeId: summaryDoc.node.id,
    includeDoc: true,
  });
  const exportedMd = treeToMarkdown(summaryLoaded.doc, { blockIds: "referenced" });
  assert.match(exportedMd, new RegExp(`!\\[\\[p:${srcDoc.node.id}#${anchorBlockId}\\]\\]`));
  const reimported = markdownToInput(exportedMd);
  assert.ok(
    reimported.some(
      (b) =>
        b.type === "embedBlock" &&
        b.props?.["targetNodeId"] === srcDoc.node.id &&
        b.props?.["targetBlockId"] === anchorBlockId,
    ),
    "Markdown 导入必须还原 embedBlock 块",
  );

  // 9. 校验审计哈希链完整性
  const verified = await runAs<{ ok: boolean }>(ownerId, "change.verify", {});
  assert.equal(verified.ok, true);
});
