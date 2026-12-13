import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { createPool, getMigrationStatus, migrate, withSystemClient, SYNO_SCHEMA_APP_VERSION, type Sql } from "@syno/db";
import {
  DELETION_RECORD_COLUMNS, deduplicateDeletions, deletionLedgerPath, exportDeletionLedger, readDeletionLedger, scrubDeletedResourceArtifacts,
  upsertDeletedResource, verifyAuditChain, type DeletionRecord,
} from "@syno/operations";
import { sha256Hex } from "@syno/shared";
type PoolClient = Parameters<Parameters<typeof withSystemClient>[1]>[0];

const execFileAsync = promisify(execFile);

export interface BackupManifest {
  format: "syno-backup/v1";
  createdAt: string;
  label?: string;
  appVersion: string;
  pgVersion: string;
  schemaVersion: string | null;
  migrations: string[];
  counts: {
    workspaces: number;
    spaces: number;
    nodes: number;
    changes: number;
    files: number;
    shareLinks: number;
  };
  auditHeads: Array<{ workspaceId: string; seq: string; hash: string }>;
  hasFiles: boolean;
  filesByteSize: number;
  checksums: {
    databaseDump: string;
    filesTar: string | null;
  };
}

export interface CreateBackupOptions {
  databaseUrl: string;
  filesDir?: string;
  outDir?: string;
  outFile?: string;
  deletionLedgerPath?: string;
  label?: string;
  retain?: number;
  pgContainer?: string;
  log?: (msg: string) => void;
}

export interface CreateBackupResult {
  archivePath: string;
  sizeBytes: number;
  manifest: BackupManifest;
  pruned: string[];
}

export interface InspectBackupResult {
  valid: boolean;
  manifest: BackupManifest | null;
  errors: string[];
}

export interface RestoreBackupOptions {
  archivePath: string;
  deletionLedgerPath?: string;
  databaseUrl: string;
  filesDir?: string;
  verifyOnly?: boolean;
  autoMigrate?: boolean;
  pgContainer?: string;
  log?: (msg: string) => void;
}

export interface RestoreBackupResult {
  verified: boolean;
  restored: boolean;
  manifest: BackupManifest;
  appliedMigrations: string[];
  countsMatch: boolean;
  replayedDeletions: number;
  restoredCounts?: BackupManifest["counts"];
  auditChecks: Array<{ workspaceId: string; ok: boolean; checked: number }>;
}

interface PgToolEnv {
  mode: "local" | "docker";
  container?: string;
  host: string;
  port: string;
  user: string;
  password: string;
  database: string;
}

export function maintenanceDatabaseUrl(explicit?: string): string | undefined {
  return explicit ?? process.env.MIGRATION_DATABASE_URL ?? process.env.DATABASE_URL;
}

export function defaultFilesDir(): string {
  return resolve(process.env.SYNO_FILES_DIR ?? ".data/files");
}

export function defaultBackupsDir(): string {
  return resolve(process.env.SYNO_BACKUPS_DIR ?? ".data/backups");
}

function deletionPaths(archivePath: string, explicit?: string) {
  return [...new Set([join(dirname(archivePath), "deletion-ledger.ndjson"), deletionLedgerPath(explicit)])];
}

function parseDatabaseUrl(databaseUrl: string): {
  host: string;
  port: string;
  user: string;
  password: string;
  database: string;
} {
  const u = new URL(databaseUrl);
  const database = decodeURIComponent(u.pathname.replace(/^\//, ""));
  if (!database) throw new Error("DATABASE_URL 缺少数据库名");
  return {
    host: u.hostname || "127.0.0.1",
    port: u.port || "5432",
    user: decodeURIComponent(u.username || "postgres"),
    password: decodeURIComponent(u.password || ""),
    database,
  };
}

async function hasLocalBinary(bin: string): Promise<boolean> {
  try {
    await execFileAsync("which", [bin]);
    return true;
  } catch {
    return false;
  }
}

async function detectPgContainer(port: string, preferred?: string): Promise<string | null> {
  const explicit = preferred ?? process.env.SYNO_PG_CONTAINER;
  if (explicit) return explicit;
  try {
    const { stdout } = await execFileAsync("docker", [
      "ps",
      "--format",
      "{{.Names}}\t{{.Image}}\t{{.Ports}}",
    ]);
    const lines = stdout
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    // 优先匹配映射了目标宿主机端口的 postgres 容器
    for (const line of lines) {
      const [name, image, ports] = line.split("\t");
      if (!name || !image) continue;
      if (/postgres|paradedb/i.test(image) && ports?.includes(`:${port}->5432`)) {
        return name;
      }
    }
    // 其次匹配名字含 syno 和 postgres 的容器
    for (const line of lines) {
      const [name, image] = line.split("\t");
      if (name && image && /postgres|paradedb/i.test(image) && /syno/i.test(name)) {
        return name;
      }
    }
  } catch {
    return null;
  }
  return null;
}

async function resolvePgToolEnv(databaseUrl: string, pgContainer?: string): Promise<PgToolEnv> {
  const parsed = parseDatabaseUrl(databaseUrl);
  if (await hasLocalBinary("pg_dump") && (await hasLocalBinary("pg_restore"))) {
    return { mode: "local", ...parsed };
  }
  const container = await detectPgContainer(parsed.port, pgContainer);
  if (container) {
    return { mode: "docker", container, ...parsed };
  }
  throw new Error(
    "未找到本机 pg_dump/pg_restore，也未检测到运行中的 Postgres Docker 容器。请安装 postgresql-client 或设置 SYNO_PG_CONTAINER。",
  );
}

async function sha256File(filePath: string): Promise<string> {
  return new Promise((resolveHash, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolveHash(hash.digest("hex")));
    stream.on("error", reject);
  });
}

async function dirTotalSize(dir: string): Promise<number> {
  if (!existsSync(dir)) return 0;
  let total = 0;
  const entries = await readdir(dir, { withFileTypes: true });
  for (const e of entries) {
    const p = join(dir, e.name);
    if (e.isDirectory()) total += await dirTotalSize(p);
    else if (e.isFile()) total += (await stat(p)).size;
  }
  return total;
}

async function runPgDump(env: PgToolEnv, destDumpPath: string): Promise<void> {
  const dumpArgs = [
    "--format=custom",
    "--enable-row-security",
    "--compress=6",
    "--no-owner",
    "-U",
    env.user,
    "-d",
    env.database,
  ];
  const cmd = env.mode === "local" ? "pg_dump" : "docker";
  const args =
    env.mode === "local"
      ? ["-h", env.host, "-p", env.port, ...dumpArgs]
      : [
          "exec",
          "-i",
          "-e",
          "PGPASSWORD",
          "-e",
          "PGOPTIONS",
          env.container!,
          "pg_dump",
          "-h",
          "127.0.0.1",
          "-p",
          "5432",
          ...dumpArgs,
        ];

  await new Promise<void>((res, rej) => {
    const child = spawn(cmd, args, {
      env: { ...process.env, PGPASSWORD: env.password, PGOPTIONS: "-c app.rls_bypass=on" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const out = createWriteStream(destDumpPath);
    let stderr = "";
    child.stdout.pipe(out);
    child.stderr.on("data", (d) => (stderr += String(d)));
    child.on("error", rej);
    out.on("error", rej);
    child.on("close", (code) => {
      out.end(() => {
        if (code === 0) res();
        else rej(new Error(`pg_dump 失败（exit ${code}）：${stderr.trim()}`));
      });
    });
  });
}

async function runPgRestore(env: PgToolEnv, srcDumpPath: string): Promise<void> {
  const restoreArgs = [
    "--clean",
    "--if-exists",
    "--no-owner",
    "--single-transaction",
    "-U",
    env.user,
    "-d",
    env.database,
  ];
  const cmd = env.mode === "local" ? "pg_restore" : "docker";
  const args =
    env.mode === "local"
      ? ["-h", env.host, "-p", env.port, ...restoreArgs]
      : [
          "exec",
          "-i",
          "-e",
          "PGPASSWORD",
          "-e",
          "PGOPTIONS",
          env.container!,
          "pg_restore",
          "-h",
          "127.0.0.1",
          "-p",
          "5432",
          ...restoreArgs,
        ];

  await new Promise<void>((res, rej) => {
    const child = spawn(cmd, args, {
      env: { ...process.env, PGPASSWORD: env.password, PGOPTIONS: "-c app.rls_bypass=on" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const input = createReadStream(srcDumpPath);
    let stderr = "";
    input.pipe(child.stdin);
    child.stderr.on("data", (d) => (stderr += String(d)));
    child.on("error", rej);
    input.on("error", rej);
    child.on("close", (code) => {
      if (code === 0) res();
      else rej(new Error(`pg_restore 失败（exit ${code}）：${stderr.trim()}`));
    });
  });
}

async function queryCounts(pool: Pick<Sql, "query">): Promise<BackupManifest["counts"]> {
  const safeCount = async (table: string): Promise<number> => {
    const exists = (
      await pool.query<{ ok: string | null }>("select to_regclass($1)::text as ok", [`public.${table}`])
    ).rows[0]?.ok;
    if (!exists) return 0;
    const r = await pool.query<{ c: string }>(`select count(*)::text as c from ${table}`);
    return Number(r.rows[0]?.c ?? 0);
  };
  return {
    workspaces: await safeCount("workspaces"),
    spaces: await safeCount("spaces"),
    nodes: await safeCount("nodes"),
    changes: await safeCount("changes"),
    files: await safeCount("files"),
    shareLinks: await safeCount("share_links"),
  };
}

/**
 * 生成完整自包含备份包（PostgreSQL custom dump + 本地内容寻址附件 + SHA-256 校验清单）。
 */
export async function createBackup(opts: CreateBackupOptions): Promise<CreateBackupResult> {
  const log = opts.log ?? console.log;
  const filesDir = resolve(opts.filesDir ?? defaultFilesDir());
  const outDir = resolve(opts.outDir ?? defaultBackupsDir());
  const pgEnv = await resolvePgToolEnv(opts.databaseUrl, opts.pgContainer);

  const stamp = new Date().toISOString().replace(/[:.]/g, "-").replace(/Z$/, "Z");
  const safeLabel = opts.label ? `-${opts.label.replace(/[^a-zA-Z0-9_-]/g, "")}` : "";
  const archivePath = resolve(opts.outFile ?? join(outDir, `syno-backup-${stamp}${safeLabel}.tar.gz`));
  await mkdir(dirname(archivePath), { recursive: true });

  const stageDir = await mkdtemp(join(tmpdir(), "syno-backup-"));
  const pool = createPool(opts.databaseUrl);

  try {
    log(`正在采集数据库元信息（模式：${pgEnv.mode === "docker" ? `docker:${pgEnv.container}` : "本机"}）...`);
    const pgVersion =
      (await pool.query<{ v: string }>("select current_setting('server_version') as v")).rows[0]
        ?.v ?? "unknown";
    const status = await getMigrationStatus(pool);
    const { counts, auditHeads } = await withSystemClient(pool, async (c) => {
      const counts = await queryCounts(c);
      const auditHeads = (await c.query<BackupManifest["auditHeads"][number]>(
        `select distinct on (workspace_id) workspace_id as "workspaceId", seq::text, hash
           from changes order by workspace_id, seq desc`,
      )).rows;
      return { counts, auditHeads };
    });

    const dumpPath = join(stageDir, "database.dump");
    log("正在导出 PostgreSQL 自定义格式快照（database.dump）...");
    await runPgDump(pgEnv, dumpPath);
    const databaseDumpHash = await sha256File(dumpPath);
    await withSystemClient(pool, async (c) => {
      if (!(await c.query("select to_regclass('public.deleted_resources') as ledger")).rows[0]?.ledger) return;
      const records = (await c.query<DeletionRecord>(`select ${DELETION_RECORD_COLUMNS} from deleted_resources order by workspace_id, resource_ref`)).rows;
      for (const path of deletionPaths(archivePath, opts.deletionLedgerPath)) await exportDeletionLedger(path, records);
    });

    let hasFiles = false;
    let filesByteSize = 0;
    let filesTarHash: string | null = null;
    if (existsSync(filesDir)) {
      filesByteSize = await dirTotalSize(filesDir);
      const filesTarPath = join(stageDir, "files.tar");
      log(`正在归档附件目录（${filesDir}，${filesByteSize} 字节）...`);
      await execFileAsync("tar", ["-cf", filesTarPath, "-C", filesDir, "."]);
      filesTarHash = await sha256File(filesTarPath);
      hasFiles = true;
    }

    const manifest: BackupManifest = {
      format: "syno-backup/v1",
      createdAt: new Date().toISOString(),
      ...(opts.label ? { label: opts.label } : {}),
      appVersion: SYNO_SCHEMA_APP_VERSION,
      pgVersion,
      schemaVersion: status.currentVersion,
      migrations: status.applied.map((a) => a.name),
      counts,
      auditHeads,
      hasFiles,
      filesByteSize,
      checksums: {
        databaseDump: databaseDumpHash,
        filesTar: filesTarHash,
      },
    };
    await writeFile(join(stageDir, "manifest.json"), JSON.stringify(manifest, null, 2), "utf8");

    const tmpOut = `${archivePath}.tmp-${process.pid}`;
    const tarItems = ["manifest.json", "database.dump", ...(hasFiles ? ["files.tar"] : [])];
    await execFileAsync("tar", ["-czf", tmpOut, "-C", stageDir, ...tarItems]);
    await rename(tmpOut, archivePath);

    const sizeBytes = (await stat(archivePath)).size;

    const pruned: string[] = [];
    if (opts.retain && opts.retain > 0 && !opts.outFile) {
      const files = (await readdir(outDir))
        .filter((f) => f.startsWith("syno-backup-") && f.endsWith(".tar.gz"))
        .sort()
        .reverse();
      for (const old of files.slice(opts.retain)) {
        const p = join(outDir, old);
        await unlink(p).catch(() => {});
        pruned.push(p);
      }
    }

    log(`✓ 备份完成：${archivePath}（${(sizeBytes / 1024).toFixed(1)} KB）`);
    return { archivePath, sizeBytes, manifest, pruned };
  } finally {
    await pool.end();
    await rm(stageDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * 校验 tar 归档条目安全性：拒绝绝对路径、父目录穿越（..）以及符号链接/硬链接/设备文件，防止 Tar Slip。
 */
async function assertSafeTarArchive(archivePath: string, gzip: boolean): Promise<void> {
  const listFlag = gzip ? "-tzvf" : "-tvf";
  const { stdout } = await execFileAsync("tar", [listFlag, archivePath], {
    maxBuffer: 32 * 1024 * 1024,
  });
  for (const rawLine of stdout.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    const typeChar = line[0];
    if (typeChar !== "-" && typeChar !== "d") {
      throw new Error(`备份归档包含非法非普通文件条目（类型 '${typeChar}'）：${line}`);
    }
    // `tar -tvf` 的第 6 列之后为文件名（允许文件名包含空格）
    const parts = line.split(/\s+/);
    const entryName = parts.slice(5).join(" ");
    if (!entryName) continue;
    if (entryName.startsWith("/") || entryName.startsWith("\\")) {
      throw new Error(`备份归档包含绝对路径条目：${entryName}`);
    }
    const segs = entryName.split(/[\\/]+/);
    if (segs.includes("..")) {
      throw new Error(`备份归档包含目录穿越条目：${entryName}`);
    }
  }
}

/**
 * 校验备份归档结构与 SHA-256 校验和，不改动数据库或磁盘。
 */
export async function inspectBackup(archivePath: string): Promise<InspectBackupResult> {
  const stageDir = await mkdtemp(join(tmpdir(), "syno-inspect-"));
  const errors: string[] = [];
  try {
    const resolvedArchive = resolve(archivePath);
    await assertSafeTarArchive(resolvedArchive, true);
    await execFileAsync("tar", ["--no-same-owner", "--no-same-permissions", "-xzf", resolvedArchive, "-C", stageDir]);
    const manifestPath = join(stageDir, "manifest.json");
    if (!existsSync(manifestPath)) {
      return { valid: false, manifest: null, errors: ["归档中缺少 manifest.json"] };
    }
    const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as BackupManifest;
    if (manifest.format !== "syno-backup/v1") {
      errors.push(`不支持的备份格式：${String((manifest as { format?: unknown }).format)}`);
    }

    const dumpPath = join(stageDir, "database.dump");
    if (!existsSync(dumpPath)) {
      errors.push("归档中缺少 database.dump");
    } else {
      const actual = await sha256File(dumpPath);
      if (actual !== manifest.checksums?.databaseDump) {
        errors.push(`database.dump SHA-256 校验失败（期望 ${manifest.checksums?.databaseDump}，实际 ${actual}）`);
      }
    }

    if (manifest.hasFiles) {
      const filesTarPath = join(stageDir, "files.tar");
      if (!existsSync(filesTarPath)) {
        errors.push("manifest 声明包含附件，但归档中缺少 files.tar");
      } else {
        const actual = await sha256File(filesTarPath);
        if (actual !== manifest.checksums?.filesTar) {
          errors.push(`files.tar SHA-256 校验失败（期望 ${manifest.checksums?.filesTar}，实际 ${actual}）`);
        }
      }
    }

    return { valid: errors.length === 0, manifest, errors };
  } catch (e) {
    return {
      valid: false,
      manifest: null,
      errors: [e instanceof Error ? e.message : String(e)],
    };
  } finally {
    await rm(stageDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * 校验并恢复备份包：
 * 1. 先核验 SHA-256，校验失败绝不触碰目标数据库；
 * 2. 恢复 PostgreSQL 与本地附件；
 * 3. 若备份来自旧版本 schema 且 autoMigrate=true，自动平滑执行向后兼容增量迁移；
 * 4. 核对表行数并校验所有工作空间的审计哈希链完整性。
 */
async function replayDeletions(c: PoolClient, records: DeletionRecord[]) {
  if (!records.length) return 0;
  const workspaces = new Set((await c.query<{ id: string }>("select id from workspaces")).rows.map((row) => row.id));
  // Scrub every matching resource, including descendants, before deleting nodes with cascading foreign keys.
  const documents = new Map<string, string[]>();
  let replayed = 0;
  for (const record of records) {
    if (!workspaces.has(record.workspaceId)) continue;
    await upsertDeletedResource(c, record);
    const { workspaceId, resourceId, resourceKind } = record;
    if (resourceKind === "document") {
      const ids = documents.get(workspaceId) ?? [];
      ids.push(resourceId);
      documents.set(workspaceId, ids);
    } else {
      await c.query("delete from memory_revisions where workspace_id = $1 and memory_id = $2", [workspaceId, resourceId]);
      await c.query(`update memories set status = 'deleted', content = '', content_hash = $3, source_refs = '[]'::jsonb,
        semantic_key = null, confidence = null, review_reason = null, invalidation_reason = null,
        deleted_at = coalesce(deleted_at, $4), updated_at = greatest(updated_at, $4), revision = greatest(revision, $5)
        where workspace_id = $1 and id = $2`, [workspaceId, resourceId, sha256Hex(""), record.deletedAt, record.revision]);
    }
    await scrubDeletedResourceArtifacts(c, workspaceId, resourceKind, resourceId);
    replayed++;
  }
  for (const [workspaceId, ids] of documents) {
    const affected = (await c.query<{ id: string }>(`with recursive targets(id) as (
      select unnest($2::text[]) union select n.id from nodes n join targets t on n.parent_id = t.id where n.workspace_id = $1
    ) select id from targets`, [workspaceId, ids])).rows.map((row) => row.id);
    const known = new Set(ids);
    for (const id of affected) if (!known.has(id)) await scrubDeletedResourceArtifacts(c, workspaceId, "document", id);
    await c.query("delete from grants where workspace_id = $1 and object = any($2::text[])",
      [workspaceId, affected.map((id) => "node:" + id)]);
    await c.query("delete from nodes where workspace_id = $1 and id = any($2::text[])", [workspaceId, ids]);
  }
  return replayed;
}

export async function restoreBackup(opts: RestoreBackupOptions): Promise<RestoreBackupResult> {
  const log = opts.log ?? console.log;
  const archivePath = resolve(opts.archivePath);
  const filesDir = resolve(opts.filesDir ?? defaultFilesDir());

  log(`正在校验备份归档：${archivePath} ...`);
  const inspected = await inspectBackup(archivePath);
  if (!inspected.valid || !inspected.manifest) {
    throw new Error(`备份归档校验失败：\n- ${inspected.errors.join("\n- ")}`);
  }
  const manifest = inspected.manifest;
  log(
    `✓ 校验通过（格式 ${manifest.format}，Schema ${manifest.schemaVersion ?? "空"}，节点 ${manifest.counts.nodes}，审计记录 ${manifest.counts.changes}）`,
  );

  if (opts.verifyOnly) {
    return {
      verified: true,
      restored: false,
      manifest,
      appliedMigrations: [],
      countsMatch: true,
      replayedDeletions: 0,
      auditChecks: [],
    };
  }

  const pgEnv = await resolvePgToolEnv(opts.databaseUrl, opts.pgContainer);
  const stageDir = await mkdtemp(join(tmpdir(), "syno-restore-"));
  try {
    await assertSafeTarArchive(archivePath, true);
    await execFileAsync("tar", ["--no-same-owner", "--no-same-permissions", "-xzf", archivePath, "-C", stageDir]);

    log(`正在恢复 PostgreSQL 数据库（目标：${pgEnv.database}）...`);
    await runPgRestore(pgEnv, join(stageDir, "database.dump"));

    if (manifest.hasFiles) {
      const filesTarPath = join(stageDir, "files.tar");
      await assertSafeTarArchive(filesTarPath, false);
      await mkdir(filesDir, { recursive: true });
      log(`正在恢复附件文件到 ${filesDir} ...`);
      await execFileAsync("tar", ["--no-same-owner", "--no-same-permissions", "-xf", filesTarPath, "-C", filesDir]);
    }

    let appliedMigrations: string[] = [];
    if (opts.autoMigrate !== false) {
      log("正在检查是否需要向后兼容增量迁移...");
      appliedMigrations = await migrate(opts.databaseUrl, log);
    }

    // 恢复后核对行数与审计哈希链
    const pool = createPool(opts.databaseUrl);
    try {
      return await withSystemClient(pool, async (c) => {
        const originalCounts = await queryCounts(c);
        const ledgers = await Promise.all(deletionPaths(archivePath, opts.deletionLedgerPath).map(readDeletionLedger));
        const ledger = deduplicateDeletions(ledgers.flat());
        const replayedDeletions = await replayDeletions(c, ledger);
        const restoredCounts = await queryCounts(c);
        const countsMatch =
          restoredCounts.workspaces === manifest.counts.workspaces &&
          restoredCounts.spaces === manifest.counts.spaces &&
          (replayedDeletions > 0 ? originalCounts.nodes : restoredCounts.nodes) === manifest.counts.nodes &&
          restoredCounts.changes === manifest.counts.changes &&
          restoredCounts.files === manifest.counts.files &&
          (replayedDeletions > 0 ? originalCounts.shareLinks : restoredCounts.shareLinks) === manifest.counts.shareLinks;

        const workspaces = (
          await c.query<{ id: string }>("select id from workspaces order by id asc")
        ).rows;
        const auditChecks: Array<{ workspaceId: string; ok: boolean; checked: number }> = [];
        for (const ws of workspaces) {
          const check = await verifyAuditChain(c, ws.id);
          auditChecks.push({ workspaceId: ws.id, ok: check.ok, checked: check.checked });
        }
        const broken = auditChecks.filter((a) => !a.ok);
        if (broken.length > 0) {
          throw new Error(`恢复后审计链校验失败：${broken.map((b) => b.workspaceId).join(", ")}`);
        }
        log(
          `✓ 恢复与校验完成（表行数${countsMatch ? "完全一致" : "已升级兼容"}，审计链 ${auditChecks.length} 个工作空间全部完整）`,
        );
        return {
          verified: true,
          restored: true,
          manifest,
          appliedMigrations,
          countsMatch,
          replayedDeletions,
          restoredCounts,
          auditChecks,
        };
      });
    } finally {
      await pool.end();
    }
  } finally {
    await rm(stageDir, { recursive: true, force: true }).catch(() => {});
  }
}
