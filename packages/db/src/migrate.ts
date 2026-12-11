import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const here = dirname(fileURLToPath(import.meta.url));
export const MIGRATIONS_DIR = join(here, "..", "migrations");
export const SYNO_SCHEMA_APP_VERSION = "0.1.0";

/** 固定 64 位整数咨询锁 ID，防止多实例并发启动或升级脚本竞态迁移 */
const MIGRATION_LOCK_KEY = 7390112026;

export interface MigrationFile {
  name: string;
  sql: string;
  checksum: string;
}

export interface AppliedMigrationRow {
  name: string;
  applied_at: Date;
  checksum: string | null;
  execution_ms: number | null;
  app_version: string | null;
}

export interface MigrationLintIssue {
  file: string;
  severity: "error" | "warning";
  rule: string;
  message: string;
}

export interface MigrationStatus {
  appVersion: string;
  currentVersion: string | null;
  latestVersion: string | null;
  totalMigrations: number;
  appliedCount: number;
  applied: Array<{
    name: string;
    appliedAt: string;
    checksum: string | null;
    executionMs: number | null;
    appVersion: string | null;
  }>;
  pending: string[];
  /** 已应用的迁移在磁盘上被修改（校验和不一致） */
  drifted: Array<{ name: string; expected: string; actual: string }>;
  /** 数据库中存在高于/未知于当前二进制的迁移（滚动升级 / N-1 兼容场景） */
  unknownInDb: string[];
  /** 当前数据库是否与本版本应用兼容（无待执行迁移且无校验和漂移） */
  compatibleWithApp: boolean;
  /** 是否处于向前兼容状态（DB 版本略高于旧版应用，依赖 Expand-and-Contract 策略） */
  aheadOfApp: boolean;
}

export interface MigrateOptions {
  /** 允许已应用迁移校验和漂移时继续执行（默认 false，快速失败防静默分叉） */
  allowDrift?: boolean;
  /** 仅升级到指定迁移文件名（含），用于测试旧版本备份向后兼容恢复升级 */
  targetVersion?: string;
}

export function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export async function listMigrationFiles(dir = MIGRATIONS_DIR): Promise<MigrationFile[]> {
  const names = (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort();
  const out: MigrationFile[] = [];
  for (const name of names) {
    const sql = await readFile(join(dir, name), "utf8");
    out.push({ name, sql, checksum: sha256Text(sql) });
  }
  return out;
}

/**
 * 静态检查所有迁移脚本是否遵循 Syno 的「向后兼容（Expand-and-Contract）」策略：
 * 1. 文件名必须为 `NNNN_description.sql` 且单调递增；
 * 2. 禁止在单次迁移中执行不可逆破坏性 DDL（DROP TABLE / DROP COLUMN / TRUNCATE / RENAME），
 *    除非脚本内显式标注 `-- syno-migration: allow-destructive`；
 * 3. `ALTER TABLE ... ADD COLUMN ... NOT NULL` 必须带 `DEFAULT`，否则旧代码写入会报错。
 */
export async function lintMigrations(dir = MIGRATIONS_DIR): Promise<MigrationLintIssue[]> {
  const files = await listMigrationFiles(dir);
  const issues: MigrationLintIssue[] = [];
  let prevNum = 0;

  for (const f of files) {
    const match = /^(\d{4})_[a-z0-9_]+\.sql$/.exec(f.name);
    if (!match) {
      issues.push({
        file: f.name,
        severity: "error",
        rule: "naming",
        message: "迁移文件名必须匹配 NNNN_snake_case.sql 格式",
      });
    } else {
      const num = Number(match[1]);
      if (num <= prevNum) {
        issues.push({
          file: f.name,
          severity: "error",
          rule: "monotonic-order",
          message: `迁移序号 ${num} 未严格大于前序 ${prevNum}`,
        });
      }
      prevNum = num;
    }

    const allowDestructive = /--\s*syno-migration:\s*allow-destructive/i.test(f.sql);
    // 去掉 SQL 行注释与块注释后做规则检查，避免注释里的示例文字误报
    const stripped = f.sql
      .replace(/\/\*[\s\S]*?\*\//g, " ")
      .replace(/--[^\n]*/g, " ");

    if (!allowDestructive) {
      const destructivePatterns: Array<{ rule: string; re: RegExp; msg: string }> = [
        {
          rule: "no-drop-table",
          re: /\bdrop\s+table\b/i,
          msg: "禁止在普通升级迁移中 DROP TABLE（违反 N-1 滚动升级兼容性）",
        },
        {
          rule: "no-drop-column",
          re: /\balter\s+table\b[^;]*\bdrop\s+column\b/i,
          msg: "禁止直接 DROP COLUMN，请按 Expand-and-Contract 在下一个大版本清理",
        },
        {
          rule: "no-truncate",
          re: /\btruncate\s+table\b/i,
          msg: "禁止在迁移中 TRUNCATE TABLE",
        },
        {
          rule: "no-rename",
          re: /\balter\s+table\b[^;]*\brename\s+(?:column|to)\b/i,
          msg: "禁止直接 RENAME 表或列，会导致旧版本服务读不到原列",
        },
      ];
      for (const p of destructivePatterns) {
        if (p.re.test(stripped)) {
          issues.push({
            file: f.name,
            severity: "error",
            rule: p.rule,
            message: p.msg,
          });
        }
      }
    }

    // 检查 ADD COLUMN ... NOT NULL 是否缺省 DEFAULT（忽略 CREATE TABLE 内的定义）
    const addColMatches = stripped.matchAll(
      /\balter\s+table\s+[\w."]+\s+add\s+column\b[^;]+/gi,
    );
    for (const m of addColMatches) {
      const stmt = m[0];
      if (/\bnot\s+null\b/i.test(stmt) && !/\bdefault\b/i.test(stmt)) {
        issues.push({
          file: f.name,
          severity: "error",
          rule: "not-null-requires-default",
          message: "ALTER TABLE ADD COLUMN NOT NULL 必须提供 DEFAULT，保证存量数据与 N-1 代码兼容",
        });
      }
    }
  }

  return issues;
}

async function ensureSchemaMigrationsTable(client: pg.Pool | pg.PoolClient): Promise<void> {
  await client.query(`
    create table if not exists schema_migrations (
      name text primary key,
      applied_at timestamptz not null default now()
    )
  `);
  // 向后兼容地追加元数据列（早期版本只有 name, applied_at）
  await client.query(`
    alter table schema_migrations
      add column if not exists checksum text,
      add column if not exists execution_ms integer,
      add column if not exists app_version text
  `);
}

/**
 * 读取数据库迁移状态（只读元数据，不执行未应用的迁移）。
 * 可传入 databaseUrl 或已有的 pg.Pool（例如服务端 /health 或 /api/system/status）。
 */
export async function getMigrationStatus(
  databaseUrlOrPool: string | pg.Pool,
  dir = MIGRATIONS_DIR,
): Promise<MigrationStatus> {
  const ownPool = typeof databaseUrlOrPool === "string";
  const pool = ownPool
    ? new pg.Pool({ connectionString: databaseUrlOrPool, max: 1 })
    : databaseUrlOrPool;
  try {
    const files = await listMigrationFiles(dir);
    const fileMap = new Map(files.map((f) => [f.name, f]));

    const exists = (
      await pool.query<{ ok: string | null }>(
        "select to_regclass('public.schema_migrations')::text as ok",
      )
    ).rows[0]?.ok;

    let appliedRows: AppliedMigrationRow[] = [];
    if (exists) {
      // 兼容尚未追加新列的老库（改用 pg_attribute 避免 information_schema 视图扫描开销）
      const cols = new Set(
        (
          await pool.query<{ column_name: string }>(
            `select attname as column_name
               from pg_attribute
              where attrelid = 'public.schema_migrations'::regclass
                and attnum > 0
                and not attisdropped`,
          )
        ).rows.map((r) => r.column_name),
      );
      const hasMeta = cols.has("checksum") && cols.has("execution_ms") && cols.has("app_version");
      const sql = hasMeta
        ? "select name, applied_at, checksum, execution_ms, app_version from schema_migrations order by name asc"
        : "select name, applied_at, null::text as checksum, null::integer as execution_ms, null::text as app_version from schema_migrations order by name asc";
      appliedRows = (await pool.query<AppliedMigrationRow>(sql)).rows;
    }

    const doneMap = new Map(appliedRows.map((r) => [r.name, r]));
    const pending: string[] = [];
    const drifted: Array<{ name: string; expected: string; actual: string }> = [];

    for (const f of files) {
      const row = doneMap.get(f.name);
      if (!row) {
        pending.push(f.name);
      } else if (row.checksum && row.checksum !== f.checksum) {
        drifted.push({ name: f.name, expected: row.checksum, actual: f.checksum });
      }
    }

    const unknownInDb = appliedRows
      .filter((r) => !fileMap.has(r.name))
      .map((r) => r.name);

    const currentVersion = appliedRows.length ? appliedRows[appliedRows.length - 1]!.name : null;
    const latestVersion = files.length ? files[files.length - 1]!.name : null;

    return {
      appVersion: SYNO_SCHEMA_APP_VERSION,
      currentVersion,
      latestVersion,
      totalMigrations: files.length,
      appliedCount: appliedRows.length,
      applied: appliedRows.map((r) => ({
        name: r.name,
        appliedAt: r.applied_at.toISOString(),
        checksum: r.checksum,
        executionMs: r.execution_ms,
        appVersion: r.app_version,
      })),
      pending,
      drifted,
      unknownInDb,
      compatibleWithApp: pending.length === 0 && drifted.length === 0,
      aheadOfApp: unknownInDb.length > 0,
    };
  } finally {
    if (ownPool) await pool.end();
  }
}

/**
 * 事务化、咨询锁保护、带 SHA-256 校验和与向后兼容元数据回填的数据库迁移器。
 * 保持与早期 `(databaseUrl, log)` 签名完全兼容。
 */
export async function migrate(
  databaseUrl: string,
  log = console.log,
  opts: MigrateOptions = {},
): Promise<string[]> {
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 1 });
  const applied: string[] = [];
  const lockClient = await pool.connect();
  try {
    await lockClient.query("select pg_advisory_lock($1)", [MIGRATION_LOCK_KEY]);
    await ensureSchemaMigrationsTable(lockClient);

    const existingRows = (
      await lockClient.query<AppliedMigrationRow>(
        "select name, applied_at, checksum, execution_ms, app_version from schema_migrations order by name asc",
      )
    ).rows;
    const done = new Map(existingRows.map((r) => [r.name, r]));

    const files = await listMigrationFiles(MIGRATIONS_DIR);

    for (const file of files) {
      if (opts.targetVersion && file.name > opts.targetVersion) break;
      const prev = done.get(file.name);
      if (prev) {
        if (!prev.checksum) {
          // 首次从老版本升级上来：静默回填历史迁移的校验和
          await lockClient.query(
            "update schema_migrations set checksum = $2, app_version = coalesce(app_version, $3) where name = $1",
            [file.name, file.checksum, SYNO_SCHEMA_APP_VERSION],
          );
        } else if (prev.checksum !== file.checksum && !opts.allowDrift) {
          throw new Error(
            `迁移文件 ${file.name} 校验和漂移（数据库=${prev.checksum.slice(0, 12)}，磁盘=${file.checksum.slice(0, 12)}）。请勿直接修改已应用的迁移文件，应新增后续编号迁移。`,
          );
        }
        continue;
      }

      const start = Date.now();
      try {
        await lockClient.query("begin");
        await lockClient.query("select set_config('app.rls_bypass', 'on', true)");
        await lockClient.query(file.sql);
        const elapsed = Date.now() - start;
        await lockClient.query(
          `insert into schema_migrations (name, checksum, execution_ms, app_version)
           values ($1, $2, $3, $4)`,
          [file.name, file.checksum, elapsed, SYNO_SCHEMA_APP_VERSION],
        );
        await lockClient.query("commit");
        applied.push(file.name);
        log(`applied ${file.name} (${elapsed}ms)`);
      } catch (e) {
        await lockClient.query("rollback").catch(() => {});
        throw e;
      }
    }
  } finally {
    await lockClient.query("select pg_advisory_unlock($1)", [MIGRATION_LOCK_KEY]).catch(() => {});
    lockClient.release();
    await pool.end();
  }
  return applied;
}
