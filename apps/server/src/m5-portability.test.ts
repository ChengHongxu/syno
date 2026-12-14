/**
 * M5-2 全库导出（md + json + 附件 .zip）与 Notion 导出包（.zip）导入集成测试。
 */
import { queryFixture } from "./test-fixtures.js";
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { migrate, type PrincipalRow } from "@syno/db";
import { OperationRegistry, type BlockTree, type OpContext } from "@syno/operations";
import { ulid } from "@syno/shared";
import { buildServer } from "./http.js";
import { mintToken } from "./auth.js";
import type { Config } from "./config.js";
import { createZip, readZip } from "./zip.js";

const here = dirname(fileURLToPath(import.meta.url));
const envText = readFileSync(join(here, "..", "..", "..", ".env"), "utf8");
const baseUrl = /^DATABASE_URL=(.*)$/m.exec(envText)![1]!.trim();
const TEST_DB = `syno_test_m5_port_${Date.now().toString(36)}`;
const adminUrl = baseUrl.replace(/\/[^/]+$/, "/postgres");
const dbUrl = baseUrl.replace(/\/[^/]+$/, `/${TEST_DB}`);

const admin = new pg.Client({ connectionString: adminUrl });
let pool: pg.Pool;
let registry: OperationRegistry;
let server: ReturnType<typeof buildServer>;

let workspaceId: string;
let spaceId: string;
let ownerId: string;
let ownerToken: string;

async function runAs<T = unknown>(
  principalId: string,
  op: string,
  input: Record<string, unknown>,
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
    port: 0,
    databaseUrl: dbUrl,
    publicBaseUrl: "https://syno.example.com",
    mcpResource: "https://syno.example.com/mcp",
    collabPath: "/collab",
    collabDebounceMs: 2000,
    collabVerbose: false,
  };
  server = buildServer(cfg, pool, registry);

  workspaceId = ulid();
  spaceId = ulid();
  ownerId = ulid();

  await queryFixture(pool, "insert into workspaces (id, slug, name) values ($1, $2, $3)", [
    workspaceId,
    "m5-port-ws",
    "M5 导入导出空间",
  ]);
  await queryFixture(
    pool,
    `insert into principals (id, workspace_id, kind, handle, display_name, status)
     values ($1, $2, 'human', 'owner', '架构师', 'active')`,
    [ownerId, workspaceId],
  );
  await queryFixture(
    pool,
    `insert into grants (id, workspace_id, subject, relation, object, granted_by)
     values ($1, $2, $3, 'owner', $4, $5)`,
    [ulid(), workspaceId, `principal:${ownerId}`, `workspace:${workspaceId}`, ownerId],
  );
  await queryFixture(
    pool,
    "insert into spaces (id, workspace_id, name, sort_key, created_by) values ($1, $2, $3, 'a0', $4)",
    [spaceId, workspaceId, "工程知识库", ownerId],
  );

  const minted = mintToken();
  ownerToken = minted.token;
  await queryFixture(
    pool,
    "insert into credentials (id, principal_id, kind, label, token_hash) values ($1, $2, 'pat', 'test', $3)",
    [ulid(), ownerId, minted.hash],
  );
});

after(async () => {
  await server.app.close();
  await pool.end();
  await admin.query(
    `select pg_terminate_backend(pid) from pg_stat_activity where datname = $1 and pid <> pg_backend_pid()`,
    [TEST_DB],
  );
  await admin.query(`drop database if exists ${TEST_DB}`);
  await admin.end();
});

test("ZIP 编解码：UTF-8 中文路径往返与 Zip Slip 防护", () => {
  const packed = createZip([
    { name: "目录/中文说明.md", data: "# 你好同知\n".repeat(40) },
    { name: "attachments/logo.bin", data: Buffer.from([1, 2, 3, 4, 255]) },
  ]);
  const entries = readZip(packed);
  assert.equal(entries.length, 2);
  assert.equal(entries[0]!.name, "目录/中文说明.md");
  assert.equal(entries[0]!.data.toString("utf8"), "# 你好同知\n".repeat(40));
  assert.deepEqual(entries[1]!.data, Buffer.from([1, 2, 3, 4, 255]));

  assert.throws(() => createZip([{ name: "../../etc/passwd", data: "x" }]), /路径穿越/);

  // 伪造头部 uncompressedSize = 0 的高压缩比 ZIP 炸弹必须被真实累计预算拦截
  const bombZip = createZip([
    { name: "a.txt", data: "A".repeat(40_000) },
    { name: "b.txt", data: "B".repeat(40_000) },
  ]);
  const spoofed = Buffer.from(bombZip);
  // 将 Central Directory 与 Local Header 中的 uncompressedSize 清零以模拟恶意头部伪造
  let idx = 0;
  while ((idx = spoofed.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]), idx)) !== -1) {
    spoofed.writeUInt32LE(0, idx + 24);
    idx += 4;
  }
  assert.throws(() => readZip(spoofed, { maxTotalBytes: 50_000 }), /安全上限/);
});

test("Notion 嵌套 .zip 导入（层级文档 + 附件重写 + 双链重写 + CSV 集合与行正文回填）与全库导出闭环", async () => {
  const pngBytes = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
    "base64",
  );
  const archId = "11112222333344445555666677778888";
  const homeId = "aaaa1111bbbb2222cccc3333dddd4444";
  const dbId = "99998888777766665555444433332222";
  const rowId = "12345678123456781234567812345678";

  // 构造真实的 Notion 导出内部压缩包（外层套壳 Part-1.zip）
  const innerZip = createZip([
    {
      name: `产品路线图 ${homeId}.md`,
      data: [
        "# 产品路线图",
        "",
        `请先阅读 [核心架构设计](产品路线图%20${homeId}/核心架构设计%20${archId}.md)。`,
        "",
        `![架构图](产品路线图%20${homeId}/arch.png)`,
        "",
      ].join("\n"),
    },
    {
      name: `产品路线图 ${homeId}/arch.png`,
      data: pngBytes,
    },
    {
      name: `产品路线图 ${homeId}/核心架构设计 ${archId}.md`,
      data: [
        "# 核心架构设计",
        "",
        "采用统一操作层同时服务人类与 Agent。",
        "",
      ].join("\n"),
    },
    {
      name: `产品路线图 ${homeId}/迭代任务库 ${dbId}_all.csv`,
      data: [
        "﻿Name,状态,工时,已完成,截止日期,标签",
        "上线公开分享页,已完成,8,Yes,2026-11-19,\"SSR, SEO\"",
        "实现 Notion 导入,进行中,12,No,2026-11-22,\"迁移, 导出\"",
      ].join("\n"),
    },
    {
      name: `产品路线图 ${homeId}/迭代任务库 ${dbId}/上线公开分享页 ${rowId}.md`,
      data: [
        "# 上线公开分享页",
        "",
        "该任务包含 SSR、OpenGraph 与访客评论治理。",
      ].join("\n"),
    },
  ]);

  const outerZip = createZip([{ name: "Export-2026-Part-1.zip", data: innerZip }]);

  // 1. 导入 Notion zip
  const importRes = await server.app.inject({
    method: "POST",
    url: `/api/import/notion?spaceId=${encodeURIComponent(spaceId)}&fileName=${encodeURIComponent("Notion-产品库.zip")}`,
    headers: {
      authorization: `Bearer ${ownerToken}`,
      "content-type": "application/zip",
    },
    payload: outerZip,
  });
  assert.equal(importRes.statusCode, 200, importRes.body);
  const imported = importRes.json() as {
    ok: boolean;
    rootNodeId: string;
    stats: {
      docs: number;
      collections: number;
      records: number;
      attachments: number;
      linkedRefs: number;
    };
  };
  assert.equal(imported.ok, true);
  assert.equal(imported.stats.docs, 2);
  assert.equal(imported.stats.collections, 1);
  assert.equal(imported.stats.records, 2);
  assert.equal(imported.stats.attachments, 1);
  assert.equal(imported.stats.linkedRefs, 1);

  // 校验文档父子层级、图片 URL 重写、双链重写与集合字段推断
  const allNodes = (
    await queryFixture<{ id: string; parent_id: string | null; type: string; title: string; doc: BlockTree | null; props: Record<string, unknown> }>(
      pool,
      "select id, parent_id, type, title, doc, props from nodes where workspace_id = $1 and deleted_at is null",
      [workspaceId],
    )
  ).rows;

  const roadmap = allNodes.find((n) => n.title === "产品路线图" && n.type === "doc");
  const arch = allNodes.find((n) => n.title === "核心架构设计" && n.type === "doc");
  const col = allNodes.find((n) => n.title === "迭代任务库" && n.type === "collection");
  const rec1 = allNodes.find((n) => n.title === "上线公开分享页" && n.type === "record");

  assert.ok(roadmap && arch && col && rec1);
  assert.equal(arch.parent_id, roadmap.id);
  assert.equal(col.parent_id, roadmap.id);
  assert.equal(rec1.parent_id, col.id);

  // 确认双链已重写为 /p/<arch.id> 且图片重写为 /api/files/<fileId>
  const roadmapJson = JSON.stringify(roadmap.doc);
  assert.match(roadmapJson, new RegExp(`/p/${arch.id}`));
  assert.match(roadmapJson, /\/api\/files\//);

  // 确认 CSV 行对应的 .md 正文已回填到 record 节点
  assert.match(JSON.stringify(rec1.doc), /SSR、OpenGraph 与访客评论治理/);

  // 确认集合字段自动推断（number / checkbox / date / multiSelect）
  const fields = ((col.props.schema as { fields: Array<{ name: string; type: string }> }).fields);
  const typeByName = Object.fromEntries(fields.map((f) => [f.name, f.type]));
  assert.equal(typeByName["工时"], "number");
  assert.equal(typeByName["已完成"], "checkbox");
  assert.equal(typeByName["截止日期"], "date");
  assert.equal(typeByName["标签"], "multiSelect");

  // 2. 全库导出（md + json + attachments）
  const exportRes = await server.app.inject({
    method: "GET",
    url: "/api/export/workspace.zip?blockIds=referenced",
    headers: { authorization: `Bearer ${ownerToken}` },
  });
  assert.equal(exportRes.statusCode, 200);
  assert.equal(exportRes.headers["content-type"], "application/zip");

  const exportedEntries = readZip(exportRes.rawPayload);
  const byName = new Map(exportedEntries.map((e) => [e.name, e.data]));

  assert.ok(byName.has("manifest.json"));
  assert.ok(byName.has("json/spaces.json"));
  assert.ok(byName.has("json/nodes.json"));
  assert.ok(byName.has("json/edges.json"));
  assert.ok(byName.has("json/files.json"));

  const manifest = JSON.parse(byName.get("manifest.json")!.toString("utf8")) as {
    format: string;
    counts: { docs: number; collections: number; records: number; attachments: number };
  };
  assert.equal(manifest.format, "syno-export/v1");
  assert.ok(manifest.counts.docs >= 3);
  assert.equal(manifest.counts.collections, 1);
  assert.equal(manifest.counts.records, 2);
  assert.equal(manifest.counts.attachments, 1);

  const exportedMd = exportedEntries.find((e) => e.name.endsWith("产品路线图.md"));
  assert.ok(exportedMd, "导出包应包含层级 Markdown 文件");
  const mdText = exportedMd.data.toString("utf8");
  assert.match(mdText, /attachments\/.*arch\.png/);

  const exportedCsv = exportedEntries.find((e) => e.name.endsWith("迭代任务库.csv"));
  assert.ok(exportedCsv, "导出包应包含集合 CSV 文件");
  assert.match(exportedCsv.data.toString("utf8"), /上线公开分享页/);

  const exportedPng = exportedEntries.find((e) => e.name.startsWith("attachments/") && e.name.endsWith("arch.png"));
  assert.ok(exportedPng, "导出包应包含原始附件字节");
  assert.deepEqual(exportedPng.data, pngBytes);

  // 3. 审计哈希链完整无篡改
  const verify = await runAs<{ ok: boolean; checked: number }>(ownerId, "change.verify", {});
  assert.equal(verify.ok, true);
  assert.ok(verify.checked >= 6);
});
