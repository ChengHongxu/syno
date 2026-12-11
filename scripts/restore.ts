import "dotenv/config";
import { restoreBackup, maintenanceDatabaseUrl } from "./lib/ops-backup.js";

function parseArgs(argv: string[]) {
  const out: {
    archivePath?: string;
    databaseUrl?: string;
    filesDir?: string;
    pgContainer?: string;
    verifyOnly?: boolean;
    noMigrate?: boolean;
    yes?: boolean;
    help?: boolean;
  } = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--help" || a === "-h") out.help = true;
    else if (a === "--verify-only") out.verifyOnly = true;
    else if (a === "--no-migrate") out.noMigrate = true;
    else if (a === "--yes" || a === "-y") out.yes = true;
    else if (a === "--database-url") out.databaseUrl = argv[++i];
    else if (a === "--files-dir") out.filesDir = argv[++i];
    else if (a === "--pg-container") out.pgContainer = argv[++i];
    else if (!a.startsWith("-") && !out.archivePath) out.archivePath = a;
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
if (args.help || !args.archivePath) {
  console.log(`用法：pnpm restore <备份文件.tar.gz> [选项]
  --verify-only            仅校验归档结构与 SHA-256 校验和，不改动数据库与附件
  --yes, -y                确认覆盖目标数据库（非演练模式必须显式传入）
  --no-migrate             恢复后不自动执行向后兼容增量迁移
  --database-url <URL>     覆盖目标 MIGRATION_DATABASE_URL / DATABASE_URL
  --files-dir <目录>       覆盖附件恢复目录（默认 SYNO_FILES_DIR 或 .data/files）
  --pg-container <名称>    显式指定 Postgres Docker 容器名`);
  process.exit(args.help ? 0 : 1);
}

const databaseUrl = maintenanceDatabaseUrl(args.databaseUrl);
if (!databaseUrl && !args.verifyOnly) {
  console.error("缺少 MIGRATION_DATABASE_URL 或 DATABASE_URL，请检查 .env 或传入 --database-url");
  process.exit(1);
}

if (!args.verifyOnly && !args.yes) {
  console.error(
    "恢复操作会覆盖目标数据库内容。请先用 --verify-only 校验备份，再传入 --yes 确认执行。",
  );
  process.exit(1);
}

const result = await restoreBackup({
  archivePath: args.archivePath,
  databaseUrl: databaseUrl ?? "",
  filesDir: args.filesDir,
  verifyOnly: args.verifyOnly,
  autoMigrate: !args.noMigrate,
  pgContainer: args.pgContainer,
});

console.log(JSON.stringify(result, null, 2));
