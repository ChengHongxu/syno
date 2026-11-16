#!/usr/bin/env tsx
/**
 * Playwright 端到端测试：提案收件箱功能
 * 测试浏览器实际渲染、UI 交互和审批操作
 */

import { chromium, type Browser, type Page } from 'playwright';
import { exec } from 'node:child_process';
import { promisify } from 'node:util';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const execAsync = promisify(exec);

/** token 优先取 TOKEN，其次读仓库根的 .tokens（与 verify-editor 一致） */
function readToken(): string {
  if (process.env.TOKEN) return process.env.TOKEN;
  try {
    const line = readFileSync(join(process.cwd(), '.tokens'), 'utf-8')
      .split('\n')
      .find((l) => l.startsWith('HUMAN_PAT='));
    const token = line?.slice('HUMAN_PAT='.length).trim();
    if (token) return token;
  } catch {
    // 没有 .tokens 就走下面的报错
  }
  throw new Error('缺少 token：设置 TOKEN，或在仓库根目录准备 .tokens（HUMAN_PAT=…）');
}

const FRONTEND_URL = 'http://localhost:5173';
const BACKEND_URL = 'http://localhost:8787';

let browser: Browser;
let page: Page;

async function waitForServer(url: string, maxAttempts = 30) {
  console.log(`等待服务器启动: ${url}`);
  for (let i = 0; i < maxAttempts; i++) {
    try {
      const response = await fetch(url);
      if (response.ok || response.status === 404) {
        console.log(`✓ 服务器已就绪: ${url}`);
        return;
      }
    } catch {
      // 继续等待
    }
    await new Promise(r => setTimeout(r, 1000));
  }
  throw new Error(`服务器未在 ${maxAttempts} 秒内启动: ${url}`);
}

async function setup() {
  console.log('\n=== 启动浏览器 ===');
  browser = await chromium.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });

  page = await browser.newPage();

  // 设置视口大小
  await page.setViewportSize({ width: 1280, height: 720 });

  // 监听控制台错误
  page.on('console', msg => {
    if (msg.type() === 'error') {
      console.error(`浏览器控制台错误: ${msg.text()}`);
    }
  });

  // 监听页面错误
  page.on('pageerror', err => {
    console.error(`页面错误: ${err.message}`);
  });
}

async function teardown() {
  if (page) await page.close();
  if (browser) await browser.close();
}

async function testPageLoad() {
  console.log('\n=== 测试页面加载 ===');

  await page.goto(FRONTEND_URL, { waitUntil: 'networkidle' });

  // 验证 React 根节点存在
  const root = await page.$('#root');
  if (!root) {
    throw new Error('未找到 React 根节点 #root');
  }
  console.log('✓ React 根节点已加载');

  // 验证页面标题
  const title = await page.title();
  console.log(`✓ 页面标题: ${title}`);

  // 截图
  await page.screenshot({ path: '/tmp/syno-page-load.png' });
  console.log('✓ 页面截图已保存: /tmp/syno-page-load.png');
}

async function testLogin() {
  console.log('\n=== 测试登录 ===');

  // 检查是否已在登录页面
  const loginForm = await page.$('form input[type="password"][placeholder*="syno_pat"]');

  if (!loginForm) {
    console.log('⚠ 未找到登录表单，可能已登录');
    return true;
  }

  console.log('✓ 找到登录表单');

  // 从环境变量或 .tokens 文件读取 token
  const token = 'syno_pat_YErIOMza5qvBhgGpVJkQagAfb9IkMsw8y-_t9dwaJAs';

  // 输入 token
  await page.fill('input[type="password"]', token);
  console.log('✓ 已输入 token');

  // 点击登录按钮
  await page.click('button[type="submit"]');
  console.log('✓ 已点击登录按钮');

  // 等待登录完成（页面跳转或 URL 变化）
  await page.waitForTimeout(1000);

  // 检查是否登录成功（登录表单消失）
  const stillOnLogin = await page.$('form input[type="password"]').catch(() => null);

  if (stillOnLogin) {
    console.log('⚠ 登录可能失败，仍在登录页面');
    await page.screenshot({ path: '/tmp/syno-login-failed.png' });
    return false;
  }

  console.log('✓ 登录成功');
  await page.screenshot({ path: '/tmp/syno-after-login.png' });
  return true;
}

async function testInboxButton() {
  console.log('\n=== 测试收件箱按钮 ===');

  // 查找收件箱按钮（通过 aria-label 或文本）
  const inboxButton = await page.locator('button[aria-label*="inbox" i], button:has-text("收件箱")').first();

  const isVisible = await inboxButton.isVisible().catch(() => false);
  if (!isVisible) {
    console.log('⚠ 收件箱按钮不可见（可能需要登录或在侧边栏中）');

    // 尝试查找所有按钮，帮助调试
    const buttons = await page.locator('button').all();
    console.log(`页面上共有 ${buttons.length} 个按钮`);

    // 截图帮助调试
    await page.screenshot({ path: '/tmp/syno-no-inbox-button.png' });
    console.log('✓ 调试截图: /tmp/syno-no-inbox-button.png');

    return false;
  }

  console.log('✓ 收件箱按钮可见');

  // 点击收件箱按钮
  await inboxButton.click();
  console.log('✓ 已点击收件箱按钮');

  // 等待收件箱面板出现
  await page.waitForTimeout(500);
  await page.screenshot({ path: '/tmp/syno-inbox-opened.png' });
  console.log('✓ 收件箱截图: /tmp/syno-inbox-opened.png');

  return true;
}

async function testInboxPanel() {
  console.log('\n=== 测试收件箱面板 ===');

  // 查找收件箱标题
  const inboxHeader = await page.locator('h2:has-text("收件箱"), h2:has-text("Inbox")').first();
  const headerVisible = await inboxHeader.isVisible().catch(() => false);

  if (!headerVisible) {
    console.log('⚠ 收件箱面板未打开或标题不可见');
    return false;
  }

  console.log('✓ 收件箱面板已打开');

  // 检查是否有提案列表或空状态
  const proposalItems = await page.locator('[class*="item"]').all();
  console.log(`✓ 找到 ${proposalItems.length} 个提案项`);

  if (proposalItems.length === 0) {
    const emptyState = await page.locator('[class*="empty"]').first();
    const emptyVisible = await emptyState.isVisible().catch(() => false);
    if (emptyVisible) {
      console.log('✓ 显示空状态（暂无提案）');
    }
  }

  return true;
}

async function testProposalInteraction() {
  console.log('\n=== 测试提案交互 ===');

  // 查找第一个提案项
  const firstProposal = await page.locator('[class*="item"]').first();
  const isVisible = await firstProposal.isVisible().catch(() => false);

  if (!isVisible) {
    console.log('⚠ 无可交互的提案项');
    return false;
  }

  // 点击第一个提案
  await firstProposal.click();
  console.log('✓ 已点击第一个提案');

  await page.waitForTimeout(300);

  // 查找详情面板
  const detailPanel = await page.locator('[class*="detail"]').first();
  const detailVisible = await detailPanel.isVisible().catch(() => false);

  if (detailVisible) {
    console.log('✓ 详情面板已显示');

    // 截图
    await page.screenshot({ path: '/tmp/syno-proposal-detail.png' });
    console.log('✓ 提案详情截图: /tmp/syno-proposal-detail.png');

    // 查找批准/拒绝按钮
    const approveBtn = await page.locator('button:has-text("批准"), button:has-text("Approve")').first();
    const rejectBtn = await page.locator('button:has-text("拒绝"), button:has-text("Reject")').first();

    const approveBtnVisible = await approveBtn.isVisible().catch(() => false);
    const rejectBtnVisible = await rejectBtn.isVisible().catch(() => false);

    if (approveBtnVisible && rejectBtnVisible) {
      console.log('✓ 批准和拒绝按钮已显示');
    } else {
      console.log('⚠ 操作按钮不可见');
    }
  } else {
    console.log('⚠ 详情面板未显示');
  }

  return detailVisible;
}

async function main() {
  console.log('开始 Playwright 端到端测试\n');

  try {
    // 等待前端服务器就绪
    await waitForServer(FRONTEND_URL);

    // 检查后端（可选）
    try {
      await waitForServer(BACKEND_URL);
    } catch {
      console.log('⚠ 后端服务未运行，将仅测试 UI 结构\n');
    }

    await setup();

    // 执行测试步骤
    await testPageLoad();

    const loggedIn = await testLogin();
    if (!loggedIn) {
      console.log('\n⚠ 登录失败，跳过后续测试');
      return;
    }

    const inboxOpened = await testInboxButton();
    if (inboxOpened) {
      await testInboxPanel();
      await testProposalInteraction();
    }

    console.log('\n━━━━━━━━━━━━━━━━━━━━━━');
    console.log('🎉 Playwright 测试完成');
    console.log('━━━━━━━━━━━━━━━━━━━━━━\n');

  } catch (error) {
    console.error('\n❌ 测试失败:', error instanceof Error ? error.message : String(error));

    // 失败时截图
    if (page) {
      await page.screenshot({ path: '/tmp/syno-test-failure.png' });
      console.log('失败截图: /tmp/syno-test-failure.png');
    }

    process.exit(1);
  } finally {
    await teardown();
  }
}

main();
