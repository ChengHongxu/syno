import "dotenv/config";
import { createBackup, maintenanceDatabaseUrl } from "./lib/ops-backup.js";

function parseArgs(argv: string[]) {
  const out: {
    outDir?: string;
    outFile?: string;
    label?: string;
    retain?: number;
    filesDir?: string;
    databaseUrl?: string;
    pgContainer?: string;
    help?: boolean;
  } = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--help" || a === "-h") out.help = true;
    else if (a === "--out-dir") out.outDir = argv[++i];
    else if (a === "--out" || a === "-o") out.outFile = argv[++i];
    else if (a === "--label") out.label = argv[++i];
    else if (a === "--retain") out.retain = Number(argv[++i]);
    else if (a === "--files-dir") out.filesDir = argv[++i];
    else if (a === "--database-url") out.databaseUrl = argv[++i];
    else if (a === "--pg-container") out.pgContainer = argv[++i];
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
if (args.help) {
  console.log(`用法：pnpm backup [选项]
  --out, -o <路径>         指定输出 .tar.gz 文件路径
  --out-dir <目录>         指定备份目录（默认 .data/backups）
  --label <标签>           备份文件名附加标签（如 pre-upgrade）
  --retain <数量>          仅保留最近 N 份自动命名的备份，其余自动清理
  --files-dir <目录>       附件目录（默认 SYNO_FILES_DIR 或 .data/files）
  --database-url <URL>     覆盖 MIGRATION_DATABASE_URL / DATABASE_URL
  --pg-container <名称>    显式指定 Postgres Docker 容器名`);
  process.exit(0);
}

const databaseUrl = maintenanceDatabaseUrl(args.databaseUrl);
if (!databaseUrl) {
  console.error("缺少 MIGRATION_DATABASE_URL 或 DATABASE_URL，请检查 .env 或传入 --database-url");
  process.exit(1);
}

const result = await createBackup({
  databaseUrl,
  filesDir: args.filesDir,
  outDir: args.outDir,
  outFile: args.outFile,
  label: args.label,
  retain: args.retain,
  pgContainer: args.pgContainer,
});

console.log(
  JSON.stringify(
    {
      archivePath: result.archivePath,
      sizeBytes: result.sizeBytes,
      schemaVersion: result.manifest.schemaVersion,
      counts: result.manifest.counts,
      prunedCount: result.pruned.length,
    },
    null,
    2,
  ),
);
