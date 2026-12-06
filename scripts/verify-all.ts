#!/usr/bin/env tsx
/**
 * 仓库质量门禁总验证：
 * 默认运行无需常驻服务的全量静态与单测检查：
 *   1. 全仓库 TypeScript 类型检查（含 @syno/ui、@syno/web）
 *   2. 设计令牌严格扫描（--strict，0 违规）
 *   3. SQL 迁移向后兼容检查（Expand-and-Contract）
 *   4. 全包单元测试（blocks / editor / operations / sync / web）
 *   5. 前端生产构建与产物体积预算门禁
 *
 * 附加标志：
 *   --server  同时运行 apps/server 集成测试（需要 .env 指向可用 Postgres 18）
 *   --e2e     同时运行实时页面与浏览器端到端检查（需要已启动 dev/web 服务）
 */

import { exec } from "node:child_process";
import { promisify } from "node:util";

const execAsync = promisify(exec);
const flags = new Set(process.argv.slice(2));

async function run(cmd: string, label: string) {
  console.log(`\n=== ${label} ===`);
  try {
    const { stdout, stderr } = await execAsync(cmd, {
      cwd: process.cwd(),
      maxBuffer: 16 * 1024 * 1024,
    });
    if (stdout) console.log(stdout.trim());
    if (stderr && !stderr.includes("warning") && !stderr.includes("annotation")) {
      console.error(stderr.trim());
    }
    console.log(`✓ ${label} 通过`);
    return true;
  } catch (error: unknown) {
    console.error(`✗ ${label} 失败`);
    const err = error as { stdout?: string; stderr?: string; message?: string };
    if (err.stdout) console.log(err.stdout);
    if (err.stderr) console.error(err.stderr);
    else if (err.message) console.error(err.message);
    return false;
  }
}

async function main() {
  console.log("开始完整验证流程\n");

  const checks: Array<[string, string]> = [
    ["pnpm run typecheck", "TypeScript 全仓库类型检查"],
    ["pnpm run lint:design --strict", "设计令牌严格扫描"],
    ["pnpm run migrate:lint", "SQL 迁移向后兼容检查"],
    ["pnpm run test", "核心包单元测试"],
    ["pnpm --filter @syno/web build", "前端生产构建与体积预算"],
  ];

  if (flags.has("--server")) {
    checks.push(["pnpm run test:server", "服务端集成测试"]);
  }
  if (flags.has("--e2e")) {
    checks.push(["pnpm run verify:frontend", "前端页面加载"]);
    checks.push(["pnpm run test:inbox", "浏览器端到端测试"]);
  }

  let passed = 0;
  for (const [cmd, label] of checks) {
    if (await run(cmd, label)) passed++;
  }

  console.log(`\n━━━━━━━━━━━━━━━━━━━━━━`);
  console.log(`验证结果: ${passed}/${checks.length} 通过`);
  console.log(`━━━━━━━━━━━━━━━━━━━━━━\n`);

  if (passed < checks.length) {
    console.error("部分检查失败，请修复后重试");
    process.exit(1);
  }

  console.log("🎉 所有检查通过");
}

main();
