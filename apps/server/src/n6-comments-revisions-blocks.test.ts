/**
 * 里程碑 N6-A 端到端集成测试：
 * 1. 评论全链路与 RBAC（创建页面级/块级评论、线程回复、拒绝三层嵌套、解决/重开、状态与块过滤、
 *    viewer 拒绝写、非作者 commenter 拒绝删他人评论、作者与 editor/owner 可软删并连带隐藏回复）；
 * 2. 页面历史版本全链路（编辑自动快照与首版基线保护、手动快照、列表与详情、恢复前自动留 pre_restore 快照、
 *    恢复后标题与块树还原并生成 restore 快照、viewer 只读限制）；
 * 3. N6 新增块与标记（columnList/column/mathBlock/inlineMath/bookmark/fileBlock/subpage/toggle(level)/comment mark）
 *    经 node.setBlocks 持久化与公开分享页 GET /s/:token SSR 200 渲染验证；
 * 4. GET /api/bookmark-meta 鉴权与 SSRF 安全降级（私网/回环/云元数据地址返回 HTTP 200 + fetched: false）。
 */
import { queryFixture } from "./test-fixtures.js";
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { migrate } from "@syno/db";
import {
  OperationRegistry,
  type OpContext,
  type CommentView,
  type RevisionSummaryView,
  type RevisionDetailView,
} from "@syno/operations";
import { blockText, type BlockTree } from "@syno/blocks";
import { ulid, sha256Hex } from "@syno/shared";
import { buildServer } from "./http.js";
import type { Config } from "./config.js";

const here = dirname(fileURLToPath(import.meta.url));
const envText = readFileSync(join(here, "..", "..", "..", ".env"), "utf8");
const baseUrl = /^DATABASE_URL=(.*)$/m.exec(envText)![1]!.trim();
const TEST_DB = `syno_test_n6a_${Date.now().toString(36)}`;
const adminUrl = baseUrl.replace(/\/[^/]+$/, "/postgres");
const dbUrl = baseUrl.replace(/\/[^/]+$/, `/${TEST_DB}`);

const admin = new pg.Client({ connectionString: adminUrl });
let pool: pg.Pool;
let registry: OperationRegistry;
let app: Awaited<ReturnType<typeof buildServer>>["app"];
let baseHttpUrl = "";

let workspaceId = "";
let spaceId = "";
let ownerId = "";
let commenter1Id = "";
let commenter2Id = "";
let viewerId = "";
let ownerToken = "";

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

before(async () => {
  await admin.connect();
  await admin.query(`create database ${TEST_DB}`);
  await migrate(dbUrl, () => {});
  pool = new pg.Pool({ connectionString: dbUrl });

  workspaceId = ulid();
  spaceId = ulid();
  ownerId = ulid();
  commenter1Id = ulid();
  commenter2Id = ulid();
  viewerId = ulid();
  ownerToken = `syno_pat_${ulid()}${ulid()}`;

  await queryFixture(pool, "insert into workspaces (id, slug, name) values ($1,$2,'N6A 测试')", [
    workspaceId,
    `n6a-${workspaceId}`,
  ]);
  await queryFixture(
    pool,
    `insert into principals (id, workspace_id, kind, handle, display_name, status) values
      ($1,$5,'human','owner','空间管理员','active'),
      ($2,$5,'human','commenter1','评论者甲','active'),
      ($3,$5,'human','commenter2','评论者乙','active'),
      ($4,$5,'human','viewer','只读访客','active')`,
    [ownerId, commenter1Id, commenter2Id, viewerId, workspaceId],
  );
  await queryFixture(
    pool,
    `insert into credentials (id, principal_id, kind, label, token_hash) values ($1,$2,'pat','owner-pat',$3)`,
    [ulid(), ownerId, sha256Hex(ownerToken)],
  );
  await queryFixture(
    pool,
    `insert into spaces (id, workspace_id, name, sort_key, created_by) values ($1,$2,'研发文档空间','a0',$3)`,
    [spaceId, workspaceId, ownerId],
  );

  const grants: Array<[string, string, string]> = [
    [ownerId, "owner", `space:${spaceId}`],
    [ownerId, "owner", `workspace:${workspaceId}`],
    [commenter1Id, "commenter", `space:${spaceId}`],
    [commenter1Id, "viewer", `workspace:${workspaceId}`],
    [commenter2Id, "commenter", `space:${spaceId}`],
    [commenter2Id, "viewer", `workspace:${workspaceId}`],
    [viewerId, "viewer", `space:${spaceId}`],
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
  await app.listen({ port: 0, host: "127.0.0.1" });
  const addr = app.server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  baseHttpUrl = `http://127.0.0.1:${port}`;
});

after(async () => {
  await app?.close();
  await pool?.end();
  await admin.query(`drop database if exists ${TEST_DB} with (force)`).catch(() => {});
  await admin.end();
});

test("1. 评论全链路与 RBAC（创建、回复、过滤、解决/重开、权限拦截与级联软删）", async () => {
  const created = await execAs<{ node: { id: string } }>(ownerId, "node.create", {
    spaceId,
    type: "doc",
    title: "N6 评论评审文档",
  });
  const nodeId = created.node.id;

  // viewer 无法创建评论
  await assert.rejects(
    () => execAs(viewerId, "comment.create", { nodeId, body: "无权评论" }),
    (err: { code?: string }) => err.code === "forbidden",
  );

  // commenter1 创建页面级根评论
  const c1 = await execAs<{ comment: CommentView }>(commenter1Id, "comment.create", {
    nodeId,
    body: "整体方案很清晰，建议补充边界条件。",
  });
  assert.equal(c1.comment.authorName, "评论者甲");
  assert.equal(c1.comment.status, "open");
  assert.equal(c1.comment.parentId, null);

  // commenter2 创建块级/行内锚定评论
  const targetBlockId = ulid();
  const c2 = await execAs<{ comment: CommentView }>(commenter2Id, "comment.create", {
    nodeId,
    blockId: targetBlockId,
    quote: "核心接口超时 3.5s",
    body: "这里超时时间是否支持配置？",
  });
  assert.equal(c2.comment.blockId, targetBlockId);
  assert.equal(c2.comment.quote, "核心接口超时 3.5s");

  // commenter1 回复 c2，自动继承 blockId
  const reply1 = await execAs<{ comment: CommentView }>(commenter1Id, "comment.create", {
    nodeId,
    parentId: c2.comment.id,
    body: "可以，先默认 3.5s 兜底。",
  });
  assert.equal(reply1.comment.parentId, c2.comment.id);
  assert.equal(reply1.comment.blockId, targetBlockId);

  // 禁止超过两级嵌套回复
  await assert.rejects(
    () =>
      execAs(commenter2Id, "comment.create", {
        nodeId,
        parentId: reply1.comment.id,
        body: "三层嵌套应被拒绝",
      }),
    (err: { code?: string }) => err.code === "bad_request",
  );

  // viewer 可列出全部评论及按 blockId 过滤
  const allList = await execAs<{ comments: CommentView[] }>(viewerId, "comment.list", { nodeId });
  assert.equal(allList.comments.length, 3);
  const blockList = await execAs<{ comments: CommentView[] }>(viewerId, "comment.list", {
    nodeId,
    blockId: targetBlockId,
  });
  assert.equal(blockList.comments.length, 2);

  // viewer 不能解决评论
  await assert.rejects(
    () => execAs(viewerId, "comment.resolve", { nodeId, commentId: c2.comment.id, resolved: true }),
    (err: { code?: string }) => err.code === "forbidden",
  );

  // commenter1 解决 c2 线程，按 status=resolved 过滤应包含根评论及其回复
  const resolved = await execAs<{ comment: CommentView }>(commenter1Id, "comment.resolve", {
    nodeId,
    commentId: c2.comment.id,
    resolved: true,
  });
  assert.equal(resolved.comment.status, "resolved");
  assert.equal(resolved.comment.resolvedBy, commenter1Id);
  assert.equal(resolved.comment.resolvedByName, "评论者甲");
  assert.ok(resolved.comment.resolvedAt);

  const resolvedList = await execAs<{ comments: CommentView[] }>(viewerId, "comment.list", {
    nodeId,
    status: "resolved",
  });
  assert.deepEqual(
    resolvedList.comments.map((c) => c.id),
    [c2.comment.id, reply1.comment.id],
  );

  // 重新打开 c2
  const reopened = await execAs<{ comment: CommentView }>(commenter2Id, "comment.resolve", {
    nodeId,
    commentId: c2.comment.id,
    resolved: false,
  });
  assert.equal(reopened.comment.status, "open");
  assert.equal(reopened.comment.resolvedBy, null);

  // commenter1 不能删除 commenter2 的评论（非作者且非 editor）
  await assert.rejects(
    () => execAs(commenter1Id, "comment.delete", { nodeId, commentId: c2.comment.id }),
    (err: { code?: string }) => err.code === "forbidden",
  );

  // commenter1 可以删除自己的评论 c1
  const delOwn = await execAs<{ deleted: boolean }>(commenter1Id, "comment.delete", {
    nodeId,
    commentId: c1.comment.id,
  });
  assert.equal(delOwn.deleted, true);

  // owner/editor 可以删除 commenter2 的主评论，并级联隐藏其回复 reply1
  const delByOwner = await execAs<{ deleted: boolean }>(ownerId, "comment.delete", {
    nodeId,
    commentId: c2.comment.id,
  });
  assert.equal(delByOwner.deleted, true);

  const afterDel = await execAs<{ comments: CommentView[] }>(viewerId, "comment.list", { nodeId });
  assert.equal(afterDel.comments.length, 0);
});

test("2. 页面历史版本快照与恢复（自动基线 + 手动快照 + pre_restore + 标题/块树还原 + RBAC）", async () => {
  const created = await execAs<{ node: { id: string } }>(ownerId, "node.create", {
    spaceId,
    type: "doc",
    title: "初版标题",
  });
  const nodeId = created.node.id;

  // v1: 首次正文写入
  await execAs(ownerId, "node.setBlocks", {
    nodeId,
    blocks: [
      { type: "heading", props: { level: 1 }, text: "第一版章节" },
      { type: "paragraph", text: "初始正文内容" },
    ],
  });

  // v2: 修改正文
  await execAs(ownerId, "node.setBlocks", {
    nodeId,
    blocks: [
      { type: "heading", props: { level: 1 }, text: "第二版章节" },
      { type: "paragraph", text: "更新后的正文内容" },
    ],
  });

  // 手动快照
  const manual = await execAs<{ revision: RevisionSummaryView }>(ownerId, "node.createRevision", {
    nodeId,
    label: "评审定稿",
  });
  assert.equal(manual.revision.reason, "manual");
  assert.equal(manual.revision.title, "初版标题");

  // 改标题
  await execAs(ownerId, "node.updateTitle", { nodeId, title: "被误改的标题" });
  await execAs(ownerId, "node.setBlocks", {
    nodeId,
    blocks: [{ type: "paragraph", text: "被误清空后的内容" }],
  });

  // viewer 可以查看历史列表与版本详情，但不能创建或恢复快照
  const listBefore = await execAs<{ revisions: RevisionSummaryView[] }>(viewerId, "node.listRevisions", {
    nodeId,
  });
  assert.ok(listBefore.revisions.length >= 3, `应至少有 3 条快照，实际 ${listBefore.revisions.length}`);

  const v1Summary = listBefore.revisions.find((r) => r.previewText.includes("第一版章节"));
  assert.ok(v1Summary, "应保留包含第一版章节的历史快照");

  const v1Detail = await execAs<{ revision: RevisionDetailView }>(viewerId, "node.getRevision", {
    nodeId,
    revisionId: v1Summary.id,
  });
  assert.equal(v1Detail.revision.title, "初版标题");
  assert.ok(v1Detail.revision.doc);
  assert.equal(Object.keys(v1Detail.revision.doc.blocks).length, 2);

  await assert.rejects(
    () => execAs(viewerId, "node.createRevision", { nodeId }),
    (err: { code?: string }) => err.code === "forbidden",
  );
  await assert.rejects(
    () => execAs(viewerId, "node.restoreRevision", { nodeId, revisionId: v1Summary.id }),
    (err: { code?: string }) => err.code === "forbidden",
  );

  // owner 恢复到 v1
  const restored = await execAs<{
    node: { id: string; title: string };
    restoredRevisionId: string;
    preRestoreRevisionId: string;
    restoreRevisionId: string;
  }>(ownerId, "node.restoreRevision", {
    nodeId,
    revisionId: v1Summary.id,
  });
  assert.equal(restored.node.title, "初版标题");
  assert.equal(restored.restoredRevisionId, v1Summary.id);
  const afterRestoreNode = await execAs<{ node: { title: string }; doc: BlockTree }>(ownerId, "node.get", {
    nodeId,
  });
  assert.equal(afterRestoreNode.node.title, "初版标题");
  const restoredTexts = afterRestoreNode.doc.root.map((id) => blockText(afterRestoreNode.doc.blocks[id]!));
  assert.deepEqual(restoredTexts, ["第一版章节", "初始正文内容"]);

  // 检查 pre_restore 与 restore 快照均已写入且内容正确
  const preRestoreDetail = await execAs<{ revision: RevisionDetailView }>(ownerId, "node.getRevision", {
    nodeId,
    revisionId: restored.preRestoreRevisionId,
  });
  assert.equal(preRestoreDetail.revision.reason, "pre_restore");
  assert.equal(preRestoreDetail.revision.title, "被误改的标题");

  const restoreDetail = await execAs<{ revision: RevisionDetailView }>(ownerId, "node.getRevision", {
    nodeId,
    revisionId: restored.restoreRevisionId,
  });
  assert.equal(restoreDetail.revision.reason, "restore");
  assert.equal(restoreDetail.revision.title, "初版标题");

  const listAfter = await execAs<{ revisions: RevisionSummaryView[] }>(ownerId, "node.listRevisions", {
    nodeId,
  });
  assert.equal(listAfter.revisions[0]!.id, restored.restoreRevisionId);
  assert.equal(listAfter.revisions[1]!.id, restored.preRestoreRevisionId);
});

test("3. N6 新增块与评论标记经 node.setBlocks 持久化 + 公开分享页 SSR 200 渲染", async () => {
  // 创建子页面与附件文件记录
  const childDoc = await execAs<{ node: { id: string } }>(ownerId, "node.create", {
    spaceId,
    type: "doc",
    title: "子页面设计规范",
  });
  const doc = await execAs<{ node: { id: string } }>(ownerId, "node.create", {
    spaceId,
    type: "doc",
    title: "N6 富块综合文档",
  });
  const nodeId = doc.node.id;

  const filePayload = "Syno N6 Attachment Payload";
  const uploaded = await execAs<{ file: { id: string; size: number } }>(ownerId, "file.upload", {
    name: "n6-spec.txt",
    mime: "text/plain",
    dataBase64: Buffer.from(filePayload, "utf8").toString("base64"),
  });
  const fileId = uploaded.file.id;

  // 写入全套 N6-A 块与 comment mark
  await execAs(ownerId, "node.setBlocks", {
    nodeId,
    blocks: [
      {
        type: "toggle",
        props: { summary: "二级折叠标题", open: true, level: 2 },
        children: [{ type: "paragraph", text: "折叠内部说明" }],
      },
      {
        type: "columnList",
        children: [
          {
            type: "column",
            props: { width: 0.4 },
            children: [{ type: "paragraph", text: "左栏要点" }],
          },
          {
            type: "column",
            props: { width: 0.6 },
            children: [
              {
                type: "paragraph",
                content: [
                  { type: "text", text: "行内公式 " },
                  { type: "inlineMath", latex: "E = mc^2" },
                  {
                    type: "text",
                    text: " 重点结论",
                    marks: [{ type: "comment", attrs: { commentId: "01JCMT00000000000000000101" } }],
                  },
                ],
              },
            ],
          },
        ],
      },
      {
        type: "mathBlock",
        props: { latex: "\\sum_{k=1}^{n} k = \\frac{n(n+1)}{2}" },
      },
      {
        type: "bookmark",
        props: {
          url: "https://example.com/n6-guide",
          title: "N6 架构指南",
          description: "书签预览描述",
          favicon: "https://example.com/favicon.ico",
          image: "https://example.com/og.png",
        },
      },
      {
        type: "fileBlock",
        props: {
          fileId,
          name: "n6-spec.txt",
          size: uploaded.file.size,
          mimeType: "text/plain",
          caption: "附件说明",
        },
      },
      {
        type: "subpage",
        props: {
          nodeId: childDoc.node.id,
          title: "子页面设计规范",
          icon: "📘",
        },
      },
    ],
  });

  // 回读校验块树结构无损
  const got = await execAs<{ node: { id: string }; doc: BlockTree }>(ownerId, "node.get", { nodeId });
  assert.equal(got.doc.root.length, 6);
  const [toggleId, colListId, mathId, bmId, fileBlockId, subpageId] = got.doc.root;
  assert.equal(got.doc.blocks[toggleId!]!.props["level"], 2);
  assert.equal(got.doc.blocks[colListId!]!.children.length, 2);
  assert.equal(got.doc.blocks[mathId!]!.props["latex"], "\\sum_{k=1}^{n} k = \\frac{n(n+1)}{2}");
  assert.equal(got.doc.blocks[bmId!]!.props["title"], "N6 架构指南");
  assert.equal(got.doc.blocks[fileBlockId!]!.props["fileId"], fileId);
  assert.equal(got.doc.blocks[subpageId!]!.props["nodeId"], childDoc.node.id);

  // 创建公开分享链接并验证 SSR 200 与所有 N6 块渲染标记
  const share = await execAs<{ share: { token: string } }>(ownerId, "share.create", {
    targetType: "node",
    targetId: nodeId,
    includeChildren: true,
  });
  const ssrRes = await fetch(`${baseHttpUrl}/s/${share.share.token}`);
  assert.equal(ssrRes.status, 200);
  const html = await ssrRes.text();
  assert.ok(html.includes('data-level="2"'), "SSR 应渲染折叠标题 data-level");
  assert.ok(html.includes("doc-columns"), "SSR 应渲染分栏容器");
  assert.ok(html.includes("doc-column"), "SSR 应渲染分栏列");
  assert.ok(html.includes("doc-math-block"), "SSR 应渲染块级公式");
  assert.ok(html.includes("doc-inline-math"), "SSR 应渲染行内公式");
  assert.ok(html.includes("doc-bookmark"), "SSR 应渲染网页书签");
  assert.ok(html.includes("N6 架构指南"), "SSR 应包含书签标题");
  assert.ok(html.includes("doc-file-block"), "SSR 应渲染附件块");
  assert.ok(html.includes("n6-spec.txt"), "SSR 应包含附件文件名");
  assert.ok(html.includes("doc-subpage"), "SSR 应渲染子页面卡片");
  assert.ok(html.includes("子页面设计规范"), "SSR 应包含子页面标题");

  // 分享页附件下载应可访问（fileBlock.props.fileId 已纳入分享文件白名单）
  const fileRes = await fetch(`${baseHttpUrl}/s/${share.share.token}/files/${fileId}`);
  assert.equal(fileRes.status, 200);
  assert.equal(await fileRes.text(), "Syno N6 Attachment Payload");
});

test("4. GET /api/bookmark-meta 鉴权、参数校验与 SSRF 安全降级（HTTP 200 + fetched: false）", async () => {
  // 未登录返回 401
  const unauth = await fetch(`${baseHttpUrl}/api/bookmark-meta?url=https://example.com`);
  assert.equal(unauth.status, 401);

  // 缺少 url 参数返回 400
  const missing = await fetch(`${baseHttpUrl}/api/bookmark-meta`, {
    headers: { authorization: `Bearer ${ownerToken}` },
  });
  assert.equal(missing.status, 400);

  // 非 http/https 协议返回 400
  const badProto = await fetch(`${baseHttpUrl}/api/bookmark-meta?url=${encodeURIComponent("file:///etc/passwd")}`, {
    headers: { authorization: `Bearer ${ownerToken}` },
  });
  assert.equal(badProto.status, 400);

  // SSRF 防护：回环、localhost、私网、云元数据均安全降级返回 HTTP 200 + fetched: false
  const blockedUrls = [
    `${baseHttpUrl}/health`,
    "http://127.0.0.1:8787/health",
    "http://localhost:8787/health",
    "http://169.254.169.254/latest/meta-data/",
    "http://10.0.0.1/internal",
  ];
  for (const target of blockedUrls) {
    const res = await fetch(`${baseHttpUrl}/api/bookmark-meta?url=${encodeURIComponent(target)}`, {
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(res.status, 200, `${target} 应安全降级返回 200`);
    const body = (await res.json()) as {
      url: string;
      title: string;
      description: string;
      favicon: string;
      image: string;
      fetched: boolean;
    };
    assert.equal(body.fetched, false, `${target} 必须被 SSRF 防护拦截`);
    assert.equal(body.url, target);
    assert.ok(body.title.length > 0, "降级标题应回退为域名");
    assert.equal(body.description, "");
    assert.equal(body.favicon, "");
    assert.equal(body.image, "");
  }
});
