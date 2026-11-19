import "dotenv/config";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createPool, getMigrationStatus, lintMigrations, migrate } from "@syno/db";
import { verifyAuditChain } from "@syno/operations";
import { createBackup } from "./lib/ops-backup.js";

const execFileAsync = promisify(execFile);

const flags = new Set(process.argv.slice(2));
if (flags.has("--help") || flags.has("-h")) {
  console.log(`用法：pnpm syno:upgrade [选项]
  --dry-run        仅执行迁移兼容性检查与状态预检，不做任何写入
  --skip-backup    跳过升级前自动备份（不推荐）
  --skip-build     跳过前端与类型构建检查
  --docker         以 docker compose -f docker-compose.prod.yml up -d --build 重建生产容器
  --pull           升级前先执行 git pull --ff-only`);
  process.exit(0);
}

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error("缺少 DATABASE_URL");
  process.exit(1);
}

async function runCmd(cmd: string, args: string[], label: string) {
  console.log(`→ ${label} ...`);
  const { stdout, stderr } = await execFileAsync(cmd, args, { maxBuffer: 16 * 1024 * 1024 });
  if (stdout.trim()) console.log(stdout.trim());
  if (stderr.trim()) console.error(stderr.trim());
}

console.log("=== Syno 同知一键安全升级 ===");

// 1. 拉取最新代码（可选）
if (flags.has("--pull") && !flags.has("--dry-run")) {
  await runCmd("git", ["pull", "--ff-only"], "拉取最新代码（fast-forward）");
}

// 2. 迁移向后兼容性静态检查
console.log("→ 校验所有 SQL 迁移是否满足向后兼容（Expand-and-Contract）策略 ...");
const lintIssues = await lintMigrations();
const fatalIssues = lintIssues.filter((i) => i.severity === "error");
if (fatalIssues.length > 0) {
  for (const i of fatalIssues) {
    console.error(`  [错误] ${i.file} (${i.rule}): ${i.message}`);
  }
  console.error("✗ 迁移兼容性检查未通过，已中止升级。");
  process.exit(1);
}
console.log("✓ 迁移脚本向后兼容检查通过");

// 3. 预检数据库状态
const beforeStatus = await getMigrationStatus(databaseUrl);
console.log(
  `✓ 当前 Schema：${beforeStatus.currentVersion ?? "未初始化"}，待执行迁移：${beforeStatus.pending.length} 个`,
);
if (beforeStatus.drifted.length > 0) {
  console.error("✗ 检测到历史迁移校验和漂移，请人工核查后再升级：", beforeStatus.drifted);
  process.exit(1);
}

if (flags.has("--dry-run")) {
  console.log("✓ --dry-run 预检完成，未修改任何数据。");
  process.exit(0);
}

// 4. 升级前自动备份
let preBackupPath: string | null = null;
if (!flags.has("--skip-backup")) {
  const backup = await createBackup({
    databaseUrl,
    label: "pre-upgrade",
    retain: 10,
  });
  preBackupPath = backup.archivePath;
}

try {
  // 5. 执行事务化增量迁移（带咨询锁与校验和）
  const applied = await migrate(databaseUrl);
  console.log(applied.length ? `✓ 已应用 ${applied.length} 个迁移：${applied.join(", ")}` : "✓ 数据库结构已是最新");

  // 6. 构建或重建 Docker 生产栈
  if (flags.has("--docker")) {
    await runCmd(
      "docker",
      ["compose", "-f", "docker-compose.prod.yml", "up", "-d", "--build"],
      "重建并平滑拉起 2C4G 生产栈",
    );
  } else if (!flags.has("--skip-build")) {
    await runCmd("pnpm", ["typecheck"], "执行全仓库 TypeScript 类型检查");
    await runCmd("pnpm", ["--filter", "@syno/web", "build"], "构建前端生产资源");
  }

  // 7. 升级后校验所有工作空间审计哈希链
  const pool = createPool(databaseUrl);
  try {
    const workspaces = (await pool.query<{ id: string }>("select id from workspaces")).rows;
    for (const ws of workspaces) {
      const check = await verifyAuditChain(pool, ws.id);
      if (!check.ok) {
        throw new Error(`工作空间 ${ws.id} 审计链异常（seq=${check.brokenAt ?? "?"}）`);
      }
    }
    console.log(`✓ 升级后审计哈希链完整（已校验 ${workspaces.length} 个工作空间）`);
  } finally {
    await pool.end();
  }

  console.log("=== ✅ Syno 升级完成 ===");
} catch (err) {
  console.error("✗ 升级过程发生错误：", err instanceof Error ? err.message : String(err));
  if (preBackupPath) {
    console.error(`\n回滚命令：\n  pnpm restore "${preBackupPath}" --yes\n`);
  }
  process.exit(1);
}
