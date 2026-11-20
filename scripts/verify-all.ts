#!/usr/bin/env tsx
/**
 * 完整验证流程：TypeScript + 前端加载 + MCP 端到端
 */

import { exec } from 'node:child_process';
import { promisify } from 'node:util';

const execAsync = promisify(exec);

async function run(cmd: string, label: string) {
  console.log(`\n=== ${label} ===`);
  try {
    const { stdout, stderr } = await execAsync(cmd, { cwd: process.cwd() });
    if (stdout) console.log(stdout.trim());
    if (stderr && !stderr.includes('warning')) console.error(stderr.trim());
    console.log(`✓ ${label} 通过`);
    return true;
  } catch (error: any) {
    console.error(`✗ ${label} 失败`);
    if (error.stdout) console.log(error.stdout);
    if (error.stderr) console.error(error.stderr);
    return false;
  }
}

async function main() {
  console.log('开始完整验证流程\n');

  const results = {
    typecheck: await run('pnpm run typecheck', 'TypeScript 类型检查'),
    // 报告模式：存量违规只打印计数，不阻断（D1–D7 逐批收敛，D0 先建立基线）
    design: await run('pnpm run lint:design', '设计令牌扫描（D0）'),
    frontend: await run('pnpm run verify:frontend', '前端页面加载'),
    browser: await run('pnpm run test:inbox', '浏览器端到端测试'),
  };

  const passed = Object.values(results).filter(Boolean).length;
  const total = Object.keys(results).length;

  console.log(`\n━━━━━━━━━━━━━━━━━━━━━━`);
  console.log(`验证结果: ${passed}/${total} 通过`);
  console.log(`━━━━━━━━━━━━━━━━━━━━━━\n`);

  if (passed < total) {
    console.error('部分检查失败，请修复后重试');
    process.exit(1);
  }

  console.log('🎉 所有检查通过');
}

main();
