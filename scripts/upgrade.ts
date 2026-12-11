import "dotenv/config";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createPool, getMigrationStatus, lintMigrations, migrate, withSystemClient } from "@syno/db";
import { verifyAuditChain } from "@syno/operations";
import { createBackup, maintenanceDatabaseUrl } from "./lib/ops-backup.js";

const execFileAsync = promisify(execFile);

const flags = new Set(process.argv.slice(2));
if (flags.has("--help") || flags.has("-h")) {
  console.log(`用法：pnpm syno:upgrade [选项]
  --dry-run        仅执行迁移兼容性检查与状态预检，不做任何写入
  --skip-backup    跳过升级前自动备份（不推荐）
  --skip-build     跳过前端与类型构建检查
  --docker         在 docker-compose.prod.yml 编排网络内完成备份、重建、迁移与审计校验
  --pull           升级前先执行 git pull --ff-only`);
  process.exit(0);
}

const isDocker = flags.has("--docker");

async function runCmd(cmd: string, args: string[], label: string): Promise<string> {
  console.log(`→ ${label} ...`);
  const { stdout, stderr } = await execFileAsync(cmd, args, { maxBuffer: 16 * 1024 * 1024 });
  if (stdout.trim()) console.log(stdout.trim());
  if (stderr.trim()) console.error(stderr.trim());
  return stdout;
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

if (isDocker) {
  const composeBase = ["compose", "-f", "docker-compose.prod.yml"];
  const { stdout: runningId } = await execFileAsync("docker", [...composeBase, "ps", "-q", "syno"]).catch(
    () => ({ stdout: "" }),
  );
  const hasRunningSyno = runningId.trim().length > 0;

  if (hasRunningSyno) {
    await runCmd(
      "docker",
      [...composeBase, "run", "--rm", "--no-deps", "--entrypoint", "pnpm", "migrate", "migrate:status"],
      "检查生产容器内数据库迁移状态",
    );
  } else {
    console.log("✓ 未检测到运行中的 syno 生产容器，将以首次编排模式启动");
  }

  if (flags.has("--dry-run")) {
    console.log("✓ --dry-run 预检完成，未修改任何数据。");
    process.exit(0);
  }

  let preBackupNote = false;
  if (hasRunningSyno && !flags.has("--skip-backup")) {
    await runCmd(
      "docker",
      [...composeBase, "run", "--rm", "--no-deps", "--entrypoint", "pnpm", "migrate", "backup", "--label", "pre-upgrade", "--retain", "10"],
      "在生产容器内创建升级前自动备份（/data/backups）",
    );
    preBackupNote = true;
  }

  try {
    await runCmd(
      "docker",
      [...composeBase, "up", "-d", "--build", "--wait"],
      "重建并平滑拉起 2C4G 生产栈",
    );

    await runCmd(
      "docker",
      [
        ...composeBase,
        "run", "--rm", "--no-deps", "--entrypoint", "node", "migrate",
        "--import",
        "tsx",
        "-e",
        `import { createPool, withSystemClient } from "@syno/db";
         import { verifyAuditChain } from "@syno/operations";
         const pool = createPool(process.env.MIGRATION_DATABASE_URL ?? process.env.DATABASE_URL);
         try {
           await withSystemClient(pool, async (c) => {
             const ws = (await c.query("select id from workspaces")).rows;
             for (const w of ws) {
               const r = await verifyAuditChain(c, w.id);
               if (!r.ok) throw new Error("audit chain broken: " + w.id + " at seq=" + r.brokenAt);
             }
             console.log("✓ 升级后审计哈希链完整（已校验 " + ws.length + " 个工作空间）");
           });
         } finally { await pool.end(); }`,
      ],
      "在生产容器内校验全部工作空间审计哈希链",
    );

    console.log("=== ✅ Syno Docker 生产栈升级完成 ===");
  } catch (err) {
    console.error("✗ 升级过程发生错误：", err instanceof Error ? err.message : String(err));
    if (preBackupNote) {
      console.error(
        "\n回滚提示：最新升级前备份已保存在生产卷 /data/backups，可通过以下方式恢复：\n" +
          "  docker compose -f docker-compose.prod.yml run --rm --no-deps --entrypoint pnpm migrate restore /data/backups/<文件名>.tar.gz --yes\n",
      );
    }
    process.exit(1);
  }
  process.exit(0);
}

const databaseUrl = maintenanceDatabaseUrl();
if (!databaseUrl) {
  console.error("缺少 MIGRATION_DATABASE_URL 或 DATABASE_URL（Docker 部署使用 --docker）");
  process.exit(1);
}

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

  // 6. 构建与类型检查
  if (!flags.has("--skip-build")) {
    await runCmd("pnpm", ["typecheck"], "执行全仓库 TypeScript 类型检查");
    await runCmd("pnpm", ["--filter", "@syno/web", "build"], "构建前端生产资源");
  }

  // 7. 升级后校验所有工作空间审计哈希链
  const pool = createPool(databaseUrl);
  try {
    await withSystemClient(pool, async (c) => {
      const workspaces = (await c.query<{ id: string }>("select id from workspaces")).rows;
      for (const ws of workspaces) {
        const check = await verifyAuditChain(c, ws.id);
        if (!check.ok) {
          throw new Error(`工作空间 ${ws.id} 审计链异常（seq=${check.brokenAt ?? "?"}）`);
        }
      }
      console.log(`✓ 升级后审计哈希链完整（已校验 ${workspaces.length} 个工作空间）`);
    });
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
