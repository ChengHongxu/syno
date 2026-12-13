/**
 * M5-3 备份/恢复脚本与升级迁移向后兼容策略集成测试。
 */
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import pg from "pg";
import { getMigrationStatus, lintMigrations, migrate, withReadClient, withWorkspaceClient, type PrincipalRow } from "@syno/db";
import { OperationRegistry, type OpContext } from "@syno/operations";
import { ulid } from "@syno/shared";
import { buildServer } from "./http.js";
import { mintToken } from "./auth.js";
import type { Config } from "./config.js";
import { createBackup, inspectBackup, restoreBackup } from "../../../scripts/lib/ops-backup.js";

const execFileAsync = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const envText = readFileSync(join(here, "..", "..", "..", ".env"), "utf8");
const baseUrl = /^DATABASE_URL=(.*)$/m.exec(envText)![1]!.trim();
const adminUrl = baseUrl.replace(/\/[^/]+$/, "/postgres");

const suffix = Date.now().toString(36);
const SRC_DB = `syno_test_m5_bkp_src_${suffix}`;
const DST_DB = `syno_test_m5_bkp_dst_${suffix}`;
const srcDbUrl = baseUrl.replace(/\/[^/]+$/, `/${SRC_DB}`);
const dstDbUrl = baseUrl.replace(/\/[^/]+$/, `/${DST_DB}`);
const ownerUrl = process.env.SYNO_RLS_TEST_OWNER_URL;
const appUrl = process.env.SYNO_RLS_TEST_APP_URL;

function databaseUrl(url: string, name: string): string {
  const connection = new URL(url);
  connection.pathname = `/${name}`;
  return connection.toString();
}

const sourceOwnerUrl = databaseUrl(ownerUrl ?? srcDbUrl, SRC_DB);
const targetOwnerUrl = databaseUrl(ownerUrl ?? dstDbUrl, DST_DB);

const admin = new pg.Client({ connectionString: adminUrl });
let workDir: string;

before(async () => {
  await admin.connect();
  const owner = ownerUrl ? ` owner ${pg.escapeIdentifier(decodeURIComponent(new URL(ownerUrl).username))}` : "";
  await admin.query(`create database ${SRC_DB}${owner}`);
  await admin.query(`create database ${DST_DB}${owner}`);
  workDir = await mkdtemp(join(tmpdir(), "syno-m5-bkp-test-"));
});

after(async () => {
  for (const db of [SRC_DB, DST_DB]) {
    await admin.query(
      `select pg_terminate_backend(pid) from pg_stat_activity where datname = $1 and pid <> pg_backend_pid()`,
      [db],
    );
    await admin.query(`drop database if exists ${db}`);
  }
  await admin.end();
  if (workDir) await rm(workDir, { recursive: true, force: true }).catch(() => {});
});

test("向后兼容迁移检查：现有 0001–0020 全部通过，破坏性 DDL 会被拦截", async () => {
  const realIssues = await lintMigrations();
  assert.equal(realIssues.filter((i) => i.severity === "error").length, 0);

  // 构造违规迁移目录测试规则拦截
  const badDir = join(workDir, "bad-migrations");
  mkdirSync(badDir, { recursive: true });
  await writeFile(
    join(badDir, "0001_bad.sql"),
    [
      "alter table nodes drop column title;",
      "alter table nodes add column required_without_default text not null;",
    ].join("\n"),
    "utf8",
  );
  const badIssues = await lintMigrations(badDir);
  const rules = new Set(badIssues.map((i) => i.rule));
  assert.ok(rules.has("no-drop-column"), "应拦截 DROP COLUMN");
  assert.ok(rules.has("not-null-requires-default"), "应拦截无 DEFAULT 的 NOT NULL 新增列");
});

test("当前数据库备份、SHA-256 篡改防护、恢复到新库及审计验证", async () => {
  const sourceMigrations = await migrate(sourceOwnerUrl, () => {});
  const latestMigration = sourceMigrations.at(-1)!;

  const srcPool = new pg.Pool({ connectionString: sourceOwnerUrl });
  const registry = new OperationRegistry();
  const srcFilesDir = join(workDir, "src-files");
  const dstFilesDir = join(workDir, "dst-files");
  const backupsDir = join(workDir, "backups");
  mkdirSync(srcFilesDir, { recursive: true });
  mkdirSync(dstFilesDir, { recursive: true });

  const prevFilesEnv = process.env.SYNO_FILES_DIR;
  process.env.SYNO_FILES_DIR = srcFilesDir;

  const workspaceId = ulid();
  const spaceId = ulid();
  const ownerId = ulid();
  const agentId = ulid();
  let ownerToken = "";
  let agentToken = "";
  let createdDocId = "";

  try {
    const ownerRow = await withWorkspaceClient(srcPool, workspaceId, async (c) => {
      await c.query("insert into workspaces (id, slug, name) values ($1, $2, $3)", [
        workspaceId,
        "m5-ops-ws",
        "M5 备份演练空间",
      ]);
      await c.query(
        `insert into principals (id, workspace_id, kind, handle, display_name, status)
         values ($1, $2, 'human', 'owner', '运维架构师', 'active')`,
        [ownerId, workspaceId],
      );
      await c.query(
        `insert into principals (id, workspace_id, kind, handle, display_name, owner_id, status)
         values ($1, $2, 'agent', 'bot', '巡检助手', $3, 'active')`,
        [agentId, workspaceId, ownerId],
      );
      await c.query(
        `insert into grants (id, workspace_id, subject, relation, object, granted_by)
         values ($1, $2, $3, 'owner', $4, $5)`,
        [ulid(), workspaceId, `principal:${ownerId}`, `workspace:${workspaceId}`, ownerId],
      );
      await c.query(
        "insert into spaces (id, workspace_id, name, sort_key, created_by) values ($1, $2, $3, 'a0', $4)",
        [spaceId, workspaceId, "灾难恢复演练", ownerId],
      );

      const ownerMinted = mintToken();
      ownerToken = ownerMinted.token;
      await c.query(
        "insert into credentials (id, principal_id, kind, label, token_hash) values ($1, $2, 'pat', 'owner', $3)",
        [ulid(), ownerId, ownerMinted.hash],
      );
      const agentMinted = mintToken();
      agentToken = agentMinted.token;
      await c.query(
        "insert into credentials (id, principal_id, kind, label, token_hash) values ($1, $2, 'pat', 'agent', $3)",
        [ulid(), agentId, agentMinted.hash],
      );

      return (
        await c.query<PrincipalRow>("select * from principals where id = $1", [ownerId])
      ).rows[0]!;
    });
    const ctx: OpContext = {
      principal: ownerRow,
      credentialId: null,
      sessionId: null,
      pool: srcPool,
      traceId: ulid(),
      audit: { audited: false },
    };
    const created = (await registry.execute(
      "node.create",
      { spaceId, type: "doc", title: "容灾演练文档" },
      ctx,
    )) as { node: { id: string } };
    createdDocId = created.node.id;

    // 写入一份内容寻址附件到 srcFilesDir
    mkdirSync(join(srcFilesDir, "aa", "bb"), { recursive: true });
    writeFileSync(join(srcFilesDir, "aa", "bb", "sample-payload.bin"), Buffer.from("SYNO-BACKUP-PAYLOAD"));
  } finally {
    await srcPool.end();
    if (prevFilesEnv === undefined) delete process.env.SYNO_FILES_DIR;
    else process.env.SYNO_FILES_DIR = prevFilesEnv;
  }

  // 2. 生成全量备份（并测试 --retain 清理）
  const bkp1 = await createBackup({
    databaseUrl: sourceOwnerUrl,
    filesDir: srcFilesDir,
    outDir: backupsDir,
    label: "current",
    log: () => {},
  });
  assert.equal(bkp1.manifest.format, "syno-backup/v1");
  assert.equal(bkp1.manifest.schemaVersion, latestMigration);
  assert.equal(bkp1.manifest.counts.nodes, 1);
  assert.equal(bkp1.manifest.hasFiles, true);

  // 3. 篡改演练：篡改解压后的 database.dump 重新打包，校验必须拒绝
  const tamperStage = join(workDir, "tamper-stage");
  mkdirSync(tamperStage, { recursive: true });
  await execFileAsync("tar", ["-xzf", bkp1.archivePath, "-C", tamperStage]);
  writeFileSync(join(tamperStage, "database.dump"), Buffer.from("CORRUPTED-BYTES"));
  const tamperedArchive = join(workDir, "tampered.tar.gz");
  await execFileAsync("tar", ["-czf", tamperedArchive, "-C", tamperStage, "manifest.json", "database.dump", "files.tar"]);
  const tamperedCheck = await inspectBackup(tamperedArchive);
  assert.equal(tamperedCheck.valid, false);
  assert.ok(tamperedCheck.errors.some((e) => e.includes("SHA-256")));

  // 4. 恢复到空库和新的附件目录
  const restored = await restoreBackup({
    archivePath: bkp1.archivePath,
    databaseUrl: targetOwnerUrl,
    filesDir: dstFilesDir,
    autoMigrate: true,
    log: () => {},
  });
  assert.equal(restored.verified, true);
  assert.equal(restored.restored, true);
  assert.equal(restored.countsMatch, true);
  assert.deepEqual(restored.appliedMigrations, []);
  assert.equal(restored.auditChecks.length, 1);
  assert.equal(restored.auditChecks[0]!.ok, true);
  if (appUrl) {
    const runtime = new pg.Pool({ connectionString: databaseUrl(appUrl, DST_DB) });
    try {
      assert.equal((await runtime.query("select id from nodes")).rowCount, 0);
      const scoped = await withReadClient(runtime, workspaceId, (c) => c.query("select id from nodes"));
      assert.deepEqual(scoped.rows, [{ id: createdDocId }]);
    } finally {
      await runtime.end();
    }
  }

  // 确认附件字节完整恢复
  const restoredPayloadPath = join(dstFilesDir, "aa", "bb", "sample-payload.bin");
  assert.ok(existsSync(restoredPayloadPath));
  assert.equal(readFileSync(restoredPayloadPath, "utf8"), "SYNO-BACKUP-PAYLOAD");

  // 5. 启动服务指向恢复并升级后的新库，验证 /health、/api/system/status 与权限边界
  const dstPool = new pg.Pool({ connectionString: dstDbUrl });
  const cfg: Config = {
    port: 0,
    databaseUrl: dstDbUrl,
    publicBaseUrl: "https://syno.example.com",
    mcpResource: "https://syno.example.com/mcp",
    collabPath: "/collab",
    collabDebounceMs: 2000,
    collabVerbose: false,
  };
  const server = buildServer(cfg, dstPool, registry);
  try {
    const restoredNode = (
      await dstPool.query<{ title: string }>("select title from nodes where id = $1", [createdDocId])
    ).rows[0];
    assert.equal(restoredNode?.title, "容灾演练文档");

    const healthRes = await server.app.inject({ method: "GET", url: "/health" });
    assert.equal(healthRes.statusCode, 200);
    const health = healthRes.json() as {
      ok: boolean;
      dbOk: boolean;
      schemaVersion: string;
      pendingMigrations: number;
      compatibleWithApp: boolean;
    };
    assert.equal(health.ok, true);
    assert.equal(health.dbOk, true);
    assert.equal(health.schemaVersion, latestMigration);
    assert.equal(health.pendingMigrations, 0);
    assert.equal(health.compatibleWithApp, true);

    // Agent 访问系统运维状态应被拒绝（403）
    const agentRes = await server.app.inject({
      method: "GET",
      url: "/api/system/status",
      headers: { authorization: `Bearer ${agentToken}` },
    });
    assert.equal(agentRes.statusCode, 403);

    // 人类所有者查询系统运维状态与执行审计链校验
    const ownerStatusRes = await server.app.inject({
      method: "GET",
      url: "/api/system/status",
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(ownerStatusRes.statusCode, 200, ownerStatusRes.body);
    const statusJson = ownerStatusRes.json() as {
      migrations: { currentVersion: string; compatibleWithApp: boolean };
      backwardCompatLint: { ok: boolean };
      workspaceCounts: { docs: number };
    };
    assert.equal(statusJson.migrations.currentVersion, latestMigration);
    assert.equal(statusJson.migrations.compatibleWithApp, true);
    assert.equal(statusJson.backwardCompatLint.ok, true);
    assert.equal(statusJson.workspaceCounts.docs, 1);

    const auditRes = await server.app.inject({
      method: "POST",
      url: "/api/system/verify-audit",
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(auditRes.statusCode, 200);
    const auditJson = auditRes.json() as { ok: boolean; checked: number };
    assert.equal(auditJson.ok, true);
    assert.ok(auditJson.checked >= 1);

    // 确认最终迁移状态完全一致
    const migStatus = await getMigrationStatus(dstPool);
    assert.equal(migStatus.appliedCount, sourceMigrations.length);
    assert.equal(migStatus.drifted.length, 0);
  } finally {
    await server.app.close();
    await dstPool.end();
  }
});

test("external ledger prevents resurrection of purged documents and deleted memories", async () => {
  const src = new pg.Pool({ connectionString: sourceOwnerUrl });
  const dst = new pg.Pool({ connectionString: targetOwnerUrl });
  const registry = new OperationRegistry();
  const workspaceId = ulid();
  const ownerId = ulid();
  const backupDir = join(workDir, "anti-resurrection");
  const ledgerPath = join(backupDir, "deletion-ledger.ndjson");
  const priorPath = process.env.SYNO_DELETION_LEDGER_PATH;
  process.env.SYNO_DELETION_LEDGER_PATH = ledgerPath;
  try {
    const principal = await withWorkspaceClient(src, workspaceId, async (c) => {
      await c.query("insert into workspaces (id,slug,name) values ($1,$1,'Deletion replay')", [workspaceId]);
      const owner = (await c.query<PrincipalRow>(`insert into principals (id,workspace_id,kind,handle,display_name)
        values ($1,$2,'human','owner','Owner') returning *`, [ownerId, workspaceId])).rows[0]!;
      await c.query(`insert into grants (id,workspace_id,subject,relation,object,granted_by)
        values ($1,$2,'principal:'||$3,'owner','workspace:'||$2,$3)`, [ulid(), workspaceId, ownerId]);
      return owner;
    });
    const op = <T>(name: string, input: unknown) => registry.execute(name, input, { principal, credentialId: null,
      sessionId: null, pool: src, traceId: ulid(), audit: { audited: false } }) as Promise<T>;
    const { space } = await op<{ space: { id: string } }>("space.create", { name: "Memory replay" });
    const { node: doc } = await op<{ node: { id: string } }>("node.create", { spaceId: space.id, type: "doc", title: "Erased document" });
    const { node: child } = await op<{ node: { id: string } }>("node.create", { spaceId: space.id, parentId: doc.id, title: "Erased descendant" });
    const { memoryId } = await op<{ memoryId: string }>("memory.upsert", { kind: "fact", content: "Erased fact",
      sourceRefs: ["syno:document:" + doc.id], expectedRevision: 0 });
    await op("memory.review", { memoryId, expectedRevision: 1, decision: "confirm" });
    const first = await createBackup({ databaseUrl: sourceOwnerUrl, outDir: backupDir,
      outFile: join(backupDir, "before.tar.gz"), log: () => {} });
    assert.ok(!existsSync(ledgerPath));
    await op("node.delete", { nodeId: doc.id });
    await op("node.emptyTrash", { spaceId: space.id });
    await op("memory.delete", { memoryId, expectedRevision: 2 });
    const appended = readFileSync(ledgerPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(new Set(appended.map((item) => item.resourceId)), new Set([doc.id, child.id, memoryId]));
    // Rebuild the external ledger from database records, then verify export deduplication.
    await rm(ledgerPath);
    for (const label of ["after", "again"]) {
      await createBackup({ databaseUrl: sourceOwnerUrl, outFile: join(backupDir, label + ".tar.gz"),
        deletionLedgerPath: ledgerPath, log: () => {} });
    }
    assert.equal(readFileSync(ledgerPath, "utf8").trim().split("\n").length, 3);
    const restored = await restoreBackup({ archivePath: first.archivePath, databaseUrl: targetOwnerUrl,
      deletionLedgerPath: ledgerPath, filesDir: join(workDir, "replayed-files"), log: () => {} });
    assert.equal(restored.countsMatch, true);
    assert.equal(restored.replayedDeletions, 3);
    assert.equal(restored.auditChecks.every((check) => check.ok), true);
    await withReadClient(dst, workspaceId, async (c) => {
      assert.equal((await c.query("select id from nodes where id = any($1::text[])", [[doc.id, child.id]])).rowCount, 0);
      assert.deepEqual((await c.query("select status, content, source_refs, revision from memories where id = $1", [memoryId])).rows,
        [{ status: "deleted", content: "", source_refs: [], revision: "3" }]);
      assert.equal((await c.query("select id from memory_revisions where memory_id = $1", [memoryId])).rowCount, 0);
      assert.equal((await c.query("select resource_id from deleted_resources where workspace_id = $1", [workspaceId])).rowCount, 3);
      assert.equal((await c.query(`select id from changes where (node_id = any($1::text[]) or memory_id = $2)
        and (content_scrubbed_at is null or after_doc is not null or inverse is not null or payload->>'scrubbed' <> 'true')`,
      [[doc.id, child.id], memoryId])).rowCount, 0);
    });
  } finally {
    await src.end();
    await dst.end();
    if (priorPath === undefined) delete process.env.SYNO_DELETION_LEDGER_PATH;
    else process.env.SYNO_DELETION_LEDGER_PATH = priorPath;
  }
});
