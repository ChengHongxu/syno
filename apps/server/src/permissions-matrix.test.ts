/**
 * M3 权限矩阵与多级继承链端到端集成测试：
 * - 工作空间 → 空间 → 父目录 → 子文档多级继承与最小权限收敛（收回 Agent 工作空间默认授权，仅开放单目录编辑）
 * - replaceExisting 角色原子降级（editor → viewer）立即阻断写入
 * - commenter 与 approver 正交隔离（评论者不能审批提案，审批者可审批）
 * - 治理硬约束（禁止 Agent 调授权接口、禁止授予 Agent owner/approver、禁止移除最后一名人类工作空间所有者）
 * - 保密空间在 grant.matrix / grant.list / space.list / node.list 中对外部受限协作者零泄露
 * - OpenAPI 契约导出与哈希审计链完整性（change.verify）
 */
import { queryFixture } from "./test-fixtures.js";
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { migrate, type PrincipalRow } from "@syno/db";
import { OperationRegistry, type OpContext } from "@syno/operations";
import { AppError, ulid } from "@syno/shared";

const here = dirname(fileURLToPath(import.meta.url));
const envText = readFileSync(join(here, "..", "..", "..", ".env"), "utf8");
const baseUrl = /^DATABASE_URL=(.*)$/m.exec(envText)![1]!.trim();
const TEST_DB = `syno_test_acl_matrix_${Date.now().toString(36)}`;
const adminUrl = baseUrl.replace(/\/[^/]+$/, "/postgres");
const dbUrl = baseUrl.replace(/\/[^/]+$/, `/${TEST_DB}`);

const admin = new pg.Client({ connectionString: adminUrl });
let pool: pg.Pool;
let registry: OperationRegistry;

let workspaceId: string;
let mainSpaceId: string;
let secretSpaceId: string;
let ownerId: string;
let guestId: string;
let commenterId: string;
let approverId: string;

async function runAs(principalId: string, op: string, input: Record<string, unknown>, sessionId: string | null = null) {
  const p = (await queryFixture<PrincipalRow>(pool, "select * from principals where id = $1", [principalId])).rows[0]!;
  const ctx: OpContext = {
    principal: p,
    credentialId: null,
    sessionId,
    pool,
    traceId: ulid(),
    audit: { audited: false },
  };
  return registry.execute(op, input, ctx);
}

before(async () => {
  await admin.connect();
  await admin.query(`create database ${TEST_DB}`);
  await migrate(dbUrl, () => {});
  pool = new pg.Pool({ connectionString: dbUrl });
  registry = new OperationRegistry();

  workspaceId = ulid();
  mainSpaceId = ulid();
  secretSpaceId = ulid();
  ownerId = ulid();
  guestId = ulid();
  commenterId = ulid();
  approverId = ulid();

  await queryFixture(pool, "insert into workspaces (id, slug, name) values ($1,$2,'同知权限验收空间')", [
    workspaceId,
    `acl-${workspaceId.toLowerCase()}`,
  ]);

  for (const [id, handle, name] of [
    [ownerId, "owner", "陈负责人"],
    [guestId, "guest", "外部顾问"],
    [commenterId, "commenter", "评论专员"],
    [approverId, "approver", "风控审批员"],
  ] as const) {
    await queryFixture(
      pool,
      "insert into principals (id, workspace_id, kind, handle, display_name, status) values ($1,$2,'human',$3,$4,'active')",
      [id, workspaceId, handle, name],
    );
  }

  await queryFixture(
    pool,
    "insert into spaces (id, workspace_id, name, sort_key, created_by) values ($1,$2,'研发公共空间','a0',$3), ($4,$2,'董事会保密空间','a1',$3)",
    [mainSpaceId, workspaceId, ownerId, secretSpaceId],
  );

  // owner 仅在 workspace 级挂载 owner，验证其自动向下继承到所有空间与节点并可执行 grant.create
  await queryFixture(
    pool,
    "insert into grants (id, workspace_id, subject, relation, object, granted_by) values ($1,$2,$3,'owner',$4,$5)",
    [ulid(), workspaceId, `principal:${ownerId}`, `workspace:${workspaceId}`, ownerId],
  );
});

after(async () => {
  await pool?.end();
  await admin.query(`drop database if exists ${TEST_DB} with (force)`).catch(() => {});
  await admin.end();
});

test("最小权限收敛 + 父目录递归继承链：仅目录级授权的 Agent 可读写该子树且无法触碰兄弟文档或保密空间", async () => {
  const createdAgent = (await runAs(ownerId, "agent.create", {
    handle: "scoped-agent",
    displayName: "目录受限助手",
    agentKind: "claude-code",
    trustLevel: 3,
    initialRelation: "editor",
  })) as { agent: { id: string } };
  const agentId = createdAgent.agent.id;

  // 创建目录树：研发公共空间 → [架构目录 → 子方案页] + [同空间外围文档]；董事会保密空间 → [核心并购预案]
  const folderId = ((await runAs(ownerId, "node.create", {
    spaceId: mainSpaceId,
    title: "架构设计目录",
  })) as { node: { id: string } }).node.id;

  const nestedChildId = ((await runAs(ownerId, "node.create", {
    parentId: folderId,
    title: "网关高可用子方案",
    blocks: [{ id: "b1", type: "paragraph", text: "初始正文" }],
  })) as { node: { id: string } }).node.id;

  const outsideDocId = ((await runAs(ownerId, "node.create", {
    spaceId: mainSpaceId,
    title: "人事薪酬外围文档",
    blocks: [{ id: "b2", type: "paragraph", text: "不应对目录受限助手开放" }],
  })) as { node: { id: string } }).node.id;

  const secretDocId = ((await runAs(ownerId, "node.create", {
    spaceId: secretSpaceId,
    title: "核心并购保密预案",
    blocks: [{ id: "b3", type: "paragraph", text: "绝密内容网关" }],
  })) as { node: { id: string } }).node.id;

  // 1. 撤销新 Agent 默认的 workspace:editor，改为仅在 node:folderId 上授予 editor（验证工作空间级撤销与节点级授予修复）
  const rev = (await runAs(ownerId, "grant.revoke", {
    subject: `principal:${agentId}`,
    relation: "editor",
    object: `workspace:${workspaceId}`,
  })) as { revoked: number };
  assert.equal(rev.revoked, 1);

  await runAs(ownerId, "grant.create", {
    subject: `principal:${agentId}`,
    relation: "editor",
    object: `node:${folderId}`,
    expiresInHours: 168,
  });

  // 2. 该受限 Agent 仍能开启会话、读取并修改子目录内的嵌套子页面，还能在子目录下新建三级文档
  const sess = ((await runAs(agentId, "session.create", { title: "整理架构子方案" })) as {
    session: { id: string };
  }).session;

  await runAs(
    agentId,
    "node.patchBlocks",
    {
      nodeId: nestedChildId,
      patches: [{ op: "update", blockId: "b1", text: "已由目录受限助手更新" }],
    },
    sess.id,
  );
  const grandChildId = ((await runAs(
    agentId,
    "node.create",
    {
      parentId: nestedChildId,
      title: "压测参数附表",
    },
    sess.id,
  )) as { node: { id: string } }).node.id;
  assert.ok(grandChildId);

  // 3. 访问同空间外围文档与保密空间文档均被 403 拒绝；全文检索与列表只返回架构子树
  await assert.rejects(
    () => runAs(agentId, "node.get", { nodeId: outsideDocId }),
    (err: unknown) => err instanceof AppError && err.code === "forbidden",
  );
  await assert.rejects(
    () => runAs(agentId, "node.get", { nodeId: secretDocId }),
    (err: unknown) => err instanceof AppError && err.code === "forbidden",
  );

  const searchRes = (await runAs(agentId, "search", { query: "网关" })) as {
    hits: { nodeId: string }[];
  };
  assert.deepEqual(
    searchRes.hits.map((h) => h.nodeId),
    [nestedChildId],
    "检索应命中授权子树内文档，绝不泄露保密空间中的含「网关」文档",
  );

  const listedSpaces = (await runAs(agentId, "space.list", {})) as { spaces: { id: string }[] };
  assert.deepEqual(listedSpaces.spaces.map((s) => s.id), [mainSpaceId]);

  const listedNodes = (await runAs(agentId, "node.list", {})) as { nodes: { id: string }[] };
  assert.deepEqual(
    new Set(listedNodes.nodes.map((n) => n.id)),
    new Set([folderId, nestedChildId, grandChildId]),
  );

  // 4. grant.explain 验证三级页面「压测参数附表」的 5 级继承链溯源
  const explained = (await runAs(ownerId, "grant.explain", {
    subject: `principal:${agentId}`,
    object: `node:${grandChildId}`,
  })) as {
    cell: { primaryRelation: string; source: string; inheritedFrom: { object: string; title: string } };
    chain: { object: string; contributesEffective: boolean }[];
    actions: { key: string; decision: string }[];
  };
  assert.equal(explained.cell.primaryRelation, "editor");
  assert.equal(explained.cell.source, "inherited");
  assert.equal(explained.cell.inheritedFrom.object, `node:${folderId}`);
  assert.equal(explained.cell.inheritedFrom.title, "架构设计目录");
  assert.equal(explained.chain.length, 5); // workspace → space → folder → nestedChild → grandChild

  // 5. replaceExisting: true 原子降级为 viewer，立即阻断写入
  await runAs(ownerId, "grant.create", {
    subject: `principal:${agentId}`,
    relation: "viewer",
    object: `node:${folderId}`,
    replaceExisting: true,
  });
  await assert.rejects(
    () =>
      runAs(agentId, "node.patchBlocks", {
        nodeId: nestedChildId,
        patches: [{ op: "update", blockId: "b1", text: "降级后不应成功" }],
      }),
    (err: unknown) => err instanceof AppError && err.code === "forbidden",
  );
  // 但仍可只读
  const stillReadable = (await runAs(agentId, "node.get", { nodeId: nestedChildId })) as {
    node: { id: string };
  };
  assert.equal(stillReadable.node.id, nestedChildId);
});

test("commenter 与 approver 权限隔离 + 治理硬约束 + 保密空间矩阵隔离 + 审计链校验", async () => {
  // 授予 commenterId 在研发公共空间的 commenter，授予 approverId 在研发公共空间的 approver，授予 guestId viewer
  await runAs(ownerId, "grant.create", {
    subject: `principal:${commenterId}`,
    relation: "commenter",
    object: `space:${mainSpaceId}`,
  });
  await runAs(ownerId, "grant.create", {
    subject: `principal:${approverId}`,
    relation: "approver",
    object: `space:${mainSpaceId}`,
  });
  await runAs(ownerId, "grant.create", {
    subject: `principal:${guestId}`,
    relation: "viewer",
    object: `space:${mainSpaceId}`,
  });

  const docId = ((await runAs(ownerId, "node.create", {
    spaceId: mainSpaceId,
    title: "发布审阅测试页",
    blocks: [{ id: "p1", type: "paragraph", text: "待核对" }],
  })) as { node: { id: string } }).node.id;

  // commenter 不能调用需要 approver 的 node.setReviewState；approver 可以调用
  await assert.rejects(
    () => runAs(commenterId, "node.setReviewState", { nodeId: docId, reviewState: "verified" }),
    (err: unknown) => err instanceof AppError && err.code === "forbidden",
  );
  await runAs(approverId, "node.setReviewState", { nodeId: docId, reviewState: "verified" });

  // 治理硬约束：不能自撤最后一名工作空间所有者；不能授予 Agent owner 或 approver；Agent 不能调 grant.create
  await assert.rejects(
    () =>
      runAs(ownerId, "grant.revoke", {
        subject: `principal:${ownerId}`,
        relation: "owner",
        object: `workspace:${workspaceId}`,
      }),
    (err: unknown) => err instanceof AppError && err.code === "bad_request",
  );

  const l0Agent = ((await runAs(ownerId, "agent.create", {
    handle: "guard-agent",
    displayName: "守卫测试助手",
  })) as { agent: { id: string } }).agent.id;

  await assert.rejects(
    () =>
      runAs(ownerId, "grant.create", {
        subject: `principal:${l0Agent}`,
        relation: "owner",
        object: `space:${mainSpaceId}`,
      }),
    (err: unknown) => err instanceof AppError && err.code === "bad_request",
  );
  await assert.rejects(
    () =>
      runAs(ownerId, "grant.create", {
        subject: `principal:${l0Agent}`,
        relation: "approver",
        object: `space:${mainSpaceId}`,
      }),
    (err: unknown) => err instanceof AppError && err.code === "bad_request",
  );
  await assert.rejects(
    () =>
      runAs(l0Agent, "grant.create", {
        subject: `principal:${guestId}`,
        relation: "editor",
        object: `space:${mainSpaceId}`,
      }),
    (err: unknown) => err instanceof AppError && err.code === "forbidden",
  );

  // 受限外部顾问 guest 调用 grant.matrix：能看到研发公共空间，绝看不到「董事会保密空间」及其下文档
  const guestMatrix = (await runAs(guestId, "grant.matrix", {})) as {
    resources: { object: string; title: string; viewerCanManage: boolean }[];
  };
  assert.ok(guestMatrix.resources.some((r) => r.object === `space:${mainSpaceId}`));
  assert.ok(
    !guestMatrix.resources.some((r) => r.object === `space:${secretSpaceId}`),
    "保密空间不得出现在无权限协作者的权限矩阵中",
  );
  assert.ok(
    guestMatrix.resources.every((r) => !r.viewerCanManage),
    "只读顾问在矩阵所有行上的 viewerCanManage 必须为 false",
  );

  // OpenAPI 契约导出无异常
  const openApi = registry.toOpenApi("http://127.0.0.1:8787");
  assert.ok((openApi.paths as Record<string, unknown>)["/api/ops/grant.matrix"]);
  assert.ok((openApi.paths as Record<string, unknown>)["/api/ops/grant.explain"]);

  // 哈希审计链完整性校验
  const verifiedChain = (await runAs(ownerId, "change.verify", {})) as {
    ok: boolean;
    checked: number;
  };
  assert.equal(verifiedChain.ok, true);
  assert.ok(verifiedChain.checked >= 6);
});
