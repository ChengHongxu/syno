import "dotenv/config";
import { getMigrationStatus, lintMigrations, migrate } from "@syno/db";

const args = new Set(process.argv.slice(2));

if (args.has("--lint")) {
  const issues = await lintMigrations();
  if (issues.length === 0) {
    console.log("✓ 所有迁移脚本均符合向后兼容（Expand-and-Contract）策略");
    process.exit(0);
  }
  for (const issue of issues) {
    console.error(`[${issue.severity}] ${issue.file} (${issue.rule}): ${issue.message}`);
  }
  process.exit(issues.some((i) => i.severity === "error") ? 1 : 0);
}

const url = process.env.MIGRATION_DATABASE_URL ?? process.env.DATABASE_URL;
if (!url) {
  console.error("缺少 MIGRATION_DATABASE_URL 或 DATABASE_URL");
  process.exit(1);
}

if (args.has("--status")) {
  const status = await getMigrationStatus(url);
  console.log(JSON.stringify(status, null, 2));
  process.exit(status.drifted.length > 0 ? 1 : 0);
}

const applied = await migrate(url, console.log, {
  allowDrift: args.has("--allow-drift"),
});
console.log(applied.length ? `已应用 ${applied.length} 个迁移` : "数据库已是最新");
