#!/usr/bin/env tsx
/**
 * 测试 Markdown 纯文本粘贴的视觉效果
 */

import { chromium, type Browser, type Page } from 'playwright';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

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

const TOKEN = readToken();
const FRONTEND_URL = 'http://localhost:5173';

let browser: Browser;
let page: Page;

async function setup() {
  browser = await chromium.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });

  page = await browser.newPage();
  await page.setViewportSize({ width: 1400, height: 900 });
}

async function teardown() {
  if (page) await page.close();
  if (browser) await browser.close();
}

async function login() {
  await page.goto(FRONTEND_URL);

  const loginInput = await page.$('input[type="password"]');
  if (loginInput) {
    await page.fill('input[type="password"]', TOKEN);
    await page.click('button[type="submit"]');
    await page.waitForTimeout(1500);
    console.log('✓ 登录成功');
  }
}

async function pasteMarkdown(markdown: string) {
  console.log('\n=== 执行粘贴操作 ===');

  // 等待页面加载
  await page.waitForTimeout(1000);

  // 点击侧边栏中的 "markdown" 文档
  console.log('打开已有文档...');
  await page.evaluate(() => {
    const links = Array.from(document.querySelectorAll('a, button, [role="button"]'));
    const mdDoc = links.find(el => el.textContent?.includes('markdown'));
    if (mdDoc) {
      (mdDoc as HTMLElement).click();
    }
  });
  await page.waitForTimeout(1500);
  console.log('✓ 已打开文档');

  // 等待编辑器出现
  const editorElement = await page.locator('[contenteditable="true"]').first();
  await editorElement.waitFor({ state: 'visible', timeout: 5000 });

  // 清空编辑器内容
  await page.evaluate(() => {
    const editor = document.querySelector('[contenteditable="true"]');
    if (editor) {
      editor.innerHTML = '';
    }
  });
  await page.waitForTimeout(500);

  await editorElement.click();
  console.log('✓ 编辑器已聚焦并清空');

  // 使用 CDP (Chrome DevTools Protocol) 设置剪贴板
  const client = await page.context().newCDPSession(page);
  await client.send('Browser.grantPermissions', {
    permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'],
    origin: FRONTEND_URL,
  });

  // 通过 evaluateHandle 在页面上下文中模拟粘贴
  await page.evaluate(async (text) => {
    const dataTransfer = new DataTransfer();
    dataTransfer.setData('text/plain', text);

    const pasteEvent = new ClipboardEvent('paste', {
      clipboardData: dataTransfer,
      bubbles: true,
      cancelable: true,
    });

    const editor = document.querySelector('[contenteditable="true"]');
    if (editor) {
      editor.dispatchEvent(pasteEvent);
    }
  }, markdown);

  console.log('✓ 粘贴事件已触发');

  // 等待渲染完成
  await page.waitForTimeout(2000);
}

async function main() {
  console.log('开始 Markdown 粘贴视觉测试\n');

  try {
    const markdown = readFileSync('/tmp/markdown-test.md', 'utf-8');
    console.log(`Markdown 内容: ${markdown.length} 字符，${markdown.split('\n').length} 行`);

    await setup();
    await login();
    await pasteMarkdown(markdown);

    // 截图
    await page.screenshot({
      path: '/tmp/syno-markdown-paste-result.png',
      fullPage: true,
    });
    console.log('\n✓ 完整截图: /tmp/syno-markdown-paste-result.png');

    // 截取编辑器区域
    const editor = await page.locator('[contenteditable="true"]').first();
    await editor.screenshot({
      path: '/tmp/syno-markdown-editor-only.png',
    });
    console.log('✓ 编辑器截图: /tmp/syno-markdown-editor-only.png');

    console.log('\n🎉 测试完成');

  } catch (error) {
    console.error('\n❌ 测试失败:', error);
    if (page) {
      await page.screenshot({ path: '/tmp/syno-paste-error.png' });
      console.log('错误截图: /tmp/syno-paste-error.png');
    }
    process.exit(1);
  } finally {
    await teardown();
  }
}

main();
